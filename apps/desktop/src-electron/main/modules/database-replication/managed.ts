import { AsyncLocalStorage } from "node:async_hooks";
import { enterReplicaStage } from "../../services/perf-stall";
import type Database from "better-sqlite3";
import type { ReplicaStore } from "@tau/database-replication/store";
import type { ReplicationProfile } from "@tau/db-schema/replication";
import { createWriteDiagnostics } from "./write-diagnostics";

const profileKey = Symbol("replica-profile");
interface Connection {
  batch<T>(body: (preview?: boolean) => T): Promise<T>;
  readonly database: Database.Database;
  readonly proxy: Database.Database;
  store?: ReplicaStore;
  opening?: object;
  preparing?: Promise<void>;
  failure?: Error;
}
const connections = new WeakMap<Database.Database, Connection>();

export async function isolatedReplicaWrite(
  database: Database.Database,
  run: Parameters<ReplicaStore["isolatedWrite"]>[0]
) {
  const connection = connections.get(database);
  const store = connection?.store;
  if (!store || connection?.proxy !== database) return false;
  const check = () => {
    checkReplicaCommand(database);
    if (connection.store !== store || connection.opening || connection.failure)
      throw new Error("REPLICA_PLAN_CANCELLED");
  };
  check();
  return store.isolatedWrite((snapshot, before, committed) =>
    run(
      snapshot,
      () => {
        check();
        before();
      },
      committed
    )
  );
}
/** 只供可重复执行、没有事务外副作用的批量 SQL 命令使用。 */
export async function replicaDatabaseBatch<T>(
  database: Database.Database,
  size: number | "content-checkpoint" | "whiteboard-checkpoint",
  body: (preview?: boolean) => T
): Promise<T> {
  const connection = connections.get(database);
  if (!connection?.store || connection.proxy !== database || database.inTransaction)
    return database.transaction(body)();
  // 一条检查点也可能包含整篇 Yjs 文档，行数不能衡量编码开销。
  if (typeof size === "number" && size < 64) {
    const ready = prepareReplicaWrite(database);
    if (ready) await ready;
    return database.transaction(body)();
  }
  return connection.batch(body);
}

/** 登记观察与安装读取原连接，不经业务写入口打开观察事务。 */
export function replicaDatabasePhysicalConnection(database: Database.Database): Database.Database {
  return connections.get(database)?.database ?? database;
}
function connectionFor(database: Database.Database): Connection {
  replicaDatabaseConnection(database);
  const connection = connections.get(database);
  if (!connection) throw new Error("REPLICA_CONNECTION_CONFLICT");
  return connection;
}

interface CommandScope {
  database?: Database.Database;
  check?: () => void;
}
const activeCommand = new AsyncLocalStorage<CommandScope>();

/** 异步命令准备附件后可能已切换窗口或复制会话。只约束命令本身，不把窗口租约留给后续后台任务。 */
export async function withReplicaCommand<T>(
  database: Database.Database,
  validate: () => void,
  run: () => T
): Promise<T> {
  const connection = connections.get(database);
  if (!connection?.store) return run();
  const store = connection.store;
  const scope: CommandScope = {
    database,
    check() {
      if (!database.open || connection.store !== store)
        throw new Error("DATABASE_CONNECTION_CHANGED: 原资料库连接已失效");
      validate();
    },
  };
  try {
    return await activeCommand.run(scope, run);
  } finally {
    scope.database = undefined;
    scope.check = undefined;
  }
}

function checkReplicaCommand(database: Database.Database) {
  const command = activeCommand.getStore();
  if (command?.database === database) command.check?.();
}

export function prepareReplicaWrite(database: Database.Database): Promise<void> | undefined {
  checkReplicaCommand(database);
  const connection = connections.get(database);
  const store = connection?.store;
  if (!store || connection.proxy !== database || database.inTransaction) return;
  const pending = store.prepareWrite();
  if (!pending) return;
  const validate = () => {
    checkReplicaCommand(database);
    if (!database.open || connection.store !== store || connection.opening || connection.failure)
      throw new Error("DATABASE_CONNECTION_CHANGED: 原资料库连接已失效");
  };
  // 只重试核验候选。业务回调尚未开始，第二次竞争仍保留原输入。
  return pending
    .catch(error => {
      validate();
      if (!(error instanceof Error && error.message.startsWith("REPLICA_PLAN_STALE"))) throw error;
      return store.prepareWrite();
    })
    .then(validate);
}

export function replicaDatabaseProfile(
  database: Database.Database
): ReplicationProfile | undefined {
  return connections.get(database)?.store?.profile ?? Reflect.get(database, profileKey);
}

export function suspendReplacedDatabase(database: Database.Database) {
  const connection = connectionFor(database);
  connection.failure = new Error(
    "REPLICA_CONNECTION_OPENING: 新资料库正在完成登记，请稍后重试写入"
  );
}

export function releaseReplicaDatabase(database: Database.Database) {
  const connection = connectionFor(database);
  connection.store = undefined;
  connection.failure = undefined;
}

export function managedReplicaDatabase(store: ReplicaStore): Database.Database {
  const connection = connectionFor(store.driver.db);
  if (connection.store && connection.store !== store)
    throw new Error("REPLICA_CONNECTION_CONFLICT: 原连接已由另一复制会话接管");
  connection.store = store;
  return connection.proxy;
}

/** 后台维护按原连接让行，编辑保存仍可使过期的基线失效。 */
export function pendingReplicaPreparation(database: Database.Database) {
  return connections.get(database)?.preparing;
}

export function prepareBackgroundReplicaWrite(
  database: Database.Database
): Promise<void> | undefined {
  const pending = pendingReplicaPreparation(database);
  if (pending) return pending.then(() => prepareBackgroundReplicaWrite(database));
  return prepareReplicaWrite(database);
}

/** 隔离候选允许普通写入，安装时才封住原连接。 */
export function prepareReplicaDatabaseConnection(database: Database.Database, isolated = false) {
  const connection = connectionFor(database);
  if (connection.database.inTransaction)
    throw new Error("REPLICA_TRANSACTION_ACTIVE: 请等待原事务完成后启用同步");
  if (connection.preparing || connection.opening || connection.store)
    throw new Error("REPLICA_CONNECTION_CONFLICT: 原连接仍由复制会话占用");
  const { promise: opening, resolve } = Promise.withResolvers<void>();
  connection.preparing = opening;
  if (!isolated) connection.opening = opening;
  return {
    database: connection.database,
    installing() {
      if (connection.preparing !== opening || connection.database.inTransaction)
        throw new Error("REPLICA_CONNECTION_CONFLICT");
      connection.opening = opening;
    },
    complete(store: ReplicaStore) {
      if (connection.opening !== opening) throw new Error("REPLICA_CONNECTION_CONFLICT");
      managedReplicaDatabase(store);
      connection.failure = undefined;
      connection.opening = undefined;
    },
    finish(failedInitialization: boolean) {
      if (connection.preparing !== opening) return;
      connection.preparing = undefined;
      if (failedInitialization)
        connection.failure = new Error(
          "REPLICA_CONNECTION_RECOVERY_REQUIRED: 同步启用尚未完成，原连接与材料保留，请继续原登记"
        );
      connection.opening = undefined;
      resolve();
    },
  };
}

/** 从普通开库开始保留同一入口，既有语句在执行时选择当前捕获会话。 */
export function replicaDatabaseConnection(database: Database.Database): Database.Database {
  const existing = connections.get(database);
  if (existing) return existing.proxy;
  const record = createWriteDiagnostics();
  let depth = 0;
  let safeIntegers = false;
  const publicValue = (value: unknown): unknown => {
    if (typeof value === "bigint") return Number(value);
    if (Array.isArray(value)) return value.map(publicValue);
    if (value && typeof value === "object" && !ArrayBuffer.isView(value))
      return Object.fromEntries(
        Object.entries(value).map(([key, value]) => [key, publicValue(value)])
      );
    return value;
  };
  const write = <T>(body: () => T): T => {
    if (!depth) checkReplicaCommand(proxy);
    if (connection.opening)
      throw new Error("REPLICA_CONNECTION_OPENING: 同步正在接管原连接，请稍后重试写入");
    if (connection.failure) throw connection.failure;
    if (depth || !connection.store) return body();
    depth++;
    const started = performance.now();
    const store = connection.store;
    const leave = enterReplicaStage("managed-write");
    try {
      return store.write(() => body());
    } finally {
      depth--;
      leave();
      record(store, started);
    }
  };
  // 只在一次批量 SQL 调用期间复用未改变取值模式的语句。
  let batchStatements: Map<string, Database.Statement> | undefined;
  const statements = new WeakMap<Database.Statement, Database.Statement>();
  const wrapStatement = (statement: Database.Statement): Database.Statement => {
    const cached = statements.get(statement);
    if (cached) return cached;
    const proxy = new Proxy(statement, {
      get(target, key) {
        if (key === "database") return connection.proxy;
        const value: unknown = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (batchStatements && !["run", "get", "all"].includes(String(key)))
            batchStatements.delete(target.source);
          if (["run", "get", "all", "iterate"].includes(String(key)) && !target.readonly) {
            if (key === "iterate")
              return write(() =>
                Array.from(Reflect.apply(value, target, args) as Iterable<unknown>)
              ).values();
            return write(() => Reflect.apply(value, target, args));
          }
          const result: unknown = Reflect.apply(value, target, args);
          return result === target ? proxy : result;
        };
      },
    });
    statements.set(statement, proxy);
    return proxy;
  };
  const proxy = new Proxy(database, {
    get(target, key) {
      if (key === profileKey) return connection.store?.profile;
      if (key === "prepare")
        return (sql: string) => {
          const cached = batchStatements?.get(sql);
          if (cached && !cached.busy) return cached;
          const prepared = wrapStatement(
            target.prepare.call(proxy, sql).safeIntegers(safeIntegers)
          );
          if (batchStatements && batchStatements.size < 128) batchStatements.set(sql, prepared);
          return prepared;
        };
      if (key === "defaultSafeIntegers")
        return (value = true) => {
          if (typeof value !== "boolean") throw new TypeError("safeIntegers 必须是布尔值");
          batchStatements?.clear();
          safeIntegers = value;
          return proxy;
        };
      if (key === "pragma")
        return (...args: Parameters<Database.Database["pragma"]>) => {
          const result: unknown = target.pragma(...args);
          return safeIntegers ? result : publicValue(result);
        };
      if (key === "exec")
        return (sql: string) => {
          write(() => target.exec(sql));
          return proxy;
        };
      if (key === "transaction")
        return (body: (...args: unknown[]) => unknown) => {
          const native = target.transaction(body);
          const modes = ["default", "deferred", "immediate", "exclusive"] as const;
          const wrappers = Object.fromEntries(
            modes.map(mode => [
              mode,
              function (this: unknown, ...args: unknown[]) {
                return write(() => Reflect.apply(native[mode], this, args));
              },
            ])
          );
          for (const mode of modes)
            Object.defineProperties(wrappers[mode], {
              ...Object.fromEntries(modes.map(key => [key, { value: wrappers[key] }])),
              database: { value: proxy, enumerable: true },
            });
          return wrappers.default;
        };
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function"
        ? (...args: unknown[]) => {
            const result: unknown = Reflect.apply(value, target, args);
            return result === target ? proxy : result;
          }
        : value;
    },
  });
  const connection: Connection = {
    database,
    proxy,
    async batch(body) {
      const store = connection.store;
      if (!store || depth || connection.opening || connection.failure)
        return proxy.transaction(body)();
      const leave = enterReplicaStage("batch-write");
      try {
        return await store.writeBatch((_, preview) => {
          checkReplicaCommand(proxy);
          if (connection.store !== store || connection.opening || connection.failure)
            throw new Error("REPLICA_PLAN_CANCELLED");
          depth++;
          batchStatements = new Map();
          try {
            return body(preview);
          } finally {
            batchStatements = undefined;
            depth--;
          }
        });
      } finally {
        leave();
      }
    },
  };
  connections.set(database, connection);
  connections.set(proxy, connection);
  return proxy;
}

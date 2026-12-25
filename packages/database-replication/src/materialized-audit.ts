import type { ReplicaLocalScope } from "@tau/db-schema/replication";
import {
  canonicalJson,
  normalizeJsonSql,
  referenceKey,
  type RowReference,
  sqlValue,
  type ReplicaCodecs,
  type ReplicationProfile,
  type ReplicationTable,
  type SqlValue,
} from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import { isReplicaBytes } from "./bytes";
import { quoteIdentifier } from "./catalog";
import { ChunkedBlobVerifier } from "./chunked-blobs";
import type { CapturedRow, NativeScalar, ReplicaDriver } from "./driver";
import { validateReplicaHierarchies } from "./hierarchy";
import { LocalRows } from "./local-rows";
import { bindValue, type IdentityBinding, PhysicalRows } from "./physical";
import { encodeStoredKey } from "./stored-values";
import type { AuditCursor, ReplicaRows } from "./rows";
import { validateReplicaSlotKeys } from "./slot-keys";
import { validateReplicaUniqueKeys } from "./unique-keys";

export function assertMaterializedScope(
  driver: ReplicaDriver,
  profile: ReplicationProfile,
  complete = false
): void {
  if (
    driver.db
      .prepare("SELECT active FROM replica_install_context WHERE id='main'")
      .pluck()
      .get() !== 0n
  )
    throw new Error("复制安装作用域尚未结束，原资料保留");
  validateReplicaHierarchies(driver.db, profile);
  validateReplicaSlotKeys(driver.db, profile);
  validateReplicaUniqueKeys(driver.db, profile);
  if (complete) new ChunkedBlobVerifier(driver.db, profile).validate(undefined, true);
}

function normalizedMaterializedValues(
  table: ReplicationTable,
  codecs: ReplicaCodecs,
  input: readonly SqlValue[]
): string {
  const values = new Map(table.columns.map((column, index) => [column.name, input[index]]));
  for (const field of table.fields) {
    const normalize = field.codec ? codecs[field.codec]?.normalizeSql : undefined;
    const before = field.columns.map(column => {
      const value = values.get(column);
      if (!value) throw new Error("复制审计列缺失");
      return value;
    });
    const after = normalize ? normalize(before, Object.fromEntries(values)) : before;
    for (const [index, column] of field.columns.entries()) {
      const value = after[index];
      if (!value) throw new Error("复制审计类型列数无效");
      values.set(column, field.jsonReferences ? normalizeJsonSql(value) : value);
    }
  }
  return canonicalJson(table.columns.map(column => values.get(column.name)));
}

/** 在无触发器的规划镜像里保留等价编码，避免升级解包时夹带无关的业务列写入。 */
export function preserveUpgradeEncoding(
  db: Database.Database,
  mirror: ReplicaDriver,
  profile: ReplicationProfile,
  codecs: ReplicaCodecs,
  changes: readonly CapturedRow[]
) {
  let restored = false;
  for (const change of changes) {
    if (change.operation !== "update") continue;
    const table = profile.tables.find(table => table.name === change.table);
    if (!table) continue;
    const groups = table.fields.filter(
      field => field.jsonReferences || (field.codec && codecs[field.codec]?.normalizeSql)
    );
    if (!groups.length) continue;
    const index = (name: string) => table.columns.findIndex(column => column.name === name);
    const keys = table.primaryKey.map(key => change.oldValues[index(key)]);
    if (keys.some(value => value === undefined)) continue;
    const name = quoteIdentifier(table.name);
    const where = table.primaryKey.map(key => quoteIdentifier(key) + " IS ?").join(" AND ");
    const original = db.prepare(`SELECT * FROM ${name} WHERE ${where}`).get(...keys) as
      | Record<string, NativeScalar>
      | undefined;
    if (!original) continue;
    const before = table.columns.map(column => sqlValue(original[column.name] ?? null));
    const after = before.map((value, i) =>
      change.newValues[i] === undefined ? value : sqlValue(change.newValues[i])
    );
    const expected = normalizedMaterializedValues(table, codecs, after);
    const columns: string[] = [];
    for (const group of groups) {
      const changed = group.columns.filter(column => change.newValues[index(column)] !== undefined);
      if (!changed.length) continue;
      const candidate = after.slice();
      for (const column of changed) candidate[index(column)] = before[index(column)];
      if (normalizedMaterializedValues(table, codecs, candidate) !== expected) continue;
      for (const column of changed) after[index(column)] = before[index(column)];
      columns.push(...changed);
    }
    if (!columns.length) continue;
    const assignments = columns.map(column => quoteIdentifier(column) + "=?").join(",");
    mirror.db
      .prepare(`UPDATE ${name} SET ${assignments} WHERE ${where}`)
      .run(...columns.map(column => original[column]), ...keys);
    restored = true;
  }
  return restored;
}

function sameScalar(expected: NativeScalar, actual: NativeScalar) {
  if (expected === actual) return typeof expected !== "number" || Number.isFinite(expected);
  if (!isReplicaBytes(expected) || !isReplicaBytes(actual) || expected.length !== actual.length)
    return false;
  for (let index = 0; index < expected.length; index++)
    if (expected[index] !== actual[index]) return false;
  return true;
}

export function createMaterializedReader(db: Database.Database) {
  const reads = new Map<string, Database.Statement>();
  return (table: ReplicationTable, binding: IdentityBinding) => {
    let read = reads.get(table.name);
    if (!read) {
      read = db.prepare(
        `SELECT * FROM ${quoteIdentifier(table.name)} WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
      );
      reads.set(table.name, read);
    }
    return read.get(...binding.local.map(bindValue)) as Record<string, NativeScalar> | undefined;
  };
}

export function sameMaterializedRow(
  table: ReplicationTable,
  codecs: ReplicaCodecs,
  expected: readonly NativeScalar[],
  actual: Record<string, NativeScalar>
) {
  // 原值已逐列核对类型与字节，只有差异才需要 codec 规范化和二进制转码。
  const identical = table.columns.every((column, index) => {
    const value = expected[index];
    return value !== undefined && sameScalar(value, actual[column.name] ?? null);
  });
  return (
    identical ||
    normalizedMaterializedValues(table, codecs, expected.map(sqlValue)) ===
      normalizedMaterializedValues(
        table,
        codecs,
        table.columns.map(column => sqlValue(actual[column.name] ?? null))
      )
  );
}

export const untrackedWrite = (table: string) =>
  new Error(
    `REPLICA_UNTRACKED_WRITE: 检测到未进入复制事务的写入，保留本机数据并暂停覆盖: ${table}`
  );

type RepairUpdate = {
  sql: string;
  values: NativeScalar[];
};

export interface PageAudit {
  cursor?: AuditCursor;
  counts: Map<string, bigint>;
  completed: number;
  countingAt?: number;
  foreignAt?: number;
}

export function readAuditPrefix(
  material: string | undefined,
  revision: bigint,
  profile: ReplicationProfile
): PageAudit | undefined {
  if (!material || material.length > 64 * 1024) return;
  try {
    const { after, completed, counts, version } = JSON.parse(material);
    if (
      version !== String(revision) ||
      typeof after !== "string" ||
      !/^-?\d{1,19}$/.test(after) ||
      !Number.isSafeInteger(completed) ||
      completed <= 0 ||
      !Array.isArray(counts) ||
      counts.length !== profile.tables.length
    )
      return;
    const cursor = BigInt(after);
    if (BigInt.asIntN(64, cursor) !== cursor) return;
    const verified = new Map<string, bigint>();
    let remaining = completed;
    for (const [index, table] of profile.tables.entries()) {
      const count = counts[index];
      if (!Number.isSafeInteger(count) || count < 0 || count > remaining) return;
      remaining -= count;
      verified.set(table.name, BigInt(count));
    }
    return { cursor: { after: cursor, keys: new Map() }, completed, counts: verified };
  } catch {
    return;
  }
}

const legacyAddress = Symbol("legacy-address");

export function* auditPagePrefix(
  driver: ReplicaDriver,
  profile: ReplicationProfile,
  rows: ReplicaRows,
  codecs: ReplicaCodecs,
  localScope: ReplicaLocalScope,
  audit: PageAudit
) {
  try {
    return yield* auditStoredReplicaFacts(
      driver,
      profile,
      rows,
      codecs,
      localScope,
      undefined,
      undefined,
      audit
    );
  } catch (error) {
    if (error !== legacyAddress) throw error;
    // 旧库允许文本地址、未绑定的自然键或等价 SQL 编码，必须从头用独立临时表证明单射。
    audit.cursor = undefined;
    audit.completed = 0;
    audit.counts.clear();
    return yield* auditStoredReplicaFacts(
      driver,
      profile,
      rows,
      codecs,
      localScope,
      undefined,
      undefined,
      audit
    );
  }
}

/** 逐行原值核对，加上物理主键单射与全范围计数，证明全部事实恰好一一对应。 */
export function* auditStoredReplicaFacts(
  driver: ReplicaDriver,
  profile: ReplicationProfile,
  rows: ReplicaRows,
  codecs: ReplicaCodecs,
  localScope?: ReplicaLocalScope,
  pages?: ReturnType<ReplicaRows["scanCurrentPages"]>,
  collect?: (update: RepairUpdate, previous: NativeScalar[]) => void,
  audit?: PageAudit
): Generator<number, LocalRows> {
  assertMaterializedScope(driver, profile, true);
  const proof = audit?.cursor ? undefined : driver.scratch();

  try {
    proof?.db.exec(
      "PRAGMA journal_mode=OFF;PRAGMA synchronous=OFF;PRAGMA cache_size=-24576;CREATE TABLE expected(table_name TEXT NOT NULL,local_key BLOB NOT NULL,PRIMARY KEY(table_name,local_key)) WITHOUT ROWID"
    );
    const tables = new Map(profile.tables.map(table => [table.name, table]));
    const inserts = new Map<number, Database.Statement>();
    const counts = audit?.counts ?? new Map<string, bigint>();
    const read = createMaterializedReader(driver.db);
    const local = new LocalRows(driver.db, profile, codecs, undefined, localScope);
    // 只有私有临时库保持事务。开库分批让出线程时，来源连接由调用方复核。
    proof?.db.exec("BEGIN");
    // 只有每行实际主键都与同一身份记录的规范 BLOB 相等时，才能用全表唯一性证明跨段单射。
    if (
      audit?.cursor &&
      driver.db
        .prepare(
          "SELECT 1 FROM replica_identity WHERE local_key IS NOT NULL GROUP BY table_name,local_key HAVING count(*)>1 LIMIT 1"
        )
        .get()
    )
      throw legacyAddress;
    // 只在同一次冻结核验内记住已解码的活引用，不保留目标正文或把存在性当作字段值。
    const live = new Set<string>();
    let budget = 2 * 1024 * 1024;
    const available = (ref: RowReference) => {
      const key = referenceKey(ref);
      if (live.has(key)) return true;
      const row = rows.current(ref);
      if (!row || row.deleted) return false;
      const cost = key.length * 2 + 96;
      if (budget >= cost) {
        budget -= cost;
        live.add(key);
      }
      return true;
    };
    // WASM 文件快照也要限制单页解码量，压缩正文展开后会同时持有逻辑值与物理值。
    const wasmFile =
      !driver.pages && !driver.db.memory && Reflect.get(driver.db, "betterSqlite3") === false;
    const pageLimit = wasmFile ? 128 * 1024 : driver.pages || audit ? 512 * 1024 : undefined;
    const bindings: IdentityBinding[] = [];
    for (const page of pages ??
      rows.scanCurrentPages(driver.pages ? 32 : 64, bindings, pageLimit, audit?.cursor)) {
      const physical = new PhysicalRows(profile, page, bindings, driver.db, codecs, {
        existingOnly: true,
        live: audit || wasmFile ? available : undefined,
        row: ref => rows.current(ref),
        binding: ref => rows.byReference(ref),
      });
      const keys = new Map<string, NativeScalar[]>();
      for (const row of page) {
        if (row.deleted) continue;
        const table = tables.get(row.ref.table);
        if (!table) throw new Error("复制核验事实表缺失");
        const actual = read(table, physical.binding(row.ref));
        if (!actual || local.isLocal(table, actual, undefined, true))
          throw untrackedWrite(table.name);
        const expected = physical.values(row, actual);
        if (!sameMaterializedRow(table, codecs, expected, actual)) {
          if (!collect || table.appendOnly) throw untrackedWrite(table.name);
          const fields = table.columns.flatMap(({ name }, index) =>
            sameScalar(expected[index], actual[name] ?? null)
              ? []
              : [{ name, value: expected[index] }]
          );
          if (
            fields.some(({ name }) => table.primaryKey.includes(name) || table.columnScopes[name])
          )
            throw untrackedWrite(table.name);
          const assignments = fields.map(({ name }) => quoteIdentifier(name) + "=?").join(",");
          const where = table.primaryKey.map(name => quoteIdentifier(name) + " IS ?").join(" AND ");
          collect(
            {
              sql: `UPDATE ${quoteIdentifier(table.name)} SET ${assignments} WHERE ${where}`,
              values: [
                ...fields.map(field => field.value),
                ...table.primaryKey.map(name => actual[name]),
              ],
            },
            fields.map(({ name }) => actual[name])
          );
        }
        const key = table.primaryKey.map(column => sqlValue(actual[column] ?? null));
        const encoded = encodeStoredKey(key);
        if (audit?.cursor) {
          const address = audit.cursor.keys.get(row);
          if (!address || !encoded.equals(address)) throw legacyAddress;
        } else {
          const addresses = keys.get(table.name) ?? [];
          addresses.push(table.name, encoded);
          keys.set(table.name, addresses);
        }
        counts.set(table.name, (counts.get(table.name) ?? 0n) + 1n);
      }
      // 唯一性由同一临时表跨页保证，批量插入减少 WASM 往返。
      if (proof)
        for (const [name, addresses] of keys) {
          for (let offset = 0; offset < addresses.length; offset += 64) {
            const params = addresses.slice(offset, offset + 64);
            const count = params.length / 2;
            let insert = inserts.get(count);
            if (!insert) {
              insert = proof.db.prepare(
                "INSERT INTO expected VALUES" +
                  Array(count).fill("(?,?)").join(",") +
                  " ON CONFLICT DO NOTHING"
              );
              inserts.set(count, insert);
            }
            if (insert.run(...params).changes !== count) throw untrackedWrite(name);
          }
        }
      if (audit) audit.completed += page.length;
      yield page.length;
    }
    if (audit) audit.countingAt = Date.now();
    for (const table of profile.tables) {
      let actual = 0n;
      if (driver.pages) {
        // SQLite 的 count(*) 快路径会在一次 step 中同步读取整棵树。
        const rows = driver.db
          .prepare(`SELECT 1 FROM ${quoteIdentifier(table.name)}`)
          .pluck()
          .iterate();
        for (const value of rows) {
          if (!value) throw untrackedWrite(table.name);
          if (++actual % 32n === 0n) yield 0;
        }
      } else {
        actual = driver.db
          .prepare(`SELECT count(*) FROM ${quoteIdentifier(table.name)}`)
          .pluck()
          .get() as bigint;
      }
      // 已证明事实主键单射；总数相等时无需再次遍历不可变流水。
      if (actual !== (counts.get(table.name) ?? 0n) && local.tables.has(table.name)) {
        actual = 0n;
        let visited = 0;
        for (const row of driver.db
          .prepare(`SELECT * FROM ${quoteIdentifier(table.name)}`)
          .iterate() as Iterable<Record<string, NativeScalar>>) {
          if (!local.isLocal(table, row)) actual++;
          if (driver.pages && ++visited % 8 === 0) yield 0;
        }
      }
      if (actual !== (counts.get(table.name) ?? 0n)) throw untrackedWrite(table.name);
    }
    proof?.db.exec("COMMIT");
    return local;
  } finally {
    proof?.close();
  }
}

/** 只为主键仍一一对应的更新生成有界补丁，缺行和多行均不推断用户意图。 */
export function planFactUpdates(
  driver: ReplicaDriver,
  profile: ReplicationProfile,
  rows: ReplicaRows,
  codecs: ReplicaCodecs,
  scope: ReplicaLocalScope
) {
  const updates: RepairUpdate[] = [];
  let budget = 4 * 1024 * 1024;
  const audit = auditStoredReplicaFacts(
    driver,
    profile,
    rows,
    codecs,
    scope,
    undefined,
    (update, previous) => {
      for (const value of [...update.values, ...previous])
        budget -=
          typeof value === "string" ? value.length * 3 : isReplicaBytes(value) ? value.length : 8;
      if (budget < 0 || updates.length >= 1024) throw new Error("REPLICA_REPAIR_TOO_LARGE");
      updates.push(update);
    }
  );
  while (!audit.next().done) {
    /* 完整消费，末尾还要核对全表计数。 */
  }
  if (!updates.length) throw new Error("REPLICA_REPAIR_NO_CHANGES");
  return updates;
}

import { backupIdentity } from "../content-runtime/legacy-resources";
import { activationDiagnostics, traceActivation } from "./activation-diagnostics";
import { throttleReplicaProgress } from "@tau/database-replication/progress";
import { runActivationWorker } from "./activation-worker";
import { exitingUpgradeDirectory } from "./pending-upgrade";
import exitSql from "@tau/db-schema/src/replication/exit.sql?raw";
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import Database from "better-sqlite3";
import { acquireDatabaseSyncLock, assertDatabaseSyncLockOwned } from "@tau/db-schema/sync";
import {
  assertMainReplicaRegistration,
  mainReplicaSource,
  mainReplicaMaterial,
  isReplicaCollectionRequest,
  type MainReplicaControlRequest,
  type MainReplicaControlStatus,
} from "@tau/database-replication/main/registration";
import type { ReplicaRegistrations } from "@tau/database-replication/registration";
import type { DatabaseConnection } from "@/types/database-connection";
import {
  prepareReplicaDatabaseConnection,
  releaseReplicaDatabase,
  replicaDatabasePhysicalConnection,
} from "./managed";
import {
  readPluginStorageReadiness,
  confirmPluginStorageReadOnly,
} from "@tau/database-replication/main/plugin-storage-values";
import {
  requestDesktopReplicaRegistration,
  restoreDesktopReplicaRegistration,
  confirmDesktopReplicaActor,
} from "./registration";
import type { DesktopReplicaHost, DesktopReplicaRegistration } from "./host";

export async function backupLibrary(
  database: Database.Database,
  signal?: AbortSignal,
  filename?: string
) {
  return (await createLibraryBackup(database, signal, filename)).path;
}

async function createLibraryBackup(
  database: Database.Database,
  signal?: AbortSignal,
  filename = "before-incremental-sync.db"
) {
  const directory = join(dirname(database.name), "backup");
  const temporary = join(directory, randomUUID() + ".tmp");
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    activationDiagnostics()?.at("backup-copy");
    await database.backup(temporary);
    activationDiagnostics()?.at("backup-verify");
    const identity = backupIdentity(temporary);
    if (!identity) throw new Error("REPLICA_BACKUP_FAILED");
    if (process.type === "browser")
      await runActivationWorker({ kind: "verify", file: temporary }, signal);
    else {
      const snapshot = new Database(temporary, { readonly: true, fileMustExist: true });
      try {
        if (snapshot.pragma("quick_check", { simple: true }) !== "ok") throw new Error();
      } finally {
        snapshot.close();
      }
    }
    activationDiagnostics()?.at("backup-install");
    const path = join(directory, filename);
    await rename(temporary, path);
    if (backupIdentity(path) !== identity) throw new Error("REPLICA_BACKUP_FAILED");
    return { path, identity };
  } catch (cause) {
    activationDiagnostics()?.backupFailed(cause);
    throw new Error("REPLICA_BACKUP_FAILED");
  } finally {
    await Promise.all(
      ["", "-wal", "-shm", "-journal"].map(suffix =>
        rm(temporary + suffix, { force: true }).catch(() => undefined)
      )
    );
  }
}

interface ControlInput {
  readonly name: string;
  readonly database: Database.Database;
  readonly generation: string;
  readonly connection: DatabaseConnection;
  readonly registrations: ReplicaRegistrations;
  readonly host: DesktopReplicaHost;
  readonly check: () => void;
}
const conflict = () =>
  new Error("REPLICA_REGISTRATION_CONFLICT: 启停意图已变化，请读取当前状态后重试");

async function registration(input: ControlInput) {
  input.check();
  const db = replicaDatabasePhysicalConnection(input.database);
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_meta'").get()) {
    const receipt = db
      .prepare("SELECT value FROM schema_meta WHERE key='replica:exit'")
      .pluck()
      .get();
    if (typeof receipt === "string")
      await input.registrations.completeExit(input.generation, receipt);
  }
  const saved = await input.registrations.readGeneration(input.generation);
  input.check();
  if (
    saved &&
    mainReplicaSource(replicaDatabasePhysicalConnection(input.database)) !== saved.sourceId
  )
    throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 当前来源与原登记不符，原材料保留");
  return saved;
}

export async function readDesktopReplicaControl(
  input: ControlInput
): Promise<MainReplicaControlStatus> {
  const saved = await registration(input);
  const pluginStorage = !saved
    ? readPluginStorageReadiness(replicaDatabasePhysicalConnection(input.database))
    : undefined;
  return {
    ...(pluginStorage?.undeclared.length ? { pluginStorage } : {}),
    ...(saved
      ? {
          registration: {
            providerId: saved.providerId,
            enabled: saved.enabled,
            phase: saved.phase,
            intentId: saved.intentId,
          },
        }
      : {}),
    runtime: input.host.status(input.name),
  };
}

type ControlChange = ControlInput & {
  readonly backgroundUpgradeDirectory?: string;
  readonly locationId: string;
  readonly request: MainReplicaControlRequest;
  readonly signal?: AbortSignal;
  readonly resourceDirectory: string;
  readonly assertCurrentSchema: () => void;
  readonly provider: Parameters<typeof restoreDesktopReplicaRegistration>[0]["provider"];
  readonly report: (error: unknown) => void;
  readonly policies?: DesktopReplicaRegistration["policies"];
};
export async function setDesktopReplicaControl(
  input: ControlChange
): Promise<MainReplicaControlStatus> {
  const { request } = input;
  if (
    !request?.enabled ||
    request.collection ||
    request.retireActor !== undefined ||
    request.rejoinPairing !== undefined
  )
    return changeControl(input);
  return traceActivation(
    input.generation,
    request.intentId ? "resume" : "enable",
    () => changeControl(input),
    input.signal
  );
}

async function changeControl(input: ControlChange): Promise<MainReplicaControlStatus> {
  const { request } = input;
  let missingSessions = 0;
  const trace = activationDiagnostics();
  trace?.phase("lock");
  if (
    !request ||
    typeof request.enabled !== "boolean" ||
    (request.intentId !== undefined && typeof request.intentId !== "string") ||
    (request.retireActor !== undefined &&
      (typeof request.retireActor !== "string" ||
        !request.retireActor ||
        new TextEncoder().encode(request.retireActor).length > 256 ||
        /[#\0]/.test(request.retireActor))) ||
    (request.providerId !== undefined && typeof request.providerId !== "string")
  )
    throw conflict();
  // 暂停不等待启用持有的文件租约，先保存意图并取消迟到打开。
  const release =
    request.enabled || request.exitToOverwrite
      ? acquireDatabaseSyncLock(replicaDatabasePhysicalConnection(input.database).name)
      : undefined;
  let preparingInput = !request.intentId;
  const check = () => {
    input.check();
    if (preparingInput) input.signal?.throwIfAborted();
    if (release)
      assertDatabaseSyncLockOwned(replicaDatabasePhysicalConnection(input.database).name);
  };
  let preparing = false;
  let initialBackup: Awaited<ReturnType<typeof createLibraryBackup>> | undefined;
  const progress = throttleReplicaProgress(value => {
    check();
    if (value.stage === "registering") preparingInput = false;
    preparing = true;
    input.host.reportPreparation(input.name, value);
  });
  try {
    trace?.phase("registration-read");
    let saved = await registration({ ...input, check });
    if (saved?.intentId !== request.intentId) throw conflict();
    if (request.exitToOverwrite) {
      if (!saved || request.enabled || !request.intentId) throw conflict();
      input.assertCurrentSchema();
      const db = replicaDatabasePhysicalConnection(input.database);
      const paused = await input.registrations.update(saved, { enabled: false });
      check();
      await input.host.pause(input.name);
      check();
      const stamp = () =>
        db
          .prepare("SELECT total_changes() || ':' || data_version FROM pragma_data_version")
          .pluck()
          .get();
      const before = stamp();
      const upgrade =
        input.backgroundUpgradeDirectory &&
        exitingUpgradeDirectory(db, input.backgroundUpgradeDirectory, input.generation);
      await backupLibrary(db, undefined, "before-overwrite-" + randomUUID() + ".db");
      check();
      if ((await registration(input))?.intentId !== paused.intentId) throw conflict();
      db.transaction(() => {
        check();
        if (before !== stamp()) throw conflict();
        const state = db.prepare("SELECT source_id,actor_id,epoch FROM replica_state").get() as
          | { source_id: string; actor_id: string; epoch: string }
          | undefined;
        if (
          state
            ? state.actor_id !== paused.actor ||
              state.source_id !== paused.sourceId ||
              state.epoch !== paused.epoch
            : paused.phase === "active"
        )
          throw conflict();
        db.exec(exitSql);
        if (mainReplicaMaterial(db)) throw conflict();
        db.prepare(
          "INSERT OR REPLACE INTO schema_meta(key,value,updated_at) VALUES('replica:exit',?,0)"
        ).run(paused.intentId);
      }).immediate();
      if (upgrade) await rm(upgrade, { recursive: true, force: true }).catch(() => undefined);
      releaseReplicaDatabase(input.database);
      try {
        await input.host.close(input.name, true);
      } finally {
        input.host.unregister(input.name);
        await input.registrations.completeExit(input.generation, paused.intentId);
      }
      return await readDesktopReplicaControl(input);
    }
    if (request.rejoinPairing !== undefined) {
      if (!saved?.enabled || saved.phase !== "active" || request.providerId !== saved.providerId)
        throw conflict();
      await input.host.rejoin(input.name, request.rejoinPairing, check);
      check();
      return readDesktopReplicaControl(input);
    }
    if (request.retireActor !== undefined || request.collection !== undefined) {
      if (
        !request.enabled ||
        !saved?.enabled ||
        saved.phase !== "active" ||
        request.providerId !== saved.providerId ||
        request.localReadOnlyPlugins !== undefined ||
        (request.collection !== undefined &&
          (!isReplicaCollectionRequest(request.collection) || request.retireActor !== undefined))
      )
        throw conflict();
      if (request.collection?.action === "cancel")
        await input.host.cancelCollection(
          input.name,
          request.collection.id,
          check,
          request.collection.target
        );
      else if (request.collection)
        await input.host.beginCollection(input.name, request.collection, check);
      else if (request.retireActor !== undefined)
        await input.host.retireDevice(input.name, request.retireActor, check);
      check();
      return readDesktopReplicaControl(input);
    }
    if (request.enabled) {
      if (!saved && request.providerId) {
        trace?.phase("backup");
        progress({ stage: "backing-up" });
        const backup = await createLibraryBackup(
          replicaDatabasePhysicalConnection(input.database),
          input.signal
        );
        check();
        if (input.signal && request.activationId) initialBackup = backup;
      }
      trace?.phase("plugin-readiness");
      if (request.localReadOnlyPlugins !== undefined) {
        if (saved) throw conflict();
        confirmPluginStorageReadOnly(
          replicaDatabasePhysicalConnection(input.database),
          request.localReadOnlyPlugins
        );
      }
      if (!request.providerId || (saved && saved.providerId !== request.providerId))
        throw new Error("REPLICA_PROVIDER_CHANGED: 请使用原同步服务继续，原登记与队列保留");
      trace?.phase("actor");
      await confirmDesktopReplicaActor(input);
      saved = await registration({ ...input, check });
      const initialized =
        saved &&
        assertMainReplicaRegistration(replicaDatabasePhysicalConnection(input.database), saved);
      if (!saved || (!initialized && saved.initialization === "create")) {
        progress({ stage: "preparing" });
        // 旧资料整理也会在独立连接上核对原库版本，期间仍允许本机编辑。
        const preparation = prepareReplicaDatabaseConnection(input.database, true);
        try {
          const requested = await requestDesktopReplicaRegistration({
            ...input,
            onMissingSession: () => {
              missingSessions++;
            },
            enrollment: { initialization: "create", providerId: request.providerId },
            check,
            onProgress: progress,
            activation: input.signal,
            initialBackup: saved ? undefined : initialBackup,
          });
          if (saved && requested.intentId !== saved.intentId) throw conflict();
          saved = requested;
        } finally {
          preparation.finish(false);
        }
      }
      trace?.registered(saved.sourceId, saved.epoch);
      trace?.phase("enable-registration");
      saved = await input.registrations.update(saved, { enabled: true });
      // 登记、恢复核验、连接接管会分别编译规则，避免连续占用同一轮主线程。
      if (input.signal) await setImmediate();
      check();
      if (!input.host.attached(input.name, input.database)) {
        trace?.phase("restore");
        await restoreDesktopReplicaRegistration(input);
        if (input.signal) await setImmediate();
        check();
        trace?.phase("open");
        const connection = await input.host.open(
          input.name,
          input.database,
          input.connection,
          input.signal ? { activation: input.signal } : undefined
        );
        if (connection !== input.database)
          throw new Error("REPLICA_CONNECTION_CONFLICT: 普通连接入口不能在启用时更换");
      }
      check();
      await input.host.retryActivation(input.name);
      check();
      trace?.phase("start-request");
      void input.host.start(input.name, { explicit: true }).then(
        () => trace?.write("runtime-started"),
        error => {
          trace?.write("runtime-failed", error);
          input.report(error);
        }
      );
    } else {
      if (!saved) throw conflict();
      await input.registrations.update(saved, { enabled: false });
      check();
      await input.host.pause(input.name);
      check();
      const physical = replicaDatabasePhysicalConnection(input.database);
      if (
        !input.host.attached(input.name, input.database) &&
        physical
          .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='replica_state'")
          .get() &&
        physical.prepare("SELECT 1 FROM replica_state WHERE id='main'").get()
      ) {
        await restoreDesktopReplicaRegistration(input);
        check();
        await input.host.open(input.name, input.database, input.connection);
        check();
      }
    }
  } finally {
    release?.();
    if (preparing) input.host.reportPreparation(input.name, undefined);
  }
  const status = await readDesktopReplicaControl(input);
  return missingSessions ? { ...status, missingSessions } : status;
}

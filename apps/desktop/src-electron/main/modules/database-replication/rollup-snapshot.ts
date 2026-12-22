import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import type { ReplicaRollupSnapshot } from "@tau/database-replication/rollup-maintenance";
import type { TablePolicy } from "@tau/db-schema/replication";

/** 升级在独立只读连接上固定快照，允许受管编辑继续追加。普通整理仍拒绝任何并发提交。 */
export async function backupDesktopRollup(
  source: Pick<ReplicaStore, "driver">,
  check: () => void,
  pin = false
) {
  check();
  const directory = await mkdtemp(join(tmpdir(), "tau-replica-rollup-"));
  const close = () => rm(directory, { recursive: true, force: true });
  try {
    check();
    const stamp = source.driver.stamp(),
      file = join(directory, "snapshot.db");
    const reader = pin
      ? new Database(source.driver.db.name, { readonly: true, fileMustExist: true, timeout: 0 })
      : undefined;
    try {
      if (reader) {
        reader.exec("BEGIN");
        reader.prepare("SELECT 1 FROM replica_state WHERE id='main'").get();
        check();
      }
      await (reader ?? source.driver.db).backup(file, {
        progress() {
          check();
          return 64;
        },
      });
    } finally {
      reader?.close();
    }
    check();
    if (!pin && source.driver.stamp() !== stamp)
      throw new Error("REPLICA_ROLLUP_SOURCE_CHANGED: 原库已变化，保留输入并延后整理");
    return { file, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function openDesktopReplicaRollupSnapshot(
  source: ReplicaStore,
  policies: Readonly<Record<string, TablePolicy>>,
  options: ReplicaStoreOptions,
  check: () => void
): Promise<ReplicaRollupSnapshot> {
  const { file, close } = await backupDesktopRollup(source, check);
  let driver: ReturnType<typeof source.driver.fork> | undefined;
  let candidate: ReplicaStore | undefined;
  try {
    driver = source.driver.fork(file);
    candidate = await ReplicaStore.open(
      driver,
      source.configuration,
      policies,
      undefined,
      source.limits,
      source.codecs,
      {
        ...options,
        initialization: "resume",
        diagnosticRole: "candidate",
        previousProfiles: source.previousProfiles,
        resolvePreviousProfiles: undefined,
      }
    );
    check();
    const store = candidate;
    let closed = false;
    return {
      store,
      close: async () => {
        if (closed) return;
        closed = true;
        try {
          store.close();
        } finally {
          await close();
        }
      },
    };
  } catch (error) {
    try {
      if (candidate) candidate.close();
      else if (driver?.db.open) driver.close();
    } finally {
      await close();
    }
    throw error;
  }
}

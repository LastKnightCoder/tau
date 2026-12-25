import Database from "better-sqlite3";
import { checkUpgradeReserve } from "./pending-upgrade";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import type { ReplicaRollupSnapshot } from "@tau/database-replication/rollup-maintenance";
import type { TablePolicy } from "@tau/db-schema/replication";

// 强退后只回收本次升级中失去进程的工作目录，原始副本与回放见证由确认事务保留。
export async function prepareUpgradeDirectory(root: string) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  for (const item of await readdir(root, { withFileTypes: true })) {
    const match = item.isDirectory() && /^planning-(\d+)-[a-zA-Z0-9]{6}$/.exec(item.name);
    if (!match) continue;
    try {
      process.kill(Number(match[1]), 0);
    } catch (error) {
      if (error instanceof Error && Reflect.get(error, "code") === "ESRCH") {
        await rm(join(root, item.name), { recursive: true, force: true });
        continue;
      }
    }
    throw new Error("REPLICA_CAPTURE_PENDING: 同一资料库正在规划升级");
  }
}

/** 升级在独立只读连接上固定快照，允许受管编辑继续追加。普通整理仍拒绝任何并发提交。 */
export async function backupDesktopRollup(
  source: Pick<ReplicaStore, "driver">,
  check: () => void,
  pin = false,
  workspace?: string
) {
  check();
  const directory = await mkdtemp(
    workspace ? join(workspace, `planning-${process.pid}-`) : join(tmpdir(), "tau-replica-rollup-")
  );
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
        progress({ totalPages, remainingPages }) {
          check();
          if (workspace && (totalPages - remainingPages) % 8192 < 64)
            checkUpgradeReserve(directory);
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

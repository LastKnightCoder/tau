import { perfBuildId } from "../../../../shared/perf-build";
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, rename, rm } from "node:fs/promises";
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  prepareLayoutWindow,
  readPrefix,
  type LayoutWindow,
} from "@tau/database-replication/capture-layout";
import { rewindUpgradeTail } from "@tau/database-replication/captured-source";
import {
  readMainReplicaProfilePath,
  recoverMainReplicaProfile,
  recoverMainReplicaProfilePath,
} from "@tau/database-replication/main/profile-material";
import { readCapturePolicies } from "./capture-layout";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { mainReplicaCaptureTables } from "@tau/database-replication/main/storage";
import { completeReplicaMetadataStorage } from "@tau/database-replication/metadata-maintenance";
import { ReplicaStore } from "@tau/database-replication/store";
import type { ReplicaProgressListener } from "@tau/database-replication/progress";
import { REPLICA_METADATA, canonicalJson } from "@tau/db-schema/replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { ReplicaDriver, upgradeImageDigest } from "./driver";
import { desktopReplicaCodecs } from "./codecs";
import { desktopMainReplicaStoreOptions } from "./main-storage";
import { createReplicaChangesetFile } from "./changeset-file";
import { convertCaptureSnapshot } from "./convert-capture";
import { installCapture, type DesktopCaptureCommit, type DesktopCaptureJob } from "./local-capture";
import {
  checkUpgrade,
  checkUpgradeReserve,
  fileDigest,
  type PendingUpgrade,
} from "./pending-upgrade";
import { ReplayFields } from "./replay-fields";

export interface SyncUpgradeJob
  extends PendingUpgrade, Pick<DesktopCaptureJob, "capture" | "policies" | "wide" | "file"> {
  kind: "sync-upgrade";
  foreground: Int32Array;
}
export interface SyncUpgradeResult {
  stream?: DesktopCaptureCommit["stream"];
  acknowledged: number;
  archiveOnly?: boolean;
  window?: LayoutWindow;
  batch?: DesktopCaptureCommit;
}

// 前缀只能在同一规则、时间环境和逐页相同的冻结输入上使用。损坏或缺失时完整重验。
function upgradeCheckpoint(
  job: SyncUpgradeJob,
  db: Database.Database,
  check: () => void,
  window?: LayoutWindow
) {
  const image = upgradeImageDigest(db, check);
  const stamp = canonicalJson([
    perfBuildId,
    image,
    job.boundary,
    job.target,
    window
      ? [window.segment, window.revision, window.through, window.configuration.profileHash]
      : null,
    Intl.DateTimeFormat().resolvedOptions().timeZone,
    new Date().toDateString(),
  ]);
  const digest = (value: string) => createHash("sha256").update(stamp).update(value).digest("hex");
  const limit = (name: string) => (name === "replay.json" ? 4 * 1024 * 1024 : 128 * 1024);
  const read = (name: string): string | undefined => {
    const path = join(job.directory, name);
    try {
      if (statSync(path).size <= limit(name)) {
        const saved = JSON.parse(readFileSync(path, "utf8"));
        if (typeof saved.value === "string" && digest(saved.value) === saved.digest)
          return saved.value;
      }
    } catch {
      /* 缓存缺失或损坏，按原件重新计算。 */
    }
  };
  const save = (name: string, value: string) => {
    check();
    const path = join(job.directory, name);
    const next = path + "." + randomUUID();
    try {
      const raw = JSON.stringify({ value, digest: digest(value) });
      if (Buffer.byteLength(raw) > limit(name)) return;
      writeFileSync(next, raw, {
        mode: 0o600,
        flag: "wx",
      });
      renameSync(next, path);
    } catch {
      /* 未能保存进度不能代替最终提交。 */
    }
  };
  const sealed = join(job.directory, "ready.changes");
  const budget = 32 * 1024 * 1024;
  return {
    facts: { prefix: read("facts.json"), save: (value: string) => save("facts.json", value) },
    capture: { prefix: read("capture.json"), save: (value: string) => save("capture.json", value) },
    replay: {
      prefix: read("replay.json"),
      save: (value: string) => save("replay.json", value),
      invalidate: () => save("replay.json", ""),
    },
    async reuse() {
      if (window || job.boundary.archive) return;
      const sha256 = read("ready.json");
      if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256)) return;
      const file = job.file + ".changes";
      try {
        const byteLength = statSync(sealed).size;
        if (!byteLength || byteLength > budget) return;
        await copyFile(sealed, file);
        if ((await fileDigest(file, check)) === sha256) return { byteLength, sha256 };
      } catch {
        check();
      }
      await rm(file, { force: true });
    },
    async seal(byteLength: number, sha256: string) {
      // 转换旧队列时生成的事件必须与该次前缀确认一同提交，不复用跨轮生成的编号。
      if (window || job.boundary.archive || !byteLength || byteLength > budget) return;
      const temp = sealed + "." + randomUUID();
      try {
        await copyFile(job.file + ".changes", temp);
        await rename(temp, sealed);
        save("ready.json", sha256);
      } catch {
        check();
      }
    },
  };
}

async function upgradeOldQueue(driver: ReplicaDriver, job: SyncUpgradeJob, check: () => void) {
  const { boundary, directory, registration } = job;
  if (!boundary.archive) return 0;
  const file = job.file + ".original";
  try {
    await copyFile(join(directory, "original.db"), file);
  } catch (error) {
    if (boundary.layout && error instanceof Error && Reflect.get(error, "code") === "ENOENT")
      throw new Error("REPLICA_UPGRADE_PENDING: 升级前原件副本缺失，保留编辑");
    throw error;
  }
  if ((await fileDigest(file, check)) !== boundary.archive)
    throw new Error("REPLICA_CAPTURE_CONFLICT: 升级前原件副本不完整");
  const original = new Database(file, { fileMustExist: true });
  let acknowledged = 0;
  try {
    const profile = await recoverMainReplicaProfile(original, boundary.from);
    if (!profile.definition || profile.hash !== boundary.from)
      throw new Error("REPLICA_PROFILE_CHANGED");
    const revision = Number(
      original
        .prepare("SELECT value FROM schema_meta WHERE key='main_schema_version'")
        .pluck()
        .get()
    );
    const policies =
      readCapturePolicies(original, profile.hash, revision) ??
      completeLegacyPolicies(
        original,
        profile,
        JSON.parse(
          original
            .prepare(
              "SELECT json_extract(configuration,'$.tables') FROM replica_capture_batches ORDER BY id LIMIT 1"
            )
            .pluck()
            .get() as string
        )
      );
    const capture = {
      ...job.capture,
      profileHash: profile.hash,
      tables: mainReplicaCaptureTables(policies),
    };
    const { previousProfiles } = await recoverMainReplicaProfilePath(
      original,
      registration,
      profile,
      SCHEMA_REVISION
    );
    await convertCaptureSnapshot(
      original,
      { file, capture, policies, previousProfiles, wide: job.wide, kind: "capture" },
      check,
      async input => {
        check();
        installCapture({ driver }, capture, input, file, check);
        acknowledged += input.receipts.length;
      }
    );
    return acknowledged;
  } finally {
    if (original.open) original.close();
  }
}

export async function capturePoliciesForWindow(
  db: Database.Database,
  window: LayoutWindow,
  policies: SyncUpgradeJob["policies"]
) {
  if (window.active) return policies;
  const hash = window.configuration.profileHash;
  const sealed = readCapturePolicies(db, hash, window.revision);
  if (sealed) return sealed;
  const historical = await recoverMainReplicaProfile(db, hash);
  return completeLegacyPolicies(db, historical, window.configuration.tables);
}

function completeLegacyPolicies(
  db: Database.Database,
  historical: Awaited<ReturnType<typeof recoverMainReplicaProfile>>,
  tables: readonly string[]
) {
  if (!Array.isArray(tables) || !historical.definition)
    throw new Error("REPLICA_PROFILE_MATERIAL_MISSING");
  const prior = { ...historical.definition.policies };
  // 旧标记只有指纹定义。新增表必须同时不在当时的捕获清单和事实中，才可判定为本机表。
  for (const table of readReplicationCatalog(db)) {
    if (Object.hasOwn(prior, table.name)) continue;
    if (tables.includes(table.name) || historical.tables.some(t => t.name === table.name))
      throw new Error("REPLICA_PROFILE_MATERIAL_MISSING");
    prior[table.name] = { scope: "local" };
  }
  return prior;
}

export async function planSyncUpgrade(
  db: Database.Database,
  job: SyncUpgradeJob,
  check: () => void,
  progress: ReplicaProgressListener,
  confirm: (result: SyncUpgradeResult) => Promise<void>
) {
  const driver = new ReplicaDriver({}, db);
  const { capture, boundary, policies } = job;
  let nextSpaceCheck = 0;
  const yieldToWriter = () => {
    if (performance.now() >= nextSpaceCheck) {
      checkUpgradeReserve(job.file);
      checkUpgradeReserve(job.directory);
      nextSpaceCheck = performance.now() + 500;
    }
    // 只在隔离工作线程等待。长批次写入时仍允许后台继续推进并响应取消。
    if (Atomics.load(job.foreground, 0)) Atomics.wait(job.foreground, 0, 1, 32);
    check();
  };
  checkUpgrade(db, boundary);
  db.pragma("cache_size=-8192");
  db.pragma("temp_store=FILE");
  await mkdir(job.directory, { recursive: true, mode: 0o700 });
  const create = () => createReplicaChangesetFile(dirname(job.file));
  const archiveOnly = !!(boundary.layout && boundary.archive && !readPrefix(db));
  let window: LayoutWindow | undefined;
  let checkpoint: ReturnType<typeof upgradeCheckpoint> | undefined;
  let target = job.target;
  let activePolicies = policies;
  const previousProfiles = async (hash: string) => {
    const path = readMainReplicaProfilePath(db, job.registration);
    const index = path.steps.findIndex(step => step.profile === hash);
    const origin = path.steps.findIndex(step => step.profile === boundary.from);
    if (origin < 0 || index < origin) throw new Error("REPLICA_PROFILE_CHANGED");
    return Promise.all(
      path.steps.slice(0, index).map(step => recoverMainReplicaProfile(db, step.profile))
    );
  };
  if (boundary.layout && !archiveOnly) {
    window = prepareLayoutWindow(driver, boundary.layout, capture, create, yieldToWriter);
    target = window.configuration.profileHash;
    activePolicies = await capturePoliciesForWindow(db, window, policies);
    if (window.pending) {
      const current = window;
      checkpoint = upgradeCheckpoint(job, db, yieldToWriter, window);
      await convertCaptureSnapshot(
        db,
        {
          kind: "capture",
          file: job.file,
          wide: job.wide,
          capture: current.configuration,
          policies: activePolicies,
          previousProfiles: await previousProfiles(target),
        },
        yieldToWriter,
        async batch => {
          progress({ stage: "registering", upgrade: "install" });
          await confirm({ window: current, batch, acknowledged: batch.receipts.length });
        },
        target === boundary.from ? undefined : installProfile,
        checkpoint.capture
      );
      return;
    }
  } else if (!archiveOnly)
    rewindUpgradeTail(driver, capture, BigInt(boundary.through), create, yieldToWriter);
  return installProfile();

  async function installProfile() {
    const facts = Object.keys(activePolicies).filter(
      name => (activePolicies[name].scope ?? "fact") === "fact"
    );
    const metadata = REPLICA_METADATA.filter(
      table => !table.startsWith("replica_capture_") && table !== "replica_install_context"
    );
    const fields = new ReplayFields(job.file + ".fields");
    driver.startDelta([...new Set([...metadata, ...facts])]);
    try {
      const acknowledged = window ? 0 : await upgradeOldQueue(driver, job, check);
      if (archiveOnly) {
        const output = createReplicaChangesetFile(dirname(job.file), job.file + ".changes");
        try {
          driver.writeDelta(part => {
            yieldToWriter();
            output.write(part);
          });
          const { byteLength, sha256 } = output.seal();
          if (!acknowledged) throw new Error("REPLICA_UPGRADE_STALE");
          await confirm({
            archiveOnly,
            acknowledged,
            stream: byteLength ? { byteLength, sha256 } : undefined,
          });
        } finally {
          output.close();
        }
        return;
      }
      if (
        !window?.pending &&
        db
          .prepare(
            "SELECT 1 FROM replica_capture_batches UNION ALL SELECT 1 FROM replica_capture_parts LIMIT 1"
          )
          .get()
      )
        throw new Error("REPLICA_CAPTURE_CONFLICT: 升级前原件不完整");
      check();
      checkpoint ??= upgradeCheckpoint(job, db, yieldToWriter, window);
      const staged = await checkpoint?.reuse();
      if (staged) {
        check();
        progress({ stage: "registering", upgrade: "install" });
        await confirm({ acknowledged, stream: staged });
        return;
      }
      const store = await ReplicaStore.open(
        driver,
        { source: capture.sourceId, actor: capture.actor, epoch: capture.epoch },
        activePolicies,
        undefined,
        undefined,
        desktopReplicaCodecs,
        {
          ...desktopMainReplicaStoreOptions(activePolicies),
          initialization: "resume",
          upgradeOnly: "metadata",
          eventWindow: false,
          diagnosticRole: "candidate",
          yieldUpgrade: async () => yieldToWriter(),
          upgradeCheckpoint: checkpoint.facts,
          replayCheckpoint: checkpoint.replay,
          stageReplayFields: input => fields.stage(input),
          stageInstall: driver => fields.install(driver, job.file),
          onUpgradeProgress: p => {
            yieldToWriter();
            progress({ ...p, upgrade: "preflight" });
          },
          resolvePreviousProfiles: async (_, profile) => {
            if (profile.hash !== target) throw new Error("REPLICA_PROFILE_CHANGED");
            if (window) return previousProfiles(profile.hash);
            return (
              await recoverMainReplicaProfilePath(db, job.registration, profile, SCHEMA_REVISION)
            ).previousProfiles;
          },
        }
      );
      try {
        check();
        db.transaction(() => completeReplicaMetadataStorage(db)).immediate();
        fields.check();
        if (db.prepare("PRAGMA foreign_key_check").get())
          throw new Error("REPLICA_UPGRADE_STALE: 外键核验失败");
        const output = createReplicaChangesetFile(dirname(job.file), job.file + ".changes");
        try {
          driver.writeDelta(part => {
            check();
            output.write(part);
          });
          const { byteLength, sha256 } = output.seal();
          check();
          await checkpoint?.seal(byteLength, sha256);
          check();
          await confirm({
            window,
            acknowledged,
            stream: byteLength ? { byteLength, sha256 } : undefined,
          });
        } finally {
          output.close();
        }
      } finally {
        store.close({ keepDatabase: true });
      }
    } finally {
      driver.stopDelta();
      fields.close();
    }
  }
}

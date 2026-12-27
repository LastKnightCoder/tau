import { planSyncUpgrade } from "../modules/database-replication/sync-upgrade";
import { ReplayFields } from "../modules/database-replication/replay-fields";
import { convertCaptureSnapshot } from "../modules/database-replication/convert-capture";
import {
  installFactRepair,
  previewDesktopRepair,
} from "../modules/database-replication/fact-repair";
import { joinDesktopReplica } from "../modules/database-replication/join-activation";
import { prepareHistoricalBoards } from "../modules/whiteboard-documents/resource-references";
import { memorySample } from "../services/replica-memory";
import { runReplicaUpgrade } from "../modules/database-replication/upgrade";
import { ensureMainSchema, assertCurrentMainSchema } from "../modules/main-schema";
import { sqliteVecExtensionPath } from "../utils/sqlite-vec-path";
import { activationFailure } from "../modules/database-replication/activation-failure";
import { statSync } from "node:fs";
import {
  installDesktopPlan,
  requiresIsolatedInstall,
} from "../modules/database-replication/isolated-install";
import { installDesktopBaseline } from "../modules/database-replication/isolated-baseline";
import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { mainReplicaBootstrapPreparation } from "@tau/database-replication/main/preparation";
import {
  mainReplicaSource,
  mainReplicaMaterial,
} from "@tau/database-replication/main/registration";
import {
  ReplicaDiagnostics,
  readReplicaDiagnosticState,
} from "@tau/database-replication/diagnostics";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import { throttleReplicaProgress } from "@tau/database-replication/progress";
import { desktopReplicaCodecs } from "../modules/database-replication/codecs";
import {
  desktopAuditCheckpoint,
  matchesImageFile,
} from "../modules/database-replication/verified-image";
import {
  readReplicaImageDigest,
  ReplicaDriver,
  upgradeImageDigest,
} from "../modules/database-replication/driver";
import { desktopMainReplicaStoreOptions } from "../modules/database-replication/main-storage";
import type {
  ActivationJob,
  ActivationMessage,
} from "../modules/database-replication/activation-worker";

const { job, cancel } = workerData as { job: ActivationJob; cancel: Int32Array };
const send = (message: ActivationMessage) => parentPort?.postMessage(message);
const check = () => {
  if (Atomics.load(cancel, 0))
    throw new Error(
      job.kind === "plan" ? "REPLICA_PLAN_CANCELLED" : "REPLICA_ACTIVATION_CANCELLED"
    );
};
async function confirm(
  message: Extract<
    ActivationMessage,
    | { upgraded: unknown }
    | { capture: unknown }
    | { confirm: unknown }
    | { board: unknown }
    | { installBaseline: unknown }
    | { installation: unknown }
    | { beforeRepair: true }
    | { references: true }
  >
) {
  const port = parentPort;
  if (!port) throw new Error("REPLICA_ACTIVATION_WORKER_CLOSED");
  await new Promise<void>(resolve => {
    port.once("message", () => resolve());
    send(message);
  });
  check();
}
async function run() {
  check();
  const db = new Database(job.file, {
    fileMustExist: true,
    readonly:
      job.kind === "diagnostics" ||
      job.kind === "whiteboards" ||
      job.kind === "verify" ||
      job.kind === "image" ||
      job.kind === "audit" ||
      job.kind === "admissions" ||
      job.kind === "references",
  });
  const fields =
    job.kind === "plan" && job.localFirst ? new ReplayFields(job.file + ".fields") : undefined;
  try {
    if (job.kind === "sync-upgrade") {
      await planSyncUpgrade(
        db,
        job,
        check,
        throttleReplicaProgress(progress => send({ progress })),
        upgraded => confirm({ upgraded })
      );
      return;
    }
    if (job.kind === "capture") {
      await convertCaptureSnapshot(db, job, check, capture => confirm({ capture }));
      return;
    }
    if (job.kind === "repair-preview") {
      db.loadExtension(sqliteVecExtensionPath());
      send({ repair: await previewDesktopRepair(db, job.registration, check) });
      return;
    }
    if (job.kind === "repair-install") {
      await installFactRepair(db, job, check, () => confirm({ beforeRepair: true }));
      return;
    }
    if (job.kind === "join") {
      await joinDesktopReplica(db, job, check, send);
      return;
    }
    if (job.kind === "diagnostics") {
      const state = db.transaction(() => ({
        sampledAt: Date.now(),
        ...readReplicaDiagnosticState(db),
      }))();
      send({ state });
      return;
    }
    if (job.kind === "whiteboards") {
      await prepareHistoricalBoards(db, check, board => confirm({ board }));
      return;
    }
    if (job.kind === "image") {
      if (!matchesImageFile(db, job)) throw new Error("REPLICA_PLAN_STALE");
      const digest = readReplicaImageDigest(db, job.image, check);
      if (job.read && db.prepare("PRAGMA foreign_key_check").get())
        throw new Error("冷开复制快照未通过外键核验");
      if (!matchesImageFile(db, job)) throw new Error("REPLICA_PLAN_STALE");
      send({ digest });
      return;
    }
    if (job.kind === "upgrade") {
      db.loadExtension(sqliteVecExtensionPath());
      await runReplicaUpgrade(db, job, {
        check,
        confirm: step => confirm({ confirm: step }),
        migrate: ensureMainSchema,
        assertSchema: () => assertCurrentMainSchema(db),
        progress: progress => send({ progress }),
        diagnostic: diagnostic => send({ diagnostic }),
      });
      return;
    }
    if (job.kind === "verify") {
      if (db.pragma("quick_check", { simple: true }) !== "ok")
        throw new Error("REPLICA_BACKUP_FAILED");
      return;
    }
    if (job.kind === "prepare") {
      if (
        mainReplicaSource(db) !== job.source ||
        mainReplicaMaterial(db) ||
        db.pragma("schema_version", { simple: true }) !== job.schemaVersion
      )
        throw new Error("REPLICA_PROFILE_CHANGED");
      const driver = new ReplicaDriver({}, db);
      const version = db.pragma("data_version", { simple: true });
      try {
        const current = () => {
          check();
          if (db.pragma("data_version", { simple: true }) !== version)
            throw new Error("REPLICA_PLAN_STALE: 整理期间资料库已变化，本机修改已保留，请重新启用");
          if (Number(db.pragma("schema_version", { simple: true })) !== job.schemaVersion)
            throw new Error("REPLICA_PROFILE_CHANGED");
        };
        await mainReplicaBootstrapPreparation(job.source, job.policies)?.run(
          db,
          current,
          driver,
          desktopReplicaCodecs
        );
      } finally {
        driver.stop();
      }
      return;
    }
    if (mainReplicaSource(db) !== job.configuration.source)
      throw new Error("REPLICA_PROFILE_CHANGED");
    const report = throttleReplicaProgress(progress => send({ progress }));
    const store = await ReplicaStore.open(
      new ReplicaDriver({}, db),
      job.configuration,
      job.policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      {
        ...desktopMainReplicaStoreOptions(job.policies),
        initialization: job.kind === "baseline" ? "create" : "resume",
        diagnostics: new ReplicaDiagnostics(job.configuration, diagnostic => send({ diagnostic })),
        diagnosticRole: "candidate",
        localReplayBaseline:
          job.kind === "plan" && job.localReplay ? () => job.localReplay : undefined,
        stageReplayFields: fields && (input => fields.stage(input)),
        stageReplayEvent: fields && (event => fields.stageEvent(event)),
        stageInstall:
          fields && job.kind === "plan" && job.target && !job.maintenance
            ? driver => fields.install(driver, job.file)
            : undefined,
        resolvePreviousProfiles: async (_, profile) => {
          check();
          if (profile.hash !== job.profileHash) throw new Error("REPLICA_PROFILE_CHANGED");
          return job.previousProfiles;
        },
        onBootstrapProgress: progress => {
          check();
          report(progress);
        },
      }
    );
    try {
      if (job.kind === "references" || job.kind === "admissions") {
        const current = () => {
          check();
          const info = statSync(job.file, { bigint: true });
          if (info.dev !== job.device || info.ino !== job.inode)
            throw new Error("REPLICA_PLAN_STALE");
        };
        current();
        if (job.kind === "admissions") {
          const ranges = store.collectAdmissionRanges(job.owners, check);
          current();
          send({ ranges });
          return;
        }
        const writer = new Database(job.file, { fileMustExist: true });
        try {
          await store.installReferenceIndex(writer, job.targetIndex, current, () =>
            confirm({ references: true })
          );
        } finally {
          writer.close();
        }
        return;
      }
      if (job.kind === "audit") {
        await store.prepareLocalCapture();
        check();
        return;
      }
      let baselineMirror: NonNullable<ReplicaStoreOptions["preparedBaseline"]>["mirror"];
      const checkpoint =
        job.kind === "plan" && !job.verified && job.verificationDirectory
          ? desktopAuditCheckpoint(
              job.verificationDirectory,
              job.configuration.source,
              JSON.stringify([job.configuration, job.profileHash, store.protocolEpoch]),
              upgradeImageDigest(db, check)
            )
          : undefined;
      const result = await store.planSnapshot(
        job.kind === "plan" && job.verified,
        check,
        async mirror => {
          send({ memory: memorySample("activation", "mirror-ready") });
          if (job.mirrorFile) await mirror.db.backup(job.mirrorFile);
          if ("target" in job && job.target) baselineMirror = mirror;
        },
        progress => {
          check();
          report(progress);
        },
        job.kind === "plan" ? job.maintenance : undefined,
        job.kind === "plan" ? job.appendRevision : undefined,
        job.kind === "plan" ? job.windowRevision : undefined,
        checkpoint
      );
      check();
      fields?.check();
      if (job.kind === "baseline" && job.target) {
        const target = job.target;
        const current = () => {
          check();
          const file = statSync(target.file, { bigint: true });
          if (file.dev !== target.device || file.ino !== target.inode)
            throw new Error("REPLICA_PLAN_STALE");
        };
        current();
        const active = new Database(target.file, { fileMustExist: true });
        try {
          const driver = new ReplicaDriver({}, active);
          const stamp = driver.stamp();
          // 两条连接的观察在安装授权时重叠，任一侧有提交都不得覆盖旧候选。
          const version = active.pragma("data_version", { simple: true });
          await confirm({ installBaseline: "before" });
          current();
          if (
            driver.stamp() !== stamp ||
            mainReplicaMaterial(active) ||
            mainReplicaSource(active) !== job.configuration.source
          )
            throw new Error("REPLICA_PLAN_STALE");
          const installed = await ReplicaStore.open(
            driver,
            job.configuration,
            job.policies,
            undefined,
            undefined,
            desktopReplicaCodecs,
            {
              ...desktopMainReplicaStoreOptions(job.policies),
              previousProfiles: job.previousProfiles,
              initialization: "create",
              diagnosticRole: "candidate",
              preparedBaseline: {
                result,
                mirror: baselineMirror,
                zone: new Date().getTimezoneOffset(),
                install: commit => installDesktopBaseline(driver, job.file, stamp, current, commit),
              },
            }
          );
          installed.close({ keepDatabase: true });
          await confirm({ installBaseline: "committed" });
          current();
          if (active.pragma("data_version", { simple: true }) !== version)
            throw new Error("REPLICA_PLAN_STALE");
        } finally {
          active.close();
        }
      } else if (job.kind === "plan" && job.target && requiresIsolatedInstall(result)) {
        await installDesktopPlan(
          job,
          job.target,
          result,
          baselineMirror,
          check,
          installation => confirm({ installation }),
          installationNotice => send({ installationNotice }),
          store.diagnostics
        );
      } else send({ result });
    } catch (error) {
      if (job.kind === "plan") {
        // 只传工作线程的行列号，错误正文和文件路径可能包含本机资料。
        const site = activationFailure(error)[0]?.sites?.[0]?.split(":");
        store.diagnostics.emit(
          "plan",
          "unconfirmed",
          {
            step: "plan-worker",
            role: "candidate",
            workerLine: Number(site?.[0]),
            workerColumn: Number(site?.[1]),
          },
          error
        );
      }
      throw error;
    } finally {
      store.close({ keepDatabase: true });
    }
  } finally {
    fields?.close();
    send({ memory: memorySample("activation", job.kind) });
    if (db.open) db.close();
  }
}
void run().then(
  () => send({ done: true }),
  error =>
    send({
      error: error instanceof Error ? error.message : String(error),
      causes: activationFailure(error),
    })
);

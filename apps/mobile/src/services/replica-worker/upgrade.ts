import {
  planNullableUpgrade,
  supportsNullableUpgrade,
} from "@tau/database-replication/main/nullable-upgrade";
import { previewMobileRepairSnapshot } from "./repair";
import type { ReplicaProgressListener } from "@tau/database-replication/progress";
import { drainCapturedChanges } from "@tau/database-replication/capture-registration";
import { openPlanningStorage } from "./storage";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import type { ReplicaChangesetSpool } from "@tau/database-replication/changeset";
import { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import {
  recoverMainReplicaProfile,
  recoverMainReplicaProfilePath,
  rememberMainReplicaProfileStep,
} from "@tau/database-replication/main/profile-material";
import {
  mainReplicaCaptureTables,
  mainReplicaStoreOptions,
} from "@tau/database-replication/main/storage";
import {
  completeReplicaMetadataStorage,
  replicaMetadataPayloadCounts,
} from "@tau/database-replication/metadata-maintenance";
import { retainNativeUpgradeUnknownRows } from "@tau/database-replication/row-witness";
import { ReplicaStore } from "@tau/database-replication/store";
import { bytesHash } from "@tau/database-replication/transport";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import {
  compileReplicationProfile,
  REPLICA_METADATA,
  replicaMetadataPolicies,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import REPLICA_VERSION from "@tau/db-schema/schema/replication-version.json";
import { createMobileCapturePlanner, type ReplicaInvoke } from "../replica-capture";
import { transferMobileReplicaChanges } from "../replica-changeset-transfer";
import { mobileReplicaCodecs } from "../replica-codecs";
import { mobileContentReplicaProjection } from "../replica-content-projection";
import {
  observeMobileReplicaFileSnapshot,
  openMobileReplicaFileSnapshot,
} from "../replica-file-snapshot";
import type { WorkerReplicaCalls } from "./protocol";

export function originalCaptureOptions(
  previous: ReplicationProfile,
  previousProfiles: readonly ReplicationProfile[]
) {
  if (!previous.definition) throw new Error("REPLICA_PROFILE_MATERIAL_MISSING: 原复制定义缺失");
  const policies = previous.definition.policies;
  // 旧队列仍需保护待发正文，元数据整理和投影留给后续升级与开库。
  const {
    localScope,
    publicationPolicy,
    protocolEpoch,
    compatibleReadEpochs,
    replayByRow,
    verificationScopeKind,
    verificationScope,
  } = mainReplicaStoreOptions(policies, {
    content: mobileContentReplicaProjection,
  });
  return {
    policies,
    codecs: mobileReplicaCodecs,
    storeOptions: {
      initialization: "resume" as const,
      previousProfiles,
      protocolEpoch,
      localScope,
      publicationPolicy,
      ...(supportsNullableUpgrade(previous.hash)
        ? { compatibleReadEpochs, replayByRow, verificationScopeKind, verificationScope }
        : {}),
    },
  };
}

/** 旧队列仍按旧布局确认；新布局只在原生与复制元数据一起提交。 */
export async function upgradeMobileReplica(
  input: WorkerReplicaCalls["upgrade"]["input"],
  transport: ReplicaInvoke,
  report?: (event: import("@tau/database-replication/diagnostics").ReplicaDiagnosticEvent) => void,
  progress?: ReplicaProgressListener
) {
  const { scope, anchor } = input;
  const diagnostics = new ReplicaDiagnostics(
    {
      source: anchor.sourceId,
      epoch: anchor.epoch,
      actor: anchor.actor,
    },
    report
  );
  const step = async <T>(reason: string, work: () => T | Promise<T>): Promise<T> => {
    const started = performance.now();
    diagnostics.emit("lifecycle", "upgrade", { reason, state: "requested", role: "candidate" });
    try {
      const result = await work();
      diagnostics.emit("lifecycle", "upgrade", {
        reason,
        state: "complete",
        durationMs: performance.now() - started,
        role: "candidate",
      });
      return result;
    } catch (error) {
      diagnostics.emit(
        "lifecycle",
        "upgrade",
        { reason, outcome: "error", durationMs: performance.now() - started, role: "candidate" },
        error
      );
      throw error;
    }
  };
  const storage = await openPlanningStorage(scope, transport, diagnostics);
  const runtime = storage.runtime;
  const spools = await storage.spools();
  let spool: ReplicaChangesetSpool | undefined;
  try {
    const initial = await step("read-original-profile", () =>
      openMobileReplicaFileSnapshot(
        scope,
        "capture",
        runtime,
        () => undefined,
        transport,
        storage.overlay
      )
    );
    const original = initial.driver;
    let previous, history;
    try {
      const hash = original.db
        .prepare("SELECT profile_hash FROM replica_state WHERE id='main'")
        .pluck()
        .get();
      if (typeof hash !== "string")
        throw new Error("REPLICA_PROFILE_MATERIAL_MISSING: 原复制规则身份缺失");
      previous = await recoverMainReplicaProfile(original.db, hash);
      history = await recoverMainReplicaProfilePath(original.db, anchor, previous, SCHEMA_REVISION);
      if (
        scope.configuration.sourceId !== anchor.sourceId ||
        scope.configuration.generation !== anchor.generation ||
        scope.configuration.epoch !== anchor.epoch ||
        scope.configuration.actor !== anchor.actor ||
        scope.configuration.profileHash !== previous.hash
      )
        throw new Error("REPLICA_IDENTITY_CHANGED: 旧队列与原登记不符，原材料保留");
    } finally {
      original.close();
    }
    const capture = await createMobileCapturePlanner(
      scope,
      originalCaptureOptions(previous, history.previousProfiles),
      () => undefined,
      transport,
      storage
    );
    try {
      await step("confirm-original-capture", async () => {
        if ((await drainCapturedChanges(capture.planner, () => undefined)) === "isolated")
          throw new Error("REPLICA_CAPTURE_PENDING: 请先补齐原捕获中的资源");
      });
    } finally {
      await capture.planner.close();
    }
    if (supportsNullableUpgrade(previous.hash)) {
      // 确认旧队列后重新固定水位。试算只写私有覆盖页，不进入文件快照和跨进程封存。
      const candidate = await openMobileReplicaFileSnapshot(
        scope,
        "capture",
        runtime,
        () => undefined,
        transport,
        storage.overlay
      );
      try {
        const plan = await planNullableUpgrade(
          candidate.driver,
          previous,
          anchor,
          scope.configuration.tables,
          history.previousProfiles
        );
        if (plan) {
          const reply = await transport<{ applied: boolean }>("replica_upgrade", {
            payload: { command: "addColumn", scope, plan: { ...plan, expected: candidate.stamp } },
          });
          if (reply?.applied === true) return;
          if (reply?.applied !== false) throw new Error("REPLICA_REPLY_INVALID: 加列回执无效");
        }
      } finally {
        candidate.driver.close();
      }
    }
    const prepared = await step("prepare-upgrade-file", () =>
      observeMobileReplicaFileSnapshot(
        scope,
        "upgrade",
        runtime,
        () => undefined,
        transport,
        (completed, total) => progress?.({ stage: "backing-up", completed, total })
      )
    );
    if (prepared.status !== "snapshot")
      throw new Error("REPLICA_REPLY_INVALID: 升级文件预检未打开");
    const driver = prepared.driver;
    let store: ReplicaStore | undefined;
    const summarizeRows = () => {
      const { payloads: count, witnesses: applied } = replicaMetadataPayloadCounts(driver.db);
      diagnostics.emit("lifecycle", "upgrade", {
        reason: "row-storage-summary",
        count,
        applied,
        pending: count - applied,
        role: "candidate",
      });
    };
    try {
      const catalog = readReplicationCatalog(driver.db);
      const policies = input.policies ?? requireMainReplicationPolicies(catalog);
      let witness = "";
      const profile = await compileReplicationProfile(
        catalog,
        { ...policies, ...replicaMetadataPolicies },
        async bytes => {
          witness = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          return bytesHash(bytes);
        }
      );
      const previousProfiles =
        profile.hash === previous.hash
          ? history.previousProfiles
          : [...history.previousProfiles, previous];
      const materializingUnknown = driver.db
        .prepare("SELECT 1 FROM replica_unknown_state LIMIT 1")
        .get();
      // 捕获完整变化，确保意外业务写入仍由原生拒绝。
      driver.startDelta([
        ...profile.tables.map(table => table.name),
        ...REPLICA_METADATA,
        "schema_meta",
      ]);
      rememberMainReplicaProfileStep(driver.db, anchor, profile, SCHEMA_REVISION);
      const expandUnknownForInstall = retainNativeUpgradeUnknownRows(driver.db);
      const options = mainReplicaStoreOptions(policies, {
        content: mobileContentReplicaProjection,
      });
      // 纯元数据升级不能夹带本机投影修复，留给正常开库刷新。
      store = await step("logical-storage-and-profile", () =>
        ReplicaStore.open(
          driver,
          { source: anchor.sourceId, epoch: anchor.epoch, actor: anchor.actor },
          policies,
          undefined,
          undefined,
          mobileReplicaCodecs,
          {
            initialization: "resume",
            upgradeOnly: true,
            onUpgradeProgress: progress,
            previousProfiles,
            protocolEpoch: REPLICA_VERSION.protocolEpoch,
            ...options,
            projector: materializingUnknown ? options.projector : undefined,
          }
        )
      );
      summarizeRows();
      await step("complete-storage", () =>
        driver.db.transaction(() => completeReplicaMetadataStorage(driver.db)).immediate()
      );
      summarizeRows();
      expandUnknownForInstall();
      const output = await spools.create();
      spool = output;
      await step("export-upgrade-changes", () => {
        let completed = 0;
        driver.writeDelta(bytes => {
          output.write(bytes);
          completed += bytes.length;
          progress?.({ stage: "building", completed });
        });
      });
      const changes = output.seal();
      const next = {
        ...scope.configuration,
        profileHash: profile.hash,
        tables: [
          ...new Set([...scope.configuration.tables, ...mainReplicaCaptureTables(policies)]),
        ].sort(),
      };
      const token = await step("commit-upgrade-changes", () =>
        transferMobileReplicaChanges(
          scope,
          {
            expected: prepared.stamp,
            changes,
            target: {
              kind: "upgrade",
              plan: {
                next,
                profile,
                witness,
                protocolEpoch: REPLICA_VERSION.protocolEpoch,
              },
            },
          },
          transport,
          (completed, total) => progress?.({ stage: "installing", completed, total })
        )
      );
      if (typeof token !== "string" || !token)
        throw new Error("REPLICA_REPLY_INVALID: 升级回执无效，原材料保留");
    } finally {
      if (driver.db.open) driver.stopDelta();
      if (store) store.close();
      else if (driver.db.open) driver.close();
    }
  } finally {
    spool?.close();
    await spools.close();
    await runtime.closePlanningFiles();
  }
}

/** 从未迁移的捕获快照试算，不在正在升级的候选上修复用户数据。 */
export async function previewMobileFactRepair(
  { scope, anchor }: WorkerReplicaCalls["previewRepair"]["input"],
  transport: ReplicaInvoke
): Promise<WorkerReplicaCalls["previewRepair"]["output"]> {
  const configuration = { source: anchor.sourceId, epoch: anchor.epoch, actor: anchor.actor };
  const storage = await openPlanningStorage(
    scope,
    transport,
    new ReplicaDiagnostics(configuration)
  );
  try {
    const { driver, stamp } = await openMobileReplicaFileSnapshot(
      scope,
      "capture",
      storage.runtime,
      () => undefined,
      transport,
      storage.overlay
    );
    const preview = await previewMobileRepairSnapshot(driver, scope, anchor);
    return { expected: stamp, ...preview };
  } finally {
    await storage.runtime.closePlanningFiles();
  }
}

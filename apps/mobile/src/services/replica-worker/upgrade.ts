import { replayOnDisk } from "./disk-replay";
import { prepareLayoutWindow, type LayoutWindow } from "@tau/database-replication/capture-layout";
import { rewindUpgradeTail } from "@tau/database-replication/captured-source";
import { auditCheckpoint, ReplayFields, tailSpool } from "./upgrade-storage";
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
  readCapturePolicies,
  completeLegacyPolicies,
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
import { ReplicaStore, type ReplicaUpgradeFacts } from "@tau/database-replication/store";
import { bytesHash } from "@tau/database-replication/transport";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import {
  classifyReplicaSchemaChange,
  compileReplicationProfile,
  REPLICA_METADATA,
  replicaMetadataPolicies,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import REPLICA_VERSION from "@tau/db-schema/schema/replication-version.json";
import {
  createMobileCapturePlanner,
  yieldReplicaWorker,
  type ReplicaInvoke,
} from "../replica-capture";
import { transferMobileReplicaChanges } from "../replica-changeset-transfer";
import { mobileReplicaCodecs } from "../replica-codecs";
import { mobileContentReplicaProjection } from "../replica-content-projection";
import {
  observeMobileReplicaFileSnapshot,
  openMobileReplicaFileSnapshot,
} from "../replica-file-snapshot";
import type { WorkerReplicaCalls } from "./protocol";

function readSealedRules(
  db: import("@tau/database-replication/driver").ReplicaDriver["db"],
  hash: string,
  revision: number
) {
  const value = db
    .prepare(
      "SELECT CASE WHEN length(CAST(value AS BLOB))<=4194304 THEN value END FROM schema_meta WHERE key=?"
    )
    .pluck()
    .get("replica:capture-layout:rules:" + hash);
  if (typeof value !== "string" || bytesHash(new TextEncoder().encode(value)) !== hash)
    throw new Error("REPLICA_PROFILE_MATERIAL_MISSING");
  const rules = JSON.parse(value) as {
    revision: number;
    profile: string;
    policies: NonNullable<ReplicationProfile["definition"]>["policies"];
  };
  if (rules.revision !== revision || !rules.policies || !/^[0-9a-f]{64}$/.test(rules.profile))
    throw new Error("REPLICA_PROFILE_CHANGED");
  return rules;
}

export function originalCaptureOptions(
  previous: ReplicationProfile,
  previousProfiles: readonly ReplicationProfile[],
  policies = previous.definition?.policies
) {
  if (!policies) throw new Error("REPLICA_PROFILE_MATERIAL_MISSING: 原复制定义缺失");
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

/** 旧队列仍按旧布局确认；迁移后的编辑只在私有副本逆放。 */
export async function upgradeMobileReplica(
  input: WorkerReplicaCalls["upgrade"]["input"],
  transport: ReplicaInvoke,
  report?: (event: import("@tau/database-replication/diagnostics").ReplicaDiagnosticEvent) => void,
  progress?: ReplicaProgressListener,
  waitForForeground: () => Promise<void> = async () => undefined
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
  const diskReplay =
    input.boundary &&
    input.catalog &&
    !input.policies &&
    anchor.profileHash === scope.configuration.profileHash &&
    anchor.schemaRevision + 1 === SCHEMA_REVISION;
  if (
    diskReplay &&
    (input.resumeHistory || (!input.boundary?.layout && !input.boundary?.through)) &&
    (await replayOnDisk(input, transport, diagnostics, waitForForeground, progress))
  )
    return;
  const storage = await openPlanningStorage(scope, transport, diagnostics);
  const runtime = storage.runtime;
  const openPages = () =>
    openMobileReplicaFileSnapshot(
      scope,
      "capture",
      runtime,
      () => undefined,
      transport,
      storage.overlay
    );
  // 只重试未提交的短读。进入后台期间即使原生已经返回，页租约也可能在到达 Worker 之前过期。
  const readPages = async <T>(
    read: (snapshot: Awaited<ReturnType<typeof openPages>>) => Promise<T>
  ) => {
    for (let attempt = 0; ; attempt++) {
      await waitForForeground();
      try {
        const snapshot = await openPages();
        try {
          return await read(snapshot);
        } catch (error) {
          throw snapshot.driver.pages?.failure?.() ?? error;
        } finally {
          snapshot.driver.close();
        }
      } catch (error) {
        if (
          attempt ||
          !(error instanceof Error) ||
          !["REPLICA_PAGES_STALE", "REPLICA_PAGES_IO"].includes(error.message)
        )
          throw error;
        diagnostics.emit("capture", "stale", { role: "candidate" }, error);
      }
    }
  };
  const spools = await storage.spools();
  let batchFile: Awaited<ReturnType<typeof storage.overlay>> | undefined;
  let captureFile: Awaited<ReturnType<typeof storage.overlay>> | undefined;
  try {
    const { previous, history, finalizing } = await step("read-original-profile", () =>
      readPages(async ({ driver: original }) => {
        const hash = original.db
          .prepare("SELECT profile_hash FROM replica_state WHERE id='main'")
          .pluck()
          .get();
        if (typeof hash !== "string")
          throw new Error("REPLICA_PROFILE_MATERIAL_MISSING: 原复制规则身份缺失");
        const previous = await recoverMainReplicaProfile(original.db, hash);
        const history = await recoverMainReplicaProfilePath(
          original.db,
          anchor,
          previous,
          SCHEMA_REVISION
        );
        if (
          scope.configuration.sourceId !== anchor.sourceId ||
          scope.configuration.generation !== anchor.generation ||
          scope.configuration.epoch !== anchor.epoch ||
          scope.configuration.actor !== anchor.actor ||
          (!input.boundary?.layout && scope.configuration.profileHash !== previous.hash)
        )
          throw new Error("REPLICA_IDENTITY_CHANGED: 旧队列与原登记不符，原材料保留");
        // 已核准当前写入代且队列已空时，收尾只需核对目录和确认位置。
        const finalizing =
          input.boundary?.layout &&
          original.db
            .prepare(
              "SELECT 1 FROM schema_meta WHERE key='replica:mobile-pending-upgrade' AND json_extract(value,'$.replay.segment')=? AND NOT EXISTS(SELECT 1 FROM replica_capture_batches)"
            )
            .get(input.boundary.layout);
        return { previous, history, finalizing };
      })
    );
    const options = originalCaptureOptions(previous, history.previousProfiles);
    batchFile = await storage.overlay("capture");
    const batches = batchFile;
    captureFile = await storage.overlay("capture");
    const captureFields = new ReplayFields(captureFile, true);
    let useFile = !!input.boundary;
    const capture = await createMobileCapturePlanner(
      scope,
      {
        ...options,
        resolveSnapshot(db, configuration) {
          const revision = Number(
            db
              .prepare("SELECT value FROM schema_meta WHERE key='main_schema_version'")
              .pluck()
              .get()
          );
          const policies =
            readCapturePolicies(db, previous.hash, revision) ??
            completeLegacyPolicies(db, previous, configuration.tables);
          return originalCaptureOptions(previous, history.previousProfiles, policies);
        },
        createCaptureSpool: () => tailSpool(batches),
        stageCaptureRow: row => captureFields.stageRow(row),
        storeOptions: { ...options.storeOptions, diagnostics, onBootstrapProgress: progress },
        onRewind: (checked, checkedTotal) =>
          progress?.({ stage: "preparing-local", checked, checkedTotal }),
      },
      () => captureFields.check(),
      transport,
      storage,
      {
        original: input.boundary?.original,
        waitForForeground,
        async openSnapshot(backlog) {
          useFile ||= backlog;
          if (!useFile) return openPages();
          const frozen = await observeMobileReplicaFileSnapshot(
            scope,
            "upgradeCapture",
            runtime,
            () => undefined,
            transport,
            (completed, total) => progress?.({ stage: "backing-up", completed, total }),
            waitForForeground
          );
          if (frozen.status !== "snapshot") throw new Error("REPLICA_SNAPSHOT_INVALID");
          return frozen;
        },
      }
    );
    try {
      await step("confirm-original-capture", async () => {
        // 分页失效后只切换一次读取方式，重读原生队首，不重发结果未知的提交。
        const convert = async () => {
          await waitForForeground();
          try {
            const result = await capture.planner.convert();
            if (result.status === "stale") useFile = true;
            return result;
          } catch (error) {
            if (useFile || !(error instanceof Error) || error.message !== "REPLICA_PAGES_IO")
              throw error;
            useFile = true;
            return { status: "stale" as const, converted: 0 as const };
          }
        };
        if ((await drainCapturedChanges({ convert }, () => undefined)) === "isolated")
          throw new Error("REPLICA_CAPTURE_PENDING: 请先补齐原捕获中的资源");
      });
    } finally {
      await capture.planner.close();
      captureFile.close();
      captureFile = undefined;
    }
    // 旧队尾是冻结时的编号。原件确认完成后，磁盘回放会从新快照复核实际队首。
    if (
      diskReplay &&
      !input.resumeHistory &&
      previous.hash === anchor.profileHash &&
      (input.boundary?.layout
        ? await readPages(
            async ({ driver }) =>
              driver.db
                .prepare(
                  "SELECT json_extract(configuration,'$.writeLayout.id') FROM replica_capture_batches ORDER BY id LIMIT 1"
                )
                .pluck()
                .get() === input.boundary?.layout
          )
        : input.boundary?.through)
    )
      return "resume-history" as const;
    if (!input.boundary && supportsNullableUpgrade(previous.hash)) {
      // 确认旧队列后重新固定水位。试算只写私有覆盖页，不进入文件快照和跨进程封存。
      const plan = await readPages(async ({ driver, stamp }) => {
        const patch = await planNullableUpgrade(
          driver,
          previous,
          anchor,
          scope.configuration.tables,
          history.previousProfiles
        );
        return patch && { ...patch, expected: stamp };
      });
      if (plan) {
        const reply = await transport<{ applied: boolean }>("replica_upgrade", {
          payload: { command: "addColumn", scope, plan },
        });
        if (reply?.applied === true) return;
        if (reply?.applied !== false) throw new Error("REPLICA_REPLY_INVALID: 加列回执无效");
      }
    }
    const prepared = finalizing
      ? { status: "pages" as const, ...(await openPages()) }
      : await step("prepare-upgrade-file", () =>
          observeMobileReplicaFileSnapshot(
            scope,
            "upgrade",
            runtime,
            () => undefined,
            transport,
            (completed, total) => progress?.({ stage: "backing-up", completed, total }),
            waitForForeground
          )
        );
    if (prepared.status === "ready") throw new Error("REPLICA_REPLY_INVALID: 升级文件预检未打开");
    const { driver, stamp } = prepared;
    let scratch: Awaited<ReturnType<typeof storage.overlay>> | undefined;
    let checkpoint: Awaited<ReturnType<typeof auditCheckpoint>>;
    let replayCheckpoint: Awaited<ReturnType<typeof auditCheckpoint>>;
    let captureCheckpoint: Awaited<ReturnType<typeof auditCheckpoint>>;
    let completed = false;
    let committing = false;
    let proof: ReplicaUpgradeFacts | undefined;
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
      scratch = await storage.overlay("capture");
      const file = scratch;
      let window: LayoutWindow | undefined;
      let admitted: { segment: string; through: string } | undefined;
      if (input.boundary?.layout) {
        const raw = driver.db
          .prepare("SELECT value FROM schema_meta WHERE key='replica:mobile-pending-upgrade'")
          .pluck()
          .get();
        if (typeof raw !== "string") throw new Error("REPLICA_UPGRADE_STALE");
        const saved = JSON.parse(raw);
        if (
          saved.id !== input.boundary.id ||
          saved.layout !== input.boundary.layout ||
          (saved.replay?.profile ?? scope.configuration.profileHash) !== previous.hash
        )
          throw new Error("REPLICA_UPGRADE_STALE");
        admitted = saved.replay;
        if (
          prepared.status === "pages" &&
          (admitted?.segment !== input.boundary.layout ||
            driver.db.prepare("SELECT 1 FROM replica_capture_batches LIMIT 1").get())
        )
          throw new Error("REPLICA_UPGRADE_STALE");
        window = prepareLayoutWindow(
          driver,
          input.boundary.layout,
          scope.configuration,
          () => tailSpool(batches),
          () => undefined
        );
      } else if (input.boundary) {
        if (!Number.isSafeInteger(input.boundary.through) || input.boundary.through < 0)
          throw new Error("REPLICA_UPGRADE_STALE");
        rewindUpgradeTail(
          driver,
          scope.configuration,
          BigInt(input.boundary.through),
          () => tailSpool(batches),
          () => undefined
        );
        if (
          driver.db
            .prepare(
              "SELECT 1 FROM replica_capture_batches UNION ALL SELECT 1 FROM replica_capture_parts LIMIT 1"
            )
            .get()
        )
          throw new Error("REPLICA_CAPTURE_CONFLICT: 升级前原件不完整");
      }
      const fields = new ReplayFields(file, true);
      const catalog = readReplicationCatalog(driver.db);
      const historical = window?.active === false ? window : undefined;
      const sealed = historical?.rules
        ? readSealedRules(driver.db, historical.rules, historical.revision)
        : undefined;
      const policies = historical
        ? (sealed?.policies ??
          readCapturePolicies(driver.db, previous.hash, historical.revision) ??
          completeLegacyPolicies(driver.db, previous, historical.configuration.tables))
        : (input.policies ?? requireMainReplicationPolicies(catalog));
      if (!policies || (historical && catalog.some(table => !Object.hasOwn(policies, table.name))))
        throw new Error("REPLICA_PROFILE_MATERIAL_MISSING: 历史代规则不完整，保留原件");
      let witness = "";
      const profile = await compileReplicationProfile(
        catalog,
        { ...policies, ...replicaMetadataPolicies },
        async bytes => {
          witness = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          return bytesHash(bytes);
        }
      );
      if (historical) {
        // 无游标的旧版标记可能已迁移业务表，但尚未将中间代指纹装入 replica_state。
        const compatible = sealed
          ? profile.hash === sealed.profile
          : historical.segment === "" &&
            (profile.hash === previous.hash ||
              (!historical.original &&
                classifyReplicaSchemaChange(previous, profile).kind === "additive"));
        if (!compatible) throw new Error("REPLICA_PROFILE_CHANGED: 历史布局与封存规则不符");
      }
      const previousProfiles =
        profile.hash === previous.hash
          ? history.previousProfiles
          : [...history.previousProfiles, previous];
      const materializingUnknown = driver.db
        .prepare("SELECT 1 FROM replica_unknown_state LIMIT 1")
        .get();
      if (input.boundary && prepared.status === "snapshot") {
        const { id } = input.boundary;
        const image = window
          ? JSON.stringify([prepared.sha256, window.segment, window.revision, window.through])
          : prepared.sha256;
        checkpoint = await auditCheckpoint(id, image, profile.hash, "facts");
        replayCheckpoint = await auditCheckpoint(id, image, profile.hash, "replay");
        if (window?.pending)
          captureCheckpoint = await auditCheckpoint(id + "-capture", image, profile.hash, "facts");
      }
      const installProfile = async () => {
        let store: ReplicaStore | undefined;
        let spool: ReplicaChangesetSpool | undefined;
        try {
          // 捕获完整变化，确保意外业务写入仍由原生拒绝。
          driver.startDelta([
            ...profile.tables.map(table => table.name),
            ...REPLICA_METADATA,
            "schema_meta",
          ]);
          rememberMainReplicaProfileStep(
            driver.db,
            anchor,
            profile,
            window?.revision ?? SCHEMA_REVISION
          );
          const expandUnknownForInstall = input.boundary
            ? undefined
            : retainNativeUpgradeUnknownRows(driver.db);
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
                upgradeOnly: input.boundary ? "metadata" : true,
                eventWindow: false,
                stageReplayFields: input => fields.stage(input),
                upgradeCheckpoint: checkpoint,
                replayCheckpoint,
                onUpgradeVerified: value => {
                  if (input.boundary && !window && !materializingUnknown) proof = value;
                },
                yieldUpgrade: () => yieldReplicaWorker(waitForForeground),
                onUpgradeProgress: progress,
                previousProfiles,
                protocolEpoch: REPLICA_VERSION.protocolEpoch,
                ...options,
                projector: materializingUnknown ? options.projector : undefined,
              }
            )
          );
          fields.check();
          summarizeRows();
          await step("complete-storage", () =>
            driver.db.transaction(() => completeReplicaMetadataStorage(driver.db)).immediate()
          );
          summarizeRows();
          expandUnknownForInstall?.();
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
          committing = true;
          const token = await step("commit-upgrade-changes", () =>
            transferMobileReplicaChanges(
              scope,
              {
                expected: stamp,
                changes,
                target: {
                  kind: "upgrade",
                  proof,
                  plan: {
                    ...(window && input.boundary?.layout
                      ? {
                          layout: {
                            writer: input.boundary.layout,
                            segment: window.segment,
                            through: window.through,
                            revision: window.revision,
                          },
                        }
                      : {}),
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
          completed = true;
          return token;
        } finally {
          spool?.close();
          if (driver.db.open) driver.stopDelta();
          store?.close({ keepDatabase: true });
        }
      };
      if (window) {
        if ((window.original || prepared.status === "pages") && profile.hash !== previous.hash)
          throw new Error("REPLICA_PROFILE_CHANGED");
        if (window.pending) {
          const through = admitted?.segment === window.segment ? BigInt(admitted.through) : 0n;
          const hasApprovedBatches = through > BigInt(window.prefix?.last ?? "0");
          const extended = through < BigInt(window.through);
          if (hasApprovedBatches) {
            if (profile.hash !== previous.hash || through > BigInt(window.through))
              throw new Error("REPLICA_PROFILE_CHANGED");
            // 已封口的历史代仍以原核准位置为界。
            if (extended && !window.active)
              rewindUpgradeTail(
                driver,
                window.configuration,
                through,
                () => tailSpool(batches),
                () => undefined
              );
          }
          const configuration = { ...window.configuration, profileHash: profile.hash };
          driver.db
            .prepare("UPDATE replica_capture_state SET configuration=? WHERE id='main'")
            .run(JSON.stringify(configuration));
          driver.db
            .prepare("UPDATE replica_capture_batches SET configuration=?")
            .run(JSON.stringify(configuration));
          let opened = false;
          const segmentOptions = originalCaptureOptions(profile, previousProfiles);
          const segment = await createMobileCapturePlanner(
            scope,
            {
              ...segmentOptions,
              storeOptions: {
                ...segmentOptions.storeOptions,
                onBootstrapProgress: progress,
                fileCapture: {
                  yieldToHost: () => yieldReplicaWorker(waitForForeground),
                  checkpoint: captureCheckpoint,
                },
              },
              // 同代重启后有追加，必须等原生重新核准本次冻结的完整范围，才能复用这份副本。
              confirmUpgrade:
                !hasApprovedBatches || (window.active && extended) ? installProfile : undefined,
              createCaptureSpool: () => tailSpool(batches),
              stageCaptureRow: row => fields.stageRow(row),
              maxBatches: 24,
              onRewind: (checked, checkedTotal) =>
                progress?.({ stage: "preparing-local", checked, checkedTotal }),
            },
            () => fields.check(),
            transport,
            storage,
            {
              original: configuration,
              frozenStamp: stamp,
              waitForForeground,
              async openSnapshot() {
                if (opened) throw new Error("REPLICA_UPGRADE_STALE");
                opened = true;
                return prepared;
              },
            }
          );
          try {
            const status = await drainCapturedChanges(segment.planner, () => undefined);
            if (status === "isolated") throw new Error("REPLICA_CAPTURE_PENDING");
            completed = true;
          } finally {
            await segment.planner.close();
          }
          return;
        }
      }
      await installProfile();
    } catch (error) {
      if (!committing && driver.pages?.failure?.()?.message === "REPLICA_PAGES_STALE")
        throw new Error("REPLICA_UPGRADE_STALE", { cause: error });
      throw error;
    } finally {
      scratch?.close();
      await captureCheckpoint?.close(completed);
      await checkpoint?.close(completed);
      await replayCheckpoint?.close(completed);
      if (driver.db.open) driver.close();
    }
  } finally {
    captureFile?.close();
    batchFile?.close();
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

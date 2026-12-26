import {
  REPLICA_ARCHIVE_COLLECTION_TABLES,
  collectReplicaArchive,
} from "@tau/database-replication/archive-collection";
import {
  REPLICA_ARCHIVE_INSTALL_TABLES,
  resumeReplicaArchive,
} from "@tau/database-replication/archive-resume";
import {
  createMobileDeltaSpool,
  transferMobileReplicaChanges,
} from "../replica-changeset-transfer";
import { replicaProfileWitness } from "@tau/database-replication/schema-history";
import { buildReplicaArchive } from "@tau/database-replication/archive-baseline";
import { throttleReplicaProgress } from "@tau/database-replication/progress";
import wasmUrl from "@sqlite.org/sqlite-wasm/sqlite3.wasm?url";
import type { ReplicaBootstrapObservation } from "@tau/database-replication/bootstrap";
import { archiveJoins, prepareReplicaBootstrap } from "@tau/database-replication/bootstrap";
import { Buffer } from "@tau/database-replication/bytes";
import {
  drainCapturedChanges,
  prepareCaptureRegistration,
} from "@tau/database-replication/capture-registration";
import { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import { ReplicaHistoryGcEndpoint } from "@tau/database-replication/main/history-gc-endpoint";
import { mainReplicaBootstrapPreparation } from "@tau/database-replication/main/preparation";
import {
  describeMainReplicaSchemaHistory,
  initializeMainReplicaProfileHistory,
  recoverMainReplicaProfilePath,
} from "@tau/database-replication/main/profile-material";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import {
  cachedReplicaJoinRead,
  readReplicaJoinSource,
  replicaJoinRollupEpochs,
} from "@tau/database-replication/rollup-join";
import { replicaRollupObjectRoot } from "@tau/database-replication/rollup-transfer";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { canonicalJson, type LogicalRow } from "@tau/db-schema/replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import type { ReplicaInvoke } from "../replica-capture";
import { createMobileCapturePlanner } from "../replica-capture";
import { commitMobileBootstrapChanges } from "../replica-changeset-transfer";
import { mobileReplicaCodecs } from "../replica-codecs";
import { mobileContentReplicaProjection } from "../replica-content-projection";
import { createMobileReplicaEndpoint } from "../replica-endpoint";
import { observeMobileReplicaFileSnapshot } from "../replica-file-snapshot";
import type {
  MobileReplicaLiveRoots,
  MobileReplicaResourcePins,
  UpgradeVisibility,
  InterruptVerification,
  WorkerNativeReply,
  WorkerReplicaCall,
  WorkerReplicaReply,
} from "./protocol";
import { historyTarget, needsOriginalVerification } from "./protocol";
import { openPlanningStorage, type MobilePlanningStorage } from "./storage";
import { previewMobileFactRepair, upgradeMobileReplica } from "./upgrade";

let diagnostics: ReplicaDiagnostics | undefined;
let openRollupPages: MobilePlanningStorage["pages"] | undefined;
let endpoint: Awaited<ReturnType<typeof createMobileReplicaEndpoint>> | undefined;
let queue: Promise<unknown> = Promise.resolve();
let firstReconcile = true;
let nativeId = 0,
  streamId = 0;
const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
const streams = new Map<number, AsyncIterator<readonly LogicalRow[], undefined>>();
const post = (message: WorkerReplicaReply) => self.postMessage(message);
const boundary = <T>(message: (id: number) => WorkerReplicaReply): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    if (pending.size >= 64) {
      reject(new Error("REPLICA_CAPACITY: 在途宿主请求超过预算"));
      return;
    }
    const id = ++nativeId;
    pending.set(id, { resolve: value => resolve(value as T), reject });
    try {
      post(message(id));
    } catch (error) {
      pending.delete(id);
      reject(error);
    }
  });
const transport: ReplicaInvoke = <T>(command: string, args: { payload: unknown }) =>
  boundary<T>(id => ({ type: "native", id, command, args }));
let pause: { ready: Promise<void>; resume: () => void; reported: boolean } | undefined;
async function waitForForeground() {
  while (pause) {
    if (!pause.reported) {
      pause.reported = true;
      post({ type: "upgradePaused" });
    }
    await pause.ready;
  }
}
const upgradeTransport: ReplicaInvoke = async <T>(command: string, args: { payload: unknown }) => {
  await waitForForeground();
  return transport<T>(command, args);
};
let localReplay: string | undefined;
let verificationGeneration = 0;
let activeVerification: number | undefined;
function checkVerification() {
  if (activeVerification !== undefined && activeVerification !== verificationGeneration)
    throw new DOMException("本机核验已暂停", "AbortError");
}
async function call(request: WorkerReplicaCall, generation: number): Promise<unknown> {
  if (request.method === "previewRepair") {
    if (endpoint || typeof document !== "undefined") throw new Error("REPLICA_WORKER_REQUIRED");
    return previewMobileFactRepair(request.input, transport);
  }
  if (request.method === "upgrade") {
    if (endpoint || typeof document !== "undefined")
      throw new Error("REPLICA_WORKER_REQUIRED: 升级要求独立规划线程");
    return upgradeMobileReplica(
      request.input,
      upgradeTransport,
      event => post({ type: "diagnostic", event }),
      throttleReplicaProgress(progress => post({ type: "progress", progress })),
      waitForForeground
    );
  }
  if (
    request.method === "open" ||
    request.method === "bootstrap" ||
    request.method === "buildArchive" ||
    request.method === "prepareCaptured"
  ) {
    if (endpoint) throw new Error("REPLICA_OPEN: 工作线程已经持有资料库");
    if (typeof document !== "undefined")
      throw new Error("REPLICA_WORKER_REQUIRED: 规划只能运行于工作线程");
    const { scope, options } = request.input;
    if (request.method === "prepareCaptured" && options.bootstrap)
      throw new Error("REPLICA_REQUEST_INVALID: 本机整理不能创建基线");
    diagnostics = new ReplicaDiagnostics(
      {
        source: scope.configuration.sourceId,
        epoch: scope.configuration.epoch,
        actor: scope.configuration.actor,
      },
      event => post({ type: "diagnostic", event })
    );
    const profileAnchor = options.profileAnchor;
    const resolveHistory: ReplicaStoreOptions["resolvePreviousProfiles"] = profileAnchor
      ? async (database, profile, checkpoint) =>
          checkpoint?.profileHistory
            ? initializeMainReplicaProfileHistory(
                database,
                profileAnchor,
                profile,
                SCHEMA_REVISION,
                checkpoint
              )
            : (
                await recoverMainReplicaProfilePath(
                  database,
                  profileAnchor,
                  profile,
                  SCHEMA_REVISION
                )
              ).previousProfiles
      : undefined;
    const schemaHistory: ReplicaStoreOptions["schemaHistory"] = profileAnchor
      ? async (database, profile) =>
          (
            await describeMainReplicaSchemaHistory(
              database,
              profileAnchor,
              profile,
              SCHEMA_REVISION
            )
          )?.bytes
      : undefined;
    if (request.method === "bootstrap" && options.bootstrap !== "join")
      throw new Error("REPLICA_JOIN_REQUIRED: 独立候选只接受加入基线");
    if (request.method === "open") localReplay = request.input.localReplay;
    const capturedOptions = {
      policies: options.policies,
      maxBatches: options.maxBatches,
      maxBytes: options.maxBytes,
      codecs: mobileReplicaCodecs,
      storeOptions: {
        onBootstrapProgress: throttleReplicaProgress(progress =>
          post({ type: "progress", progress })
        ),
        diagnostics,
        eventWindow: options.eventWindow,
        ...(request.method === "open" ? { localReplayBaseline: () => localReplay } : {}),
        schemaHistory,
        ...(resolveHistory
          ? {
              resolvePreviousProfiles: resolveHistory,
            }
          : { previousProfiles: options.previousProfiles }),
        ...mainReplicaStoreOptions(options.policies, { content: mobileContentReplicaProjection }),
        ...(options.protocolEpoch !== undefined
          ? {
              protocolEpoch: options.protocolEpoch,
              compatibleReadEpochs: options.compatibleReadEpochs,
            }
          : {}),
      },
    };
    const storage = await openPlanningStorage(
      scope,
      transport,
      diagnostics,
      request.method === "buildArchive"
    );
    const planningRuntime = storage.runtime;
    if (request.method === "buildArchive") {
      try {
        const frozen = await observeMobileReplicaFileSnapshot(
          scope,
          "archive",
          planningRuntime,
          checkVerification,
          transport
        );
        if (frozen.status !== "snapshot") throw new Error("REPLICA_SNAPSHOT_INVALID");
        let store: ReplicaStore | undefined;
        try {
          const { sourceId, epoch, actor, profileHash } = scope.configuration;
          store = await ReplicaStore.open(
            frozen.driver,
            { source: sourceId, epoch, actor },
            capturedOptions.policies,
            undefined,
            undefined,
            capturedOptions.codecs,
            {
              ...capturedOptions.storeOptions,
              initialization: "resume",
              diagnosticRole: "candidate",
              eventWindow: false,
            }
          );
          if (store.profile.hash !== profileHash) throw new Error("REPLICA_PROFILE_CHANGED");
          if (!store.peerPosition().settled || store.peerView("maintenance").localPending)
            throw new Error("REPLICA_PLAN_STALE: 有尚未结算的本机输入");
          const { task, resume, collect } = request.input;
          if (resume) {
            const { driver } = frozen;
            driver.startDelta(
              collect ? REPLICA_ARCHIVE_COLLECTION_TABLES : REPLICA_ARCHIVE_INSTALL_TABLES
            );
            try {
              const plan = { store, state: resume, check: checkVerification };
              const changed = collect
                ? await collectReplicaArchive(plan)
                : await resumeReplicaArchive({
                    ...plan,
                    provider: {
                      get: name =>
                        boundary<Uint8Array | undefined>(id => ({
                          type: "archiveObject",
                          id,
                          name,
                        })),
                    },
                  });
              if (!changed) return;
              const { spool, release } = await createMobileDeltaSpool(storage.spools);
              try {
                driver.writeDelta(bytes => spool.write(bytes));
                const token = await transferMobileReplicaChanges(
                  scope,
                  {
                    changes: spool.seal(),
                    expected: frozen.stamp,
                    target: {
                      kind: "archive",
                      witness:
                        !collect &&
                        !driver.db
                          .prepare("SELECT 1 FROM replica_schema_versions WHERE profile_hash=?")
                          .get(profileHash)
                          ? await replicaProfileWitness(store.profile)
                          : undefined,
                    },
                  },
                  transport
                );
                if (token) return resume.parent;
                return;
              } finally {
                await release();
              }
            } finally {
              driver.stopDelta();
            }
          }
          if (!task) return await store.buildLocalReplayBaseline();
          return await buildReplicaArchive({
            store,
            task,
            schemaRevision: task.schemaRevision,
            policies: capturedOptions.policies,
            options: capturedOptions.storeOptions,
            check: checkVerification,
            provider: {
              get: name =>
                boundary<Uint8Array | undefined>(id => ({ type: "archiveObject", id, name })),
              putImmutable: (name, bytes) =>
                boundary<void>(id => ({ type: "archiveObject", id, name, bytes })),
            },
          });
        } finally {
          if (store) store.close();
          else frozen.driver.close();
        }
      } finally {
        await planningRuntime.closePlanningFiles();
      }
    }
    if (request.method === "prepareCaptured") {
      // 只用当前登记的本地页租约。没有可安装的收件，也不启动提供方。
      try {
        // 当前规则下只消费本机原件，不能为整理队列另开接收快照或重放已发布的历史。
        if (!needsOriginalVerification(scope, options)) {
          const capture = await createMobileCapturePlanner(
            scope,
            {
              ...capturedOptions,
              storeOptions: { ...capturedOptions.storeOptions, initialization: "resume" },
            },
            () => undefined,
            transport,
            storage
          );
          try {
            await drainCapturedChanges(capture.planner, () => undefined);
            await capture.storeOptions.pageSession?.receipts.flush(true);
          } finally {
            await capture.planner.close();
          }
          return;
        }
        const idle = await createMobileReplicaEndpoint(
          scope,
          {
            ...capturedOptions,
            storeOptions: { ...capturedOptions.storeOptions, initialization: "resume" },
          },
          () => undefined,
          transport,
          storage,
          undefined,
          true
        );
        try {
          await idle.flushPageReceipt?.(true);
        } finally {
          await idle.close();
        }
      } finally {
        await planningRuntime.closePlanningFiles();
      }
      return;
    }
    if (options.bootstrap === "create" || options.bootstrap === "join") {
      const changes = await storage.spools();
      const cache =
        options.bootstrap === "join" && !profileAnchor?.archive
          ? await storage.pages().catch(() => undefined)
          : undefined;
      const fetchJoinObject = (name: string) =>
        boundary<Uint8Array | undefined>(id => ({ type: "checkpoint", id, name }));
      let registeredCheckpoint: string | undefined;
      const verifyJoin = async () => {
        await boundary<void>(id => ({ type: "joinSchema", id }));
        const checkpoint = registeredCheckpoint;
        if (checkpoint)
          await boundary(id => ({ type: "joinArchive", id, command: "read", checkpoint }));
      };
      try {
        await prepareReplicaBootstrap(
          { ...capturedOptions, configuration: scope.configuration },
          {
            check: () => undefined,
            openSnapshot: () =>
              observeMobileReplicaFileSnapshot(
                scope,
                "bootstrap",
                planningRuntime,
                () => undefined,
                transport
              ),
            changes: {
              beginJoin: planningRuntime.storage?.beginJoin,
              create: changes.create,
              commit: async input => {
                post({ type: "progress", progress: { stage: "installing" } });
                if (input.join && profileAnchor?.archive) {
                  const archive = input.join.rollup && archiveJoins.get(input.join.rollup);
                  if (!archive) throw new Error("REPLICA_ARCHIVE_INVALID");
                  await archive.check(scope.configuration.actor);
                } else if (input.join && (capturedOptions.storeOptions.protocolEpoch ?? 1) >= 1)
                  await verifyJoin();
                return commitMobileBootstrapChanges(scope, input, transport);
              },
            },
            ...(options.bootstrap === "create"
              ? {
                  preparation: mainReplicaBootstrapPreparation(
                    scope.configuration.sourceId,
                    options.policies
                  ),
                }
              : {}),
            ...(options.bootstrap === "join"
              ? {
                  checkpoint: (profile: import("@tau/db-schema/replication").ReplicationProfile) =>
                    readReplicaJoinSource(
                      {
                        archive: options.archiveJoin
                          ? request => {
                              const { command, scope } = request;
                              if (command !== "read" && command !== "register")
                                throw new Error("REPLICA_REQUEST_INVALID");
                              if (command === "register") registeredCheckpoint = scope.checkpoint;
                              return boundary(id => ({
                                type: "joinArchive",
                                id,
                                command,
                                checkpoint: scope.checkpoint,
                              }));
                            }
                          : undefined,
                        get: cache
                          ? cachedReplicaJoinRead(fetchJoinObject, cache)
                          : fetchJoinObject,
                        async list(prefix, after) {
                          const protocolEpoch = replicaJoinRollupEpochs(
                            capturedOptions.storeOptions.protocolEpoch,
                            capturedOptions.storeOptions.compatibleReadEpochs
                          ).find(
                            protocolEpoch =>
                              prefix ===
                              `${replicaRollupObjectRoot({ source: scope.configuration.sourceId, epoch: scope.configuration.epoch, protocolEpoch })}manifests/`
                          );
                          if (protocolEpoch === undefined)
                            throw new Error("REPLICA_REQUEST_INVALID: 滚动列举越出候选范围");
                          return boundary<{ names: readonly string[]; next?: string }>(id => ({
                            type: "rollups",
                            protocolEpoch,
                            id,
                            after,
                          }));
                        },
                      },
                      profileAnchor ?? {
                        sourceId: scope.configuration.sourceId,
                        epoch: scope.configuration.epoch,
                        profileHash: scope.configuration.profileHash,
                        schemaRevision: options.schemaRevision,
                      },
                      profile,
                      options.schemaRevision,
                      capturedOptions.storeOptions.protocolEpoch,
                      verifyJoin,
                      capturedOptions.storeOptions.compatibleReadEpochs,
                      throttleReplicaProgress(progress => post({ type: "progress", progress }))
                    ),
                }
              : {}),
            async observe() {
              const observation = await transport<
                { status: "ready" } | { status: "snapshot"; stamp: string; image: string }
              >("replica_bootstrap_observe", { payload: scope });
              if (observation?.status === "snapshot" && typeof observation.image === "string")
                return { ...observation, image: Buffer.from(observation.image, "base64") };
              return observation as ReplicaBootstrapObservation;
            },
            async createDriver(image) {
              const runtime = await WasmReplicaRuntime.create({ wasmUrl });
              return runtime.open(image);
            },
            commit: input =>
              transport("replica_bootstrap_commit", {
                payload: { scope, ...input, bytes: Buffer.from(input.bytes).toString("base64") },
              }),
          }
        );
        await cache?.clear().catch(() => undefined);
      } finally {
        await changes.close();
      }
    }
    if (request.method === "bootstrap") {
      await planningRuntime.closePlanningFiles();
      return;
    }
    await prepareCaptureRegistration(scope.configuration, options.policies, {
      check: () => undefined,
      inspect: () => transport("replica_capture_registration", { payload: scope }),
      extend: input => transport("replica_capture_extend", { payload: { scope, ...input } }),
      async createPlanner(configuration) {
        const capture = await createMobileCapturePlanner(
          { ...scope, configuration },
          capturedOptions,
          () => undefined,
          transport,
          storage
        );
        return capture.planner;
      },
    });
    endpoint = await createMobileReplicaEndpoint(
      scope,
      capturedOptions,
      checkVerification,
      transport,
      storage,
      {
        live: () => boundary<MobileReplicaLiveRoots>(id => ({ type: "retentionLive", id })),
        pins: () => boundary<MobileReplicaResourcePins>(id => ({ type: "retentionPins", id })),
      }
    );
    // 启动捕获可能已确认并删除队首。即使提供方尚未连接，也要留下只证明事实的新映像。
    await endpoint.flushPageReceipt?.(true);
    openRollupPages = () => storage.pages("rollup");
    endpoint.endpoint.onCommitted(change => post({ type: "committed", change }));
    return {
      configuration: endpoint.endpoint.configuration,
      profile: endpoint.endpoint.profile,
      ...(endpoint.endpoint.protocolEpoch === undefined
        ? {}
        : {
            protocolEpoch: endpoint.endpoint.protocolEpoch,
            compatibleReadEpochs: endpoint.endpoint.compatibleReadEpochs,
          }),
    };
  }
  if (!endpoint) throw new Error("REPLICA_CLOSED: 工作线程尚未打开资料库");
  const value = endpoint.endpoint;
  const historyCollection = () =>
    new ReplicaHistoryGcEndpoint(value.collection.bind(value), SCHEMA_REVISION);
  switch (request.method) {
    case "resetArchivePlanning":
      localReplay = undefined;
      return value.resetArchivePlanning();
    case "inspectArchive":
      return value.inspectArchive(request.input);
    case "setLocalReplay":
      localReplay = request.input;
      return;
    case "historyGcPropose":
      return historyCollection().propose(request.input);
    case "historyGcProbe":
      return historyCollection().probe(request.input);
    case "historyGcCommitted":
      return historyCollection().committed(request.input);
    case "historyGcObserve":
      return historyCollection().observe();
    case "historyGcParticipate":
      return historyCollection().participate(request.input);
    case "historyGcExecute":
      return historyCollection().execute(request.input);
    case "historyGcAccept":
      return historyCollection().accept(request.input);
    case "historyGcRestore":
      return historyCollection().restore(request.input);
    case "flushPageReceipt":
      return endpoint.flushPageReceipt?.(request.input === "suspend");
    case "diagnosticRound":
      diagnostics?.setRound(request.input);
      return;
    case "receiveBatch":
      return value.receiveBatch(request.input.frames, request.input.sourceProtocolEpoch);
    case "receive":
      return value.receive(request.input.bytes, request.input.sourceProtocolEpoch);
    case "retryRejectedInputs":
      return value.retryRejectedInputs(request.input);
    case "reconcile":
      await value.reconcile(
        throttleReplicaProgress(progress => post({ type: "progress", id: request.id, progress })),
        request.input
      );
      // 首轮协调补齐收件和投影证明，进入下一步网络传输前完成签发尝试。
      if (firstReconcile) {
        firstReconcile = false;
        await endpoint.flushPageReceipt?.(true);
      }
      return;
    case "retentionRoots":
      return value.retentionRoots(request.input);
    case "fieldOriginal":
      return value.fieldOriginal(request.input);
    case "resourceGcScope":
      return value.resourceGcScope(SCHEMA_REVISION);
    case "resourceGcProbe":
      return value.resourceGcProbe(request.input, SCHEMA_REVISION);
    case "resourceGcParticipation":
      return value.resourceGcParticipation(request.input, SCHEMA_REVISION);
    case "resourceCollectionHeld":
      return value.resourceCollectionHeld();
    case "admitMaintenancePublication":
      return value.admitMaintenancePublication(request.input);
    case "prepareReferenceTarget":
      return value.prepareReferenceTarget(request.input);
    case "frames":
      return value.frames();
    case "schemaHistory":
      return value.schemaHistory();
    case "readFieldObject":
      return value.readFieldObject(request.input.kind, request.input.hash);
    case "writeFieldObject":
      return value.writeFieldObject(request.input.kind, request.input.hash, request.input.bytes);
    case "schemaMaterial":
      return value.schemaMaterial();
    case "acceptSchema":
      return value.acceptSchema(request.input);
    case "transferReceipt":
      return value.transferReceipt();
    case "confirmTransfer":
      return value.confirmTransfer(request.input);
    case "checkpointPublicationReceipt":
      return value.checkpointPublicationReceipt();
    case "confirmCheckpointPublication":
      return value.confirmCheckpointPublication(request.input);
    case "localSequence":
      return value.localSequence();
    case "peerPosition":
      return value.peerPosition();
    case "rebuildRollupPage":
      return value.rebuildRollupPage(request.input);
    case "archiveStart":
      return value.archiveStart();
    case "rollupReceipt":
      return value.rollupReceipt(request.input);
    case "adoptRollup":
      return value.adoptRollup(request.input);
    case "indexRollupPart":
      return value.indexRollupPart(request.input);
    case "archivedEncodings":
      return value.archivedEncodings(request.input);
    case "preparePeerWatermark":
      return value.preparePeerWatermark(request.input);
    case "peerView":
      return value.peerView(request.input);
    case "peerRecords":
      return value.peerRecords();
    case "knownPeerRecords":
      return value.knownPeerRecords(request.input);
    case "receivePeerBatch":
      return value.receivePeerBatch(request.input);
    case "receivePeer":
      return value.receivePeer(request.input);
    case "confirmPeer":
      return value.confirmPeer(request.input);
    case "retirePeer":
      return value.retirePeer(request.input);
    case "framesPage":
      return value.framesPage(request.input);
    case "knownEncodings":
      return value.knownEncodings(request.input);
    case "backlog":
      return value.backlog();
    case "prepareLocal":
      return value.prepareLocal();
    case "verifyLocal":
      activeVerification = generation;
      try {
        await value.prepareLocal();
        checkVerification();
        await endpoint.flushPageReceipt?.(true);
        return;
      } finally {
        activeVerification = undefined;
      }
    case "settleLocal":
      return value.settleLocal();
    case "flushPublications": {
      // 原生只读事务已核验库身份并排空捕获，空队列无需为封组重建规划副本。
      const [queue] = await value.rows(
        "SELECT EXISTS(SELECT 1 FROM replica_publication_pending) AS pending"
      );
      if (queue?.pending === 0n || queue?.pending === 0)
        return { sealed: [], waiting: [], failed: [], hasMore: false, pending: false };
      return value.flushPublications();
    }
    case "refreshProjections":
      return value.refreshProjections();
    case "diagnostics":
      return endpoint.diagnostics;
    case "rows":
      return value.rows(request.input);
    case "readRollupPage":
    case "writeRollupPage": {
      if (!openRollupPages || !/^[0-9a-f]{64}$/.test(request.input.slot))
        throw new Error("REPLICA_REQUEST_INVALID: 缓存页位置无效");
      const pages = await openRollupPages();
      if (request.method === "readRollupPage")
        return pages.read(request.input.slot, request.input.limit);
      return pages.write(request.input.slot, request.input.bytes);
    }
    case "clearRollupPages":
      if (openRollupPages) await (await openRollupPages()).clear();
      return;
    case "checkpointDescribe":
    case "checkpointOpen": {
      const kind = request.method === "checkpointDescribe" ? request.input : request.input.kind;
      const source = await (kind === "publication"
        ? value.publicationCheckpointSource()
        : value.checkpointSource());
      const { header, rowCount } = source;
      if (request.method === "checkpointDescribe") return { header, rowCount };
      const { expected } = request.input;
      if (
        rowCount !== expected.rowCount ||
        canonicalJson(header) !== canonicalJson(expected.header)
      )
        throw new Error("REPLICA_PLAN_STALE: 检查点已变化，请重新同步");
      if (streams.size >= 4) throw new Error("REPLICA_CAPACITY: 检查点读取超过预算");
      const stream = ++streamId;
      streams.set(stream, source.pages[Symbol.asyncIterator]());
      return stream;
    }
    case "checkpointNext": {
      const iterator = streams.get(request.input);
      if (!iterator) throw new Error("REPLICA_CHECKPOINT_CLOSED: 检查点读取已经结束");
      try {
        const result = await iterator.next();
        if (result.done) streams.delete(request.input);
        return result;
      } catch (error) {
        streams.delete(request.input);
        throw error;
      }
    }
    case "checkpointClose": {
      const iterator = streams.get(request.input);
      streams.delete(request.input);
      await iterator?.return?.();
      return;
    }
  }
}
self.onmessage = ({
  data,
}: MessageEvent<
  WorkerReplicaCall | WorkerNativeReply | UpgradeVisibility | InterruptVerification
>) => {
  if (data.type === "interruptVerification") {
    verificationGeneration++;
    return;
  }
  // 前后台消息不能排在正在等待恢复的升级任务后面。
  if (data.type === "upgradeVisibility") {
    if (data.foreground) {
      pause?.resume();
      pause = undefined;
    } else if (!pause) {
      let resume!: () => void;
      const ready = new Promise<void>(resolve => {
        resume = resolve;
      });
      pause = { ready, resume, reported: false };
    }
    return;
  }
  if (data.type === "nativeReply") {
    const task = pending.get(data.id);
    if (!task) throw new Error("REPLICA_REPLY_INVALID: 原生回执身份无效");
    pending.delete(data.id);
    if (data.ok) task.resolve(data.value);
    else task.reject(new Error(data.error));
    return;
  }
  const generation = verificationGeneration;
  queue = queue.then(async () => {
    try {
      post({ type: "reply", id: data.id, ok: true, value: await call(data, generation) });
    } catch (error) {
      post({
        type: "reply",
        id: data.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        historyTarget: data.method === "open" ? historyTarget(error) : undefined,
      });
    }
  });
};

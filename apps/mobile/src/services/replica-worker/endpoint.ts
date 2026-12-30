import {
  readReplicaArchive,
  readReplicaArchiveState,
} from "@tau/database-replication/archive-coordinator";
import { assertArchiveObject } from "@tau/database-replication/archive-inspection";
import type {
  ReplicaArchiveTask,
  ReplicaArchiveState,
} from "@tau/database-replication/archive-coordinator";
import type {
  ReplicaArchiveMaintenance,
  ReplicaMaintenanceContext,
  ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import { createReplicaList } from "@tau/database-replication/object-listing";
import { needsOriginalVerification } from "./protocol";
import { recordReplicaStage } from "../replica-work";
import { observeMobileLifecycle, isMobileForeground } from "../mobile-lifecycle";
import {
  backgroundUpgradeFor,
  reportUpgradeStep,
  reportUpgradeProgress,
} from "../replica-upgrade-progress";
import type { ReplicaProgressListener } from "@tau/database-replication/progress";
import { readCaptureRegistration } from "@tau/database-replication/capture-registration";
import { replicaCheckpointPrefix } from "@tau/database-replication/checkpoint-transfer";
import { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import type { ReplicaHistoryGcPort } from "@tau/database-replication/main/history-gc-endpoint";
import {
  assertMainReplicaCaptureTables,
  mainReplicaProtocolOptions,
} from "@tau/database-replication/main/storage";
import {
  assertReplicaJoinSchema,
  readReplicaRollupListPage,
  replicaJoinRollupEpochs,
  type ReplicaJoinObjectProvider,
} from "@tau/database-replication/rollup-join";
import { replicaRollupObjectRoot } from "@tau/database-replication/rollup-transfer";
import type { ReplicaCommitted } from "@tau/database-replication/store";
import type { ReplicaEndpoint } from "@tau/database-replication/transport";
import { libraryObjectRoot, schemaHistoryObjectName } from "@tau/database-replication/transport";
import type { ReplicaCheckpointSource } from "@tau/db-schema/replication";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { mobileDeviceName } from "../device-name";
import { getMobileSettingSnapshot } from "../mobileSettingsBridge";
import { trackLibraryRequest } from "../ipc-requests";
import type { MobileCaptureScope, ReplicaInvoke } from "../replica-capture";
import { replicaChangesDirectory } from "../replica-changeset-transfer";
import { replicaPlanningDirectory } from "../replica-file-snapshot";
import type {
  UpgradeVisibility,
  InterruptVerification,
  WorkerNativeReply,
  WorkerReplicaCall,
  WorkerReplicaCalls,
  WorkerReplicaOptions,
  WorkerReplicaReply,
} from "./protocol";
const snapshotCommands = new Set([
  "replica_snapshot_open",
  "replica_snapshot_read",
  "replica_snapshot_receipt",
  "replica_snapshot_check",
  "replica_snapshot_release",
]);
const nativeCommands = new Set([
  ...snapshotCommands,
  "replica_resource_gc",
  "replica_upgrade",
  "replica_bootstrap_observe",
  "replica_bootstrap_commit",
  "replica_changeset_transfer",
  "replica_capture_registration",
  "replica_capture_extend",
  "replica_capture_observe",
  "replica_capture_snapshot",
  "replica_capture_inverse",
  "replica_capture_tail",
  "replica_capture_commit",
  "replica_endpoint",
]);
// iOS WebKit 在 terminate 返回后仍可能短暂持有 OPFS 同步句柄，释放前不能交接同库目录。
export async function removeReplicaWorkerDirectory(
  root: Pick<FileSystemDirectoryHandle, "removeEntry">,
  directory: string
): Promise<void> {
  const delays = [25, 75, 200, 500, 1000];
  for (let attempt = 0; ; attempt++) {
    try {
      await root.removeEntry(directory, { recursive: true });
      return;
    } catch (error) {
      if (!(error instanceof DOMException)) throw error;
      if (error.name === "NotFoundError") return;
      if (error.name !== "NoModificationAllowedError" || attempt >= delays.length) throw error;
      await new Promise(resolve => setTimeout(resolve, delays[attempt]));
    }
  }
}

/** 线程只持有规划副本；原生请求由当前WebView核验作用域并纳入切库排空。 */
interface ArchivePublication {
  readonly resume?: { state: ReplicaArchiveState; collect: boolean; reset(): Promise<void> };
  readonly task: ReplicaArchiveTask;
  readonly provider: ReplicaObjectProvider;
  readonly context: ReplicaMaintenanceContext;
}
async function createWorkerClient(
  mode: "open" | "bootstrap" | "upgrade",
  scope: MobileCaptureScope,
  options: WorkerReplicaOptions,
  check: () => void,
  transport: ReplicaInvoke = invoke,
  signal?: AbortSignal,
  checkpointProvider?: ReplicaJoinObjectProvider,
  diagnostics = new ReplicaDiagnostics({
    source: scope.configuration.sourceId,
    epoch: scope.configuration.epoch,
    actor: scope.configuration.actor,
  }),
  onProgress?: ReplicaProgressListener,
  waitForContent?: () => Promise<boolean>,
  archiveOnly = false,
  publication?: ArchivePublication
) {
  check();
  if (signal?.aborted) throw new Error("REPLICA_CLOSED: 规划工作线程已取消");
  const frozen = structuredClone(scope);
  const upgrade =
    mode === "upgrade"
      ? backgroundUpgradeFor({
          database: scope.database,
          generation: scope.configuration.generation,
        })
      : undefined;
  if (mode === "upgrade") onProgress ??= upgrade?.progress ?? reportUpgradeProgress;
  const frozenOptions = structuredClone({
    ...options,
    ...mainReplicaProtocolOptions(),
    archiveJoin: false,
  });
  if (mode === "bootstrap" && frozenOptions.bootstrap !== "join")
    throw new Error("REPLICA_JOIN_REQUIRED: 独立候选只接受加入基线");
  if (mode !== "upgrade")
    assertMainReplicaCaptureTables(frozenOptions.policies, frozen.configuration.tables);
  if (
    frozenOptions.bootstrap === "join" &&
    (!checkpointProvider ||
      !Number.isSafeInteger(frozenOptions.schemaRevision) ||
      frozenOptions.schemaRevision < 1)
  )
    throw new Error("REPLICA_JOIN_REQUIRED: 首次加入缺少检查点字节端口或结构版本");
  if (frozenOptions.bootstrap === "join") {
    // 惰性会话在首次连接后才知道提供方是否支持受控归档。
    await checkpointProvider?.ensureConnected?.();
    check();
    signal?.throwIfAborted();
    frozenOptions.archiveJoin = !!checkpointProvider?.archive;
  }
  const archivePin =
    frozenOptions.bootstrap === "join" ? frozenOptions.profileAnchor?.archive : undefined;
  const joinTarget = checkpointProvider?.targetIdentity;
  let archiveTarget = archivePin?.target;
  let checkpoint = archivePin?.checkpoint;
  let verifiedHead = false;
  let registered = false;
  const checkArchiveTarget = () => {
    active();
    if (
      !frozenOptions.archiveJoin ||
      !checkpointProvider?.archive ||
      checkpointProvider.isCurrent?.() === false ||
      checkpointProvider.targetIdentity !== joinTarget
    )
      throw new Error("REPLICA_ARCHIVE_INVALID: 归档目标已更换");
  };
  const rollupReader = { list: checkpointProvider?.list && createReplicaList(checkpointProvider) };
  let captureScope = frozen;
  const worker = new Worker(new URL("./runtime.worker.ts", import.meta.url), { type: "module" });
  const visibility = (foreground: boolean) => {
    if (foreground) diagnostics.emit("lifecycle", "resume", { role: "candidate" });
    worker.postMessage({ type: "upgradeVisibility", foreground } satisfies UpgradeVisibility);
  };
  const unsubscribe = mode === "upgrade" ? observeMobileLifecycle(visibility) : undefined;
  if (unsubscribe && !isMobileForeground()) visibility(false);
  let closed = false,
    sequence = 0;
  let failure: Error | undefined;
  const pending = new Map<
    number,
    {
      method: keyof WorkerReplicaCalls;
      started: number;
      progress?: ReplicaProgressListener;
      resolve(value: unknown): void;
      reject(error: Error): void;
    }
  >();
  let converted = 0;
  let captureTotal: number | undefined;
  const native = new Set<Promise<unknown>>();
  let storageTask: string | undefined;
  let archiveTask: string | undefined;
  let archiveStamp: string | undefined;
  const snapshotScopes = new Map<string, { scope: MobileCaptureScope; purpose: string }>();
  const uploadScopes = new Map<string, MobileCaptureScope>();
  const joinUploads = new Set<string>();
  let closing: Promise<void> | undefined;
  const listeners = new Set<(change: ReplicaCommitted) => void>();
  const active = () => {
    if (closed) throw failure ?? new Error("REPLICA_CLOSED: 规划工作线程已关闭");
    check();
  };
  // Worker 同步执行 SQL 或文件访问时，主线程仍能报告当前请求及等待时间。
  const observe = (
    task: { method: keyof WorkerReplicaCalls; started: number },
    waiting: boolean,
    error?: string
  ) => {
    const { method, started } = task;
    const local =
      method === "prepareCaptured" ||
      method === "prepareLocal" ||
      method === "settleLocal" ||
      method === "verifyLocal";
    if (
      !local &&
      method !== "open" &&
      method !== "upgrade" &&
      method !== "bootstrap" &&
      method !== "receive" &&
      method !== "reconcile"
    )
      return;
    const durationMs = performance.now() - started;
    if (!error && durationMs < 15000 && (waiting || local)) return;
    diagnostics.changed(
      "plan",
      "summary",
      {
        reason: waiting ? "storage-wait" : "storage-task",
        storageStage: method,
        batches: converted || undefined,
        durationMs,
      },
      error
    );
  };
  let watch: ReturnType<typeof setInterval> | undefined;
  const stopWatch = () => {
    clearInterval(watch);
    watch = undefined;
  };
  const terminate = (error: Error) => {
    if (closed) return;
    closed = true;
    failure = error;
    unsubscribe?.();
    signal?.removeEventListener("abort", abort);
    worker.terminate();
    for (const task of pending.values()) task.reject(error);
    pending.clear();
    stopWatch();
    queueMicrotask(() => {
      if (!closing)
        void close().catch(error =>
          diagnostics.changed("plan", "stop", { reason: "storage-cleanup" }, error)
        );
    });
    listeners.clear();
  };
  const abort = () => terminate(new Error("REPLICA_CLOSED: 规划工作线程已取消"));
  signal?.addEventListener("abort", abort, { once: true });
  const reply = (value: WorkerNativeReply) => {
    if (!closed) worker.postMessage(value);
  };
  const request = <K extends keyof WorkerReplicaCalls>(
    method: K,
    input: WorkerReplicaCalls[K]["input"],
    progress?: ReplicaProgressListener
  ): Promise<WorkerReplicaCalls[K]["output"]> => {
    try {
      active();
    } catch (error) {
      return Promise.reject(error);
    }
    if (pending.size >= 128) return Promise.reject(new Error("REPLICA_CAPACITY: 规划请求超过预算"));
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      pending.set(id, {
        method,
        started: performance.now(),
        progress,
        resolve: value => resolve(value as WorkerReplicaCalls[K]["output"]),
        reject,
      });
      try {
        watch ??= setInterval(() => {
          const oldest = pending.values().next().value;
          if (oldest) observe(oldest, true);
        }, 15000);
        // method/input 在泛型边界成对约束，判别联合在这里恢复。
        worker.postMessage({ type: "call", id, method, input } as WorkerReplicaCall);
      } catch (error) {
        pending.delete(id);
        if (!pending.size) stopWatch();
        reject(error);
      }
    });
  };
  worker.onerror = event => {
    event.preventDefault();
    diagnostics.emit(
      "plan",
      "summary",
      {
        workerLine: event.lineno,
        workerColumn: event.colno,
        role: "candidate",
      },
      new Error("REPLICA_WORKER_FAILED")
    );
    recordReplicaStage("worker-error", diagnostics.context().syncRound);
    terminate(new Error("REPLICA_WORKER_FAILED: 规划线程中断，耐久输入保留"));
  };
  worker.onmessageerror = () => {
    recordReplicaStage("worker-error", diagnostics.context().syncRound);
    terminate(new Error("REPLICA_WORKER_FAILED: 规划回执无法解码"));
  };
  worker.onmessage = ({ data }: MessageEvent<WorkerReplicaReply>) => {
    if (closed) return;
    if (data.type === "upgradePaused") {
      diagnostics.emit("lifecycle", "pause", { state: "paused", role: "candidate" });
      return;
    }
    if (data.type === "progress") {
      if (
        mode === "upgrade" &&
        data.progress.stage === "preparing-local" &&
        data.progress.checkedTotal !== undefined
      )
        captureTotal = converted + data.progress.checkedTotal;
      if (data.id !== undefined) pending.get(data.id)?.progress?.(data.progress);
      else onProgress?.(data.progress);
      return;
    }
    if (data.type === "diagnostic") {
      if (mode === "upgrade" && data.event.action === "upgrade") {
        if (upgrade) upgrade.step(data.event.reason, data.event.state);
        else if (data.event.state === "requested") reportUpgradeStep(data.event.reason);
      }
      if (data.event.phase === "capture" && data.event.action === "converted") {
        converted += data.event.count ?? 0;
        if (mode === "upgrade")
          onProgress?.({ stage: "preparing-local", completed: converted, total: captureTotal });
      }
      if (data.event.phase === "capture" && data.event.action === "drained") {
        converted = 0;
        captureTotal = undefined;
      }
      if (data.event.phase === "plan" && data.event.role === "candidate") {
        if (
          upgrade &&
          data.event.step === "replay" &&
          data.event.action === "start" &&
          data.event.reason === "publication-replay"
        )
          upgrade.step("logical-storage-and-profile");
        if (!upgrade && data.event.step === "fact-audit" && data.event.action === "start")
          recordReplicaStage("audit", data.event.syncRound);
        const applyStep =
          data.event.step === "replay" && data.event.action === "start"
            ? "replay"
            : data.event.action === "prepared" && data.event.mode
              ? "projection"
              : undefined;
        const task = pending.values().next().value;
        if (applyStep && task?.method === "reconcile") {
          recordReplicaStage(applyStep, data.event.syncRound);
          task.progress?.({ stage: "applying", applyStep });
        }
      }
      diagnostics.forward(data.event);
      return;
    }
    if (data.type === "reply") {
      const task = pending.get(data.id);
      if (!task) {
        terminate(new Error("REPLICA_REPLY_INVALID: 规划回执身份无效"));
        return;
      }
      pending.delete(data.id);
      if (!pending.size) stopWatch();
      observe(task, false, data.ok ? undefined : data.error);
      try {
        active();
        if (data.ok) task.resolve(data.value);
        else {
          const error = new Error(data.error);
          if (data.historyTarget)
            Object.defineProperty(error, "historyTarget", { value: data.historyTarget });
          task.reject(error);
        }
      } catch (error) {
        task.reject(error instanceof Error ? error : new Error(String(error)));
      }
      return;
    }
    if (data.type === "committed") {
      try {
        active();
      } catch {
        return;
      }
      for (const listener of listeners)
        try {
          listener(data.change);
        } catch (error) {
          console.error("复制提交订阅失败", error);
        }
      return;
    }
    const operation = (async () => {
      try {
        active();
        if (data.type === "archiveObject") {
          if (!archiveOnly || !publication || (publication.resume && data.bytes !== undefined))
            throw new Error("REPLICA_REQUEST_INVALID: 未取得归档任务");
          const { provider, task, context } = publication;
          assertArchiveObject(task, data.name, data.bytes);
          await context.yieldToSync?.();
          active();
          const value =
            data.bytes === undefined
              ? await provider.get(data.name)
              : await provider.putImmutable(data.name, data.bytes);
          active();
          if (value) assertArchiveObject(task, data.name, value);
          if (data.bytes) context.onRollupUpload?.(data.bytes.byteLength);
          reply({ type: "nativeReply", id: data.id, ok: true, value });
          return;
        }
        if (data.type === "retentionLive" || data.type === "retentionPins") {
          if (mode !== "open" || archiveOnly)
            throw new Error("REPLICA_REQUEST_INVALID: 候选线程不能请求资源保留见证");
          const value =
            data.type === "retentionLive"
              ? (await import("../replica-live-roots")).readMobileLiveReplicaRoots()
              : await trackLibraryRequest(
                  transport("library_resource", {
                    payload: {
                      scope: {
                        expectedDatabaseName: frozen.database,
                        expectedGeneration: frozen.configuration.generation,
                        expectedSourceId: frozen.configuration.sourceId,
                      },
                      action: "retentionPins",
                      reference: "",
                    },
                  }),
                  "library_resource"
                );
          active();
          reply({ type: "nativeReply", id: data.id, ok: true, value });
          return;
        }
        if (data.type === "joinArchive") {
          if (
            !frozenOptions.archiveJoin ||
            frozenOptions.bootstrap !== "join" ||
            typeof data.checkpoint !== "string" ||
            !data.checkpoint ||
            data.checkpoint.length > 4096 ||
            (checkpoint !== undefined && data.checkpoint !== checkpoint) ||
            !checkpointProvider?.archive ||
            (data.command !== "read" && data.command !== "register")
          )
            throw new Error("REPLICA_REQUEST_INVALID");
          checkArchiveTarget();
          const { sourceId, epoch, actor, profileHash } = frozen.configuration;
          const scope = {
            source: sourceId,
            epoch,
            profile: profileHash,
            checkpoint: data.checkpoint,
            protocolEpoch: frozenOptions.protocolEpoch,
            schemaRevision: frozenOptions.schemaRevision,
          };
          const value = readReplicaArchiveState(
            await trackLibraryRequest(
              checkpointProvider.archive({
                command: data.command,
                ...(data.command === "register" ? { actor } : {}),
                scope,
                ...(archivePin && data.command === "register"
                  ? { pin: { target: archivePin.target, root: archivePin.root } }
                  : {}),
              }),
              "replica_checkpoint_read"
            ),
            scope
          );
          checkArchiveTarget();
          if (
            (archiveTarget !== undefined && value.target !== archiveTarget) ||
            value.committed?.root !== archivePin?.root ||
            ((registered || data.command === "register") && !value.members.includes(actor))
          )
            throw new Error("REPLICA_ARCHIVE_INVALID: 归档与当前配对或登记不符");
          verifiedHead = true;
          archiveTarget = value.target;
          checkpoint = value.checkpoint;
          registered ||= data.command === "register";
          reply({ type: "nativeReply", id: data.id, ok: true, value });
          return;
        }
        if (data.type === "rollups" || data.type === "joinSchema") {
          if (
            frozenOptions.bootstrap !== "join" ||
            !checkpointProvider?.list ||
            frozenOptions.protocolEpoch < 1
          )
            throw new Error("REPLICA_REQUEST_INVALID: 工作线程未登记滚动读取");
          const epoch =
            data.type === "rollups" && data.protocolEpoch !== undefined
              ? data.protocolEpoch
              : frozenOptions.protocolEpoch;
          if (
            !replicaJoinRollupEpochs(
              frozenOptions.protocolEpoch,
              frozenOptions.compatibleReadEpochs
            ).includes(epoch)
          )
            throw new Error("REPLICA_REQUEST_INVALID");
          const scope = {
            source: frozen.configuration.sourceId,
            epoch: frozen.configuration.epoch,
            protocolEpoch: epoch,
          };
          if (
            data.type === "rollups" &&
            data.after !== undefined &&
            (typeof data.after !== "string" || !data.after || data.after.length > 4096)
          )
            throw new Error("REPLICA_REQUEST_INVALID");
          const value =
            data.type === "rollups"
              ? await trackLibraryRequest(
                  readReplicaRollupListPage(rollupReader, scope, data.after),
                  "replica_rollup_list"
                )
              : await trackLibraryRequest(
                  assertReplicaJoinSchema(
                    checkpointProvider,
                    frozenOptions.profileAnchor ?? {
                      sourceId: scope.source,
                      epoch: scope.epoch,
                      schemaRevision: frozenOptions.schemaRevision,
                      profileHash: frozen.configuration.profileHash,
                    },
                    frozen.configuration.profileHash,
                    frozenOptions.schemaRevision,
                    scope.protocolEpoch,
                    frozenOptions.compatibleReadEpochs
                  ),
                  "replica_join_schema"
                );
          active();
          reply({ type: "nativeReply", id: data.id, ok: true, value });
          return;
        }
        if (data.type === "checkpoint") {
          if (
            frozenOptions.bootstrap !== "join" ||
            !checkpointProvider ||
            typeof data.name !== "string"
          )
            throw new Error("REPLICA_REQUEST_INVALID: 工作线程未登记检查点读取");
          const anchor = frozenOptions.profileAnchor;
          const libraryRoot = libraryObjectRoot(
            frozen.configuration.sourceId,
            frozen.configuration.epoch
          );
          const history = anchor?.schemaHistory
            ? data.name ===
              schemaHistoryObjectName(
                frozen.configuration.sourceId,
                frozen.configuration.epoch,
                anchor.schemaHistory
              )
            : archivePin &&
              anchor &&
              anchor.profileHash !== frozen.configuration.profileHash &&
              data.name === libraryRoot + "profiles/" + anchor.profileHash + ".bin";
          if (archivePin) {
            checkArchiveTarget();
            if (!verifiedHead) throw new Error("REPLICA_REQUEST_INVALID");
          }
          if (archivePin && !history) {
            const scope = {
              source: frozen.configuration.sourceId,
              epoch: frozen.configuration.epoch,
            };
            assertArchiveObject(scope, data.name);
            if (
              data.name.includes("/roots/")
                ? !data.name.endsWith("/" + archivePin.root + ".bin")
                : !registered
            )
              throw new Error("REPLICA_REQUEST_INVALID");
            const value = await trackLibraryRequest(
              checkpointProvider.get(data.name),
              "replica_checkpoint_read"
            );
            checkArchiveTarget();
            assertArchiveObject(scope, data.name, value);
            reply({ type: "nativeReply", id: data.id, ok: true, value });
            return;
          }
          const origin = anchor?.dataScope ?? {
            schemaRevision: anchor?.schemaRevision ?? frozenOptions.schemaRevision,
            profile: anchor?.profileHash ?? frozen.configuration.profileHash,
          };

          const prefixes = [
            replicaCheckpointPrefix(libraryRoot, origin, frozenOptions.protocolEpoch ?? 1),
          ];
          const prefix = prefixes.find(prefix => data.name.startsWith(prefix));
          const tail = prefix ? data.name.slice(prefix.length) : "";
          const fieldPrefix = `${libraryRoot}data/epoch-${frozenOptions.protocolEpoch ?? 1}/fields/`;
          const field =
            data.name.startsWith(fieldPrefix) &&
            /^(?:chunks|pages|roots)\/[a-f0-9]{64}\.bin$/.test(data.name.slice(fieldPrefix.length));
          const rollupPrefix = replicaJoinRollupEpochs(
            frozenOptions.protocolEpoch,
            frozenOptions.compatibleReadEpochs
          )
            .map(protocolEpoch =>
              replicaRollupObjectRoot({
                source: frozen.configuration.sourceId,
                epoch: frozen.configuration.epoch,
                protocolEpoch,
              })
            )
            .find(prefix => data.name.startsWith(prefix));
          const rollup =
            rollupPrefix && data.name.startsWith(rollupPrefix)
              ? data.name.slice(rollupPrefix.length)
              : undefined;
          const rollupManifest =
            rollup !== undefined && /^manifests\/[a-f0-9]{64}\.json$/.test(rollup);
          const rollupPart = rollup !== undefined && /^parts\/[a-f0-9]{64}\.bin$/.test(rollup);
          if (
            !history &&
            !field &&
            !rollupManifest &&
            !rollupPart &&
            tail !== "checkpoint.json" &&
            !/^checkpoint-parts\/[a-f0-9]{64}\.bin$/.test(tail)
          )
            throw new Error("REPLICA_REQUEST_INVALID: 检查点请求越出资料库范围");
          const value = await trackLibraryRequest(
            checkpointProvider.get(data.name),
            "replica_checkpoint_read"
          );
          if (archivePin) checkArchiveTarget();
          else active();
          if (
            value !== undefined &&
            (!(value instanceof Uint8Array) ||
              value.byteLength >
                (field
                  ? 1
                  : history
                    ? 64
                    : rollupPart
                      ? 128
                      : rollupManifest || tail === "checkpoint.json"
                        ? 4
                        : 16) *
                  1024 *
                  1024)
          )
            throw new Error("REPLICA_CAPACITY: 检查点字节超过预算或格式无效");
          reply({ type: "nativeReply", id: data.id, ok: true, value });
          return;
        }
        if (data.command === "replica_storage") {
          if (storageTask) throw new Error("REPLICA_STORAGE_BUSY");
          storageTask = crypto.randomUUID();
          const opened = await trackLibraryRequest(
            transport<{ token: string }>("replica_storage", {
              payload: {
                scope: frozen,
                task: storageTask,
                command: archiveOnly ? "archive" : "open",
                protocol: frozenOptions.protocolEpoch ?? 1,
              },
            }),
            "replica_storage"
          );
          active();
          const url = convertFileSrc("io", "tauplan");
          if (!url) throw new Error("REPLICA_STORAGE_UNAVAILABLE");
          reply({
            type: "nativeReply",
            id: data.id,
            ok: true,
            value: { token: opened.token, url },
          });
          return;
        }
        if (
          archiveOnly &&
          !snapshotCommands.has(data.command) &&
          !(publication?.resume && data.command === "replica_changeset_transfer")
        )
          throw new Error("REPLICA_REQUEST_INVALID: 归档线程只允许读取独立快照");
        if (!nativeCommands.has(data.command))
          throw new Error("REPLICA_REQUEST_INVALID: 工作线程原生命令无效");
        if (
          (data.command === "replica_upgrade" && mode !== "upgrade") ||
          (mode === "upgrade" &&
            data.command !== "replica_upgrade" &&
            data.command !== "replica_changeset_transfer" &&
            !data.command.startsWith("replica_capture_") &&
            !snapshotCommands.has(data.command))
        )
          throw new Error("REPLICA_REQUEST_INVALID: 升级线程不能执行其他宿主命令");
        if (
          mode === "bootstrap" &&
          data.command !== "replica_bootstrap_observe" &&
          data.command !== "replica_bootstrap_commit" &&
          data.command !== "replica_changeset_transfer" &&
          !snapshotCommands.has(data.command)
        )
          throw new Error("REPLICA_REQUEST_INVALID: 独立候选只允许基线观察与提交");
        const incoming = data.args.payload;
        if (!incoming || typeof incoming !== "object")
          throw new Error("REPLICA_REQUEST_INVALID: 原生请求无效");
        if (data.command === "replica_endpoint") {
          const request = Reflect.get(incoming, "request");
          const receipt = request && typeof request === "object" && Reflect.get(request, "receipt");
          if (
            receipt &&
            (mode !== "open" ||
              typeof receipt !== "object" ||
              !snapshotScopes.has(Reflect.get(receipt, "id")) ||
              snapshotScopes.get(Reflect.get(receipt, "id"))?.purpose === "archive")
          )
            throw new Error("REPLICA_REQUEST_INVALID: 提交回执不属于当前线程");
        }
        if (
          (data.command === "replica_bootstrap_observe" ||
            data.command === "replica_bootstrap_commit") &&
          !frozenOptions.bootstrap &&
          mode !== "upgrade"
        )
          throw new Error("REPLICA_REQUEST_INVALID: 普通恢复不能重新登记基线");
        if (
          data.command === "replica_bootstrap_commit" &&
          ((frozenOptions.bootstrap === "join") !== Object.hasOwn(incoming, "join") ||
            (frozenOptions.archiveJoin && !registered))
        )
          throw new Error("REPLICA_REQUEST_INVALID: 基线候选与登记模式不符");
        let uploadScope: MobileCaptureScope | undefined;
        let joinUpload = false;
        let archiveUpload: unknown;
        if (data.command === "replica_changeset_transfer") {
          const command = Reflect.get(incoming, "command");
          if (!["open", "write", "commit", "release"].includes(command))
            throw new Error("REPLICA_REQUEST_INVALID: 变化流命令无效");
          if (command === "open") {
            const target = Reflect.get(incoming, "target");
            const kind =
              target && typeof target === "object" ? Reflect.get(target, "kind") : undefined;
            if (archiveOnly) {
              if (
                !publication?.resume ||
                kind !== "archive" ||
                !archiveStamp ||
                !archiveTask ||
                archiveStamp !== Reflect.get(incoming, "expected") ||
                uploadScopes.size
              )
                throw new Error("REPLICA_REQUEST_INVALID: 归档变化流不属于当前副本");
              const witness = Reflect.get(target as object, "witness");
              const {
                parent: root,
                target: service,
                checkpoint,
                covered,
              } = publication.resume.state;
              archiveUpload = {
                ...incoming,
                scope: frozen,
                target: {
                  kind: "archive",
                  job: archiveTask,
                  proof: {
                    root,
                    target: service,
                    checkpoint,
                    covered,
                    collect: publication.resume.collect,
                    witness,
                  },
                },
              };
              uploadScopes.set(archiveTask, frozen);
            }
            const capture = kind === "capture" && mode !== "bootstrap";
            const receive = kind === "receive" && mode === "open";
            const upgrade = kind === "upgrade" && mode === "upgrade";
            const bootstrap =
              kind === "bootstrap" && mode !== "upgrade" && Boolean(frozenOptions.bootstrap);
            if (!archiveUpload && !capture && !receive && !upgrade && !bootstrap)
              throw new Error("REPLICA_REQUEST_INVALID: 变化流用途越出线程范围");
            if (
              bootstrap &&
              ((frozenOptions.bootstrap === "join") !== Object.hasOwn(target as object, "join") ||
                (frozenOptions.archiveJoin && !registered))
            )
              throw new Error("REPLICA_REQUEST_INVALID: 变化流与登记模式不符");
            uploadScope = capture ? captureScope : frozen;
            joinUpload = bootstrap && frozenOptions.bootstrap === "join";
          } else {
            const id = Reflect.get(incoming, "id");
            if (typeof id !== "string" || !uploadScopes.has(id))
              throw new Error("REPLICA_REQUEST_INVALID: 变化流不属于当前线程");
            uploadScope = uploadScopes.get(id);
          }
        }
        let snapshotScope: MobileCaptureScope | undefined;
        let snapshotPayload: unknown;
        if (data.command === "replica_resource_gc") {
          const witness = Reflect.get(incoming, "witness"),
            id = witness && typeof witness === "object" ? Reflect.get(witness, "id") : undefined;
          const lease = typeof id === "string" ? snapshotScopes.get(id) : undefined;
          if (mode !== "open" || lease?.purpose !== "retention")
            throw new Error("REPLICA_REQUEST_INVALID: 回收见证不属于当前线程");
          snapshotPayload = {
            witness: {
              scope: lease.scope,
              id,
              stamp: Reflect.get(witness, "stamp"),
              mainStamp: Reflect.get(witness, "mainStamp"),
            },
            action: Reflect.get(incoming, "action"),
            plan: Reflect.get(incoming, "plan"),
            roots: Reflect.get(incoming, "roots"),
            pins: Reflect.get(incoming, "pins"),
          };
        }
        if (snapshotCommands.has(data.command)) {
          const id = Reflect.get(incoming, "id");
          if (data.command === "replica_snapshot_open") {
            const purpose = Reflect.get(incoming, "purpose");
            if (
              ![
                "bootstrap",
                "capture",
                "receive",
                "upgrade",
                "upgradeCapture",
                "archive",
                "retention",
              ].includes(purpose) ||
              ((purpose === "retention" || purpose === "archive") && mode !== "open") ||
              archiveOnly !== (purpose === "archive") ||
              ((purpose === "upgrade" || purpose === "upgradeCapture") && mode !== "upgrade") ||
              (purpose === "bootstrap" && !frozenOptions.bootstrap) ||
              (mode === "bootstrap" && purpose !== "bootstrap") ||
              (mode === "upgrade" && !["capture", "upgrade", "upgradeCapture"].includes(purpose))
            )
              throw new Error("REPLICA_REQUEST_INVALID: 快照用途越出线程范围");
            snapshotScope = purpose === "capture" ? captureScope : frozen;
            if (archiveOnly) {
              if (archiveTask) throw new Error("REPLICA_SNAPSHOT_INVALID");
              // 先记录私有租约，原生已创建但回执丢失时也能单独清理。
              archiveTask = crypto.randomUUID();
              snapshotScopes.set(archiveTask, { scope: frozen, purpose });
              snapshotPayload = { scope: frozen, purpose: { archive: archiveTask } };
            } else snapshotPayload = { scope: snapshotScope, purpose };
          } else {
            const lease = typeof id === "string" ? snapshotScopes.get(id) : undefined;
            if (!lease) throw new Error("REPLICA_REQUEST_INVALID: 快照不属于当前线程");
            if (
              lease.purpose === "archive" &&
              data.command !== "replica_snapshot_release" &&
              (data.command !== "replica_snapshot_read" ||
                Reflect.get(incoming, "consume") === true)
            )
              throw new Error("REPLICA_REQUEST_INVALID: 归档快照只允许读取和释放");
            snapshotScope = lease.scope;
            // 升级只能沿原租约读取捕获前值。新规则回执由原生提交事务签发。
            if (
              data.command === "replica_snapshot_receipt" &&
              mode !== "open" &&
              !(
                mode === "upgrade" &&
                snapshotScope?.configuration.profileHash === frozen.configuration.profileHash &&
                Reflect.get(incoming, "save") === undefined &&
                !Reflect.get(incoming, "partial") &&
                !Reflect.get(incoming, "blocked")
              )
            )
              throw new Error("REPLICA_REQUEST_INVALID: 升级不能改写核验回执");
            snapshotPayload =
              data.command === "replica_snapshot_receipt"
                ? {
                    scope: snapshotScope,
                    id,
                    expected: Reflect.get(incoming, "expected"),
                    context: Reflect.get(incoming, "context"),
                    save: Reflect.get(incoming, "save"),
                    partial: Reflect.get(incoming, "partial") === true,
                    blocked: Reflect.get(incoming, "blocked") === true,
                  }
                : data.command === "replica_snapshot_read"
                  ? {
                      scope: snapshotScope,
                      id,
                      offset: Reflect.get(incoming, "offset"),
                      length: Reflect.get(incoming, "length"),
                      consume: mode === "upgrade" && Reflect.get(incoming, "consume") === true,
                    }
                  : data.command === "replica_snapshot_check"
                    ? {
                        scope: snapshotScope,
                        id,
                        stamp: Reflect.get(incoming, "stamp"),
                        mainStamp: Reflect.get(incoming, "mainStamp"),
                      }
                    : { scope: snapshotScope, id };
          }
        }
        const payload =
          archiveUpload ??
          (uploadScope ? { ...incoming, scope: uploadScope } : undefined) ??
          snapshotPayload ??
          (data.command === "replica_upgrade"
            ? Reflect.get(incoming, "command") === "replay" &&
              snapshotScopes.has(Reflect.get(incoming, "id"))
              ? {
                  command: "replay",
                  scope: frozen,
                  id: Reflect.get(incoming, "id"),
                  step: Reflect.get(incoming, "step"),
                }
              : Reflect.get(incoming, "command") === "materials"
                ? {
                    command: "materials",
                    scope: frozen,
                    profiles: [frozen.configuration.profileHash],
                  }
                : Reflect.get(incoming, "command") === "addColumn"
                  ? { command: "addColumn", scope: frozen, plan: Reflect.get(incoming, "plan") }
                  : Reflect.get(incoming, "command") === "preview"
                    ? { command: "preview", scope: frozen }
                    : Reflect.get(incoming, "command") === "commit" &&
                        Reflect.get(incoming, "request") &&
                        typeof Reflect.get(incoming, "request") === "object"
                      ? {
                          command: "commit",
                          request: { ...Reflect.get(incoming, "request"), scope: frozen },
                        }
                      : (() => {
                          throw new Error("REPLICA_REQUEST_INVALID: 升级请求无效");
                        })()
            : data.command === "replica_capture_registration"
              ? { ...frozen, ...(frozenOptions.profile ? { profile: frozenOptions.profile } : {}) }
              : data.command === "replica_bootstrap_observe"
                ? frozen
                : data.command === "replica_capture_observe" ||
                    data.command === "replica_capture_snapshot"
                  ? captureScope
                  : data.command === "replica_capture_extend"
                    ? { ...incoming, scope: frozen, previous: captureScope.configuration }
                    : {
                        ...incoming,
                        scope:
                          data.command === "replica_endpoint" ||
                          data.command === "replica_bootstrap_commit"
                            ? frozen
                            : captureScope,
                      });
        const started = performance.now();
        const trackSnapshot = data.command === "replica_snapshot_open";
        const trackCommit =
          data.command === "replica_changeset_transfer" &&
          Reflect.get(incoming, "command") === "commit";
        // 普通配对下载期间服务可能已切换，直接提交和分块提交都须在安装前复核。
        if (
          frozenOptions.bootstrap === "join" &&
          !frozenOptions.archiveJoin &&
          (data.command === "replica_bootstrap_commit" ||
            (trackCommit && joinUploads.has(Reflect.get(incoming, "id"))))
        ) {
          await checkpointProvider?.guardArchiveJoin?.();
          active();
        }
        const invokeRequest = () =>
          trackLibraryRequest(transport<unknown>(data.command, { payload }), data.command);
        let value: unknown;
        if (trackCommit && publication?.resume) {
          const { context, provider, resume } = publication;
          const { state } = resume;
          await context.yieldToSync?.();
          active();
          const current = await readReplicaArchive(provider, state);
          active();
          if (
            !current?.committed ||
            current.revision !== state.revision ||
            current.target !== state.target ||
            current.parent !== state.parent ||
            JSON.stringify(current.members) !== JSON.stringify(state.members) ||
            !current.members.includes(frozen.configuration.actor)
          )
            throw new Error("REPLICA_ARCHIVE_CHANGED");
          const commit = async () => {
            active();
            try {
              return await invokeRequest();
            } finally {
              // 回执丢失也必须重新读取主库，不依据消息结果沿用旧起点。
              await resume.reset();
            }
          };
          value = context.exclusive ? await context.exclusive(commit) : await commit();
        } else value = await invokeRequest();
        if (
          data.command === "replica_capture_observe" &&
          value &&
          typeof value === "object" &&
          Reflect.get(value, "pending") === true &&
          waitForContent &&
          (await waitForContent())
        ) {
          // 等待期间原生水位已经可能变化。只使用重新读取的队列和水位，后续仍由原生提交复核。
          active();
          value = await invokeRequest();
        }
        if (data.command === "replica_capture_observe" && value && typeof value === "object") {
          if (Reflect.get(value, "pending") === true) {
            const remaining: unknown = Reflect.get(value, "pendingBatches");
            const known =
              typeof remaining === "number" && Number.isSafeInteger(remaining) && remaining > 0;
            if (known || remaining === null)
              diagnostics.changed("capture", "summary", {
                step: "capture-queue",
                pending: known ? remaining : undefined,
                reason: known ? undefined : "capture-count-limited",
                role: "source",
              });
            const task = pending.values().next().value;
            const report =
              task?.method === "open" || task?.method === "upgrade" ? onProgress : task?.progress;
            report?.({
              stage: "preparing-local",
              completed: converted,
              total: known ? converted + remaining : captureTotal,
            });
          } else converted = 0;
        }
        if (trackSnapshot || trackCommit) {
          const bytes =
            trackSnapshot && value && typeof value === "object"
              ? Reflect.get(value, "bytes")
              : undefined;
          diagnostics.emit(trackSnapshot ? "plan" : "commit", "summary", {
            reason: trackSnapshot ? "storage-snapshot" : "storage-commit",
            durationMs: performance.now() - started,
            bytes: typeof bytes === "number" ? bytes : undefined,
          });
        }
        if (data.command === "replica_changeset_transfer") {
          if (Reflect.get(incoming, "command") === "open" && uploadScope) {
            const id = value && typeof value === "object" ? Reflect.get(value, "id") : undefined;
            if (
              typeof id !== "string" ||
              !/^[a-f0-9-]{36}$/.test(id) ||
              (archiveOnly && id !== archiveTask)
            )
              throw new Error("REPLICA_REPLY_INVALID: 变化流暂存身份无效");
            uploadScopes.set(id, structuredClone(uploadScope));
            if (joinUpload) joinUploads.add(id);
          } else if (Reflect.get(incoming, "command") === "release") {
            const id = String(Reflect.get(incoming, "id"));
            uploadScopes.delete(id);
            joinUploads.delete(id);
          }
        }
        if (
          data.command === "replica_snapshot_open" &&
          snapshotScope &&
          value &&
          typeof value === "object" &&
          ["snapshot", "pages"].includes(Reflect.get(value, "status"))
        ) {
          const id = Reflect.get(value, "id");
          if (
            typeof id !== "string" ||
            !/^[a-f0-9-]{36}$/.test(id) ||
            (archiveOnly && id !== archiveTask)
          )
            throw new Error("REPLICA_REPLY_INVALID: 快照身份无效");
          if (archiveOnly) archiveStamp = Reflect.get(value, "stamp");
          snapshotScopes.set(id, {
            scope: structuredClone(snapshotScope),
            purpose: Reflect.get(incoming, "purpose"),
          });
          if (
            (Reflect.get(value, "status") === "pages" ||
              (mode === "upgrade" && transport === invoke)) &&
            !Reflect.has(value, "url")
          )
            Reflect.set(value, "url", convertFileSrc("io", "taupages"));
        } else if (data.command === "replica_snapshot_release")
          snapshotScopes.delete(String(Reflect.get(incoming, "id")));
        active();
        if (data.command === "replica_capture_registration")
          captureScope = {
            ...frozen,
            configuration: readCaptureRegistration(
              value,
              frozen.configuration,
              frozenOptions.policies
            ).configuration,
          };
        else if (data.command === "replica_capture_extend" && typeof value === "string")
          captureScope = frozen;
        reply({ type: "nativeReply", id: data.id, ok: true, value });
      } catch (error) {
        reply({
          type: "nativeReply",
          id: data.id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    native.add(operation);
    void operation
      .finally(() => native.delete(operation))
      .catch(error =>
        terminate(
          error instanceof Error ? error : new Error("REPLICA_REPLY_INVALID: 原生回执无法交付")
        )
      );
  };
  const close = () =>
    (closing ??= (async () => {
      terminate(new Error("REPLICA_CLOSED: 规划工作线程已关闭"));
      await Promise.allSettled([...native]);
      const owners = new Map(
        [
          frozen,
          captureScope,
          ...Array.from(snapshotScopes.values(), lease => lease.scope),
          ...uploadScopes.values(),
        ].map(owner => [JSON.stringify(owner), owner] as const)
      );
      // open成功但回执丢失时没有ID，排空后按原拥有者回收，后继线程仍等待本次关闭。
      const released = await Promise.allSettled([
        ...(storageTask
          ? [
              trackLibraryRequest(
                transport("replica_storage", {
                  payload: { scope: frozen, command: "close", task: storageTask },
                }),
                "replica_storage"
              ),
            ]
          : []),
        ...(archiveOnly
          ? Array.from(uploadScopes, ([id, scope]) =>
              trackLibraryRequest(
                transport("replica_changeset_transfer", {
                  payload: { scope, command: "release", id },
                }),
                "replica_changeset_transfer"
              )
            )
          : []),
        ...(archiveOnly
          ? Array.from(snapshotScopes, ([id, lease]) =>
              trackLibraryRequest(
                transport("replica_snapshot_release", { payload: { scope: lease.scope, id } }),
                "replica_snapshot_release"
              )
            )
          : [...owners.values()].flatMap(owner => [
              trackLibraryRequest(
                transport("replica_snapshot_release", { payload: { scope: owner } }),
                "replica_snapshot_release"
              ),
              ...(frozenOptions.bootstrap ||
              mode === "upgrade" ||
              (frozenOptions.protocolEpoch ?? 1) >= 1
                ? [
                    trackLibraryRequest(
                      transport("replica_changeset_transfer", {
                        payload: { command: "release", scope: owner },
                      }),
                      "replica_changeset_transfer"
                    ),
                  ]
                : []),
            ])),
      ]);
      for (const result of released) if (result.status === "rejected") throw result.reason;
      snapshotScopes.clear();
      uploadScopes.clear();
      if (storageTask) {
        diagnostics.emit("plan", "stop", { reason: "storage-cleanup", state: "closed" });
        return;
      }
      if (typeof navigator !== "undefined" && navigator.storage?.getDirectory) {
        try {
          const root = await navigator.storage.getDirectory();
          for (const directory of archiveOnly
            ? [replicaPlanningDirectory(frozen, true), replicaChangesDirectory(frozen, true)]
            : [
                replicaPlanningDirectory(frozen),
                replicaPlanningDirectory(frozen) + "-pages",
                replicaChangesDirectory(frozen),
              ]) {
            await removeReplicaWorkerDirectory(root, directory);
          }
        } catch (error) {
          if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
        }
      }
    })());
  return {
    request,
    async verifyLocal(signal: AbortSignal) {
      signal.throwIfAborted();
      const interrupt = () =>
        worker.postMessage({ type: "interruptVerification" } satisfies InterruptVerification);
      signal.addEventListener("abort", interrupt, { once: true });
      try {
        await request("verifyLocal", undefined);
      } finally {
        signal.removeEventListener("abort", interrupt);
      }
    },
    close,
    active,
    listeners,
    scope: frozen,
    options: frozenOptions,
    get closed() {
      return closed;
    },
  };
}
export async function createMobileReplicaWorker(
  ...args: Parameters<typeof openMobileReplicaWorker>
) {
  const [scope, options, check, transport = invoke, signal] = args;
  if (options.bootstrap !== "create") return openMobileReplicaWorker(...args);
  const { openWithHistoryRecovery } = await import("../content-history-recovery");
  return openWithHistoryRecovery(
    () => openMobileReplicaWorker(...args),
    scope,
    transport,
    () => {
      signal?.throwIfAborted();
      check();
    }
  );
}

export function mobileReplicaArchive(
  scope: MobileCaptureScope,
  options: WorkerReplicaOptions,
  worker: Awaited<ReturnType<typeof createMobileReplicaWorker>>,
  provider: ReplicaObjectProvider,
  schemaRevision: number,
  signal: AbortSignal,
  diagnostics?: ReplicaDiagnostics,
  transport: ReplicaInvoke = invoke
): ReplicaArchiveMaintenance {
  const active = () => {
    signal.throwIfAborted();
    if (worker.closed || !isMobileForeground()) throw new DOMException("归档已暂停", "AbortError");
  };
  const install = async (
    state: ReplicaArchiveState,
    context: ReplicaMaintenanceContext,
    collect: boolean
  ) => {
    await context.yieldToSync?.();
    active();
    context.check();
    const prior = await worker.endpoint.archiveStart?.();
    if (
      !state.committed ||
      state.schemaRevision !== schemaRevision ||
      (collect ? prior?.root !== state.parent || prior.cleaned : prior?.root === state.parent)
    )
      return;
    const target = provider.targetIdentity;
    const check = () => {
      active();
      context.check();
      if (provider.targetIdentity !== target || provider.isCurrent?.() === false)
        throw new Error("REPLICA_ARCHIVE_CHANGED");
    };
    await buildMobileReplicaSnapshot(scope, options, check, signal, diagnostics, transport, {
      task: state.committed.task,
      provider,
      context,
      resume: { state, collect, reset: worker.resetArchivePlanning },
    });
  };
  return {
    resume: (state, context) => install(state, context, false),
    collect: (state, context) => install(state, context, true),
    async inspect(state, context) {
      active();
      context.check();
      if (!state.task && localReplayTasks.has(replicaPlanningDirectory(scope, true))) return;
      const inspection = await worker.inspectArchive(state);
      if (inspection && !state.task && state.members.length > 1) {
        // 给同时在线的电脑先领取的机会，手机单独使用或恢复已有任务无需等待。
        await new Promise(resolve => setTimeout(resolve, 1000));
        active();
        context.check();
      }
      return inspection;
    },
    async build(task, check, context) {
      const { sourceId, epoch, actor, profileHash } = scope.configuration;
      if (
        task.source !== sourceId ||
        task.epoch !== epoch ||
        task.profile !== profileHash ||
        task.owner !== actor ||
        task.schemaRevision !== schemaRevision
      )
        return;
      return buildMobileReplicaSnapshot(
        scope,
        options,
        () => {
          active();
          check();
        },
        signal,
        diagnostics,
        transport,
        { task, provider, context }
      );
    },
  };
}

const localReplayTasks = new Set<string>();
export async function buildMobileLocalReplay(
  scope: MobileCaptureScope,
  options: WorkerReplicaOptions,
  check: () => void,
  signal: AbortSignal,
  diagnostics?: ReplicaDiagnostics,
  transport: ReplicaInvoke = invoke
): Promise<string | undefined> {
  return buildMobileReplicaSnapshot(scope, options, check, signal, diagnostics, transport);
}

async function buildMobileReplicaSnapshot(
  scope: MobileCaptureScope,
  options: WorkerReplicaOptions,
  check: () => void,
  signal: AbortSignal,
  diagnostics: ReplicaDiagnostics | undefined,
  transport: ReplicaInvoke,
  publication?: ArchivePublication
): Promise<string | undefined> {
  if (mainReplicaProtocolOptions().protocolEpoch >= 2) return;
  const directory = replicaPlanningDirectory(scope, true);
  if (localReplayTasks.has(directory)) throw new Error("REPLICA_STORAGE_BUSY");
  localReplayTasks.add(directory);
  try {
    const client = await createWorkerClient(
      "open",
      scope,
      { ...options, bootstrap: undefined },
      check,
      transport,
      signal,
      undefined,
      diagnostics,
      undefined,
      undefined,
      true,
      publication
    );
    try {
      return await client.request("buildArchive", {
        scope: client.scope,
        options: client.options,
        task: publication?.task,
        resume: publication?.resume?.state,
        collect: publication?.resume?.collect,
      });
    } finally {
      await client.close();
    }
  } finally {
    localReplayTasks.delete(directory);
  }
}

async function openMobileReplicaWorker(
  scope: MobileCaptureScope,
  options: WorkerReplicaOptions,
  check: () => void,
  transport: ReplicaInvoke = invoke,
  signal?: AbortSignal,
  checkpointProvider?: ReplicaJoinObjectProvider,
  diagnostics = new ReplicaDiagnostics({
    source: scope.configuration.sourceId,
    epoch: scope.configuration.epoch,
    actor: scope.configuration.actor,
  }),
  onProgress?: ReplicaProgressListener,
  waitForContent?: () => Promise<boolean>,
  localReplay?: string
) {
  const client = await createWorkerClient(
    "open",
    scope,
    options,
    check,
    transport,
    signal,
    checkpointProvider,
    diagnostics,
    onProgress,
    waitForContent
  );
  const { request, close, active, listeners } = client;
  try {
    const opened = await request("open", {
      scope: client.scope,
      options: client.options,
      localReplay,
    });
    const checkpointSource = async (
      kind: WorkerReplicaCalls["checkpointDescribe"]["input"]
    ): Promise<ReplicaCheckpointSource> => {
      // 滚动接收只核对头，未开始迭代的生成器不会运行 finally。
      const expected = await request("checkpointDescribe", kind);
      return {
        ...expected,
        pages: (async function* () {
          const stream = await request("checkpointOpen", { kind, expected });
          try {
            for (;;) {
              const next = await request("checkpointNext", stream);
              if (next.done) return;
              yield next.value;
            }
          } finally {
            if (!client.closed) await request("checkpointClose", stream);
          }
        })(),
      };
    };
    const endpoint: ReplicaEndpoint & {
      readonly historyCollection: ReplicaHistoryGcPort;
      rows(sql: string): Promise<Record<string, unknown>[]>;
      refreshProjections(): Promise<void>;
      prepareReferenceTarget(target: string): Promise<void>;
      retentionRoots(
        target: string
      ): Promise<import("@tau/database-replication/retention-roots").ReplicaRetentionRoots>;
      resourceGcParticipation(
        input: WorkerReplicaCalls["resourceGcParticipation"]["input"]
      ): Promise<WorkerReplicaCalls["resourceGcParticipation"]["output"]>;
      resourceGcScope(): Promise<WorkerReplicaCalls["resourceGcScope"]["output"]>;
      fieldOriginal(
        input: WorkerReplicaCalls["fieldOriginal"]["input"]
      ): Promise<WorkerReplicaCalls["fieldOriginal"]["output"]>;
      resourceGcProbe(bytes: Uint8Array): Promise<WorkerReplicaCalls["resourceGcProbe"]["output"]>;
    } = {
      ...opened,
      protocolEpoch: opened.protocolEpoch ?? 1,
      setDiagnosticRound: round => request("diagnosticRound", round),
      receive: (bytes, sourceProtocolEpoch) => request("receive", { bytes, sourceProtocolEpoch }),
      receiveBatch: (frames, sourceProtocolEpoch) =>
        request("receiveBatch", { frames, sourceProtocolEpoch }),
      retryRejectedInputs: (mode = "continue") => request("retryRejectedInputs", mode),
      reconcile: (progress, replay) => request("reconcile", replay, progress),
      historyCollection: {
        observe: () => request("historyGcObserve", undefined),
        propose: ids => request("historyGcPropose", ids),
        probe: bytes => request("historyGcProbe", bytes),
        committed: input => request("historyGcCommitted", input),
        participate: input => request("historyGcParticipate", input),
        execute: input => request("historyGcExecute", input),
        accept: input => request("historyGcAccept", input),
        restore: input => request("historyGcRestore", input),
      },
      retentionRoots: target => request("retentionRoots", target),
      fieldOriginal: input => request("fieldOriginal", input),
      resourceGcParticipation: input => request("resourceGcParticipation", input),
      resourceGcScope: () => request("resourceGcScope", undefined),
      resourceGcProbe: bytes => request("resourceGcProbe", bytes),
      resourceCollectionHeld: () => request("resourceCollectionHeld", undefined),
      admitMaintenancePublication: input => request("admitMaintenancePublication", input),
      prepareReferenceTarget: target => request("prepareReferenceTarget", target),
      frames: () => request("frames", undefined),
      framesPage: after => request("framesPage", after),
      schemaHistory: () => request("schemaHistory", undefined),
      readFieldObject: (kind, hash) => request("readFieldObject", { kind, hash }),
      writeFieldObject: (kind, hash, bytes) => request("writeFieldObject", { kind, hash, bytes }),
      schemaMaterial: () => request("schemaMaterial", undefined),
      acceptSchema: input => request("acceptSchema", input),
      localSequence: () => request("localSequence", undefined),
      peerPosition: () => request("peerPosition", undefined),
      rebuildRollupPage: input => request("rebuildRollupPage", input),
      archiveStart: () => request("archiveStart", undefined),
      rollupReceipt: options => request("rollupReceipt", options),
      adoptRollup: input => request("adoptRollup", input),
      indexRollupPart: input => request("indexRollupPart", input),
      archivedEncodings: input => request("archivedEncodings", input),
      preparePeerWatermark: input =>
        request("preparePeerWatermark", {
          ...input,
          deviceName: mobileDeviceName(getMobileSettingSnapshot()),
        }),
      peerView: mode => request("peerView", mode),
      peerRecords: () => request("peerRecords", undefined),
      knownPeerRecords: hashes => request("knownPeerRecords", hashes),
      receivePeerBatch: bytes => request("receivePeerBatch", bytes),
      receivePeer: bytes => request("receivePeer", bytes),
      confirmPeer: digest => request("confirmPeer", digest),
      retirePeer: actor => request("retirePeer", actor),
      knownEncodings: encodings => request("knownEncodings", encodings),
      backlog: () => request("backlog", undefined),
      prepareLocal: () => request("prepareLocal", undefined),
      settleLocal: () => request("settleLocal", undefined),
      flushPublications: () => request("flushPublications", undefined),
      refreshProjections: () => request("refreshProjections", undefined),
      rows: sql => request("rows", sql),
      onCommitted(listener) {
        active();
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      checkpointSource: () => checkpointSource("current"),
      publicationCheckpointSource: () => checkpointSource("publication"),
      transferReceipt: () => request("transferReceipt", undefined),
      confirmTransfer: receipt => request("confirmTransfer", receipt),
      checkpointPublicationReceipt: () => request("checkpointPublicationReceipt", undefined),
      confirmCheckpointPublication: receipt => request("confirmCheckpointPublication", receipt),
    };
    return {
      endpoint,
      get closed() {
        return client.closed;
      },
      rollupPages: {
        read: (slot: string, limit: number) => request("readRollupPage", { slot, limit }),
        write: (slot: string, bytes: Uint8Array) => request("writeRollupPage", { slot, bytes }),
        clear: () => request("clearRollupPages", undefined),
      },
      flushPageReceipt: (reason: WorkerReplicaCalls["flushPageReceipt"]["input"]) =>
        request("flushPageReceipt", reason),
      verifyLocal: client.verifyLocal,
      resetArchivePlanning: () => request("resetArchivePlanning", undefined),
      inspectArchive: (state: ReplicaArchiveState) => request("inspectArchive", state),
      setLocalReplay: (cache: string) => request("setLocalReplay", cache),
      diagnostics: () => request("diagnostics", undefined),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
export async function bootstrapMobileReplicaWorker(
  scope: MobileCaptureScope,
  options: Extract<
    WorkerReplicaOptions,
    {
      bootstrap: "join";
    }
  >,
  check: () => void,
  transport: ReplicaInvoke,
  checkpointProvider: ReplicaJoinObjectProvider,
  signal?: AbortSignal,
  onProgress?: ReplicaProgressListener
): Promise<void> {
  const client = await createWorkerClient(
    "bootstrap",
    scope,
    options,
    check,
    transport,
    signal,
    checkpointProvider,
    undefined,
    onProgress
  );
  try {
    if (client.options.bootstrap !== "join")
      throw new Error("REPLICA_JOIN_REQUIRED: 独立候选只接受加入基线");
    await client.request("bootstrap", { scope: client.scope, options: client.options });
  } finally {
    await client.close();
  }
}
export async function prepareOfflineCaptures(
  scope: MobileCaptureScope,
  options: WorkerReplicaOptions,
  check: () => void,
  signal: AbortSignal,
  diagnostics?: ReplicaDiagnostics,
  transport: ReplicaInvoke = invoke
) {
  check();
  if (!needsOriginalVerification(scope, options)) {
    if (signal.aborted) throw new Error("REPLICA_CLOSED: 本机整理已暂停");
    const pending = await trackLibraryRequest(
      transport<{ pending: boolean }>("replica_capture_observe", { payload: scope }),
      "replica_capture_observe"
    );
    check();
    if (pending?.pending === false) return;
  }
  const client = await createWorkerClient(
    "open",
    scope,
    { ...options, bootstrap: undefined },
    check,
    transport,
    signal,
    undefined,
    diagnostics
  );
  try {
    await client.request("prepareCaptured", { scope: client.scope, options: client.options });
  } finally {
    await client.close();
  }
}

export async function upgradeMobileReplicaWorker(
  scope: MobileCaptureScope,
  anchor: NonNullable<WorkerReplicaOptions["profileAnchor"]>,
  check: () => void,
  transport: ReplicaInvoke = invoke,
  policies?: WorkerReplicaCalls["upgrade"]["input"]["policies"],
  boundary?: WorkerReplicaCalls["upgrade"]["input"]["boundary"],
  signal?: AbortSignal,
  catalog?: WorkerReplicaCalls["upgrade"]["input"]["catalog"]
): Promise<WorkerReplicaCalls["upgrade"]["output"]> {
  const run = async (resumeHistory: boolean) => {
    const client = await createWorkerClient(
      "upgrade",
      scope,
      { policies: {} },
      check,
      transport,
      signal
    );
    try {
      return await client.request("upgrade", {
        scope: client.scope,
        anchor: structuredClone(anchor),
        policies,
        boundary,
        catalog,
        resumeHistory,
      });
    } finally {
      await client.close();
    }
  };
  const result = await run(false);
  if (result !== "resume-history") return result;
  // 先关闭旧队列的 WASM 与页缓存，再为历史回放分配独立工作线程。
  check();
  const resumed = await run(true);
  if (resumed === "resume-history") throw new Error("REPLICA_REPLY_INVALID");
  return resumed;
}

export async function previewMobileRepairWorker(
  input: WorkerReplicaCalls["previewRepair"]["input"],
  check: () => void
) {
  const client = await createWorkerClient("upgrade", input.scope, { policies: {} }, check);
  try {
    const preview = await client.request("previewRepair", {
      scope: client.scope,
      anchor: structuredClone(input.anchor),
    });
    check();
    return await trackLibraryRequest(
      invoke<{ token: string; affected: string[] }>("startup_recovery", {
        payload: { command: "previewRepair", scope: client.scope, ...preview },
      }),
      "startup_recovery"
    );
  } finally {
    await client.close();
  }
}

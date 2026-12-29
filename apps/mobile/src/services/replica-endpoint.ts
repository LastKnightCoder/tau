import { drainCapturedChanges } from "@tau/database-replication/capture-registration";
import { ReplayFields } from "./replica-worker/upgrade-storage";
import type { MobileCaptureStorage } from "./replica-worker/storage";
import {
  rewindIsolatedCapture,
  type CapturedSourceOptions,
} from "@tau/database-replication/captured-source";
import {
  PlannedReplicaEndpoint,
  type PlannedReplicaAccess,
} from "@tau/database-replication/planned-endpoint";
import { invoke } from "@tauri-apps/api/core";
import { trackLibraryRequest } from "./ipc-requests";
import {
  createMobileCapturePlanner,
  type MobileCaptureScope,
  type ReplicaInvoke,
} from "./replica-capture";
import { createMobileDeltaSpool, transferMobileReplicaChanges } from "./replica-changeset-transfer";
import {
  mobileHistoryFailure,
  openMobileReplicaFileSnapshot,
  stageMobileReplayPages,
} from "./replica-file-snapshot";
import {
  prepareMobileReplicaRetention,
  type MobileReplicaRetentionPorts,
} from "./replica-retention";

/** 来源队列先整理，再在锁外规划远端输入；原主库只接受短CAS安装。 */
export async function createMobileReplicaEndpoint(
  scope: MobileCaptureScope,
  options: Omit<CapturedSourceOptions, "configuration" | "createDriver">,
  check: () => void,
  transport: ReplicaInvoke = invoke,
  storage?: MobileCaptureStorage,
  retention?: MobileReplicaRetentionPorts,
  verifyOnly = false
) {
  const frozen = structuredClone(scope);
  const spools = storage?.spools;
  const overlay = storage?.overlay;
  let closed = false;
  const active = () => {
    if (closed) throw new Error("REPLICA_CLOSED: 复制端点已关闭");
    check();
  };
  const capture = await createMobileCapturePlanner(frozen, options, active, transport, storage);
  // 旧版登记预检可能需要读取发布历史，只在这次快照存活期间保留文件引用。
  let file: Awaited<ReturnType<NonNullable<typeof overlay>>> | undefined;
  let fields: ReplayFields | undefined;
  const endpoint = new PlannedReplicaEndpoint(
    {
      check: active,
      rewindIsolated: driver => rewindIsolatedCapture(driver, frozen.configuration),
      historyFailure: mobileHistoryFailure,
      checksPendingOnRead: true,
      ...(spools
        ? {
            stream: {
              create: () => createMobileDeltaSpool(spools),
              commit: ({
                expected,
                changes,
                sequences,
              }: Parameters<NonNullable<PlannedReplicaAccess["stream"]>["commit"]>[0]) =>
                transferMobileReplicaChanges(
                  frozen,
                  { expected, changes, target: { kind: "receive", sequences } },
                  transport
                ),
            },
          }
        : {}),
      ...(retention
        ? {
            retention: (token: string) =>
              prepareMobileReplicaRetention(
                frozen,
                token,
                options.policies,
                capture.runtime,
                transport,
                retention
              ),
          }
        : {}),
      ...(overlay
        ? {
            async openReplayFields(driver) {
              // 旧登记预检已有覆盖整个快照的字段文件，由端点统一释放。
              const scratch = file ?? (await overlay("capture"));
              const replay = fields ?? new ReplayFields(scratch, true);
              const pages = stageMobileReplayPages(driver, bytes => replay.stagePages(bytes));
              return {
                stage(row) {
                  pages?.check();
                  replay.stage(row);
                },
                check: () => replay.check(),
                close() {
                  pages?.close();
                  if (scratch !== file) scratch.close();
                },
              };
            },
            async openSnapshot() {
              if (verifyOnly && !fields) {
                file = await overlay("capture");
                fields = new ReplayFields(file);
              }
              const opened = await openMobileReplicaFileSnapshot(
                frozen,
                "receive",
                capture.runtime,
                active,
                transport,
                overlay
              );
              return { token: opened.stamp, driver: opened.driver };
            },
          }
        : {}),
      createDriver: image => capture.runtime.open(image),
      allocators: frozen.configuration.tables,
      async committed(input) {
        await capture.planner.advance(input);
      },
      async prepare(advance, previous) {
        await drainCapturedChanges(capture.planner, active, advance, previous);
      },
      async request(input) {
        active();
        const request = { ...input };
        delete request.crashBeforeCommit;
        const result = await trackLibraryRequest(
          transport<unknown>("replica_endpoint", { payload: { scope: frozen, request } }),
          "replica_endpoint"
        );
        active();
        return result;
      },
    },
    {
      source: frozen.configuration.sourceId,
      epoch: frozen.configuration.epoch,
      actor: frozen.configuration.actor,
    },
    options.policies,
    options.codecs,
    verifyOnly && overlay
      ? {
          ...capture.storeOptions,
          eventWindow: false,
          stageReplayFields(input) {
            if (!fields) throw new Error("REPLICA_PLANNING_REQUIRED");
            fields.stage(input);
          },
        }
      : capture.storeOptions
  );
  const close = async () => {
    closed = true;
    try {
      await endpoint.close();
    } finally {
      try {
        await capture.planner.close();
      } finally {
        file?.close();
      }
    }
  };
  try {
    if (verifyOnly) {
      await endpoint.verifyLocal();
      fields?.check();
    } else await endpoint.initialize();
  } catch (error) {
    await close().catch(cause =>
      options.storeOptions?.diagnostics?.emit(
        "plan",
        "stop",
        { reason: "storage-cleanup", outcome: "error" },
        cause
      )
    );
    throw error;
  }
  return {
    endpoint,
    flushPageReceipt: capture.storeOptions.pageSession?.receipts.flush,
    get diagnostics() {
      return {
        receive: endpoint.diagnostics,
        capture: capture.planner.diagnostics,
        replay: endpoint.replayDiagnostics,
      };
    },
    close,
  };
}

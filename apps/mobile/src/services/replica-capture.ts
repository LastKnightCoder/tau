import type { MobileCaptureStorage } from "./replica-worker/storage";
import wasmUrl from "@sqlite.org/sqlite-wasm/sqlite3.wasm?url";
import { Buffer } from "@tau/database-replication/bytes";
import {
  CapturedSourcePlanner,
  type CapturedSourceAccess,
  type CapturedSourceConfiguration,
  type CapturedSourceOptions,
  type CapturedSourceReceipt,
} from "@tau/database-replication/captured-source";
import { inlineCaptureRecovery } from "@tau/database-replication/main/inline-capture";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { invoke } from "@tauri-apps/api/core";
import { trackLibraryRequest } from "./ipc-requests";
import { createMobileDeltaSpool, transferMobileReplicaChanges } from "./replica-changeset-transfer";
import {
  createPageReceipts,
  openMobileReplicaFileSnapshot,
  pageReads,
} from "./replica-file-snapshot";

export interface MobileCaptureScope {
  readonly database: string;
  readonly configuration: CapturedSourceConfiguration;
}
export type ReplicaInvoke = <T>(command: string, args: { payload: unknown }) => Promise<T>;

// 排到新的消息任务，避免连续嵌套定时器的最小延迟。
export async function yieldReplicaWorker(waitForForeground?: () => Promise<void>) {
  await new Promise<void>(resolve => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      channel.port2.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
  await waitForForeground?.();
}

/** 捕获规划只消费准确原生作用域，业务写入与耐久确认仍由Rust完成。 */
export async function createMobileCapturePlanner(
  scope: MobileCaptureScope,
  options: Omit<CapturedSourceOptions, "configuration" | "createDriver">,
  check: () => void,
  transport: ReplicaInvoke = invoke,
  storage?: MobileCaptureStorage,
  upgrade?: {
    original?: CapturedSourceConfiguration;
    frozenStamp?: string;
    waitForForeground(): Promise<void>;
    openSnapshot(backlog: boolean): ReturnType<typeof openMobileReplicaFileSnapshot>;
  }
) {
  const frozen = structuredClone(scope);
  const spools = storage?.spools;
  const overlay = storage?.overlay;
  const request = async <T>(command: string, payload: unknown): Promise<T> => {
    check();
    const result = await trackLibraryRequest(transport<T>(command, { payload }), command);
    check();
    return result;
  };
  const runtime = storage?.runtime ?? (await WasmReplicaRuntime.create({ wasmUrl }));
  check();
  const yieldToHost = () => yieldReplicaWorker(upgrade?.waitForForeground);
  const storeOptions = {
    ...options.storeOptions,
    fileCapture: {
      ...options.storeOptions?.fileCapture,
      async yieldToHost() {
        await yieldToHost();
        check();
      },
    },
    pageSession: overlay
      ? {
          check,
          yieldToHost,
          pageReads,
          onSettled: (token: string): void => planner.prepareBranch(token),
          receipts: createPageReceipts(options.storeOptions?.diagnostics),
          dailyReceiptScope:
            options.storeOptions?.verificationScopeKind === "business-day"
              ? () =>
                  JSON.stringify([
                    frozen.database,
                    frozen.configuration.generation,
                    "business-day",
                    new Date().getTimezoneOffset(),
                  ])
              : undefined,
          scope: () =>
            JSON.stringify([
              frozen.database,
              frozen.configuration.generation,
              options.storeOptions?.verificationScope?.(),
              new Date().getTimezoneOffset(),
            ]),
        }
      : undefined,
  };
  let backlog = false;
  let frozenStamp = upgrade?.frozenStamp;
  const accept = (stamp: string | null) => {
    if (frozenStamp) {
      if (!stamp) throw new Error("REPLICA_UPGRADE_STALE");
      frozenStamp = stamp;
    }
    return stamp;
  };
  const access: CapturedSourceAccess = {
    localInverse: true,
    yieldToHost,
    ...(spools && (options.storeOptions?.protocolEpoch ?? 1) >= 1
      ? {
          stream: {
            create: () => createMobileDeltaSpool(spools),
            commit: ({
              expected,
              changes,
              receipts,
              witness,
              recovery,
              isolation,
            }: Parameters<NonNullable<CapturedSourceAccess["stream"]>["commit"]>[0]) =>
              transferMobileReplicaChanges(
                frozen,
                {
                  expected,
                  changes,
                  target: { kind: "capture", receipts, witness, recovery, isolation },
                },
                transport
              ).then(accept),
          },
        }
      : {}),
    async observe() {
      if (frozenStamp) return { stamp: frozenStamp, pending: true };
      const result = await request<
        Awaited<ReturnType<CapturedSourceAccess["observe"]>> & {
          pendingBatches?: number | null;
        }
      >("replica_capture_observe", frozen);
      // 原生限量计数，超过统计范围会明确返回 null。
      backlog = result.pending && result.pendingBatches === null;
      return result;
    },
    ...(overlay
      ? {
          openSnapshot: () =>
            upgrade
              ? upgrade.openSnapshot(backlog)
              : openMobileReplicaFileSnapshot(
                  frozen,
                  "capture",
                  runtime,
                  check,
                  transport,
                  overlay
                ),
        }
      : {}),
    async snapshot() {
      const value = await request<{ stamp: string; image: string }>(
        "replica_capture_snapshot",
        frozen
      );
      return { stamp: value.stamp, image: Buffer.from(value.image, "base64") };
    },
    async inverse(receipt) {
      return Buffer.from(
        await request<string>("replica_capture_inverse", { scope: frozen, receipt }),
        "base64"
      );
    },
    async tail(input) {
      if (frozenStamp) return { status: "snapshot-required" };
      const value = await request<
        | { status: "snapshot-required" }
        | {
            status: "ready";
            stamp: string;
            sequences: Record<string, string>;
            batches: { receipt: CapturedSourceReceipt; bytes: string }[];
          }
      >("replica_capture_tail", { scope: frozen, ...input });
      return value.status === "snapshot-required"
        ? value
        : {
            ...value,
            batches: value.batches.map(batch => ({
              ...batch,
              bytes: Buffer.from(batch.bytes, "base64"),
            })),
          };
    },
    commit: input =>
      request<string | null>("replica_capture_commit", {
        scope: frozen,
        ...input,
        bytes: Buffer.from(input.bytes).toString("base64"),
      }).then(accept),
    check,
  };
  const { confirmUpgrade } = options;
  const planner = new CapturedSourcePlanner(access, {
    ...options,
    storeOptions,
    confirmUpgrade:
      confirmUpgrade &&
      (async stamp => {
        if (stamp !== frozenStamp) throw new Error("REPLICA_UPGRADE_STALE");
        const token = await confirmUpgrade(stamp);
        accept(token);
        return token;
      }),
    recovery: frozenStamp ? undefined : inlineCaptureRecovery,
    configuration: upgrade?.original ?? frozen.configuration,
    createDriver: image => runtime.open(image),
  });
  return { runtime, storeOptions, planner };
}

export type ReplicaResourceDownloadMode = "on-demand" | "idle-prefetch";

export interface ReplicaSyncConfiguration {
  readonly autoSyncEnabled: boolean;
  readonly pollIntervalMs: 60_000 | 300_000 | 600_000;
  readonly syncOnForeground: boolean;
  readonly resourceDownloadMode: ReplicaResourceDownloadMode;
}
export const defaultReplicaSyncConfiguration: ReplicaSyncConfiguration = Object.freeze({
  autoSyncEnabled: true,
  pollIntervalMs: 300_000,
  syncOnForeground: true,
  resourceDownloadMode: "on-demand",
});
export interface ReplicaSyncConfigurationPort {
  read(): Promise<ReplicaSyncConfiguration>;
  write(value: ReplicaSyncConfiguration): Promise<ReplicaSyncConfiguration>;
}
export function readReplicaSyncConfiguration(
  value: unknown = defaultReplicaSyncConfiguration
): ReplicaSyncConfiguration {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("REPLICA_SCHEDULE_INVALID");
  const config = value as Record<string, unknown>;
  if (
    Object.keys(config).length !== 4 ||
    Object.keys(config).some(
      key =>
        !["autoSyncEnabled", "pollIntervalMs", "syncOnForeground", "resourceDownloadMode"].includes(
          key
        )
    ) ||
    typeof config.autoSyncEnabled !== "boolean" ||
    typeof config.syncOnForeground !== "boolean" ||
    (config.resourceDownloadMode !== "on-demand" &&
      config.resourceDownloadMode !== "idle-prefetch") ||
    ![60_000, 300_000, 600_000].includes(Number(config.pollIntervalMs)) ||
    typeof config.pollIntervalMs !== "number"
  )
    throw new Error("REPLICA_SCHEDULE_INVALID");
  return Object.freeze({
    autoSyncEnabled: config.autoSyncEnabled,
    pollIntervalMs: config.pollIntervalMs as ReplicaSyncConfiguration["pollIntervalMs"],
    syncOnForeground: config.syncOnForeground,
    resourceDownloadMode: config.resourceDownloadMode,
  });
}

export const replicaConfigurationIncompatible =
  "REPLICA_CONDITIONAL_WRITE_UNAVAILABLE: REPLICA_CONFIGURATION_INCOMPATIBLE:";

// 同步插件跨进程只保留错误消息，旧版 WebDAV SDK 使用 Invalid response。
export function replicaHttpFailure(error: unknown) {
  const message = error instanceof Error ? error.message : error;
  if (typeof message !== "string") return;
  const match =
    /(?:^|: )(?:REPLICA_HTTP_|SYNC_HTTP_|Invalid response: )([45]\d{2})(?=[: ]|$)(?:: Invalid response)?(?:: Retry-After=(\d+)$)?/.exec(
      message
    );
  if (!match) return;
  const status = Number(match[1]);
  const backoff = status === 429 || status === 503;
  const seconds = Number(match[2]);
  const retryAfterMs =
    backoff && Number.isSafeInteger(seconds) && seconds > 0 ? Math.min(seconds, 86_400) * 1000 : 0;
  return { status, backoff, retryAfterMs };
}

// 并发附件共用同一个服务，整批按最长等待时间让出。
export function replicaResourceBackoff(failed: readonly { readonly error: string }[]) {
  let longest = -1;
  let reason: string | undefined;
  for (const { error } of failed) {
    const http = replicaHttpFailure(error);
    if (http?.backoff && http.retryAfterMs > longest) {
      longest = http.retryAfterMs;
      reason = error;
    }
  }
  return reason;
}

export function replicaSyncRetryMilliseconds(
  failures: number,
  pollMilliseconds: number,
  error?: string
): number {
  const http = replicaHttpFailure(error);
  if (http?.backoff) {
    // 常规轮询不能缩短服务端的冷却期。
    const delay = Math.min(30_000 * 2 ** failures, 300_000);
    return Math.max(delay, http.retryAfterMs);
  }
  const delays = [2_000, 5_000, 15_000, 30_000, 60_000];
  const delay = delays[Math.min(failures, delays.length - 1)];
  if (delay === undefined) throw new Error("REPLICA_SCHEDULE_INVALID");
  return Math.min(delay, pollMilliseconds, 300_000);
}

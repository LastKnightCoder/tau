import type { ReplicationStatus } from "./transport";

export const replicaDeviceRetired =
  "REPLICA_DEVICE_RETIRED: 此设备已被移除，请重新配对。未同步的修改已保留在本机。";

const unregisteredCode = "REPLICA_ARCHIVE_DEVICE_UNREGISTERED";
export const replicaDeviceUnregistered =
  unregisteredCode +
  ": 同步服务无法确认这台设备，已停止同步。本机资料仍可编辑。请先另存未同步的修改，再用其他正常同步设备上的配对码下载一份新资料库。";
export function isReplicaDeviceUnregistered(error: unknown): boolean {
  const message = error instanceof Error ? error.message : error;
  return (
    typeof message === "string" &&
    (message === unregisteredCode || message.includes(unregisteredCode + ":"))
  );
}

export type ReplicaSyncTrigger =
  | "manual"
  | "poll"
  | "foreground"
  | "local"
  | "push"
  | "connected"
  | "configuration"
  | "retry"
  | "follow-up"
  | "flush";

export type ReplicaCheckDetail = "schema" | "peers" | "rollups" | "list-remote" | "diff-local";

export interface ReplicaSyncRoundSummary {
  readonly roundId?: string;
  readonly finishedAt: number;
  readonly trigger: ReplicaSyncTrigger;
  readonly durationMs: number;
  readonly uploaded: number;
  readonly downloaded: number;
  readonly attachmentChunks: number;
  readonly rollup?: { readonly downloaded: number; readonly reused: number };
  readonly stages?: readonly ReplicaSyncProgress["stage"][];
  readonly failedStage?: ReplicaSyncProgress["stage"];
  readonly outcome: "ok" | "no-change" | "error";
  readonly error?: string;
}

export interface ReplicaSyncProgress {
  readonly upgrade?: "preflight" | "install";
  readonly stage:
    | "preparing"
    | "backing-up"
    | "preparing-content"
    | "preparing-local"
    | "scanning"
    | "building"
    | "uploading-checkpoint"
    | "publishing-rollup"
    | "verifying-rollup"
    | "uploading-changes"
    | "checking-remote"
    | "downloading-changes"
    | "verifying-facts"
    | "writing-changes"
    | "applying"
    | "syncing-resources"
    | "reading-manifest"
    | "downloading"
    | "installing"
    | "registering";
  readonly table?: string;
  readonly trigger?: ReplicaSyncTrigger;
  readonly startedAt?: number;
  readonly detail?: ReplicaCheckDetail;
  readonly applyStep?: "replay" | "projection";
  readonly checked?: number;
  readonly checkedTotal?: number;
  readonly completed?: number;
  readonly saved?: number;
  readonly total?: number;
  readonly bytesCompleted?: number;
  readonly bytesTotal?: number;
  readonly bytesPerSecond?: number;
  readonly rowsCompleted?: number;
  readonly rowsTotal?: number;
}
export type ReplicaProgressListener = (progress: ReplicaSyncProgress) => void;

// 进度事件可能先于完整状态快照到达，上一轮检查时间不能确认本轮已完成。
export function replicaSyncState(runtime?: ReplicationStatus) {
  const transferring = runtime?.progress?.stage === "syncing-resources";
  const attachments = transferring
    ? "syncing"
    : runtime?.resources?.failed.length
      ? "failed"
      : runtime?.resources?.pending
        ? "pending"
        : undefined;
  const syncing = Boolean(
    runtime?.progress || (runtime?.phase === "syncing" && !runtime.quietCheck)
  );
  const confirmed = Boolean(
    !syncing &&
    !attachments &&
    (runtime?.phase === "idle" || (runtime?.phase === "syncing" && runtime.quietCheck)) &&
    (runtime.lastCheckedAt ?? runtime.lastSyncedAt) !== undefined &&
    !runtime.pendingLocal &&
    !Object.values(runtime.backlog ?? {}).some(Boolean)
  );
  return { syncing, confirmed, attachments };
}

export function throttleReplicaProgress(send: ReplicaProgressListener): ReplicaProgressListener {
  let last: ReplicaSyncProgress | undefined;
  let at = 0;
  return progress => {
    const now = Date.now();
    if (
      last?.stage === progress.stage &&
      last.upgrade === progress.upgrade &&
      last.table === progress.table &&
      last.startedAt === progress.startedAt &&
      last.detail === progress.detail &&
      last.applyStep === progress.applyStep &&
      now - at < 200 &&
      !(progress.stage === "syncing-resources" && last.completed !== progress.completed) &&
      !(progress.total && progress.completed === progress.total) &&
      !(progress.checkedTotal && progress.checked === progress.checkedTotal)
    )
      return;
    last = progress;
    at = now;
    send(progress);
  };
}

export interface ReplicaResourceUpload {
  confirmed(size: number, uploaded?: boolean): void;
}

/** 分页只限制调度。排空前保留本次队列的完成量和每个重试文件已确认的字节数。 */
export class ReplicaResourceUploadProgress {
  private readonly finished = new Map<string, number>();
  private readonly partial = new Map<string, number>();
  private uploaded = 0;
  private elapsed = 0;

  reset() {
    this.finished.clear();
    this.partial.clear();
    this.uploaded = 0;
    this.elapsed = 0;
  }

  page(pending: ReadonlyMap<string, number>, send?: ReplicaProgressListener) {
    if (!pending.size) this.reset();
    let bytesCompleted = 0;
    for (const [id, size] of this.finished) {
      if (pending.has(id)) this.finished.delete(id);
      else bytesCompleted += size;
    }
    let bytesTotal = bytesCompleted;
    for (const size of pending.values()) bytesTotal += size;
    for (const [id, bytes] of this.partial) {
      if (pending.has(id)) bytesCompleted += bytes;
      else this.partial.delete(id);
    }
    let total = this.finished.size + pending.size;
    let lastUpload = 0;
    const report = () => {
      if (!total) return;
      send?.({
        stage: "syncing-resources",
        completed: this.finished.size,
        total,
        bytesCompleted,
        bytesTotal,
        bytesPerSecond:
          this.elapsed >= 1000 && this.uploaded && bytesCompleted < bytesTotal
            ? (this.uploaded * 1000) / this.elapsed
            : undefined,
      });
    };
    report();
    const discard = (id: string) => {
      const size = pending.get(id);
      if (size === undefined) return;
      total--;
      bytesTotal -= size;
      bytesCompleted -= this.partial.get(id) ?? 0;
      this.partial.delete(id);
      report();
    };
    const upload = async (
      id: string,
      transfer: (upload: ReplicaResourceUpload) => Promise<boolean>
    ) => {
      const size = pending.get(id);
      let confirmed = 0;
      let started = performance.now();
      const success = await transfer({
        confirmed: (bytes, uploaded) => {
          const now = performance.now();
          if (uploaded) {
            this.uploaded += bytes;
            this.elapsed += now - Math.max(started, lastUpload);
            lastUpload = now;
          }
          started = now;
          confirmed += bytes;
          const previous = this.partial.get(id) ?? 0;
          if (size === undefined || confirmed <= previous) return;
          this.partial.set(id, confirmed);
          bytesCompleted += confirmed - previous;
          if (confirmed < size) report();
        },
      });
      if (success && size !== undefined) {
        // 仅有部分缓存、被淘汰或等待重新检查的附件不算整件上传成功。
        if (confirmed === size) {
          this.finished.set(id, size);
          this.partial.delete(id);
          report();
        } else discard(id);
      }
      return success;
    };
    return { upload, discard };
  }
}

export function downloadProgress(
  parts: readonly { bytes: number }[],
  send?: ReplicaProgressListener
) {
  const bytesTotal = parts.reduce((sum, part) => sum + part.bytes, 0);
  const seen = new Set<object>();
  let bytesCompleted = 0;
  return (part?: { bytes: number }) => {
    if (part) {
      if (seen.has(part)) return;
      seen.add(part);
      bytesCompleted += part.bytes;
    }
    send?.({
      stage: "downloading",
      completed: seen.size,
      total: parts.length,
      bytesCompleted,
      bytesTotal,
    });
  };
}

function remainingTime(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const parts = [minutes, seconds % 60];
  if (hours) parts.unshift(hours);
  return parts.map(part => String(part).padStart(2, "0")).join(":");
}

export function describeActivationProgress(
  progress: ReplicaSyncProgress | undefined,
  label: (stage: ReplicaSyncProgress["stage"]) => string,
  parts: (amount: string) => string
) {
  if (!progress) return { step: 0 };
  const stage = progress.stage;
  const step =
    stage === "backing-up"
      ? 0
      : stage === "uploading-checkpoint"
        ? progress.total && progress.completed === progress.total
          ? 3
          : 2
        : stage === "syncing-resources" || stage === "uploading-changes"
          ? 3
          : 1;
  return {
    step,
    progress:
      step === 3 ? undefined : describeReplicaProgress(progress, label(stage), undefined, parts),
  };
}

export function describeReplicaProgress(
  p: ReplicaSyncProgress,
  stage: string,
  remainingLabel?: (time: string) => string,
  partsLabel?: (amount: string) => string
) {
  const ratio = (value: number, total?: number) => (total ? value + " / " + total : String(value));
  const details = [stage];
  if (p.table) details.push(p.table, ratio(p.rowsCompleted ?? 0, p.rowsTotal));
  else if (p.rowsTotal && !p.total) details.push(ratio(p.rowsCompleted ?? 0, p.rowsTotal));
  if (p.completed !== undefined && (p.completed || p.total)) {
    const amount = ratio(p.completed, p.total);
    const parts =
      p.stage === "publishing-rollup" ||
      p.stage === "uploading-checkpoint" ||
      p.stage === "downloading";
    details.push(parts && partsLabel ? partsLabel(amount) : amount);
  }
  if (p.bytesCompleted !== undefined) {
    const unit = (p.bytesTotal ?? p.bytesCompleted) >= 1048576 ? 1048576 : 1024;
    const size = (value: number) => Number((value / unit).toFixed(2));
    details.push(
      ratio(size(p.bytesCompleted), p.bytesTotal ? size(p.bytesTotal) : undefined) +
        (unit === 1024 ? " KiB" : " MiB")
    );
  }
  if (
    p.bytesPerSecond &&
    p.bytesTotal &&
    p.bytesCompleted !== undefined &&
    p.bytesCompleted < p.bytesTotal
  ) {
    const speed = p.bytesPerSecond;
    details.push(
      speed >= 1048576
        ? `${(speed / 1048576).toFixed(2)} MiB/s`
        : speed >= 1024
          ? `${(speed / 1024).toFixed(1)} KiB/s`
          : `${Math.round(speed)} B/s`
    );
    if (remainingLabel)
      details.push(
        remainingLabel(remainingTime(Math.ceil((p.bytesTotal - p.bytesCompleted) / speed)))
      );
  }
  const fraction = p.bytesTotal
    ? (p.bytesCompleted ?? 0) / p.bytesTotal
    : p.total
      ? (p.completed ?? 0) / p.total
      : p.rowsTotal
        ? (p.rowsCompleted ?? 0) / p.rowsTotal
        : undefined;
  return { label: details.join(" · "), value: fraction === undefined ? undefined : 100 * fraction };
}

/** 同一宿主内，较晚返回的轮询不能撤销已收到的进度。 */
export function newerReplicaRuntime(
  current: ReplicationStatus | undefined,
  incoming: ReplicationStatus
) {
  return current?.sessionId &&
    current.sessionId === incoming.sessionId &&
    (current.revision ?? 0) > (incoming.revision ?? 0)
    ? current
    : incoming;
}

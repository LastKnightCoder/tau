import {
  isReplicaRecovery,
  replicaFailureRollback,
  latestReplicaFailure,
  type ReplicaDiagnosticSummary,
} from "./diagnostics";
import type { ReplicationStatus } from "./transport";

// 优先保留错误码和队列状态，只追加能完整容纳的脱敏事件，给用户留出说明空间。
export function replicaFeedbackMessage(
  intro: string,
  summary: ReplicaDiagnosticSummary,
  limit: number,
  phase?: ReplicationStatus["phase"]
) {
  const { state, recent, suppressed } = summary;
  const events = [...recent].reverse();
  const latest = events.find(event => event.errorCode);
  const failure = latestReplicaFailure(recent);
  const rollback = replicaFailureRollback(recent, failure);
  // 首次登记失败后还有 open、start 等外层错误，截短反馈时优先保留本次准备的现场。
  const bootstrap =
    !state.registered && !failure
      ? events.find(
          event =>
            event.step?.startsWith("bootstrap-") ||
            event.reason === "storage-import" ||
            event.action === "resume" ||
            event.action === "register"
        )
      : undefined;
  const budget = Math.max(0, limit - 400);
  let message =
    intro +
    "\n" +
    JSON.stringify({
      phase: summary.upgrade ? "upgrading" : phase,
      upgrade: summary.upgrade,
      registered: state.registered,
      revision: state.revision,
      sampledAt: state.sampledAt,
      omitted: state.omitted,
      sequence: state.sequence,
      errorCode: failure?.errorCode,
      lastError:
        !failure && latest
          ? {
              phase: latest.phase,
              action: latest.action,
              errorCode: latest.errorCode,
              time: latest.time,
            }
          : undefined,
      step: failure?.step,
      reason: failure?.reason,
      fetchStage: failure?.fetchStage,
      syncRound: failure?.syncRound,
      suppressed,
    });
  const priority = new Set([
    ...(failure ? [failure] : []),
    ...(rollback ? [rollback] : []),
    ...(bootstrap?.errorCode && bootstrap.step?.startsWith("bootstrap-") ? [bootstrap] : []),
    ...events.filter(isReplicaRecovery),
    ...events,
  ]);
  for (const item of [state.queues, ...priority]) {
    const line = JSON.stringify(item);
    if (message.length + line.length + 1 > budget)
      return message.slice(0, budget).replace(/[\uD800-\uDBFF]$/, "") + "\n…";
    message += "\n" + line;
  }
  return message;
}

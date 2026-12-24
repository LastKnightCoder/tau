import type { PerfEvent, PerfIncident } from "../../../shared/perf-diagnostics";

export const incidentKey = (incident: Pick<PerfIncident, "sessionId" | "id">) =>
  `${incident.sessionId}:${incident.id}`;

function maxUiBlockedMs(incident: Pick<PerfIncident, "events" | "startedAt">) {
  let maximum: number | undefined;
  for (const event of incident.events)
    if (
      ["event-loop", "longtask", "interaction", "frame"].includes(event.kind) &&
      event.receivedAt >= incident.startedAt &&
      event.ms !== undefined
    )
      maximum = Math.max(maximum ?? 0, event.ms);
  return maximum;
}

export function isRendererCrash(
  reason: string | undefined
): reason is "renderer-oom" | "renderer-crashed" {
  return reason === "renderer-oom" || reason === "renderer-crashed";
}

const blockingSeverity = (ms = 0) => (ms >= 5000 ? 2 : ms >= 500 ? 1 : 0);

export function perfEventSeverity(event: Pick<PerfEvent, "kind" | "ms" | "label">) {
  if (event.kind === "exception" && isRendererCrash(event.label)) return 4;
  if (event.kind === "unresponsive" || event.kind === "exception") return 3;
  return ["event-loop", "longtask", "interaction", "frame"].includes(event.kind)
    ? blockingSeverity(event.ms)
    : 0;
}

export function incidentSeverity(
  incident: Pick<PerfIncident, "events" | "reasons" | "startedAt">,
  blockedMs = maxUiBlockedMs(incident) ?? 0
) {
  if (incident.reasons.some(row => isRendererCrash(row.reason))) return 4;
  if (
    incident.reasons.some(row =>
      ["window-unresponsive", "exception", "react-loop"].includes(row.reason)
    )
  )
    return 3;
  return blockingSeverity(blockedMs);
}

const hasEvidence = (row: PerfIncident) =>
  Boolean(
    (row.cpu?.status === "complete" && row.cpu.profile) ||
    (row.graphics?.status === "complete" && row.graphics.stages?.length) ||
    row.media?.sessions.some(session => session.captureReason)
  );

function rankIncident(incident: PerfIncident) {
  const duration = maxUiBlockedMs(incident) ?? 0;
  const severity = incidentSeverity(incident, duration);
  return { incident, severity, blockedMs: severity === 1 ? duration : 0 };
}

export function incidentIndex(incident: PerfIncident) {
  const exit = incident.events.findLast(
    event =>
      event.receivedAt >= incident.startedAt &&
      event.kind === "exception" &&
      isRendererCrash(event.label)
  );
  return {
    id: incident.id,
    sessionId: incident.sessionId,
    startedAt: incident.startedAt,
    status: incident.status,
    reasons: incident.reasons,
    rendererExit: exit && { pid: exit.source.pid, reason: exit.label, t: exit.t, ...exit.values },
    maxUiBlockedMs: maxUiBlockedMs(incident),
    appVersion: incident.environment?.appVersion,
    cpuStatus: incident.cpu?.status,
    cpuReason: incident.cpu?.reason,
    hasCpuProfile: !!incident.cpu?.profile,
    sampledMs: incident.cpu?.summary?.sampledMs,
    profilerStartMs: incident.cpu?.profilerStartMs,
    profilerStopMs: incident.cpu?.profilerStopMs,
    firstSampleDelayMs: incident.cpu?.firstSampleDelayMs,
    errors: incident.summary.errors,
    events: incident.summary.events,
    graphicsStatus: incident.graphics?.status,
    graphicsReason: incident.graphics?.reason,
    media: incident.media?.sessions
      .filter(row => row.captureReason)
      .map(row => ({
        playbackId: row.playbackId,
        generation: row.generation,
        assessment: row.assessment,
        findings: row.findings,
      })),
  };
}

/** 同一现场以较后传入的内存版本为准，当前会话没有异常时优先带回重启前的最后一次。 */
export function selectPerfIncidents(
  incidents: readonly PerfIncident[],
  sessionId: string,
  maxBytes = 4 * 1024 * 1024
) {
  const recent = [...new Map(incidents.map(row => [incidentKey(row), row])).values()].sort(
    (a, b) => b.startedAt - a.startedAt
  );
  const ratings = recent
    .map(rankIncident)
    .sort(
      (a, b) =>
        b.severity - a.severity ||
        b.blockedMs - a.blockedMs ||
        Number(hasEvidence(b.incident)) - Number(hasEvidence(a.incident)) ||
        b.incident.startedAt - a.incident.startedAt
    );
  const ranked = ratings.map(row => row.incident);
  const latest = recent.find(row => row.sessionId === sessionId) ?? recent[0];
  const current = ranked.find(row => row.sessionId === sessionId);
  const historical = ranked.find(row => row.sessionId !== sessionId);
  const crash = recent.find(row => row.reasons.some(reason => isRendererCrash(reason.reason)));
  const selected: PerfIncident[] = [];
  let bytes = 0;
  // 最新的后台负载不能占用仅剩的阻塞现场名额或字节预算。
  const blocked = ratings.filter(row => row.severity > 0).map(row => row.incident);
  const critical = blocked.filter(row => row === current || row === historical);
  const latestSignal = latest?.reasons.some(row => row.reason === "ui-blocked")
    ? latest
    : undefined;
  const candidates = new Set([
    crash,
    ...critical,
    latestSignal,
    ...blocked,
    latest,
    current,
    historical,
    ...ranked,
  ]);
  for (const row of candidates) {
    if (!row) continue;
    const size = Number.isFinite(maxBytes) ? Buffer.byteLength(JSON.stringify(row)) : 0;
    if (bytes + size > maxBytes) continue;
    selected.push(row);
    bytes += size;
    if (selected.length === 3) break;
  }
  return selected.sort((a, b) => b.startedAt - a.startedAt);
}

export function incidentReport(
  candidates: readonly PerfIncident[],
  sessionId: string,
  unreadable: number,
  maxBytes?: number
) {
  const unique = new Map(candidates.map(row => [incidentKey(row), row]));
  const incidents = selectPerfIncidents([...unique.values()], sessionId, maxBytes);
  const selected = new Set(incidents.map(incidentKey));
  const index = [...unique].map(([key, row]) => {
    const included = selected.has(key);
    return {
      ...incidentIndex(row),
      included,
      omissionReason: included ? undefined : "selection-budget",
    };
  });
  return { incidents, index, unreadable, omitted: unreadable + index.length - incidents.length };
}

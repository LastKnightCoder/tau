import type { ReplicaPeerView } from "./peers";
import type { ReplicaStore } from "./store";

type Vector = Readonly<Record<string, string>>;
export interface ArchiveProgress {
  readonly common: Vector;
  readonly waiting: readonly string[];
  readonly reason?:
    | "unverified"
    | "unsettled"
    | "scope"
    | "ordering"
    | "publication"
    | "conflict"
    | "gap"
    | "changed";
  readonly candidate?: Vector;
}

// 只作维护调度。旧声明没有成员修订和未发输入栅栏，不能凭此发布基线或删除原件。
export function commonReplicaProgress(view: ReplicaPeerView): ArchiveProgress {
  const active = view.devices.filter(d => d.state !== "retired");
  const first = active[0]?.watermark;
  const blocked = (reason: ArchiveProgress["reason"], waiting: string[] = []): ArchiveProgress => ({
    common: {},
    waiting,
    reason,
  });
  if (
    !view.verified ||
    !first ||
    view.localPending ||
    active.some(d => d.state !== "active" || !d.watermark)
  )
    return blocked(
      "unverified",
      active.filter(d => d.state !== "active").map(d => d.actor)
    );
  const pending = active.filter(d => !d.watermark?.settled);
  if (pending.length)
    return blocked(
      "unsettled",
      pending.map(d => d.actor)
    );
  const reports = active.flatMap(d => (d.watermark ? [d.watermark] : []));
  if (
    reports.some(
      w =>
        w.source !== first.source ||
        w.epoch !== first.epoch ||
        w.profile !== first.profile ||
        w.protocolEpoch !== first.protocolEpoch ||
        w.schemaRevision !== first.schemaRevision ||
        w.checkpoint !== first.checkpoint
    )
  )
    return blocked("scope");
  const sources = new Set(reports.flatMap(w => Object.keys(w.applied)));
  const waiting = new Set<string>();
  const common = Object.fromEntries(
    [...sources].map(actor => {
      const values = reports.map(w =>
        Object.hasOwn(w.applied, actor) ? BigInt(w.applied[actor]) : 0n
      );
      const min = values.reduce((a, b) => (a < b ? a : b));
      if (values.some(v => v > min))
        values.forEach((v, i) => {
          if (v === min) waiting.add(active[i].actor);
        });
      return [actor, min.toString()];
    })
  );
  return { common, waiting: [...waiting] };
}

export function archiveAdvanced(progress: ArchiveProgress, covered: Vector) {
  const vector = progress.candidate ?? progress.common;
  return Object.entries(vector).some(
    ([actor, value]) => BigInt(value) > BigInt(Object.hasOwn(covered, actor) ? covered[actor] : "0")
  );
}

// 已接纳事件的显式和引用依赖均早于自身时钟。只取完整时钟层，不能越过未闭合的发布组。
export async function inspectArchiveProgress(
  store: ReplicaStore,
  progress = commonReplicaProgress(store.peerView("maintenance")),
  interrupted?: () => boolean
): Promise<ArchiveProgress & { candidate: Vector }> {
  const { db } = store.driver;
  const zero = Object.fromEntries(Object.keys(progress.common).map(actor => [actor, "0"]));
  const blocked = (reason: ArchiveProgress["reason"]) => ({ ...progress, reason, candidate: zero });
  if (progress.reason) return blocked(progress.reason);
  if (
    !store.peerPosition().settled ||
    db
      .prepare(
        "SELECT 1 FROM replica_capture_batches UNION ALL SELECT 1 FROM replica_capture_parts UNION ALL SELECT 1 FROM replica_publication_pending UNION ALL SELECT 1 FROM replica_publication_disputes LIMIT 1"
      )
      .get()
  )
    return blocked("unsettled");
  const stamp = store.driver.stamp();
  const read = db
    .prepare(`SELECT e.actor,e.sequence,e.lamport,e.equivocated,a.status,m.publication_id AS publication,
      json_array_length(p.manifest,'$.events') AS members
    FROM replica_events e
    LEFT JOIN replica_applications a ON a.event_id=e.id
    LEFT JOIN replica_publication_members m ON m.event_id=e.id
    LEFT JOIN replica_publications p ON p.id=m.publication_id
    WHERE (e.lamport,e.actor,e.sequence)>(?,?,?)
    ORDER BY e.lamport,e.actor,e.sequence LIMIT 512`)
    .safeIntegers();
  type Row = {
    actor: string;
    sequence: bigint;
    lamport: bigint;
    equivocated: bigint;
    status: string | null;
    publication: string | null;
    members: bigint | null;
  };
  const remaining = new Map<string, bigint>();
  const previous = store.archiveStart?.();
  if (
    previous &&
    Object.entries(previous.covered).some(
      ([actor, floor]) => BigInt(progress.common[actor] ?? "0") < BigInt(floor)
    )
  )
    return blocked("gap");
  const current = new Map<string, bigint>(
    Object.entries(previous?.covered ?? {}).map(([actor, value]) => [actor, BigInt(value)])
  );
  const changed = new Set<string>();
  const candidate = { ...zero, ...previous?.covered };
  const close = () => {
    if (remaining.size) return;
    for (const actor of changed) candidate[actor] = String(current.get(actor) ?? 0n);
    changed.clear();
  };
  let clock = 0n;
  let reason: ArchiveProgress["reason"];
  let actor = "",
    sequence = 0n;
  scan: for (;;) {
    const rows = read.all(clock, actor, sequence) as Row[];
    for (const row of rows) {
      actor = row.actor;
      sequence = row.sequence;
      if (row.lamport !== clock) close();
      clock = row.lamport;
      if (
        !Object.hasOwn(progress.common, row.actor) ||
        row.sequence > BigInt(progress.common[row.actor])
      ) {
        reason = "ordering";
        break scan;
      }
      if (row.equivocated || row.status !== "applied") {
        reason = "conflict";
        break scan;
      }
      if (row.sequence !== (current.get(row.actor) ?? 0n) + 1n) {
        return blocked("gap");
      }
      if (row.publication !== null) {
        if (!row.members) return blocked("publication");
        const left = (remaining.get(row.publication) ?? row.members) - 1n;
        if (left) remaining.set(row.publication, left);
        else remaining.delete(row.publication);
      }
      current.set(row.actor, row.sequence);
      changed.add(row.actor);
    }
    if (rows.length < 512) break;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    if (interrupted?.() || stamp !== store.driver.stamp()) return blocked("changed");
  }
  if (!reason) close();
  if (remaining.size) reason = "publication";
  if (!reason && archiveAdvanced(progress, candidate)) return blocked("gap");
  if (reason === "ordering" && !archiveAdvanced(progress, candidate)) reason = undefined;
  return { ...progress, candidate, ...(reason ? { reason } : {}) };
}

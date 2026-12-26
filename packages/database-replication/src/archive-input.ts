import { canonicalJson } from "@tau/db-schema/replication";
import type { ReplicaStore } from "./store";

// 本代事件与组关系只追加。仅检查新行是否插到旧时钟层、旧事件是否改判，不扫描原包。
export function guardArchiveInput(store: ReplicaStore, target?: string) {
  const { db } = store.driver;
  const edge = db
    .prepare(`SELECT
    coalesce((SELECT max(rowid) FROM replica_events),0) AS event,
    coalesce((SELECT max(rowid) FROM replica_publication_members),0) AS member,
    coalesce((SELECT max(lamport) FROM replica_events),0) AS clock`)
    .safeIntegers()
    .get() as {
    event: bigint;
    member: bigint;
    clock: bigint;
  };
  const late = db.prepare(`SELECT 1 FROM replica_events NOT INDEXED WHERE rowid>? AND lamport<=?
    UNION ALL SELECT 1 FROM replica_publication_members m JOIN replica_events e ON e.id=m.event_id
      WHERE m.rowid>? AND e.rowid<=? LIMIT 1`);
  const exceptions = db.prepare(`SELECT a.event_id,a.status,a.detail FROM replica_applications a
    JOIN replica_events e ON e.id=a.event_id WHERE a.status IN ('waiting','conflict') AND e.rowid<=?
    UNION ALL SELECT id,'equivocation','' FROM replica_events INDEXED BY idx_replica_events_equivocated WHERE equivocated=1 AND rowid<=?
    ORDER BY 1,2`);
  const scope = () => {
    const peers = store.peerView();
    // 本机下一份水位正在上传时，未确认的是进度，成员并未改变。
    const advancing =
      peers.issue === "unconfirmed" &&
      !peers.localPending &&
      peers.devices.every(
        device => device.state !== "unconfirmed" || (device.current && device.watermark)
      ) &&
      db
        .prepare(
          "SELECT 1 FROM replica_peer_records WHERE issuer_id=? AND status='known' AND kind='watermark' AND published=1 LIMIT 1"
        )
        .get(store.configuration.actor);
    return canonicalJson([
      store.configuration.source,
      store.configuration.epoch,
      store.configuration.actor,
      store.profile.hash,
      store.protocolEpoch ?? null,
      db
        .prepare(
          "SELECT source_id,epoch,actor_id,profile_hash,json_extract(CAST(checkpoint AS TEXT),'$.id') AS original FROM replica_state WHERE id='main'"
        )
        .get(),
      db.prepare("SELECT profile_hash FROM replica_schema_versions ORDER BY profile_hash").all(),
      db.prepare("SELECT manifest FROM replica_publication_disputes ORDER BY manifest").all(),
      peers.verified || !!advancing,
      advancing ? null : (peers.issue ?? null),
      peers.devices
        .map(d => [
          d.actor,
          advancing && d.current && d.state === "unconfirmed" ? "active" : d.state,
        ])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      exceptions.all(edge.event, edge.event),
    ]);
  };
  const initial = scope();
  const parent = () =>
    store.rollupReceipt({ requireFrameIndex: false, coverageTarget: target })?.id;
  const previous = parent();
  let stamp = store.driver.stamp();
  return (published?: string) => {
    const current = store.driver.stamp();
    if (stamp === current) return;
    const id = parent();
    if (
      (id !== previous && (!published || id !== published)) ||
      initial !== scope() ||
      late.get(edge.event, edge.clock, edge.member, edge.event)
    )
      throw new DOMException("归档依据已变化", "AbortError");
    stamp = current;
  };
}

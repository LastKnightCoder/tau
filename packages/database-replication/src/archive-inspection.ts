import { libraryObjectRoot } from "./objects";
import { canonicalJson, replicaVectorCovers } from "@tau/db-schema/replication";
import {
  replicaArchiveDue,
  type ReplicaArchiveState,
  type ReplicaArchiveInspection,
} from "./archive-coordinator";
import { commonReplicaProgress, inspectArchiveProgress } from "./archive-progress";
import { packetLengthSql } from "./packet-storage";
import type { ReplicaStore } from "./store";

// 先以共同水位判断门槛，未达门槛时不扫描历史。领取和封口都只接受完整的时钟层与发布组。
export async function inspectReplicaArchiveSource(
  store: ReplicaStore,
  state: ReplicaArchiveState,
  interrupted?: () => boolean
): Promise<ReplicaArchiveInspection | undefined> {
  const { source, epoch } = store.configuration;
  const previous = store.archiveStart();
  if (
    source !== state.source ||
    epoch !== state.epoch ||
    store.profile.hash !== state.profile ||
    store.protocolEpoch !== state.protocolEpoch ||
    store.publicationCheckpointHeader().id !== state.checkpoint ||
    (previous &&
      (previous.target !== state.target || !replicaVectorCovers(state.covered, previous.covered)))
  )
    return;
  const view = store.peerView("maintenance");
  const progress = commonReplicaProgress(view);
  const members = view.devices
    .filter(device => device.state === "active")
    .map(device => device.actor)
    .sort();
  if (progress.reason || canonicalJson(members) !== canonicalJson(state.members)) return;
  const bytes = (range: Readonly<Record<string, string>>) => {
    const length = store.driver.db
      .prepare(
        `SELECT COALESCE(sum(${packetLengthSql("payload")}),0) FROM replica_events WHERE actor=? AND sequence>? AND sequence<=?`
      )
      .pluck();
    let total = 0;
    for (const [actor, sequence] of Object.entries(range)) {
      const floor = Object.hasOwn(state.covered, actor) ? state.covered[actor] : "0";
      if (BigInt(sequence) > BigInt(floor))
        total += Number(length.get(actor, BigInt(floor), BigInt(sequence)));
    }
    return total;
  };
  let total = 0;
  if (!replicaArchiveDue(state, progress.common, () => (total = bytes(progress.common)))) return;
  const { candidate } = await inspectArchiveProgress(
    store,
    state.task ? { ...progress, common: state.task.candidate } : progress,
    interrupted
  );
  if (
    canonicalJson(progress.common) !== canonicalJson(candidate) &&
    !replicaArchiveDue(state, candidate, () => (total = bytes(candidate)))
  )
    return;
  return { candidate, bytes: total, members };
}

export function assertArchiveObject(
  scope: { source: string; epoch: string },
  name: string,
  bytes?: Uint8Array
) {
  const prefix = libraryObjectRoot(scope.source, scope.epoch) + "archive-v1/";
  const tail = typeof name === "string" && name.startsWith(prefix) ? name.slice(prefix.length) : "";
  const limit = tail.startsWith("pages/") ? 65 * 1024 * 1024 : 256 * 1024;
  if (
    !/^(pages|directories|roots)\/[a-f0-9]{64}\.bin$/.test(tail) ||
    (bytes !== undefined &&
      (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > limit))
  )
    throw new Error("REPLICA_ARCHIVE_INVALID: 归档对象超出任务范围或字节预算");
}

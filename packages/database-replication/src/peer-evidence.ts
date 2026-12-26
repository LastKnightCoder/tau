import type Database from "better-sqlite3";
import { decodeReplicaPeerRecord, type ReplicaPeerRecord } from "@tau/db-schema/replication";
import { isReplicaBytes } from "./bytes";
import { bytesHash } from "./objects";

interface Scope {
  readonly source: string;
  readonly epoch: string;
}

export type PeerEvidence =
  | { kind: "known"; record: ReplicaPeerRecord }
  | { kind: "foreign"; record: ReplicaPeerRecord }
  | { kind: "malformed" }
  | { kind: "unknown" };

export function classifyPeer(bytes: Uint8Array, scope: Scope): PeerEvidence {
  if (bytes.byteLength > 1024 * 1024) return { kind: "unknown" };
  try {
    const record = decodeReplicaPeerRecord(bytes);
    return record.source === scope.source && record.epoch === scope.epoch
      ? { kind: "known", record }
      : { kind: "foreign", record };
  } catch {
    // 新版本、非规范声明和未知编码仍可能携带成员信息。
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return { kind: "unknown" };
    }
    if (text.charCodeAt(0) === 0xfeff) return { kind: "unknown" };
    try {
      JSON.parse(text);
    } catch (error) {
      if (error instanceof SyntaxError) return { kind: "malformed" };
    }
    return { kind: "unknown" };
  }
}

export function inspectInvalidPeers(db: Database.Database, scope: Scope & { actor?: string }) {
  const rows = db
    .prepare(
      "SELECT digest,payload,actor_id,issuer_id,kind,sequence FROM replica_peer_records WHERE status='invalid'"
    )
    .iterate() as Iterable<Record<string, unknown>>;
  let isolated = true;
  let localPending = false;
  for (const row of rows) {
    if (!isReplicaBytes(row.payload)) {
      isolated = false;
      continue;
    }
    const evidence = classifyPeer(row.payload, scope);
    if (
      bytesHash(row.payload) !== row.digest ||
      row.actor_id !== null ||
      row.issuer_id !== null ||
      row.kind !== null ||
      row.sequence !== null ||
      (evidence.kind !== "foreign" && evidence.kind !== "malformed")
    )
      isolated = false;
    // 升级后能读出的旧原件未必还在云端，不能在重新核实退役和签发序号之前继续推送。
    if (
      evidence.kind === "known" &&
      (evidence.record.actor === scope.actor || evidence.record.issuer === scope.actor)
    )
      localPending = true;
  }
  return { isolated, localPending };
}

export type PeerDeclaration = Pick<ReplicaPeerRecord, "actor" | "issuer" | "kind">;

// 签发者有分叉时，即使它本人已退役，也不能以它的声明替第三台设备解除限制。
export function confirmedRetirements(
  watermarks: ReadonlySet<string>,
  retirements: readonly PeerDeclaration[],
  forks: ReadonlySet<string>,
  pending: ReadonlySet<string>
) {
  const targets = new Set(retirements.map(record => record.actor));
  const outgoing = new Map<string, string[]>();
  const disputed = new Set<string>();
  for (const { actor, issuer } of retirements) {
    if (forks.has(issuer) || actor === issuer) {
      disputed.add(actor);
      continue;
    }
    const actors = outgoing.get(issuer) ?? [];
    actors.push(actor);
    outgoing.set(issuer, actors);
  }
  const retired = new Set<string>();
  const issuers = [...watermarks].filter(
    actor => !targets.has(actor) && !forks.has(actor) && !pending.has(actor)
  );
  // 只从独立活跃端展开无争议的历史移除链，环不能自证。
  for (const issuer of issuers) {
    for (const actor of outgoing.get(issuer) ?? []) {
      if (retired.has(actor) || pending.has(actor)) continue;
      if (targets.has(issuer) && (forks.has(actor) || disputed.has(actor))) continue;
      retired.add(actor);
      if (watermarks.has(actor) && !forks.has(actor)) issuers.push(actor);
    }
  }
  return retired;
}

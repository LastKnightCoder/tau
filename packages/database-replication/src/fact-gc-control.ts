import {
  canonicalJson,
  readObject,
  readText,
  replicaVectorCovers,
} from "@tau/db-schema/replication";
import { isReplicaBytes, encodeUtf8 } from "./bytes";
import { bytesHash, libraryObjectRoot } from "./objects";
import {
  decodeReplicaFactGcMark,
  readReplicaFactGcContent,
  type ReplicaFactGcMark,
} from "./fact-gc-mark";
import {
  matchesReplicaGcMembership,
  readReplicaGcControlFields,
  readReplicaGcMaterial,
  publishReplicaGcMaterial,
  replicaGcReplies,
  type ReplicaGcControl,
  type ReplicaGcMaterial,
} from "./gc-control";
import { replicaResourceGcMembership, replicaResourceGcNames } from "./resource-gc-control";
import type { ReplicaPeerView } from "./peers";
import type { ReplicaObjectProvider } from "./transport";

type Tagged<T> = T extends unknown
  ? T & { readonly format: "tau-replica-fact-gc"; readonly version: 1 }
  : never;
export type ReplicaFactGcControl = Tagged<
  | ReplicaGcControl
  | {
      readonly kind: "swept";
      readonly subject: string;
      readonly issuer: string;
      readonly round: string;
      readonly eventHash: string;
    }
  | { readonly kind: "stopped"; readonly subject: string; readonly issuer: string }
>;
export type ReplicaFactGcProbe = Omit<ReplicaFactGcMark, "kind" | "participants"> & {
  readonly kind: "probe";
  readonly mode: "dry-run" | "execute";
  readonly issuer: string;
  readonly actors: readonly string[];
};
const header = { format: "tau-replica-fact-gc" as const, version: 1 as const };
const hash = (value: unknown) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : invalid();
const invalid = (): never => {
  throw new Error("REPLICA_FACT_GC_INVALID: 事实回收许可不完整，原件保留");
};
export function readReplicaFactGcControl(
  bytes: Uint8Array,
  id = bytesHash(bytes)
): ReplicaGcMaterial<ReplicaFactGcControl> {
  return readReplicaGcMaterial(
    bytes,
    id,
    raw => {
      const input = readObject(raw);
      if (input.format !== "tau-replica-fact-gc" || input.version !== 1) return invalid();
      if (input.kind === "swept")
        return {
          ...header,
          kind: "swept",
          subject: hash(input.subject),
          issuer: readText(input.issuer),
          round: hash(input.round),
          eventHash: hash(input.eventHash),
        };
      if (input.kind === "stopped")
        return {
          ...header,
          kind: "stopped",
          subject: hash(input.subject),
          issuer: readText(input.issuer),
        };
      return { ...header, ...readReplicaGcControlFields(input) };
    },
    invalid
  );
}
export function factGcControlMaterial(value: ReplicaFactGcControl) {
  return readReplicaFactGcControl(encodeUtf8(canonicalJson(value)));
}
export function factGcControlRoot(scope: { source: string; epoch: string }) {
  return `${libraryObjectRoot(scope.source, scope.epoch)}facts/gc/`;
}
export async function publishReplicaFactGcControl(
  provider: ReplicaObjectProvider,
  scope: { source: string; epoch: string },
  value: ReplicaFactGcControl,
  check: () => void
) {
  const material = factGcControlMaterial(value);
  return publishReplicaGcMaterial(
    provider,
    `${factGcControlRoot(scope)}records/${value.subject}/${material.id}.json`,
    material,
    check,
    invalid
  );
}
export function replicaFactGcReplies(
  records: readonly ReplicaGcMaterial<ReplicaFactGcControl>[],
  phase: "probe" | "held" | "confirm",
  actors: readonly string[],
  horizon: Readonly<Record<string, string>>
) {
  return replicaGcReplies(
    records.filter(
      (record): record is ReplicaGcMaterial<Tagged<ReplicaGcControl>> =>
        record.value.kind !== "swept" && record.value.kind !== "stopped"
    ),
    phase,
    actors,
    horizon
  );
}

export interface ReplicaFactGcAuthorization {
  /** 只用于本机发起提交前复核，不改变已提交事件的接纳材料。 */
  readonly probe?: Uint8Array;
  readonly plan: Uint8Array;
  readonly quarantine: Uint8Array;
  readonly held: readonly Uint8Array[];
  readonly confirmed: readonly Uint8Array[];
}

export function replicaFactGcMarkMatchesProbe(
  mark: ReplicaFactGcMark,
  probe: ReplicaGcMaterial<ReplicaFactGcProbe>
) {
  return (
    probe.value.mode === "execute" &&
    mark.nonce === probe.id &&
    mark.handler === probe.value.handler &&
    canonicalJson(mark.scope) === canonicalJson(probe.value.scope) &&
    canonicalJson(mark.horizon) === canonicalJson(probe.value.horizon) &&
    canonicalJson(mark.entries) === canonicalJson(probe.value.entries) &&
    canonicalJson(mark.participants.map(member => member.actor)) ===
      canonicalJson(probe.value.actors)
  );
}

export function verifyReplicaFactGcMembership(
  mark: ReplicaFactGcMark,
  issuer: string,
  peers: ReplicaPeerView,
  original?: Uint8Array
) {
  if (original) {
    const probe = readReplicaFactGcProbe(original, mark.scope, mark.nonce);
    if (
      issuer !== probe.value.issuer ||
      !replicaFactGcMarkMatchesProbe(mark, probe) ||
      !matchesReplicaGcMembership("fact", probe.value, peers)
    )
      return invalid();
    return;
  }
  const membership = replicaResourceGcMembership(peers, mark.scope);
  if (
    /^[a-f0-9]{64}$/.test(mark.nonce) ||
    peers.recovered ||
    peers.retirementDigests?.length ||
    !membership ||
    canonicalJson(membership.actors) !==
      canonicalJson(mark.participants.map(member => member.actor)) ||
    !replicaVectorCovers(membership.horizon, mark.horizon)
  )
    return invalid();
}

/** 只验证共同控制事实；新鲜成员检查仅用于发起删除，不阻止接纳已经核准的迟到事实。 */
export function verifyReplicaFactGcAuthorization(
  input: ReplicaFactGcAuthorization,
  scope: { source: string; epoch: string },
  peers?: ReplicaPeerView
) {
  const materials = [input.plan, input.quarantine, ...input.held, ...input.confirmed];
  if (
    materials.some(bytes => !isReplicaBytes(bytes)) ||
    materials.reduce((sum, bytes) => sum + bytes.length, 0) > 16 * 1024 * 1024
  )
    return invalid();
  if (input.held.length > 256 || input.confirmed.length > 256) return invalid();
  const { id, mark } = decodeReplicaFactGcMark(input.plan, { ...scope, id: bytesHash(input.plan) }),
    round = readReplicaFactGcControl(input.quarantine),
    actors = mark.participants.map(member => member.actor);
  if (
    round.value.kind !== "quarantine" ||
    round.value.subject !== id ||
    !actors.includes(round.value.issuer)
  )
    return invalid();
  if (input.held.length !== actors.length || input.confirmed.length !== actors.length)
    return invalid();
  const held = replicaFactGcReplies(
      input.held.map(bytes => readReplicaFactGcControl(bytes)),
      "held",
      actors,
      mark.horizon
    ),
    confirmed = replicaFactGcReplies(
      input.confirmed.map(bytes => readReplicaFactGcControl(bytes)),
      "confirm",
      actors,
      mark.horizon
    );
  if (
    !held ||
    !confirmed ||
    held.some(
      (receipt, at) =>
        receipt.value.subject !== id || receipt.value.roots !== mark.participants[at]!.roots
    ) ||
    confirmed.some(
      (receipt, at) =>
        receipt.value.subject !== round.id || receipt.value.roots !== mark.participants[at]!.roots
    ) ||
    canonicalJson(round.value.held) !==
      canonicalJson(held.map(receipt => ({ actor: receipt.value.actor, receipt: receipt.id })))
  )
    return invalid();
  if (peers) verifyReplicaFactGcMembership(mark, round.value.issuer, peers, input.probe);
  return { id, mark, issuer: round.value.issuer, round: round.id };
}

export const factGcProbeName = (scope: { source: string; epoch: string }, id: string) =>
  `${factGcControlRoot(scope)}probes/${hash(id)}.json`;
export const factGcPlanName = (scope: { source: string; epoch: string }, id: string) =>
  `${factGcControlRoot(scope)}plans/${hash(id)}.json`;
export function readReplicaFactGcProbe(
  bytes: Uint8Array,
  scope: { source: string; epoch: string },
  id = bytesHash(bytes)
) {
  return readReplicaGcMaterial(
    bytes,
    id,
    raw => {
      const value = readObject(raw);
      if (
        value.format !== header.format ||
        value.version !== 1 ||
        value.kind !== "probe" ||
        !["dry-run", "execute"].includes(value.mode as string) ||
        !Array.isArray(value.actors) ||
        !value.actors.length ||
        value.actors.length > 256
      )
        return invalid();
      const actors = value.actors.map(readText),
        issuer = readText(value.issuer);
      if (
        !actors.includes(issuer) ||
        actors.some((actor, at) => at > 0 && actors[at - 1]! >= actor)
      )
        return invalid();
      return {
        ...header,
        kind: "probe" as const,
        ...readReplicaFactGcContent(value, scope),
        mode: value.mode as ReplicaFactGcProbe["mode"],
        issuer,
        actors,
      };
    },
    invalid
  );
}
export function publishReplicaFactGcProbe(
  provider: ReplicaObjectProvider,
  value: ReplicaFactGcProbe,
  check: () => void
) {
  const material = readReplicaFactGcProbe(encodeUtf8(canonicalJson(value)), value.scope);
  return publishReplicaGcMaterial(
    provider,
    factGcProbeName(value.scope, material.id),
    material,
    check,
    invalid
  );
}
export function publishReplicaFactGcPlan(
  provider: ReplicaObjectProvider,
  bytes: Uint8Array,
  scope: { source: string; epoch: string },
  check: () => void
) {
  const { id, mark } = decodeReplicaFactGcMark(bytes, { ...scope, id: bytesHash(bytes) });
  return publishReplicaGcMaterial(
    provider,
    factGcPlanName(scope, id),
    { id, bytes, value: mark },
    check,
    invalid
  );
}
export async function readReplicaFactGcControls(
  provider: ReplicaObjectProvider,
  scope: { source: string; epoch: string },
  subject: string,
  check: () => void
) {
  const prefix = `${factGcControlRoot(scope)}records/${hash(subject)}/`,
    records: ReplicaGcMaterial<ReplicaFactGcControl>[] = [];
  let total = 0;
  for await (const name of replicaResourceGcNames(provider, prefix, check)) {
    const id = /^([a-f0-9]{64})\.json$/.exec(name.slice(prefix.length))?.[1];
    if (!id || records.length >= 4096) return invalid();
    const bytes = await provider.get(name);
    check();
    if (!bytes || (total += bytes.length) > 16 * 1024 * 1024) return invalid();
    const material = readReplicaFactGcControl(bytes, id);
    if (material.value.subject !== subject) return invalid();
    records.push(material);
  }
  return records;
}

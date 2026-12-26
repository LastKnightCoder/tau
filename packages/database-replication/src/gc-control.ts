import {
  assertCounter,
  canonicalJson,
  readObject,
  readReplicaAppliedVector,
  replicaVectorCovers,
} from "@tau/db-schema/replication";
import { decodeUtf8, encodeUtf8 } from "./bytes";
import { randomUUID } from "./crypto";
import { bytesHash } from "./objects";
import type { ReplicaPeerPosition, ReplicaPeerView } from "./peers";
import {
  readReplicaResourceGcScope,
  replicaResourceGcMembership,
  type ReplicaResourceGcScope,
} from "./resource-gc";
import type { ReplicaObjectProvider } from "./transport";

type GcKind = "resource" | "fact";

// 取消先撤销本机提交资格，不能等到远端目录能列出 abort 后才生效。
export class ReplicaGcCancellations {
  private readonly requests = new Map<string, Promise<void>>();

  has(id: string) {
    return this.requests.has(id);
  }
  clear() {
    this.requests.clear();
  }
  async request(id: string, publish: () => Promise<void>) {
    const existing = this.requests.get(id);
    if (existing) return existing;
    const pending = Promise.resolve().then(publish);
    this.requests.set(id, pending);
    try {
      await pending;
    } catch (error) {
      if (this.requests.get(id) === pending) this.requests.delete(id);
      throw error;
    }
  }
}

interface GcMembership {
  readonly scope: ReplicaResourceGcScope;
  readonly actors: readonly string[];
  readonly horizon: Readonly<Record<string, string>>;
  readonly nonce: string;
}

// 保留既有随机身份和隔离前缀，Mark 仍引用整份探测原件的摘要。
function membershipPrefix(
  kind: GcKind,
  scope: ReplicaResourceGcScope,
  actors: readonly string[],
  peers: ReplicaPeerView
) {
  const digest = bytesHash(
    encodeUtf8(
      canonicalJson([
        "gc-membership-v1",
        kind,
        readReplicaResourceGcScope(scope),
        actors,
        peers.retirementDigests ?? [],
      ])
    )
  );
  return (kind === "resource" ? "q1-m1-" : "f1-m1-") + digest + "-";
}
export function replicaGcNonce(
  kind: GcKind,
  scope: ReplicaResourceGcScope,
  actors: readonly string[],
  peers: ReplicaPeerView
) {
  return membershipPrefix(kind, scope, actors, peers) + randomUUID();
}

export function matchesReplicaGcMembership(
  kind: GcKind,
  probe: GcMembership,
  peers: ReplicaPeerView
) {
  const membership = replicaResourceGcMembership(peers, probe.scope);
  if (
    !membership ||
    canonicalJson(membership.actors) !== canonicalJson(probe.actors) ||
    !replicaVectorCovers(membership.horizon, probe.horizon)
  )
    return false;
  const prefix = membershipPrefix(kind, probe.scope, membership.actors, peers);
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
  if (probe.nonce.startsWith(prefix)) return uuid.test(probe.nonce.slice(prefix.length));
  // 旧请求不含退役依据，不能跨越异常恢复或成员移除继续授权。
  if (peers.recovered || peers.retirementDigests?.length) return false;
  const legacy = kind === "resource" ? "q1-" : "";
  return probe.nonce.startsWith(legacy) && uuid.test(probe.nonce.slice(legacy.length));
}

export interface ReplicaGcMaterial<T> {
  readonly id: string;
  readonly bytes: Uint8Array;
  readonly value: T;
}
export interface ReplicaGcReply {
  readonly kind: "reply";
  readonly subject: string;
  readonly phase: "probe" | "held" | "confirm";
  readonly actor: string;
  readonly roots: string;
  readonly ready: boolean;
  readonly position: ReplicaPeerPosition;
}
export interface ReplicaGcQuarantine {
  readonly kind: "quarantine";
  readonly subject: string;
  readonly issuer: string;
  readonly held: readonly { readonly actor: string; readonly receipt: string }[];
}
export interface ReplicaGcAbort {
  readonly kind: "abort";
  readonly subject: string;
  readonly issuer: string;
  readonly reason: "reference" | "membership" | "cancelled" | "changed";
}
// 只为非人为中止且阻塞设备已有新进度的原件留一次重新探测机会。
export class ReplicaGcExclusions {
  private readonly attempted = new Set<string>();
  readonly excluded = new Set<string>();
  constructor(private readonly peers: ReplicaPeerView) {}

  record(
    keys: readonly string[],
    horizon: GcMembership["horizon"],
    aborts: readonly ReplicaGcAbort[]
  ) {
    const retry =
      aborts.length > 0 &&
      this.peers.verified &&
      aborts.every(abort => {
        if (abort.reason === "cancelled") return false;
        const issuer = this.peers.devices.find(device => device.actor === abort.issuer);
        return (
          issuer?.state === "retired" ||
          (issuer?.state === "active" &&
            issuer.watermark?.settled &&
            BigInt(issuer.watermark.applied[abort.issuer] ?? "0") >
              BigInt(horizon[abort.issuer] ?? "0"))
        );
      });
    for (const key of keys) {
      if (!retry || this.attempted.has(key)) this.excluded.add(key);
      this.attempted.add(key);
    }
  }
}

export function replicaGcMembersRetired(peers: ReplicaPeerView, actors: readonly string[]) {
  return (
    peers.verified &&
    !peers.localPending &&
    actors.every(actor =>
      peers.devices.some(device => device.actor === actor && device.state === "retired")
    )
  );
}

export interface ReplicaGcDone {
  readonly kind: "done";
  readonly subject: string;
  readonly issuer: string;
  readonly round: string;
}
export type ReplicaGcControl =
  | ReplicaGcReply
  | ReplicaGcQuarantine
  | ReplicaGcAbort
  | ReplicaGcDone;
export function missingReplicaGcReplies(
  records: readonly ReplicaGcMaterial<{ kind: string } | ReplicaGcReply>[],
  phase: ReplicaGcReply["phase"],
  actors: readonly string[]
) {
  const received = new Set<string>();
  for (const { value } of records)
    if (value.kind === "reply" && "phase" in value && value.phase === phase)
      received.add(value.actor);
  return actors.filter(actor => !received.has(actor));
}
const invalid = (): never => {
  throw new Error("REPLICA_GC_CONTROL_INVALID: 共同控制材料无效，原件保留");
};
const hash = (value: unknown): string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : invalid();
const actor = (value: unknown): string =>
  typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\0")
    ? value
    : invalid();
const ordered = (values: readonly string[]) =>
  values.every((value, at) => at === 0 || values[at - 1]! < value);
export function readReplicaGcControlFields(value: unknown): ReplicaGcControl {
  const input = readObject(value),
    subject = hash(input.subject);
  if (input.kind === "reply") {
    const p = readObject(input.position);
    assertCounter(p.localSequence, true);
    if (
      !["probe", "held", "confirm"].includes(input.phase as string) ||
      typeof input.ready !== "boolean" ||
      typeof p.settled !== "boolean" ||
      (input.ready && !p.settled)
    )
      return invalid();
    return {
      kind: "reply",
      subject,
      phase: input.phase as ReplicaGcReply["phase"],
      actor: actor(input.actor),
      roots: hash(input.roots),
      ready: input.ready,
      position: {
        localSequence: p.localSequence,
        applied: readReplicaAppliedVector(p.applied),
        settled: p.settled,
      },
    };
  }
  const issuer = actor(input.issuer);
  if (input.kind === "quarantine") {
    if (!Array.isArray(input.held) || !input.held.length || input.held.length > 256)
      return invalid();
    const held = input.held.map(raw => {
      const item = readObject(raw);
      return { actor: actor(item.actor), receipt: hash(item.receipt) };
    });
    if (!ordered(held.map(item => item.actor))) return invalid();
    return { kind: "quarantine", subject, issuer, held };
  }
  if (
    input.kind === "abort" &&
    ["reference", "membership", "cancelled", "changed"].includes(input.reason as string)
  )
    return {
      kind: "abort",
      subject,
      issuer,
      reason: input.reason as ReplicaGcAbort["reason"],
    };
  if (input.kind === "done") return { kind: "done", subject, issuer, round: hash(input.round) };
  return invalid();
}
export function replicaGcReplies<T extends ReplicaGcMaterial<ReplicaGcControl>>(
  records: readonly T[],
  phase: ReplicaGcReply["phase"],
  actors: readonly string[],
  horizon: Readonly<Record<string, string>>
) {
  const replies = new Map<string, T & { readonly value: ReplicaGcReply }>();
  for (const material of records) {
    const value = material.value;
    if (value.kind !== "reply" || value.phase !== phase) continue;
    if (
      !actors.includes(value.actor) ||
      replies.has(value.actor) ||
      !value.ready ||
      !value.position.settled ||
      !replicaVectorCovers(value.position.applied, horizon) ||
      BigInt(value.position.localSequence) !== BigInt(value.position.applied[value.actor] ?? "0")
    )
      return invalid();
    replies.set(value.actor, material as T & { readonly value: ReplicaGcReply });
  }
  if (replies.size !== actors.length) return;
  return actors.map(actor => replies.get(actor)!);
}
export function readReplicaGcMaterial<T>(
  bytes: Uint8Array,
  id: string,
  read: (value: unknown) => T,
  reject: () => never = invalid
): ReplicaGcMaterial<T> {
  if (
    !bytes.length ||
    bytes.length > 1024 * 1024 ||
    !/^[a-f0-9]{64}$/.test(id) ||
    bytesHash(bytes) !== id
  )
    return reject();
  try {
    const text = decodeUtf8(bytes),
      value = read(JSON.parse(text));
    if (canonicalJson(value) !== text || bytesHash(encodeUtf8(text)) !== id) return reject();
    return { id, bytes, value };
  } catch {
    return reject();
  }
}
export async function publishReplicaGcMaterial<T>(
  provider: ReplicaObjectProvider,
  name: string,
  material: ReplicaGcMaterial<T>,
  check: () => void,
  reject: () => never = invalid
) {
  check();
  let saved = await provider.get(name);
  check();
  if (!saved) {
    await provider.putImmutable(name, material.bytes);
    check();
    saved = await provider.get(name);
    check();
  }
  if (!saved || bytesHash(saved) !== material.id || saved.length !== material.bytes.length)
    return reject();
  return material;
}

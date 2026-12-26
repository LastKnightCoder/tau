import {
  readReplicaGcControlFields,
  readReplicaGcMaterial,
  publishReplicaGcMaterial,
  replicaGcReplies,
} from "./gc-control";
import { canonicalJson, readObject, readReplicaAppliedVector } from "@tau/db-schema/replication";
import { CHUNK_BYTES } from "@tau/db-schema/sync-protocol";
import { encodeUtf8 } from "./bytes";
import { createReplicaList } from "./object-listing";
import { bytesHash, libraryObjectRoot } from "./objects";
import {
  readReplicaResourceGcScope,
  type ReplicaResourceGcCandidate,
  type ReplicaResourceGcScope,
} from "./resource-gc";
import { replicaResourceIncarnation, type ReplicaResourceGcMark } from "./resource-gc-lifecycle";
import type { ReplicaPeerPosition } from "./peers";
import type { ReplicaObjectProvider } from "./transport";

type Library = { readonly source: string; readonly epoch: string };
export interface ReplicaResourceGcProbe {
  readonly format: "tau-replica-resource-gc";
  readonly version: 1;
  readonly kind: "probe";
  readonly scope: ReplicaResourceGcScope;
  readonly nonce: string;
  readonly issuer: string;
  readonly mode: "dry-run" | "execute";
  readonly horizon: Readonly<Record<string, string>>;
  readonly actors: readonly string[];
  readonly objects: readonly ReplicaResourceGcCandidate[];
}
interface Header {
  readonly format: "tau-replica-resource-gc";
  readonly version: 1;
  readonly subject: string;
}
export interface ReplicaResourceGcReply extends Header {
  readonly kind: "reply";
  readonly phase: "probe" | "held" | "confirm";
  readonly actor: string;
  readonly roots: string;
  readonly ready: boolean;
  readonly position: ReplicaPeerPosition;
}
export interface ReplicaResourceGcQuarantine extends Header {
  readonly kind: "quarantine";
  readonly issuer: string;
  readonly held: readonly { readonly actor: string; readonly receipt: string }[];
}
export interface ReplicaResourceGcAbort extends Header {
  readonly kind: "abort";
  readonly issuer: string;
  readonly reason: "reference" | "membership" | "cancelled" | "changed";
}
export interface ReplicaResourceGcDone extends Header {
  readonly kind: "done";
  readonly issuer: string;
  readonly round: string;
}
export type ReplicaResourceGcControl =
  | ReplicaResourceGcReply
  | ReplicaResourceGcQuarantine
  | ReplicaResourceGcAbort
  | ReplicaResourceGcDone;
export interface ReplicaResourceGcMaterial<T> {
  readonly id: string;
  readonly bytes: Uint8Array;
  readonly value: T;
}
const invalid = (): never => {
  throw new Error("REPLICA_RESOURCE_GC_INVALID: 全设备控制材料无效，原件保留");
};
const hash = (value: unknown): string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : invalid();
const actor = (value: unknown): string =>
  typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\0")
    ? value
    : invalid();
const ordered = (values: readonly string[]) =>
  values.every((value, index) => index === 0 || values[index - 1]! < value);
const header = { format: "tau-replica-resource-gc" as const, version: 1 as const };
const root = (scope: Library) => `${libraryObjectRoot(scope.source, scope.epoch)}resources/gc/`;
export const replicaResourceGcProbeName = (scope: Library, id: string) =>
  `${root(scope)}probes/${hash(id)}.json`;
const recordsRoot = (scope: Library, subject: string) => `${root(scope)}records/${hash(subject)}/`;

function readProbe(value: unknown, library: Library): ReplicaResourceGcProbe {
  const input = readObject(value),
    scope = readReplicaResourceGcScope(input.scope);
  if (
    input.format !== header.format ||
    input.version !== 1 ||
    input.kind !== "probe" ||
    scope.source !== library.source ||
    scope.epoch !== library.epoch ||
    typeof input.nonce !== "string" ||
    !/^[a-zA-Z0-9_-]{16,128}$/.test(input.nonce) ||
    !["dry-run", "execute"].includes(input.mode as string) ||
    !Array.isArray(input.actors) ||
    !input.actors.length ||
    input.actors.length > 256 ||
    !Array.isArray(input.objects) ||
    !input.objects.length ||
    input.objects.length > 256
  )
    return invalid();
  const actors = input.actors.map(actor),
    issuer = actor(input.issuer);
  if (!ordered(actors) || !actors.includes(issuer)) return invalid();
  const objects = input.objects.map(raw => {
    const item = readObject(raw),
      sha256 = hash(item.sha256);
    if (
      typeof item.name !== "string" ||
      typeof item.declaredBytes !== "number" ||
      !Number.isSafeInteger(item.declaredBytes) ||
      item.declaredBytes < 1 ||
      item.declaredBytes > CHUNK_BYTES
    )
      return invalid();
    replicaResourceIncarnation(scope, item.name, sha256);
    return { name: item.name, sha256, declaredBytes: item.declaredBytes };
  });
  if (!ordered(objects.map(item => item.name))) return invalid();
  return {
    ...header,
    kind: "probe",
    scope,
    nonce: input.nonce,
    issuer,
    mode: input.mode as ReplicaResourceGcProbe["mode"],
    horizon: readReplicaAppliedVector(input.horizon),
    actors,
    objects,
  };
}
function readControl(value: unknown): ReplicaResourceGcControl {
  const input = readObject(value);
  if (input.format !== header.format || input.version !== 1) return invalid();
  return { ...header, ...readReplicaGcControlFields(input) };
}

function decode<T>(
  bytes: Uint8Array,
  id: string,
  read: (value: unknown) => T
): ReplicaResourceGcMaterial<T> {
  return readReplicaGcMaterial(bytes, id, read, invalid);
}
export const readReplicaResourceGcProbe = (
  bytes: Uint8Array,
  scope: Library,
  id = bytesHash(bytes)
) => decode(bytes, id, value => readProbe(value, scope));
export const readReplicaResourceGcControl = (bytes: Uint8Array, id = bytesHash(bytes)) =>
  decode(bytes, id, readControl);
export function resourceGcControlMaterial<
  T extends ReplicaResourceGcProbe | ReplicaResourceGcControl,
>(value: T): ReplicaResourceGcMaterial<T> {
  const bytes = encodeUtf8(canonicalJson(value));
  return (
    value.kind === "probe"
      ? readReplicaResourceGcProbe(bytes, value.scope)
      : readReplicaResourceGcControl(bytes)
  ) as ReplicaResourceGcMaterial<T>;
}
export async function publishReplicaResourceGcControl<
  T extends ReplicaResourceGcProbe | ReplicaResourceGcControl,
>(
  provider: ReplicaObjectProvider,
  scope: Library,
  value: T,
  check: () => void
): Promise<ReplicaResourceGcMaterial<T>> {
  const material = resourceGcControlMaterial(value),
    name =
      value.kind === "probe"
        ? replicaResourceGcProbeName(scope, material.id)
        : `${recordsRoot(scope, value.subject)}${material.id}.json`;
  return publishReplicaGcMaterial(provider, name, material, check, invalid);
}

export async function* replicaResourceGcNames(
  provider: ReplicaObjectProvider,
  prefix: string,
  check: () => void
) {
  const cursors = new Set<string>(),
    seen = new Set<string>();
  const list = createReplicaList(provider);
  let after: string | undefined;
  do {
    check();
    const page = await list(prefix, after);
    check();
    if (
      !page ||
      !Array.isArray(page.names) ||
      page.names.length > 256 ||
      page.names.some(name => typeof name !== "string" || !name.startsWith(prefix)) ||
      (page.next !== undefined &&
        (typeof page.next !== "string" ||
          !page.next ||
          page.next.length > 4096 ||
          !page.names.length ||
          cursors.has(page.next)))
    )
      return invalid();
    for (const name of page.names) {
      if (seen.has(name)) return invalid();
      seen.add(name);
      yield name;
    }
    after = page.next;
    if (after) cursors.add(after);
  } while (after);
}
export async function readReplicaResourceGcControls(
  provider: ReplicaObjectProvider,
  scope: Library,
  subject: string,
  check: () => void
) {
  const prefix = recordsRoot(scope, subject),
    records: ReplicaResourceGcMaterial<ReplicaResourceGcControl>[] = [];
  let totalBytes = 0;
  for await (const name of replicaResourceGcNames(provider, prefix, check)) {
    const id = /^([a-f0-9]{64})\.json$/.exec(name.slice(prefix.length))?.[1];
    if (!id || records.length >= 4096) return invalid();
    const bytes = await provider.get(name);
    check();
    if (!bytes) return invalid();
    totalBytes += bytes.length;
    if (totalBytes > 16 * 1024 * 1024)
      throw new Error("REPLICA_RESOURCE_GC_CAPACITY: 控制材料超过本轮预算，原件保留");
    const material = readReplicaResourceGcControl(bytes, id);
    if (material.value.subject !== subject) return invalid();
    records.push(material);
  }
  return records;
}

export { replicaResourceGcMembership } from "./resource-gc";
export function replicaResourceGcReplies(
  records: readonly ReplicaResourceGcMaterial<ReplicaResourceGcControl>[],
  phase: ReplicaResourceGcReply["phase"],
  actors: readonly string[],
  horizon: Readonly<Record<string, string>>
) {
  try {
    return replicaGcReplies(records, phase, actors, horizon);
  } catch {
    return invalid();
  }
}

export function replicaResourceGcMarkMatchesProbe(
  mark: ReplicaResourceGcMark,
  probe: ReplicaResourceGcMaterial<ReplicaResourceGcProbe>
): boolean {
  return (
    mark.nonce === probe.id &&
    canonicalJson(mark.scope) === canonicalJson(probe.value.scope) &&
    canonicalJson(mark.horizon) === canonicalJson(probe.value.horizon) &&
    canonicalJson(mark.objects) === canonicalJson(probe.value.objects) &&
    canonicalJson(mark.participants.map(member => member.actor)) ===
      canonicalJson(probe.value.actors)
  );
}

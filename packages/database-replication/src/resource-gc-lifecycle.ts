import { canonicalJson, readObject, readReplicaAppliedVector } from "@tau/db-schema/replication";
import { CHUNK_BYTES } from "@tau/db-schema/sync-protocol";
import { decodeUtf8, encodeUtf8 } from "./bytes";
import { createReplicaList } from "./object-listing";
import { bytesHash, libraryObjectRoot } from "./objects";
import {
  readReplicaResourceGcScope,
  type ReplicaResourceGcScope,
  type planReplicaResourceGc,
} from "./resource-gc";
import type { ReplicaObjectProvider } from "./transport";

type LibraryScope = Pick<ReplicaResourceGcScope, "source" | "epoch">;
export interface ReplicaResourceGcMark {
  readonly format: "tau-replica-resource-gc";
  readonly version: 1;
  readonly kind: "mark";
  readonly scope: ReplicaResourceGcScope;
  readonly nonce: string;
  readonly horizon: Readonly<Record<string, string>>;
  readonly participants: readonly { readonly actor: string; readonly roots: string }[];
  readonly objects: readonly {
    readonly name: string;
    readonly sha256: string;
    readonly declaredBytes: number;
  }[];
}
export interface VerifiedReplicaResourceGcMark {
  readonly id: string;
  readonly mark: ReplicaResourceGcMark;
}
const MAX_BYTES = 1024 * 1024;
const invalid = (): never => {
  throw new Error("REPLICA_RESOURCE_GC_INVALID: 回收材料无效，原件保留");
};
const hash = (value: unknown): string => {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) return invalid();
  return value;
};
const root = (scope: LibraryScope) => `${libraryObjectRoot(scope.source, scope.epoch)}resources/`;
const markRoot = (scope: LibraryScope) => `${root(scope)}gc/marks/`;
const chunkName = (scope: LibraryScope, sha256: string) =>
  `${root(scope)}chunks/${hash(sha256)}.bin`;
const successor = (scope: LibraryScope, mark: string, sha256: string) =>
  `${root(scope)}incarnations/${hash(mark)}/${hash(sha256)}.bin`;
export function replicaResourceIncarnation(
  scope: LibraryScope,
  name: string,
  sha256: string
): string | undefined {
  if (name === chunkName(scope, sha256)) return;
  const prefix = `${root(scope)}incarnations/`;
  const parts = name.startsWith(prefix)
    ? /^([a-f0-9]{64})\/([a-f0-9]{64})\.bin$/.exec(name.slice(prefix.length))
    : null;
  if (!parts?.[1] || parts[2] !== sha256) return invalid();
  return parts[1];
}
function readMark(value: unknown, library: LibraryScope): ReplicaResourceGcMark {
  const input = readObject(value),
    scope = readReplicaResourceGcScope(input.scope);
  if (
    input.format !== "tau-replica-resource-gc" ||
    input.version !== 1 ||
    input.kind !== "mark" ||
    scope.source !== library.source ||
    scope.epoch !== library.epoch ||
    typeof input.nonce !== "string" ||
    !/^[a-zA-Z0-9_-]{16,128}$/.test(input.nonce) ||
    !Array.isArray(input.participants) ||
    !input.participants.length ||
    input.participants.length > 256 ||
    !Array.isArray(input.objects) ||
    !input.objects.length ||
    input.objects.length > 256
  )
    return invalid();
  const participants = input.participants.map(value => {
    const item = readObject(value);
    if (
      typeof item.actor !== "string" ||
      !item.actor ||
      item.actor.length > 4096 ||
      item.actor.includes("\0")
    )
      return invalid();
    return { actor: item.actor, roots: hash(item.roots) };
  });
  const objects = input.objects.map(value => {
    const item = readObject(value),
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
  if (
    new Set(participants.map(item => item.actor)).size !== participants.length ||
    new Set(objects.map(item => item.name)).size !== objects.length ||
    participants.some((item, index) => {
      const previous = participants[index - 1];
      return previous !== undefined && previous.actor >= item.actor;
    }) ||
    objects.some((item, index) => {
      const previous = objects[index - 1];
      return previous !== undefined && previous.name >= item.name;
    })
  )
    return invalid();
  const mark: ReplicaResourceGcMark = {
    format: "tau-replica-resource-gc",
    version: 1,
    kind: "mark",
    scope,
    nonce: input.nonce,
    horizon: readReplicaAppliedVector(input.horizon),
    participants,
    objects,
  };
  if (canonicalJson(mark) !== canonicalJson(input)) return invalid();
  return mark;
}
export function decodeReplicaResourceGcMark(
  bytes: Uint8Array,
  expected: LibraryScope & { id: string }
): VerifiedReplicaResourceGcMark {
  if (!bytes.length || bytes.length > MAX_BYTES || bytesHash(bytes) !== hash(expected.id))
    return invalid();
  const text = decodeUtf8(bytes),
    mark = readMark(JSON.parse(text), expected);
  if (canonicalJson(mark) !== text || bytesHash(encodeUtf8(text)) !== expected.id) return invalid();
  return { id: expected.id, mark };
}
export function encodeReplicaResourceGcMark(
  plan: ReturnType<typeof planReplicaResourceGc>,
  nonce: string
): Uint8Array {
  const { digest, ...body } = plan;
  if (
    !plan.complete ||
    plan.blockers.length ||
    bytesHash(encodeUtf8(canonicalJson(body))) !== digest
  )
    return invalid();
  const mark = readMark(
    {
      format: "tau-replica-resource-gc",
      version: 1,
      kind: "mark",
      scope: plan.scope,
      nonce,
      horizon: plan.horizon,
      participants: plan.observations,
      objects: [...plan.candidates].sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0
      ),
    },
    plan.scope
  );
  const bytes = encodeUtf8(canonicalJson(mark));
  if (bytes.length > MAX_BYTES) return invalid();
  return bytes;
}

/** Mark一经可见，其物理名字永久退役；中止也不撤销，迟到DELETE只能作用于旧名字。 */
export interface ReplicaResourceLifecycle {
  readonly scope: LibraryScope;
  readonly digest: string;
  readonly marks: readonly VerifiedReplicaResourceGcMark[];
  object(sha256: string): string;
  sources(sha256: string): readonly string[];
  retired(name: string): boolean;
}
class ResourceLifecycleBuilder {
  readonly marks = new Map<string, VerifiedReplicaResourceGcMark>();
  readonly chunks = new Map<string, { readonly size: number; readonly marks: Set<string> }>();
  readonly retired = new Map<
    string,
    { readonly mark: string; readonly sha256: string; readonly declaredBytes: number }
  >();
  readonly scope: LibraryScope;
  constructor(scope: LibraryScope) {
    this.scope = { source: scope.source, epoch: scope.epoch };
  }
  add(id: string, bytes: Uint8Array) {
    const verified = decodeReplicaResourceGcMark(bytes, { ...this.scope, id });
    if (this.marks.has(id)) return invalid();
    this.marks.set(id, verified);
    for (const object of verified.mark.objects) {
      const chunk = this.chunks.get(object.sha256) ?? {
        size: object.declaredBytes,
        marks: new Set<string>(),
      };
      if (chunk.size !== object.declaredBytes) return invalid();
      chunk.marks.add(id);
      this.chunks.set(object.sha256, chunk);
      const previous = this.retired.get(object.name);
      if (
        previous &&
        (previous.sha256 !== object.sha256 || previous.declaredBytes !== object.declaredBytes)
      )
        return invalid();
      if (!previous || id < previous.mark) this.retired.set(object.name, { ...object, mark: id });
    }
  }
  finish(): ReplicaResourceLifecycle {
    for (const { mark } of this.marks.values())
      for (const object of mark.objects) {
        const prior = replicaResourceIncarnation(this.scope, object.name, object.sha256);
        if (
          prior &&
          !this.marks
            .get(prior)
            ?.mark.objects.some(
              item => item.sha256 === object.sha256 && item.declaredBytes === object.declaredBytes
            )
        )
          return invalid();
      }
    const marks = [...this.marks.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const object = (sha256: string) => {
      let name = chunkName(this.scope, sha256);
      for (let depth = 0; depth <= marks.length; depth++) {
        const retired = this.retired.get(name);
        if (!retired) return name;
        name = successor(this.scope, retired.mark, sha256);
      }
      return invalid();
    };
    return {
      scope: { ...this.scope },
      digest: bytesHash(
        encodeUtf8(canonicalJson({ ...this.scope, marks: marks.map(item => item.id) }))
      ),
      marks,
      object,
      sources: sha256 => {
        const preferred = object(sha256),
          candidates = [
            chunkName(this.scope, sha256),
            ...[...(this.chunks.get(sha256)?.marks ?? [])].map(mark =>
              successor(this.scope, mark, sha256)
            ),
          ];
        return [
          preferred,
          ...candidates
            .filter(name => name !== preferred)
            .sort(
              (a, b) =>
                Number(this.retired.has(a)) - Number(this.retired.has(b)) ||
                (a < b ? -1 : a > b ? 1 : 0)
            ),
        ];
      },
      retired: name => this.retired.has(name),
    };
  }
}
export function readReplicaResourceLifecycle(
  scope: LibraryScope,
  materials: Iterable<{ readonly id: string; readonly bytes: Uint8Array }>
): ReplicaResourceLifecycle {
  const builder = new ResourceLifecycleBuilder(scope);
  for (const item of materials) builder.add(item.id, item.bytes);
  return builder.finish();
}

/** 提供方仅保存原字节；确认丢失时按摘要复核，不生成第二份计划身份。 */
export async function publishReplicaResourceGcMark(
  provider: ReplicaObjectProvider,
  scope: LibraryScope,
  bytes: Uint8Array,
  check: () => void
): Promise<VerifiedReplicaResourceGcMark> {
  check();
  const id = bytesHash(bytes),
    verified = decodeReplicaResourceGcMark(bytes, { ...scope, id }),
    name = `${markRoot(scope)}${id}.json`;
  let saved = await provider.get(name);
  check();
  if (!saved) {
    await provider.putImmutable(name, bytes);
    check();
    saved = await provider.get(name);
    check();
  }
  if (!saved || saved.length !== bytes.length || bytesHash(saved) !== id) return invalid();
  return verified;
}
export async function loadReplicaResourceLifecycle(
  provider: ReplicaObjectProvider,
  scope: LibraryScope,
  check: () => void,
  local:
    | Iterable<{ readonly id: string; readonly bytes: Uint8Array }>
    | AsyncIterable<{ readonly id: string; readonly bytes: Uint8Array }> = [],
  noRemoteCollection = false
): Promise<ReplicaResourceLifecycle> {
  const builder = new ResourceLifecycleBuilder(scope),
    prefix = markRoot(scope),
    cursors = new Set<string>(),
    known = new Map<string, Uint8Array>(),
    seen = new Set<string>();
  for await (const item of local) {
    check();
    decodeReplicaResourceGcMark(item.bytes, { ...scope, id: item.id });
    if (known.has(item.id)) return invalid();
    known.set(item.id, item.bytes);
  }
  if (noRemoteCollection && !known.size) return builder.finish();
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
      (page.next !== undefined && (typeof page.next !== "string" || page.next.length > 4096)) ||
      (page.next && (!page.names.length || cursors.has(page.next)))
    )
      return invalid();
    for (const name of page.names) {
      const parts = /^([a-f0-9]{64})\.json$/.exec(name.slice(prefix.length));
      if (!parts?.[1]) return invalid();
      let bytes = await provider.get(name);
      check();
      const retained = known.get(parts[1]);
      if (!bytes && retained) {
        await publishReplicaResourceGcMark(provider, scope, retained, check);
        bytes = retained;
      }
      if (!bytes) return invalid();
      builder.add(parts[1], bytes);
      seen.add(parts[1]);
    }
    after = page.next || undefined;
    if (after) cursors.add(after);
  } while (after);
  for (const [id, bytes] of known)
    if (!seen.has(id)) {
      await publishReplicaResourceGcMark(provider, scope, bytes, check);
      builder.add(id, bytes);
    }
  return builder.finish();
}

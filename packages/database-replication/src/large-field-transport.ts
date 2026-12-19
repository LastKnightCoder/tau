import { createHash } from "./crypto";
import {
  assertReplicaFieldBudget,
  deflateReplicaFields,
  inflateReplicaFieldsAsync,
  readReplicaFieldPage,
  readReplicaFieldRoot,
  replicaFieldChunkBytes,
  replicaFieldReferences,
  type ReplicaFieldKind,
} from "./large-field";
import { bytesHash, replicaObjectChallenge } from "./objects";
import type { ReplicaObjectProvider } from "./transport";

type Result<T> = T | Promise<T>;
export interface ReplicaFieldObjects {
  readFieldObject(kind: ReplicaFieldKind, hash: string): Result<Uint8Array | undefined>;
  writeFieldObject(kind: ReplicaFieldKind, hash: string, bytes: Uint8Array): Result<void>;
}

export class ReplicaFieldWaiting extends Error {
  constructor() {
    super("REPLICA_FIELD_WAITING: 大字段分片尚未到齐，保留原编码等待续传");
  }
}
const invalid = () => new Error("REPLICA_FIELD_INVALID: 大字段完整性校验失败");

export function replicaFieldObjectName(
  libraryRoot: string,
  kind: ReplicaFieldKind,
  hash: string,
  protocolEpoch = 1
) {
  if (
    !Number.isSafeInteger(protocolEpoch) ||
    protocolEpoch < 1 ||
    !["roots", "pages", "chunks"].includes(kind) ||
    !/^[a-f0-9]{64}$/.test(hash)
  )
    throw invalid();
  return `${libraryRoot}data/epoch-${protocolEpoch}/fields/${kind}/${hash}.bin`;
}

type Read = ReplicaFieldObjects["readFieldObject"];
type Write = ReplicaFieldObjects["writeFieldObject"];

export async function replicaTransferFieldRoots(
  frame: Uint8Array,
  read: (hash: string) => Result<Uint8Array | undefined>
) {
  const refs = replicaFieldReferences(frame),
    sizes = new Map<string, number>();
  for (const hash of refs.keys()) {
    const bytes = await read(hash);
    if (!bytes) throw new ReplicaFieldWaiting();
    sizes.set(hash, readReplicaFieldRoot(bytes, hash).length);
  }
  assertReplicaFieldBudget(frame.length, refs, sizes);
  return [...refs.keys()];
}

async function transfer(rootHash: string, read: Read, write?: Write) {
  const get = async (kind: ReplicaFieldKind, hash: string) => {
    const bytes = await read(kind, hash);
    if (!bytes) throw new ReplicaFieldWaiting();
    if (bytesHash(bytes) !== hash) throw invalid();
    return bytes;
  };
  const rootBytes = await get("roots", rootHash),
    root = readReplicaFieldRoot(rootBytes, rootHash);
  const whole = createHash("sha256");
  let length = 0;
  for (const page of root.pages) {
    const pageBytes = await get("pages", page.hash),
      chunks = readReplicaFieldPage(pageBytes, page.hash);
    if (chunks.length !== page.count) throw invalid();
    for (const chunk of chunks) {
      const bytes = await get("chunks", chunk.hash);
      if (
        bytes.byteLength !== chunk.size ||
        chunk.size !== Math.min(replicaFieldChunkBytes, root.length - length)
      )
        throw invalid();
      whole.update(bytes);
      length += bytes.byteLength;
      await write?.("chunks", chunk.hash, bytes);
    }
    await write?.("pages", page.hash, pageBytes);
  }
  if (length !== root.length || whole.digest("hex") !== root.sha256) throw invalid();
  await write?.("roots", rootHash, rootBytes);
}

export function publishReplicaFieldClosure(
  provider: Pick<ReplicaObjectProvider, "get" | "putImmutable">,
  libraryRoot: string,
  local: Pick<ReplicaFieldObjects, "readFieldObject">,
  rootHash: string,
  protocolEpoch = 1
) {
  return transfer(
    rootHash,
    (kind, hash) => local.readFieldObject(kind, hash),
    async (kind, hash, bytes) => {
      const name = replicaFieldObjectName(libraryRoot, kind, hash, protocolEpoch);
      let saved = await provider.get(name);
      if (!saved) {
        await provider.putImmutable(name, bytes);
        saved = await provider.get(name);
      }
      if (!saved) throw new ReplicaFieldWaiting();
      if (saved.length !== bytes.length || bytesHash(saved) !== hash) throw invalid();
    }
  );
}

export function receiveReplicaFieldClosure(
  provider: Pick<ReplicaObjectProvider, "get">,
  libraryRoot: string,
  local: ReplicaFieldObjects,
  rootHash: string,
  protocolEpoch = 1
) {
  const verified = new Set<string>();
  // 同一分片可被多个页重用；每次只保留当前页和一个分片。
  return transfer(
    rootHash,
    async (kind, hash) => {
      const cached = await local.readFieldObject(kind, hash);
      if (cached && bytesHash(cached) === hash) {
        verified.add(kind + hash);
        return cached;
      }
      return provider.get(replicaFieldObjectName(libraryRoot, kind, hash, protocolEpoch));
    },
    (kind, hash, bytes) => {
      if (!verified.delete(kind + hash)) return local.writeFieldObject(kind, hash, bytes);
    }
  );
}

export async function verifyReplicaFieldClosure(
  provider: Pick<ReplicaObjectProvider, "get" | "proveObjects">,
  libraryRoot: string,
  rootHash: string,
  protocolEpoch = 1,
  local?: Pick<ReplicaFieldObjects, "readFieldObject">
) {
  const pending = new Map<string, ReturnType<typeof replicaObjectChallenge> & { hash: string }>();
  let size = 0;
  const flush = async () => {
    if (!pending.size) return;
    const batch = [...pending.values()];
    const proofs = await provider.proveObjects?.(batch.map(({ name, nonce }) => ({ name, nonce })));
    for (const [index, { name, digest, hash }] of batch.entries()) {
      if (proofs?.length === batch.length && proofs[index] === digest) continue;
      const bytes = await provider.get(name);
      if (!bytes) throw new ReplicaFieldWaiting();
      if (bytesHash(bytes) !== hash) throw invalid();
    }
    pending.clear();
    size = 0;
  };
  await transfer(rootHash, async (kind, hash) => {
    const name = replicaFieldObjectName(libraryRoot, kind, hash, protocolEpoch);
    if (!local || !provider.proveObjects) return provider.get(name);
    const bytes = await local.readFieldObject(kind, hash);
    if (!bytes || bytesHash(bytes) !== hash) return provider.get(name);
    // 仅保留本次挑战的摘要，整字段仍按原顺序校验。未确认的项必须回读云端原件。
    if (!pending.has(name)) {
      if (pending.size === 16 || size + bytes.length > 8 * 1024 * 1024) await flush();
      pending.set(name, { ...replicaObjectChallenge(name, bytes), hash });
      size += bytes.length;
    }
    return bytes;
  });
  await flush();
}

export async function publishReplicaCheckpointRow(
  provider: ReplicaObjectProvider,
  libraryRoot: string,
  bytes: Uint8Array,
  protocolEpoch = 1
) {
  const objects = new Map<string, Uint8Array>();
  const frame = deflateReplicaFields(bytes, (kind, hash, value) => objects.set(kind + hash, value));
  for (const root of await replicaTransferFieldRoots(frame, hash => objects.get("roots" + hash)))
    await publishReplicaFieldClosure(
      provider,
      libraryRoot,
      { readFieldObject: (kind, hash) => objects.get(kind + hash) },
      root,
      protocolEpoch
    );
  return frame;
}

export async function inflateReplicaLocalWire(bytes: Uint8Array, read: Read) {
  return inflateReplicaFieldsAsync(bytes, async (kind, hash) => {
    const value = await read(kind, hash);
    if (!value) throw new ReplicaFieldWaiting();
    return value;
  });
}

export async function receiveReplicaCheckpointRow(
  provider: Pick<ReplicaObjectProvider, "get">,
  libraryRoot: string,
  bytes: Uint8Array,
  protocolEpoch = 1
) {
  return inflateReplicaLocalWire(bytes, (kind, hash) =>
    provider.get(replicaFieldObjectName(libraryRoot, kind, hash, protocolEpoch))
  );
}

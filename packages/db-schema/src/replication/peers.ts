import { assertCounter, canonicalJson, readObject, readText } from "./value";

interface PeerRecordBase {
  readonly format: "tau-replica-peer";
  readonly version: 1;
  readonly source: string;
  readonly epoch: string;
  readonly actor: string;
  readonly issuer: string;
  readonly sequence: string;
  readonly updatedAt: number;
}
export interface ReplicaPeerWatermark extends PeerRecordBase {
  readonly kind: "watermark";
  readonly name: string;
  readonly protocolEpoch: number;
  readonly schemaRevision: number;
  readonly profile: string;
  readonly checkpoint: string;
  readonly applied: Readonly<Record<string, string>>;
  readonly settled: boolean;
  readonly rollup?: string;
}
export interface ReplicaPeerRetirement extends PeerRecordBase {
  readonly kind: "retirement";
}
export type ReplicaPeerRecord = ReplicaPeerWatermark | ReplicaPeerRetirement;

export function readReplicaAppliedVector(input: unknown): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(readObject(input)).map(([actor, sequence]) => {
      readText(actor);
      if (actor.includes("#")) throw new Error("REPLICA_PEER_INVALID: 设备身份无效");
      assertCounter(sequence, true);
      return [actor, sequence];
    })
  );
}

export function replicaVectorCovers(
  applied: Readonly<Record<string, string>>,
  required: Readonly<Record<string, string>>
): boolean {
  const checked = readReplicaAppliedVector(applied);
  return Object.entries(readReplicaAppliedVector(required)).every(
    ([actor, sequence]) => BigInt(checked[actor] ?? "0") >= BigInt(sequence)
  );
}

export function encodeReplicaPeerRecord(record: ReplicaPeerRecord): Uint8Array {
  const bytes = new TextEncoder().encode(canonicalJson(record));
  decodeReplicaPeerRecord(bytes);
  return bytes;
}

export function decodeReplicaPeerRecord(bytes: Uint8Array): ReplicaPeerRecord {
  if (bytes.byteLength > 1024 * 1024) throw new Error("REPLICA_PEER_CAPACITY");
  // 不剥离 BOM，否则重新编码转发会在同一序号生成第二份原件。
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (text.charCodeAt(0) === 0xfeff) throw new Error("REPLICA_PEER_INVALID: 非规范设备记录");
  const input = readObject(JSON.parse(text));
  if (
    input.format !== "tau-replica-peer" ||
    input.version !== 1 ||
    !Number.isSafeInteger(input.updatedAt) ||
    Number(input.updatedAt) < 0
  )
    throw new Error("REPLICA_PEER_INVALID");
  const base: PeerRecordBase = {
    format: "tau-replica-peer",
    version: 1,
    source: readText(input.source),
    epoch: readText(input.epoch),
    actor: readText(input.actor),
    issuer: readText(input.issuer),
    sequence: readText(input.sequence),
    updatedAt: Number(input.updatedAt),
  };
  assertCounter(base.sequence);
  if (base.actor.includes("#") || base.issuer.includes("#"))
    throw new Error("REPLICA_PEER_INVALID");
  let record: ReplicaPeerRecord;
  if (input.kind === "retirement") record = { ...base, kind: "retirement" };
  else if (input.kind === "watermark") {
    if (
      base.actor !== base.issuer ||
      typeof input.settled !== "boolean" ||
      !Number.isSafeInteger(input.protocolEpoch) ||
      Number(input.protocolEpoch) < 1 ||
      !Number.isSafeInteger(input.schemaRevision) ||
      Number(input.schemaRevision) < 1 ||
      typeof input.profile !== "string" ||
      !/^[a-f0-9]{64}$/.test(input.profile) ||
      (input.rollup !== undefined &&
        (Number(input.protocolEpoch) < 1 ||
          typeof input.rollup !== "string" ||
          !/^[a-f0-9]{64}$/.test(input.rollup)))
    )
      throw new Error("REPLICA_PEER_INVALID");
    const name = readText(input.name);
    if (new TextEncoder().encode(name).byteLength > 256) throw new Error("REPLICA_PEER_INVALID");
    record = {
      ...base,
      kind: "watermark",
      name,
      protocolEpoch: Number(input.protocolEpoch),
      schemaRevision: Number(input.schemaRevision),
      profile: input.profile,
      checkpoint: readText(input.checkpoint),
      applied: readReplicaAppliedVector(input.applied),
      settled: input.settled,
      ...(input.rollup === undefined ? {} : { rollup: input.rollup as string }),
    };
  } else throw new Error("REPLICA_PEER_INVALID");
  if (canonicalJson(record) !== text) throw new Error("REPLICA_PEER_INVALID: 非规范设备记录");
  return record;
}

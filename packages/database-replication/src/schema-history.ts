import {
  canonicalJson,
  compileReplicationProfile,
  canonicalReplicationTable,
  referencedSchemaNames,
  readObject,
  type ReplicationProfile,
  type ReplicaProfileHistoryStep,
} from "@tau/db-schema/replication";
import { Buffer, encodeUtf8, decodeUtf8 } from "./bytes";
import { createHash } from "./crypto";
import type { ReplicaDataScope } from "./transport";

const maxMaterialBytes = 64 * 1024 * 1024;
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const damaged = () =>
  new Error("REPLICA_SCHEMA_HISTORY_INVALID: 历史规则见证与配对依据不符，原材料保留");
const capacity = () =>
  new Error("REPLICA_SCHEMA_HISTORY_CAPACITY: 历史规则见证超过读取预算，原材料保留");
const identifier = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  !value.includes("\0") &&
  encodeUtf8(value).byteLength <= 256;
const profileHash = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export type ReplicaSchemaStep = ReplicaProfileHistoryStep;
export interface ReplicaSchemaHistory {
  readonly source: string;
  readonly epoch: string;
  readonly steps: readonly ReplicaSchemaStep[];
}
export interface ReplicaSchemaHistoryScope {
  readonly source: string;
  readonly epoch: string;
  readonly origin: ReplicaDataScope;
  readonly target: ReplicaDataScope;
}

export async function replicaProfileWitness(profile: ReplicationProfile): Promise<string> {
  if (!profile.definition)
    throw new Error("REPLICA_PROFILE_MATERIAL_MISSING: 缺少原规则见证，原材料保留");
  let material: Uint8Array | undefined;
  const compiled = await compileReplicationProfile(
    profile.definition.catalog,
    profile.definition.policies,
    async bytes => {
      if (bytes.byteLength > maxMaterialBytes) throw capacity();
      material = bytes;
      return digest(bytes);
    }
  );
  if (!material || compiled.hash !== profile.hash) throw damaged();
  return decodeUtf8(material);
}

/** 导出事实规则及指纹见证，不发送本机完整catalog或私有声明。 */
export async function encodeReplicaProfileMaterial(
  profile: ReplicationProfile
): Promise<Uint8Array> {
  const witness = await replicaProfileWitness(profile);
  if (!profile.definition) throw damaged();
  const bytes = encodeUtf8(
    canonicalJson({
      version: 1,
      tables: profile.tables,
      schemaNames: referencedSchemaNames(
        profile.tables,
        profile.definition.catalog.map(table => table.name)
      ),
      fingerprint: JSON.parse(witness) as unknown,
    })
  );
  decodeReplicaProfileMaterial(bytes, profile.hash);
  return bytes;
}

// 同一进程的只读规划、接管与重开会遇到相同原件。规则摘要不覆盖本机声明，复用前必须核对完整字节。
const materials = new Map<string, { raw: Buffer; profile: ReplicationProfile }>();
let materialBytes = 0;
function immutable(value: unknown) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) immutable(child);
  Object.freeze(value);
}

export function decodeReplicaProfileMaterial(bytes: Uint8Array, hash: string): ReplicationProfile {
  if (bytes.byteLength > maxMaterialBytes) throw capacity();
  if (!profileHash(hash)) throw damaged();
  const previous = materials.get(hash);
  if (
    previous &&
    previous.raw.length === bytes.length &&
    previous.raw.equals(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
  ) {
    materials.delete(hash);
    materials.set(hash, previous);
    return previous.profile;
  }
  try {
    const value = readObject(JSON.parse(decodeUtf8(bytes)));
    if (
      value.version !== 1 ||
      Object.keys(value).length !== 4 ||
      !Array.isArray(value.tables) ||
      !Array.isArray(value.schemaNames) ||
      value.schemaNames.some(name => typeof name !== "string")
    )
      throw damaged();
    for (const input of value.tables) {
      const table = readObject(input);
      if (
        typeof table.name !== "string" ||
        !Array.isArray(table.columns) ||
        !Array.isArray(table.fields) ||
        !Array.isArray(table.groups) ||
        !Array.isArray(table.primaryKey)
      )
        throw damaged();
    }
    const fingerprint = readObject(value.fingerprint);
    const tables = value.tables as ReplicationProfile["tables"];
    if (
      fingerprint.version !== 1 ||
      digest(encodeUtf8(canonicalJson(fingerprint))) !== hash ||
      canonicalJson(fingerprint.tables) !==
        canonicalJson(
          tables.map(table => canonicalReplicationTable(table, value.schemaNames as string[]))
        )
    )
      throw damaged();
    const profile: ReplicationProfile = { version: 1, hash, tables };
    if (bytes.byteLength <= 4 * 1024 * 1024) {
      immutable(profile);
      if (previous) {
        materials.delete(hash);
        materialBytes -= previous.raw.byteLength;
      }
      while (materialBytes + bytes.byteLength > 4 * 1024 * 1024 || materials.size >= 16) {
        const first = materials.entries().next().value;
        if (!first) break;
        materials.delete(first[0]);
        materialBytes -= first[1].raw.byteLength;
      }
      materials.set(hash, { raw: Buffer.from(bytes), profile });
      materialBytes += bytes.byteLength;
    }
    return profile;
  } catch {
    throw damaged();
  }
}

export async function encodeReplicaSchemaHistory(history: ReplicaSchemaHistory) {
  const steps = [];
  let remaining = maxMaterialBytes;
  for (const step of history.steps) {
    const material = step.material ?? (await encodeReplicaProfileMaterial(step.profile));
    remaining -= material.byteLength;
    if (remaining < 0) throw capacity();
    steps.push({
      schemaRevision: step.schemaRevision,
      profile: step.profile.hash,
      material: JSON.parse(decodeUtf8(material)) as unknown,
    });
  }
  const bytes = encodeUtf8(
    canonicalJson({
      format: "tau-replica-schema-history",
      version: 1,
      source: history.source,
      epoch: history.epoch,
      steps,
    })
  );
  if (bytes.byteLength > maxMaterialBytes) throw capacity();
  const hash = digest(bytes);
  const first = steps[0],
    last = steps.at(-1);
  if (!first || !last) throw damaged();
  decodeReplicaSchemaHistory(bytes, hash, {
    source: history.source,
    epoch: history.epoch,
    origin: { schemaRevision: first.schemaRevision, profile: first.profile },
    target: { schemaRevision: last.schemaRevision, profile: last.profile },
  });
  return { bytes, hash };
}

export function decodeReplicaSchemaHistory(
  bytes: Uint8Array,
  hash: string,
  scope: ReplicaSchemaHistoryScope
): ReplicaSchemaHistory {
  return readReplicaSchemaHistory(
    bytes,
    hash,
    scope,
    target =>
      target.schemaRevision === scope.target.schemaRevision &&
      target.profile === scope.target.profile
  );
}

export function readReplicaSchemaHistory(
  bytes: Uint8Array,
  hash: string,
  scope: Omit<ReplicaSchemaHistoryScope, "target">,
  acceptsTarget: (target: ReplicaDataScope) => boolean
): ReplicaSchemaHistory {
  if (bytes.byteLength > maxMaterialBytes) throw capacity();
  if (!profileHash(hash) || digest(bytes) !== hash) throw damaged();
  try {
    const value = readObject(JSON.parse(decodeUtf8(bytes)));
    if (
      value.format !== "tau-replica-schema-history" ||
      value.version !== 1 ||
      Object.keys(value).length !== 5 ||
      !identifier(value.source) ||
      !identifier(value.epoch) ||
      value.source !== scope.source ||
      value.epoch !== scope.epoch ||
      !Array.isArray(value.steps) ||
      !value.steps.length
    )
      throw damaged();
    const hashes = new Set<string>();
    let revision = 0;
    const steps = value.steps.map(input => {
      const step = readObject(input);
      if (
        Object.keys(step).length !== 3 ||
        !Number.isSafeInteger(step.schemaRevision) ||
        Number(step.schemaRevision) <= revision ||
        !profileHash(step.profile) ||
        hashes.has(step.profile)
      )
        throw damaged();
      revision = Number(step.schemaRevision);
      hashes.add(step.profile);
      const material = encodeUtf8(canonicalJson(step.material));
      return {
        schemaRevision: revision,
        profile: decodeReplicaProfileMaterial(material, step.profile),
        material,
      };
    });
    const matches = (step: ReplicaSchemaStep | undefined, expected: ReplicaDataScope) =>
      step?.schemaRevision === expected.schemaRevision && step.profile.hash === expected.profile;
    const last = steps.at(-1);
    if (
      !matches(steps[0], scope.origin) ||
      !last ||
      !acceptsTarget({ schemaRevision: last.schemaRevision, profile: last.profile.hash })
    )
      throw damaged();
    return { source: value.source, epoch: value.epoch, steps };
  } catch {
    throw damaged();
  }
}

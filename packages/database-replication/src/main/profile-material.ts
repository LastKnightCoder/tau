import type Database from "better-sqlite3";
import {
  canonicalJson,
  compileReplicationProfile,
  readObject,
  type ReplicationProfile,
  type ReplicaCheckpointSource,
} from "@tau/db-schema/replication";
import { createHash } from "../crypto";
import type { ReplicaRegistration } from "../registration";
import type { ReplicaDataScope } from "../transport";
import {
  encodeReplicaSchemaHistory,
  decodeReplicaProfileMaterial,
  encodeReplicaProfileMaterial,
  type ReplicaSchemaStep,
} from "../schema-history";
import { unzlibSync } from "fflate";
import { Buffer, decodeUtf8, encodeUtf8 } from "../bytes";
import legacyUpgrade from "./legacy-upgrade-rules.json";
import { quoteIdentifier, readReplicationCatalog } from "../catalog";

const rulesDigest = (key: string, material: string) =>
  createHash("sha256").update(key).update(material).digest("hex");
// 本机表不参与同步指纹。同一指纹的原定义仍用于同步历史，离线捕获按写入时的结构版本取声明。
const rulesKey = (profile: string, revision: number) =>
  `replica:definition:${profile}:rules:${revision}`;
const rulesBudget = 4 * 1024 * 1024;

export function rememberCapturePolicies(
  db: Database.Database,
  profile: ReplicationProfile,
  revision: number
) {
  if (!profile.definition) throw new Error("REPLICA_PROFILE_MATERIAL_MISSING");
  const key = rulesKey(profile.hash, revision);
  const material = canonicalJson(profile.definition.policies);
  const value = rulesDigest(key, material) + material;
  if (encodeUtf8(value).byteLength > rulesBudget)
    throw new Error("REPLICA_PROFILE_MATERIAL_CAPACITY");
  const result = db
    .prepare(
      "INSERT INTO schema_meta(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING"
    )
    .run(key, value, Date.now());
  if (
    !result.changes &&
    !db.prepare("SELECT 1 FROM schema_meta WHERE key=? AND value=?").get(key, value)
  )
    throw new Error("REPLICA_PROFILE_MATERIAL_DAMAGED: 同一结构版本的捕获声明不符");
}

export function readCapturePolicies(db: Database.Database, profile: string, revision: number) {
  const key = rulesKey(profile, revision);
  const value = db
    .prepare(
      "SELECT CASE WHEN length(CAST(value AS BLOB))<=? THEN value END FROM schema_meta WHERE key=?"
    )
    .pluck()
    .get(rulesBudget, key);
  if (value === undefined) return;
  if (typeof value !== "string" || value.slice(0, 64) !== rulesDigest(key, value.slice(64)))
    throw new Error("REPLICA_PROFILE_MATERIAL_DAMAGED");
  return JSON.parse(value.slice(64)) as NonNullable<ReplicationProfile["definition"]>["policies"];
}

// 未封存规则的移动端只发布过这一版中间布局，调用方还须用实际目录核对发行指纹。
export function legacyMobileUpgradeRules(epoch: number, revision: number) {
  if (legacyUpgrade.protocolEpoch !== epoch || legacyUpgrade.schemaRevision !== revision) return;
  const raw = unzlibSync(Buffer.from(legacyUpgrade.deflate, "base64"));
  return {
    profile: legacyUpgrade.profileHash,
    policies: JSON.parse(decodeUtf8(raw)) as NonNullable<
      ReplicationProfile["definition"]
    >["policies"],
  };
}

// 仅用于已知写入指纹的原件。捕获清单也含本机观察表，事实、投影和编号池由重编译后的完整指纹核对。
export function completeLegacyPolicies(db: Database.Database, historical: ReplicationProfile) {
  if (!historical.definition) throw new Error("REPLICA_PROFILE_MATERIAL_MISSING");
  const names = new Set(readReplicationCatalog(db).map(table => table.name));
  const prior = { ...historical.definition.policies };
  for (const [name, policy] of Object.entries(prior)) {
    if (policy.scope === "local" && !names.has(name)) delete prior[name];
  }
  for (const name of names) {
    if (Object.hasOwn(prior, name)) continue;
    if (historical.tables.some(table => table.name === name))
      throw new Error("REPLICA_PROFILE_MATERIAL_MISSING");
    prior[name] = { scope: "local" };
  }
  return prior;
}

const pathKey = "replica:profile-path";
export type ProfileAnchor = Pick<
  ReplicaRegistration,
  | "sourceId"
  | "generation"
  | "epoch"
  | "actor"
  | "schemaRevision"
  | "profileHash"
  | "dataScope"
  | "schemaHistory"
  | "archive"
>;
interface ProfilePath {
  readonly version: 1;
  readonly sourceId: string;
  readonly generation: string;
  readonly epoch: string;
  readonly actor: string;
  readonly steps: readonly ReplicaDataScope[];
}
const pathError = () =>
  new Error("REPLICA_PROFILE_PATH_INVALID: 本机规则路径与原登记不符，原材料保留");

/** 安全登记固定初始规则绑定；后续规则路径留在同一主库，不改写原登记或启停意图。 */
export function readMainReplicaProfilePath(
  db: Database.Database,
  anchor: ProfileAnchor
): ProfilePath {
  const raw = db
    .prepare(
      "SELECT CASE WHEN length(CAST(value AS BLOB))<=65536 THEN value END AS value FROM schema_meta WHERE key=?"
    )
    .get(pathKey) as { value: string | null } | undefined;
  if (!raw) return parseMainReplicaProfilePath(undefined, anchor);
  if (typeof raw.value !== "string") throw pathError();
  return parseMainReplicaProfilePath(raw.value, anchor);
}

export function parseMainReplicaProfilePath(
  material: string | undefined,
  anchor: ProfileAnchor
): ProfilePath {
  if (material === undefined) {
    if (anchor.dataScope && anchor.dataScope.profile !== anchor.profileHash) throw pathError();
    return {
      version: 1,
      sourceId: anchor.sourceId,
      generation: anchor.generation,
      epoch: anchor.epoch,
      actor: anchor.actor,
      steps: [
        anchor.dataScope ?? { schemaRevision: anchor.schemaRevision, profile: anchor.profileHash },
      ],
    };
  }
  try {
    if (new TextEncoder().encode(material).byteLength > 65536) throw pathError();
    const path = readObject(JSON.parse(material));
    if (
      path.version !== 1 ||
      Object.keys(path).length !== 6 ||
      ["sourceId", "generation", "epoch", "actor"].some(
        name => Reflect.get(path, name) !== Reflect.get(anchor, name)
      ) ||
      !Array.isArray(path.steps) ||
      !path.steps.length
    )
      throw pathError();
    let revision = 0;
    const hashes = new Set<string>();
    for (const input of path.steps) {
      const step = readObject(input);
      if (
        Object.keys(step).length !== 2 ||
        !Number.isSafeInteger(step.schemaRevision) ||
        Number(step.schemaRevision) <= revision ||
        typeof step.profile !== "string" ||
        !/^[0-9a-f]{64}$/.test(step.profile) ||
        hashes.has(step.profile)
      )
        throw pathError();
      revision = Number(step.schemaRevision);
      hashes.add(step.profile);
    }
    const first = path.steps[0];
    const origin = anchor.dataScope ?? {
      schemaRevision: anchor.schemaRevision,
      profile: anchor.profileHash,
    };
    const bound = path.steps.find(step => step.profile === anchor.profileHash);
    if (
      first.schemaRevision !== origin.schemaRevision ||
      first.profile !== origin.profile ||
      !bound ||
      bound.schemaRevision > anchor.schemaRevision
    )
      throw pathError();
    return path as unknown as ProfilePath;
  } catch {
    throw pathError();
  }
}

export function rebindMainReplicaProfileActor(
  db: Database.Database,
  anchor: ProfileAnchor,
  actor: string
): void {
  if (!db.inTransaction) throw new Error("REPLICA_TRANSACTION_ACTIVE");
  const previous = readMainReplicaProfilePath(db, anchor);
  if (previous.actor === actor) return;
  db.prepare("UPDATE schema_meta SET value=? WHERE key=?").run(
    canonicalJson({ ...previous, actor }),
    pathKey
  );
}

export function rememberMainReplicaProfileStep(
  db: Database.Database,
  anchor: ProfileAnchor,
  profile: ReplicationProfile,
  schemaRevision: number,
  updatedAt = Date.now()
): void {
  db.transaction(() => {
    const previous = readMainReplicaProfilePath(db, anchor);
    const last = previous.steps.at(-1);
    if (
      !last ||
      !Number.isSafeInteger(schemaRevision) ||
      schemaRevision < last.schemaRevision ||
      (profile.hash !== last.profile &&
        (schemaRevision === last.schemaRevision ||
          previous.steps.some(step => step.profile === profile.hash)))
    )
      throw pathError();
    rememberMainReplicaProfile(db, profile, updatedAt);
    if (profile.hash === last.profile) return;
    const value = canonicalJson({
      ...previous,
      steps: [...previous.steps, { schemaRevision, profile: profile.hash }],
    });
    if (new TextEncoder().encode(value).byteLength > 65536) throw pathError();
    db.prepare(
      "INSERT INTO schema_meta(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at"
    ).run(pathKey, value, updatedAt);
  }).immediate();
}

export async function recoverMainReplicaProfilePath(
  db: Database.Database,
  anchor: ProfileAnchor,
  current: ReplicationProfile,
  schemaRevision: number
): Promise<{
  previousProfiles: readonly ReplicationProfile[];
  dataScope: ReplicaDataScope;
  profileHistory: readonly ReplicaSchemaStep[];
}> {
  const path = readMainReplicaProfilePath(db, anchor);
  const last = path.steps.at(-1);
  if (!last || last.profile !== current.hash || last.schemaRevision > schemaRevision)
    throw pathError();
  const previousProfiles: ReplicationProfile[] = [];
  const profileHistory: ReplicaSchemaStep[] = [];
  let remaining = 64 * 1024 * 1024;
  for (const step of path.steps.slice(0, -1)) {
    const value = await readMainReplicaProfileMaterial(db, step.profile, remaining, true);
    remaining -= value.byteLength;
    previousProfiles.push(value.profile);
    profileHistory.push({
      schemaRevision: step.schemaRevision,
      profile: value.profile,
      material: value.material,
    });
  }
  const savedCurrent = db
    .prepare("SELECT 1 FROM schema_meta WHERE key IN (?,?)")
    .get(key(current.hash), `replica:compiled:${current.hash}`);
  const currentMaterial = savedCurrent
    ? await readMainReplicaProfileMaterial(db, current.hash, remaining, true)
    : { profile: current, material: undefined };
  profileHistory.push({
    schemaRevision: last.schemaRevision,
    profile: currentMaterial.profile,
    material: currentMaterial.material,
  });
  return {
    previousProfiles,
    profileHistory,
    dataScope: anchor.dataScope ?? {
      schemaRevision: anchor.schemaRevision,
      profile: anchor.profileHash,
    },
  };
}

export async function describeMainReplicaSchemaHistory(
  db: Database.Database,
  anchor: ProfileAnchor,
  current: ReplicationProfile,
  schemaRevision: number
) {
  const path = readMainReplicaProfilePath(db, anchor);
  const history = await recoverMainReplicaProfilePath(db, anchor, current, schemaRevision);
  return assembleMainReplicaSchemaHistory(
    anchor,
    current,
    schemaRevision,
    path,
    history.profileHistory
  );
}

export async function assembleMainReplicaSchemaHistory(
  anchor: ProfileAnchor,
  current: ReplicationProfile,
  schemaRevision: number,
  input: ProfilePath,
  profiles: readonly Pick<ReplicaSchemaStep, "profile" | "material">[]
) {
  const path = parseMainReplicaProfilePath(canonicalJson(input), anchor);
  const last = path.steps.at(-1);
  if (!last || last.profile !== current.hash || last.schemaRevision > schemaRevision)
    throw pathError();
  if (path.steps.length === 1) return;
  return encodeReplicaSchemaHistory({
    source: anchor.sourceId,
    epoch: anchor.epoch,
    steps: path.steps.map((step, index) => {
      const value =
        profiles.find(value => value.profile.hash === step.profile) ??
        (step.profile === current.hash ? { profile: current } : undefined);
      if (!value) throw new Error("REPLICA_PROFILE_MATERIAL_MISSING: 旧规则见证缺失，原材料保留");
      return {
        ...value,
        schemaRevision: index === path.steps.length - 1 ? schemaRevision : step.schemaRevision,
      };
    }),
  });
}

/** 首加只在空候选中保全规则，路径绑定目标本机登记。 */
export async function initializeMainReplicaProfileHistory(
  db: Database.Database,
  anchor: ProfileAnchor,
  current: ReplicationProfile,
  schemaRevision: number,
  checkpoint: ReplicaCheckpointSource
): Promise<readonly ReplicationProfile[]> {
  const steps = checkpoint.profileHistory;
  const origin = anchor.dataScope ?? {
    schemaRevision: anchor.schemaRevision,
    profile: anchor.profileHash,
  };
  if (
    !steps?.length ||
    checkpoint.header.source !== anchor.sourceId ||
    checkpoint.header.epoch !== anchor.epoch ||
    (checkpoint.origin ?? checkpoint.header).profile !== origin.profile ||
    (checkpoint.origin &&
      (checkpoint.origin.source !== anchor.sourceId ||
        checkpoint.origin.epoch !== anchor.epoch ||
        checkpoint.origin.id !== checkpoint.header.id))
  )
    throw pathError();
  if (db.prepare("SELECT 1 FROM replica_state LIMIT 1").get()) throw pathError();
  for (const table of current.tables)
    if (db.prepare(`SELECT 1 FROM ${quoteIdentifier(table.name)} LIMIT 1`).get())
      throw new Error("REPLICA_BOOTSTRAP_NOT_EMPTY: 加入不能覆盖现有资料");
  const path = parseMainReplicaProfilePath(
    canonicalJson({
      version: 1,
      sourceId: anchor.sourceId,
      generation: anchor.generation,
      epoch: anchor.epoch,
      actor: anchor.actor,
      steps: steps.map(step => ({
        schemaRevision: step.schemaRevision,
        profile: step.profile.hash,
      })),
    }),
    anchor
  );
  const last = path.steps.at(-1);
  if (!last || last.profile !== current.hash || last.schemaRevision > schemaRevision)
    throw pathError();
  const materials: { hash: string; value: string; profile: ReplicationProfile }[] = [];
  let remaining = 64 * 1024 * 1024;
  for (const step of steps) {
    const bytes = step.material ?? (await encodeReplicaProfileMaterial(step.profile));
    remaining -= bytes.byteLength;
    if (remaining < 0)
      throw new Error("REPLICA_PROFILE_MATERIAL_CAPACITY: 规则路径超过保存预算，原材料保留");
    materials.push({
      hash: step.profile.hash,
      value: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      profile: decodeReplicaProfileMaterial(bytes, step.profile.hash),
    });
  }
  if (
    db
      .prepare("SELECT 1 FROM schema_meta WHERE key IN (?,?)")
      .get(key(current.hash), `replica:compiled:${current.hash}`)
  )
    await recoverMainReplicaProfile(db, current.hash);
  db.transaction(() => {
    const raw = db.prepare("SELECT value FROM schema_meta WHERE key=?").pluck().get(pathKey);
    if (
      raw !== undefined &&
      (typeof raw !== "string" ||
        canonicalJson(parseMainReplicaProfilePath(raw, anchor)) !== canonicalJson(path))
    )
      throw pathError();
    const insert = db.prepare(
      "INSERT INTO schema_meta(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING"
    );
    for (const item of materials) {
      const name = `replica:compiled:${item.hash}`;
      const previous = db.prepare("SELECT value FROM schema_meta WHERE key=?").pluck().get(name);
      if (previous !== undefined) {
        if (typeof previous !== "string") throw damaged();
        decodeReplicaProfileMaterial(encodeUtf8(previous), item.hash);
      }
      insert.run(name, item.value, Date.now());
    }
    rememberMainReplicaProfile(db, current);
    insert.run(pathKey, canonicalJson(path), Date.now());
  }).immediate();
  return materials.slice(0, -1).map(item => item.profile);
}

const key = (hash: string) => {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("REPLICA_PROFILE_MATERIAL_DAMAGED: 指纹无效");
  return `replica:definition:${hash}`;
};
const damaged = () =>
  new Error("REPLICA_PROFILE_MATERIAL_DAMAGED: 旧结构与声明见证损坏，原队列保留");

/** 每个指纹的原定义只保全一次，后续结构变化不能覆盖旧迁移输入。 */
export function rememberMainReplicaProfile(
  db: Database.Database,
  profile: ReplicationProfile,
  updatedAt = Date.now()
) {
  if (!profile.definition) throw new Error("REPLICA_PROFILE_MATERIAL_MISSING: 缺少结构与声明见证");
  const material = canonicalJson(profile.definition);
  if (new TextEncoder().encode(material).byteLength > 64 * 1024 * 1024)
    throw new Error("REPLICA_PROFILE_MATERIAL_CAPACITY: 结构见证超过保存预算，原队列保留");
  db.prepare(
    "INSERT INTO schema_meta(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING"
  ).run(key(profile.hash), material, updatedAt);
}

export async function recoverMainReplicaProfile(
  db: Database.Database,
  hash: string,
  maxBytes = 64 * 1024 * 1024
): Promise<ReplicationProfile> {
  return (await readMainReplicaProfileMaterial(db, hash, maxBytes)).profile;
}

export interface StoredReplicaProfileMaterial {
  readonly kind: "definition" | "compiled";
  readonly value: string;
}

async function readMainReplicaProfileMaterial(
  db: Database.Database,
  hash: string,
  maxBytes: number,
  preferCompiled = false
) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw damaged();
  const name = key(hash);
  const compiled = `replica:compiled:${hash}`;
  const material = db
    .transaction(() => {
      const row = db
        .prepare(
          "SELECT key,length(CAST(value AS BLOB)) AS bytes FROM schema_meta WHERE key IN (?,?) ORDER BY CASE key WHEN ? THEN 0 ELSE 1 END LIMIT 1"
        )
        .get(name, compiled, preferCompiled ? compiled : name) as
        | { key: string; bytes: number | bigint }
        | undefined;
      if (!row)
        throw new Error("REPLICA_PROFILE_MATERIAL_MISSING: 旧结构与声明见证缺失，原队列保留");
      if (BigInt(row.bytes) < 1n || BigInt(row.bytes) > BigInt(maxBytes))
        throw new Error("REPLICA_PROFILE_MATERIAL_CAPACITY: 旧结构见证超过读取预算，原队列保留");
      const value = db.prepare("SELECT value FROM schema_meta WHERE key=?").pluck().get(row.key);
      if (typeof value !== "string") throw damaged();
      return { kind: row.key === name ? ("definition" as const) : ("compiled" as const), value };
    })
    .deferred();
  return decodeMainReplicaProfileMaterial(hash, material, maxBytes);
}

export async function decodeMainReplicaProfileMaterial(
  hash: string,
  input: StoredReplicaProfileMaterial,
  maxBytes = 64 * 1024 * 1024
): Promise<{ profile: ReplicationProfile; material?: Uint8Array; byteLength: number }> {
  key(hash);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || typeof input.value !== "string")
    throw damaged();
  const bytes = encodeUtf8(input.value);
  if (!bytes.byteLength || bytes.byteLength > maxBytes)
    throw new Error("REPLICA_PROFILE_MATERIAL_CAPACITY: 旧结构见证超过读取预算，原队列保留");
  try {
    if (input.kind === "compiled")
      return {
        profile: decodeReplicaProfileMaterial(bytes, hash),
        material: bytes,
        byteLength: bytes.byteLength,
      };
    if (input.kind !== "definition") throw damaged();
    const definition = readObject(JSON.parse(input.value));
    if (
      definition.version !== 1 ||
      !Array.isArray(definition.catalog) ||
      Object.keys(definition).some(key => !["version", "catalog", "policies"].includes(key))
    )
      throw damaged();
    const policies = readObject(definition.policies);
    const profile = await compileReplicationProfile(
      definition.catalog as NonNullable<ReplicationProfile["definition"]>["catalog"],
      policies as NonNullable<ReplicationProfile["definition"]>["policies"],
      async bytes => createHash("sha256").update(bytes).digest("hex")
    );
    if (profile.hash !== hash) throw damaged();
    return { profile, byteLength: bytes.byteLength };
  } catch {
    throw damaged();
  }
}

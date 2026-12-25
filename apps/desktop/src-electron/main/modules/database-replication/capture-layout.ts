import {
  nextLayoutCursor,
  readPrefix,
  type LayoutCursor as Cursor,
} from "@tau/database-replication/capture-layout";
import type { CapturedSourceConfiguration } from "@tau/database-replication/captured-source";
import { mainReplicaCaptureTables } from "@tau/database-replication/main/storage";
import { readReplicationCatalogTables } from "@tau/database-replication/catalog";
import { declaredMainReplicationPolicies } from "@tau/db-schema/main-replication";
import uniqueKeysSql from "@tau/db-schema/src/replication/capture-unique-keys.sql?raw";
import layoutSql from "@tau/db-schema/src/replication/capture-layout.sql?raw";
import { canonicalJson, type ReplicationProfile } from "@tau/db-schema/replication";
import protocol from "@tau/db-schema/schema/replication-version.json";
import type Database from "better-sqlite3";
import { createHash } from "node:crypto";

type Capture = CapturedSourceConfiguration;
const hash = (input: string) => createHash("sha256").update(input).digest("hex");
const key = (id: string) => "replica:capture-layout:" + id;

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
  const value = hash(key + material) + material;
  if (Buffer.byteLength(value) > rulesBudget) throw new Error("REPLICA_PROFILE_MATERIAL_CAPACITY");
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
  if (typeof value !== "string" || value.slice(0, 64) !== hash(key + value.slice(64)))
    throw new Error("REPLICA_PROFILE_MATERIAL_DAMAGED");
  return JSON.parse(value.slice(64)) as NonNullable<ReplicationProfile["definition"]>["policies"];
}

export const isNonFactColumn = (scope: string | undefined) =>
  scope === "projection" || scope === "local";

function invalid(): never {
  throw new Error("REPLICA_UPGRADE_STALE: 写入代与资料库或捕获范围不符，保留原件");
}

function columns(db: Database.Database, tables: readonly string[]) {
  const value = db.prepare(layoutSql).pluck().get(JSON.stringify(tables)) as string;
  const rows = JSON.parse(value) as [string, string, unknown[]][];
  if (
    !tables.length ||
    rows.length !== tables.length ||
    rows.some(
      ([name, , fields], i) =>
        name !== tables[i] ||
        !fields.length ||
        !fields.some(field => Array.isArray(field) && field[4] > 0)
    )
  )
    invalid();
  return rows;
}

export function activeLayout(db: Database.Database, id: string, capture: Capture, verify = false) {
  const raw = db
    .prepare(
      "SELECT configuration FROM main.replica_capture_state WHERE id='main' AND schema_cookie=(SELECT schema_version FROM pragma_schema_version)"
    )
    .pluck()
    .get();
  if (typeof raw !== "string") invalid();
  const { writeLayout, ...saved } = JSON.parse(raw) as Capture & { writeLayout: Cursor };
  if (
    !writeLayout ||
    writeLayout.id !== id ||
    !Number.isSafeInteger(writeLayout.count) ||
    writeLayout.count < 0 ||
    !/^(0|[1-9][0-9]{0,18})$/.test(writeLayout.last) ||
    !/^[a-f0-9]{64}$/.test(writeLayout.digest) ||
    canonicalJson(saved) !== canonicalJson(capture)
  )
    invalid();
  if (verify) {
    const material = db.prepare("SELECT value FROM schema_meta WHERE key=?").pluck().get(key(id));
    if (typeof material !== "string" || hash(material) !== id) invalid();
    const record = JSON.parse(material);
    if (
      record.protocolEpoch !== protocol.protocolEpoch ||
      canonicalJson(record.capture) !== canonicalJson(capture) ||
      canonicalJson(record.columns) !== canonicalJson(columns(db, capture.tables))
    )
      invalid();
  }
  return { raw, cursor: writeLayout };
}

// 旧标记只读接管，切换时不重写历史分片。旧前缀和已按中间布局写入的尾部由原 through 区分。
export function sealLayout(
  db: Database.Database,
  capture: Omit<Capture, "tables">,
  marker: string | null,
  revision: number
) {
  const observed = db.pragma("data_version", { simple: true });
  const pending = marker && JSON.parse(marker);
  const state = db
    .prepare(
      "SELECT configuration, schema_cookie=(SELECT schema_version FROM pragma_schema_version) AS current FROM replica_capture_state WHERE id='main'"
    )
    .safeIntegers(false)
    .get() as { configuration: string; current: number } | undefined;
  const { writeLayout, ...previous } = JSON.parse(state?.configuration ?? "{}") as Capture & {
    writeLayout?: Cursor;
  };
  const edge = (order: "ASC" | "DESC") =>
    db
      .prepare(
        `SELECT CAST(id AS TEXT) AS id,transaction_id AS tx,payload_hash AS digest FROM replica_capture_batches ORDER BY replica_capture_batches.id ${order} LIMIT 1`
      )
      .get() as { id: string } | undefined;
  const first = edge("ASC") ?? null,
    last = edge("DESC") ?? null;
  const through = BigInt(last?.id ?? (writeLayout && readPrefix(db)?.last) ?? "0");
  // 旧版可能在迁移提交后、首次配置捕获前退出。只有边界后没有任何编辑时才能接管空段。
  const empty = pending && !pending.layout && through === BigInt(pending.through);
  if (writeLayout?.id !== pending?.layout || (!empty && !state?.current)) invalid();
  if (!empty || Object.keys(previous).length) {
    if (
      previous.actor !== capture.actor ||
      previous.epoch !== capture.epoch ||
      previous.sourceId !== capture.sourceId ||
      previous.generation !== capture.generation ||
      (previous.profileHash !== capture.profileHash &&
        !(empty && previous.profileHash === pending.from)) ||
      !Array.isArray(previous.tables)
    )
      invalid();
  }
  if (writeLayout) activeLayout(db, writeLayout.id, previous, true);
  const existing = db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?");
  const tables = empty
    ? mainReplicaCaptureTables(declaredMainReplicationPolicies()).filter(name => existing.get(name))
    : previous.tables;
  const prior = columns(db, tables);
  const priorCatalog = readReplicationCatalogTables(db);
  const priorUniqueKeys = JSON.parse(db.prepare(uniqueKeysSql).pluck().get() as string);
  const priorViews = db
    .prepare("SELECT name,sql FROM sqlite_schema WHERE type='view' ORDER BY name")
    .all();
  if (writeLayout && through !== BigInt(writeLayout.last)) invalid();
  if (pending && through < BigInt(pending.through)) invalid();
  const install = (next: Capture, target: number) => {
    if (
      !db.inTransaction ||
      db.pragma("data_version", { simple: true }) !== observed ||
      canonicalJson(edge("ASC") ?? null) !== canonicalJson(first) ||
      canonicalJson(edge("DESC") ?? null) !== canonicalJson(last)
    )
      invalid();
    const after = columns(db, next.tables);
    for (const [name, , fields] of prior) {
      const current = after.find(([table]) => table === name);
      if (!current || canonicalJson(current[2].slice(0, fields.length)) !== canonicalJson(fields))
        invalid();
    }
    const policies = declaredMainReplicationPolicies();
    const material = canonicalJson({
      version: 1,
      protocolEpoch: protocol.protocolEpoch,
      marker,
      revision,
      target,
      previous: state?.configuration ?? null,
      first,
      last,
      prior,
      priorCatalog,
      priorViews,
      priorUniqueKeys,
      projections: next.tables.flatMap(name => {
        const policy = policies[name];
        const columns = Object.entries(policy?.columnScopes ?? {})
          .filter(([, scope]) => isNonFactColumn(scope))
          .map(([name]) => name);
        if ((policy?.scope ?? "fact") === "fact" && !columns.length) return [];
        return [[name, (policy?.scope ?? "fact") === "fact" ? columns : null]];
      }),
      capture: next,
      columns: after,
    });
    const id = hash(material);
    db.prepare("INSERT INTO schema_meta(key,value,updated_at) VALUES(?,?,?)").run(
      key(id),
      material,
      Date.now()
    );
    const cursor: Cursor = { id, last: String(through), count: 0, digest: id };
    const raw = canonicalJson({ ...next, writeLayout: cursor });
    const result = state
      ? db
          .prepare(
            "UPDATE replica_capture_state SET configuration=?,schema_cookie=(SELECT schema_version FROM pragma_schema_version) WHERE id='main' AND configuration=?"
          )
          .run(raw, state.configuration)
      : db
          .prepare(
            "INSERT INTO replica_capture_state(id,configuration,schema_cookie) VALUES('main',?,(SELECT schema_version FROM pragma_schema_version))"
          )
          .run(raw);
    if (result.changes !== 1) invalid();
    return id;
  };
  return { tables, install };
}

// 每个原件携带写前游标。允许自增地址有洞，依赖前序摘要和事务身份核对顺序。
export function advanceLayout(
  db: Database.Database,
  capture: Capture,
  prior: ReturnType<typeof activeLayout>,
  batch: bigint,
  transaction: string,
  payload: string
) {
  const { cursor, raw } = prior;
  const writeLayout = nextLayoutCursor(cursor, String(batch), transaction, payload);
  if (
    db
      .prepare(
        "UPDATE main.replica_capture_state SET configuration=? WHERE id='main' AND configuration=?"
      )
      .run(canonicalJson({ ...capture, writeLayout }), raw).changes !== 1
  )
    invalid();
}

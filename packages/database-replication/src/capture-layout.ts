import type Database from "better-sqlite3";
import { canonicalJson } from "@tau/db-schema/replication";
import protocol from "@tau/db-schema/schema/replication-version.json";
import layoutSql from "@tau/db-schema/src/replication/capture-layout.sql?raw";
import {
  bindCaptureCatalog,
  readReplicationCatalogTables,
  resolveReplicationCatalog,
  quoteIdentifier,
  type ReplicationCatalogTable,
} from "./catalog";
import { createHash } from "./crypto";
import { rewindUpgradeTail, type CapturedSourceConfiguration as Capture } from "./captured-source";
import type { ReplicaDriver } from "./driver";
import type { ReplicaChangesetSpool } from "./changeset";

export const prefixKey = "replica:layout-prefix";
export interface LayoutCursor {
  id: string;
  count: number;
  last: string;
  digest: string;
}
type Writer = Capture & { writeLayout?: LayoutCursor };
type Table = [string, string, [string, string, number, string | null, number, number][]];
interface Edge {
  id: string;
  tx: string;
  digest: string;
}
interface Layout {
  version: number;
  protocolEpoch: number;
  marker: string | null;
  revision: number;
  target: number;
  previous: string | null;
  first: Edge | null;
  last: Edge | null;
  prior: Table[];
  priorCatalog?: ReplicationCatalogTable[];
  priorViews?: { name: string; sql: string }[];
  priorUniqueKeys?: [string, string, [string, string, number][]][];
  projections?: [string, string[] | null][];
  columns: Table[];
  capture: Capture;
}
interface Range {
  after: bigint;
  end: bigint;
  capture: Capture;
  cursor?: LayoutCursor;
  record?: Layout;
  revision: number;
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("REPLICA_UPGRADE_STALE: 分代原件或结构见证不完整，保留编辑");
}
export function nextLayoutCursor(
  cursor: LayoutCursor,
  id: string,
  tx: string,
  payload: string
): LayoutCursor {
  requireValid(BigInt(id) > BigInt(cursor.last));
  return {
    id: cursor.id,
    count: cursor.count + 1,
    last: id,
    digest: hash(JSON.stringify([cursor.id, cursor.digest, id, tx, payload])),
  };
}
export function readPrefix(db: Database.Database): LayoutCursor | undefined {
  const raw = db.prepare("SELECT value FROM schema_meta WHERE key=?").pluck().get(prefixKey);
  if (raw === undefined) return;
  requireValid(typeof raw === "string" && raw.length < 512);
  const value = JSON.parse(raw);
  requireValid(
    typeof value.id === "string" &&
      /^[1-9]\d{0,18}$/.test(value.last) &&
      Number.isSafeInteger(value.count) &&
      value.count > 0 &&
      /^[a-f0-9]{64}$/.test(value.digest)
  );
  return value;
}
function layoutChain(db: Database.Database, layout: string, capture: Capture) {
  const raw = db
    .prepare("SELECT configuration FROM replica_capture_state WHERE id='main'")
    .pluck()
    .get();
  requireValid(typeof raw === "string");
  let writer: Writer = JSON.parse(raw);
  requireValid(writer.writeLayout?.id === layout);
  const seen = new Set<string>();
  const records: Layout[] = [];
  const ranges: Range[] = [];
  const query = db.prepare("SELECT value FROM schema_meta WHERE key=?").pluck();
  while (writer.writeLayout) {
    const { writeLayout: cursor, ...configuration } = writer;
    requireValid(/^[a-f0-9]{64}$/.test(cursor.id) && !seen.has(cursor.id));
    seen.add(cursor.id);
    const text = query.get("replica:capture-layout:" + cursor.id);
    requireValid(typeof text === "string" && hash(text) === cursor.id);
    const record: Layout = JSON.parse(text);
    requireValid(
      record.version === 1 &&
        record.protocolEpoch === protocol.protocolEpoch &&
        same(configuration, record.capture) &&
        sameIdentity(configuration, capture) &&
        Number.isSafeInteger(record.revision) &&
        record.target >= record.revision &&
        (!records.length || record.target === records[records.length - 1].revision)
    );
    const previous: Writer = JSON.parse(record.previous ?? "null") ?? {};
    const after = BigInt(record.last?.id ?? previous.writeLayout?.last ?? "0"),
      end = BigInt(cursor.last);
    requireValid(end >= after && Number.isSafeInteger(cursor.count) && cursor.count >= 0);
    ranges.push({ after, end, capture: configuration, cursor, record, revision: record.target });
    records.push(record);
    const marker = record.marker && JSON.parse(record.marker);
    requireValid(previous.writeLayout?.id === marker?.layout);
    if (!previous.writeLayout) {
      const through = BigInt(marker?.through ?? "0");
      // 移动端可能已经确认了归档覆盖的整个前缀，此时这一段没有剩余编辑。
      if (after > through) {
        requireValid(sameIdentity(previous, capture));
        ranges.push({ after: through, end: after, capture: previous, revision: record.revision });
      }
      break;
    }
    requireValid(BigInt(previous.writeLayout.last) === after);
    writer = previous;
  }
  return { ranges: ranges.reverse(), root: records[records.length - 1], ids: [...seen] };
}
function sameIdentity(a: Capture, b: Capture) {
  return (
    a.sourceId === b.sourceId &&
    a.actor === b.actor &&
    a.epoch === b.epoch &&
    a.generation === b.generation
  );
}

// 所有地址按实际批次遍历。自增主键有洞时由写前游标和封口摘要判断是否丢件。
function verifyRange(
  db: Database.Database,
  range: Pick<Range, "after" | "end" | "capture" | "cursor">,
  start: bigint,
  prefix: LayoutCursor | undefined,
  check: () => void
) {
  const { cursor, end, capture, after } = range;
  let expected =
    cursor &&
    (prefix?.id === cursor.id
      ? prefix
      : { id: cursor.id, last: String(after), count: 0, digest: cursor.id });
  const query = db
    .prepare(
      "SELECT id,transaction_id,configuration,payload_hash FROM replica_capture_batches WHERE id>? AND id<=? ORDER BY id LIMIT 128"
    )
    .safeIntegers();
  while (start < end) {
    check();
    const rows = query.all(start, end) as {
      id: bigint;
      transaction_id: string;
      configuration: string;
      payload_hash: string;
    }[];
    requireValid(rows.length);
    for (const row of rows) {
      const { writeLayout, ...saved } = JSON.parse(row.configuration) as Writer;
      requireValid(same(saved, capture));
      if (expected) {
        requireValid(writeLayout && same(expected, writeLayout));
        expected = nextLayoutCursor(expected, String(row.id), row.transaction_id, row.payload_hash);
      } else requireValid(!writeLayout);
      start = row.id;
    }
  }
  if (cursor) requireValid(same(cursor, expected));
}

/** 只移交已核准水位之后的同代追加。未转换批次的原件和摘要全部保留。 */
export function verifyCaptureTail(
  db: Database.Database,
  capture: Capture,
  cursor: LayoutCursor,
  through: string
) {
  const prefix = readPrefix(db);
  const after = BigInt(through);
  const end = BigInt(cursor.last);
  requireValid((prefix?.last ?? "0") === through && end >= after);
  if (cursor.count || end > after)
    verifyRange(db, { after, end, capture, cursor }, after, prefix, () => undefined);
  const first = db
    .prepare("SELECT min(id) FROM replica_capture_batches")
    .safeIntegers()
    .pluck()
    .get() as bigint | null;
  requireValid(end === after ? first === null : first !== null && first > after);
  requireValid(
    !db
      .prepare(
        "SELECT 1 FROM replica_capture_parts p LEFT JOIN replica_capture_batches b ON b.id=p.batch_id WHERE b.id IS NULL LIMIT 1"
      )
      .get()
  );
  return cursor.count - (prefix?.id === cursor.id ? prefix.count : 0);
}

function restoreParentKeys(db: Database.Database, record: Layout, kept: Set<string>) {
  const catalog = record.priorCatalog;
  if (!catalog) return;
  if (record.priorUniqueKeys) {
    for (const [owner, name, fields] of record.priorUniqueKeys) {
      if (kept.has(name)) continue;
      const table = catalog.find(table => table.name === owner);
      requireValid(table?.indexes.some(index => index.name === name) && fields.length);
      const columns = fields.map(([column, collation, desc]) => {
        requireValid(
          table?.columns.some(field => field.name === column) && (desc === 0 || desc === 1)
        );
        return (
          quoteIdentifier(column) + " COLLATE " + quoteIdentifier(collation) + (desc ? " DESC" : "")
        );
      });
      db.exec(
        `CREATE UNIQUE INDEX main.${quoteIdentifier(name)} ON ${quoteIdentifier(owner)}(${columns.join(",")})`
      );
    }
    return;
  }
  // 旧封口没有索引列清单。仅从外键声明恢复缺失的父键，不执行索引原文。
  const affected = new Set(
    catalog.filter(table => table.indexes.some(index => !kept.has(index.name))).map(t => t.name)
  );
  if (!affected.size) return;
  for (const table of resolveReplicationCatalog(catalog)) {
    for (const { targetTable, targetColumns } of table.foreignKeys) {
      if (!affected.has(targetTable)) continue;
      const parent = catalog.find(entry => entry.name === targetTable);
      requireValid(
        parent && targetColumns.every(column => parent.columns.some(field => field.name === column))
      );
      if (
        parent.columns.filter(field => Number(field.pk) > 0).length === targetColumns.length &&
        targetColumns.every((column, i) =>
          parent.columns.some(field => field.name === column && Number(field.pk) === i + 1)
        )
      )
        continue;
      const name = "replica_parent_" + hash(canonicalJson([targetTable, targetColumns]));
      db.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS main.${quoteIdentifier(name)} ON ${quoteIdentifier(targetTable)}(${targetColumns.map(quoteIdentifier).join(",")})`
      );
    }
  }
}

function projectPrior(db: Database.Database, record: Layout) {
  const prior = new Map(record.prior.map(table => [table[0], table[2]]));
  const actual = JSON.parse(
    db.prepare(layoutSql).pluck().get(JSON.stringify(record.capture.tables)) as string
  ) as Table[];
  requireValid(
    same(
      actual.map(([name, , fields]) => [name, fields]),
      record.columns.map(([name, , fields]) => [name, fields])
    )
  );
  db.transaction(() => {
    // DROP COLUMN 会重解析整个目录。依赖对象只按所属表、名字和完整定义判定，不按 SQL 分词猜测。
    const keep = new Map<string, string>();
    for (const table of record.priorCatalog ?? []) {
      for (const index of table.indexes) keep.set("index:" + index.name, index.sql);
      for (const trigger of table.triggers) keep.set("trigger:" + trigger.name, trigger.sql);
    }
    for (const view of record.priorViews ?? []) keep.set("view:" + view.name, view.sql);
    const objects = db
      .prepare(
        "SELECT type,name,sql FROM main.sqlite_schema WHERE type IN ('trigger','view','index') AND sql IS NOT NULL ORDER BY type='trigger' DESC"
      )
      .all() as { type: string; name: string; sql: string }[];
    const kept = new Set<string>();
    for (const item of objects) {
      if (!record.priorCatalog) continue;
      if (keep.get(item.type + ":" + item.name) === item.sql) {
        if (item.type === "index") kept.add(item.name);
        continue;
      }
      if (item.type === "view") db.exec("DROP VIEW main." + quoteIdentifier(item.name));
      else if (item.type === "trigger") db.exec("DROP TRIGGER main." + quoteIdentifier(item.name));
      else if (record.priorCatalog) db.exec("DROP INDEX main." + quoteIdentifier(item.name));
    }
    const projections = new Map(record.projections);
    for (const [name, , fields] of actual) {
      const table = quoteIdentifier(name);
      const older = prior.get(name);
      if (!older) {
        if (projections.get(name) !== null)
          requireValid(!db.prepare("SELECT 1 FROM " + table + " LIMIT 1").get());
        db.exec("DROP TABLE " + table);
        continue;
      }
      requireValid(same(fields.slice(0, older.length), older));
      for (const [field, , , initial] of fields.slice(older.length).reverse()) {
        const column = quoteIdentifier(field);
        // 只允许 SQLite 可无损逆向的常量默认值，不执行历史记录携带的 SQL。
        requireValid(
          initial === null ||
            /^(?:null|[-+]?\d+(?:\.\d+)?|'(?:[^']|'')*'|x'[0-9a-f]*')$/i.test(initial)
        );
        const derived = projections.get(name);
        if (derived !== null && !derived?.includes(field))
          requireValid(
            !db
              .prepare(`SELECT 1 FROM ${table} WHERE ${column} IS NOT ${initial ?? "NULL"} LIMIT 1`)
              .get()
          );
        if (!record.priorCatalog) {
          // 旧标记没有目录。只移除 SQLite 明确标出的依赖，原指纹仍须通过。
          const indexes = db
            .prepare(
              "SELECT il.name FROM pragma_index_list(?) il JOIN pragma_index_xinfo(il.name) ix WHERE il.origin='c' AND ix.name=?"
            )
            .all(name, field) as { name: string }[];
          for (const index of indexes) db.exec("DROP INDEX main." + quoteIdentifier(index.name));
        }
        db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
      }
    }
    restoreParentKeys(db, record, kept);
  })();
}

export interface LayoutWindow {
  segment: string;
  original: boolean;
  configuration: Capture;
  revision: number;
  active: boolean;
  through: string;
  ids: string[];
  rules?: string;
  prefix?: LayoutCursor;
  pending: boolean;
}

/** 仅操作独占快照。晚于最早未确认段的事务逆放后，普通转换器只看见一套物理布局。 */
export function prepareLayoutWindow(
  driver: ReplicaDriver,
  layout: string,
  capture: Capture,
  create: () => ReplicaChangesetSpool,
  check: () => void
): LayoutWindow {
  const { db } = driver;
  const { ranges, ids, root } = layoutChain(db, layout, capture);
  const prefix = readPrefix(db);
  const consumed = BigInt(prefix?.last ?? "0");
  const first = db
    .prepare(
      "SELECT CAST(id AS TEXT) AS id,transaction_id AS tx,payload_hash AS digest FROM replica_capture_batches ORDER BY replica_capture_batches.id LIMIT 1"
    )
    .get() as Edge | undefined;
  if (!prefix && root.first) requireValid(first && same(first, root.first));
  requireValid(!first || BigInt(first.id) > consumed);
  const latest = ranges[ranges.length - 1];
  const last = db
    .prepare("SELECT max(id) FROM replica_capture_batches")
    .safeIntegers()
    .pluck()
    .get() as bigint | null;
  requireValid((last ?? consumed) === latest.end);
  if (root.last && BigInt(root.last.id) > consumed) {
    const edge = db
      .prepare(
        "SELECT transaction_id AS tx,payload_hash AS digest FROM replica_capture_batches WHERE id=?"
      )
      .get(BigInt(root.last.id)) as { tx: string; digest: string } | undefined;
    requireValid(edge && root.last.tx === edge.tx && root.last.digest === edge.digest);
  }
  const target = ranges.find(range => range.end > consumed) ?? latest;
  if (prefix?.id) requireValid(ids.includes(prefix.id));
  for (const range of ranges) {
    if (range.end < consumed) continue;
    const start = range.after > consumed ? range.after : consumed;
    verifyRange(db, range, start, prefix, check);
  }
  let priorCatalog: ReplicationCatalogTable[] | undefined;
  let rules: string | undefined;
  for (let i = ranges.length - 1; i >= 0; i--) {
    const range = ranges[i];
    check();
    // 游标已逐笔核验。仅在副本中还原旧转换器读取的配置，正式库不改原件。
    if (range.cursor)
      db.prepare("UPDATE replica_capture_batches SET configuration=? WHERE id>? AND id<=?").run(
        canonicalJson(range.capture),
        range.after,
        range.end
      );
    if (range === target) break;
    requireValid(range.record);
    rewindUpgradeTail(driver, range.capture, range.after, create, check);
    projectPrior(db, range.record);
    priorCatalog = range.record.priorCatalog;
    const marker = range.record.marker && JSON.parse(range.record.marker);
    rules = marker?.rules;
    if (rules !== undefined)
      requireValid(typeof rules === "string" && /^[0-9a-f]{64}$/.test(rules));
  }
  if (priorCatalog) {
    const historical = resolveReplicationCatalog(priorCatalog);
    const physical = new Map(
      resolveReplicationCatalog(readReplicationCatalogTables(db)).map(table => [table.name, table])
    );
    const captured = new Set(target.capture.tables);
    for (const table of historical) {
      if (!captured.has(table.name)) continue;
      const current = physical.get(table.name);
      requireValid(
        current &&
          same(current.columns, table.columns) &&
          same(current.foreignKeys, table.foreignKeys)
      );
      captured.delete(table.name);
    }
    requireValid(!captured.size);
    bindCaptureCatalog(db, historical);
  }
  db.prepare("UPDATE replica_capture_state SET configuration=? WHERE id='main'").run(
    canonicalJson(target.capture)
  );
  return {
    segment: target.cursor?.id ?? "",
    original: !target.cursor && !root.marker,
    configuration: target.capture,
    revision: target.revision,
    active: target === latest,
    through: String(target.end),
    ids,
    rules,
    prefix,
    pending: !!first,
  };
}

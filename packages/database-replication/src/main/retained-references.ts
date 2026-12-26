import type { ReplicaProjectionScope, ReplicaProjectionSource } from "../projections";
import type { CapturedRow } from "../driver";
import type Database from "better-sqlite3";
import {
  nativeValue,
  readSqlValue,
  referenceKey,
  type LogicalRow,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import { quoteIdentifier } from "../catalog";
import { ReplicaRows } from "../rows";
import { ReplicaIdentities } from "../reference-storage";

function retainedReferenceSources(profile: ReplicationProfile, target: string) {
  return profile.tables.flatMap(table =>
    table.fields.flatMap(field => {
      const reference = field.reference;
      if (!reference?.retains) return [];
      const kinds = reference.variants
        ? Object.entries(reference.variants)
            .filter(([, table]) => table === target)
            .map(([kind]) => kind)
        : undefined;
      if (kinds ? !kinds.length : reference.table !== target) return [];
      return [{ table, field, reference, kinds }];
    })
  );
}

/** 只有声明为持有的引用参与计数，身份映射和读取投影不制造额外持有。 */
export function retainedReferenceCount(
  database: Database.Database,
  profile: ReplicationProfile,
  target: string
): (id: number) => number {
  const statements = retainedReferenceSources(profile, target).flatMap(
    ({ table, field, reference, kinds }) => {
      const column = field.columns[0];
      if (!column) throw new Error("持有引用缺少来源列");
      const where = kinds
        ? ` AND ${quoteIdentifier(reference.discriminator ?? "")} IN (${kinds.map(() => "?").join(",")})`
        : "";
      const statement = database
        .prepare(
          `SELECT count(*) FROM ${quoteIdentifier(table.name)} WHERE ${quoteIdentifier(column)} IS ?${where}`
        )
        .safeIntegers(true)
        .pluck();
      return [(id: number) => statement.get(id, ...(kinds ?? [])) as bigint];
    }
  );
  return id => {
    const count = statements.reduce((sum, read) => sum + read(id), 0n);
    const value = Number(count);
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("声明持有计数超过本机范围");
    return value;
  };
}

/** 一个协同字段持有它保留的各份资料，已删除的逻辑拥有者不再制造持有。 */
export function codecRetentionReader(
  database: Database.Database,
  profile: ReplicationProfile,
  target: string,
  scope?: ReplicaProjectionScope
) {
  const owners = new Map(
    profile.tables.flatMap(table => {
      const fields = table.fields.filter(field =>
        field.codecReferences?.some(
          reference => reference.targetTable === target && reference.retains
        )
      );
      return fields.length ? [[table.name, fields] as const] : [];
    })
  );
  type Index = {
    counts: Map<number, number>;
    holdings: Map<string, number[]>;
    bytes: number;
  };
  let cache: { version: object; index: Index } | undefined;
  return {
    tables: new Set(owners.keys()),
    read(changed: boolean, continuous: boolean) {
      const input = scope?.input?.();
      const prior =
        continuous && input && cache?.version === input.version && (!changed || input.changed)
          ? cache.index
          : undefined;
      const addresses = new Set<number>();
      if (prior && !changed) return { counts: prior.counts, addresses };
      cache = undefined;
      const index = prior ?? {
        counts: new Map<number, number>(),
        holdings: new Map<string, number[]>(),
        bytes: 0,
      };
      const { counts, holdings } = index;
      const binding = new ReplicaIdentities(database);
      const rows = new ReplicaRows(database, profile);
      const read = (row: LogicalRow) => {
        const ids: number[] = [];
        for (const field of owners.get(row.ref.table) ?? []) {
          const value = row.fields[field.id]?.value;
          if (value?.kind !== "values") continue;
          for (const reference of value.references ?? []) {
            if (reference.target.table !== target) continue;
            const local = binding.byReference(reference.target);
            if (!local) {
              if (!row.deleted) throw new Error("耐久持有的资料缺少本机地址");
              continue;
            }
            const key = local.local;
            if (key.length !== 1) throw new Error("耐久持有需要单列本机地址");
            const id = Number(nativeValue(readSqlValue(key[0])));
            if (!Number.isSafeInteger(id) || id <= 0) throw new Error("耐久持有的资料地址无效");
            addresses.add(id);
            if (!row.deleted) {
              ids.push(id);
              counts.set(id, (counts.get(id) ?? 0) + 1);
            }
          }
        }
        if (!ids.length) return;
        const key = referenceKey(row.ref);
        index.bytes += key.length * 2 + ids.length * 64 + 128;
        holdings.set(key, ids);
      };
      if (prior && input?.changed) {
        const touched = new Set<string>();
        for (const ref of input.changed()) {
          if (!owners.has(ref.table)) continue;
          const key = referenceKey(ref);
          if (touched.has(key)) continue;
          touched.add(key);
          const old = holdings.get(key);
          if (old) {
            index.bytes -= key.length * 2 + old.length * 64 + 128;
            holdings.delete(key);
            for (const id of old) {
              addresses.add(id);
              const previous = counts.get(id);
              if (!previous) throw new Error("正文持有计数缺少旧关系");
              const next = previous - 1;
              if (next) counts.set(id, next);
              else counts.delete(id);
            }
          }
          const row = rows.current(ref);
          if (row) read(row);
        }
      } else {
        for (const table of owners.keys()) for (const row of rows.inTable(table)) read(row);
      }
      if (input && index.bytes <= 4 * 1024 * 1024) cache = { version: input.version, index };
      if (continuous && !changed) addresses.clear();
      return { counts, addresses };
    },
  };
}

// 物化可能只改变协同字段的历史持有。必须同时限定逻辑替换范围及实际写入列。
export function preservesContentOwners(
  changes: readonly CapturedRow[] | undefined,
  logicalTables: ReadonlySet<string> | undefined,
  profile: ReplicationProfile
) {
  if (!logicalTables || !changes?.length) return false;
  const history = new Set([
    "content_history_versions",
    "content_history_resources",
    "content_history_retirements",
  ]);
  for (const name of logicalTables) {
    if (
      !history.has(name) &&
      name !== "contents" &&
      name !== "content_documents" &&
      name !== "content_document_states"
    )
      return false;
    const table = profile.tables.find(item => item.name === name);
    if (
      !table ||
      table.fields.some(
        field =>
          field.reference?.retains || field.codecReferences?.some(reference => reference.retains)
      )
    )
      return false;
  }
  return changes.every(change => {
    if (change.retained || !logicalTables.has(change.table)) return false;
    if (history.has(change.table)) return true;
    if (change.operation !== "update") return false;
    const table = profile.tables.find(item => item.name === change.table);
    const allowed =
      change.table === "contents"
        ? ["update_time", "content", "count"]
        : change.table === "content_document_states"
          ? ["state", "state_hash", "projection_revision"]
          : [];
    return (
      !!table &&
      change.newValues.length === table.columns.length &&
      change.newValues.every(
        (value, index) => value === undefined || allowed.includes(table.columns[index]?.name ?? "")
      )
    );
  });
}

/** 白板目录的普通属性不改变页面、文档绑定和协同投影。 */
export function isBoardMetadata(change: CapturedRow, profile: ReplicationProfile) {
  if (change.table !== "white_boards" || change.operation !== "update") return false;
  const table = profile.tables.find(item => item.name === change.table);
  return (
    table &&
    change.newValues.every(
      (value, index) =>
        value === undefined ||
        ["update_time", "description", "tags", "cover_ref", "imported_cover_ref"].includes(
          table.columns[index]?.name ?? ""
        )
    )
  );
}

export interface EntityProjectionScope extends ReplicaProjectionScope {
  entities?: ReturnType<typeof entityRetentionProjection>;
}

export function entityRetentionProjection(
  database: Database.Database,
  profile: ReplicationProfile,
  scope?: ReplicaProjectionScope
) {
  const targets = ["data_tables", "white_board_contents"].filter(name =>
    profile.tables.some(
      table => table.name === name && table.columnScopes.ref_count === "projection"
    )
  );
  const inputs = new Set([
    ...targets,
    "library_identity",
    "entity_identities",
    "content_documents",
    "content_document_states",
    "content_entity_relations",
    "whiteboard_documents",
    "whiteboard_document_pages",
    "whiteboard_entity_relations",
    "white_boards",
  ]);
  const tables = new Map(profile.tables.map(table => [table.name, table]));
  const affected = new Map(targets.map(name => [name, new Set<number>()]));
  const columns = new Map<string, { target: string; key: number; discriminator?: number }[]>();
  for (const target of targets) {
    for (const { table, field, reference } of retainedReferenceSources(profile, target)) {
      inputs.add(table.name);
      const sources = columns.get(table.name) ?? [];
      sources.push({
        target,
        key:
          field.columns.length === 1
            ? table.columns.findIndex(column => column.name === field.columns[0])
            : -1,
        discriminator: reference.discriminator
          ? table.columns.findIndex(column => column.name === reference.discriminator)
          : undefined,
      });
      columns.set(table.name, sources);
    }
  }
  const add = (table: string, value: unknown) => {
    if (value == null || value === 0 || value === 0n) return;
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0 || String(id) !== String(value))
      throw new Error("实体持有地址超过本机业务范围");
    affected.get(table)?.add(id);
  };
  const targetTable = (kind: unknown) =>
    kind === "data-table"
      ? "data_tables"
      : kind === "whiteboard-content"
        ? "white_board_contents"
        : undefined;
  const relation = (kind: string, entity: string) => {
    const target = targetTable(kind);
    if (!target || !affected.has(target)) return;
    add(
      target,
      database
        .prepare("SELECT local_id FROM entity_identities WHERE entity_kind=? AND entity_id=?")
        .safeIntegers(true)
        .pluck()
        .get(kind, entity)
    );
  };
  const board = (id: string) => {
    if (!targets.length) return;
    for (const row of database
      .prepare("SELECT entity_kind,entity_id FROM whiteboard_entity_relations WHERE document_id=?")
      .iterate(id) as Iterable<{ entity_kind: string; entity_id: string }>)
      relation(row.entity_kind, row.entity_id);
    if (affected.has("white_board_contents"))
      for (const page of database
        .prepare("SELECT content_id FROM whiteboard_document_pages WHERE document_id=?")
        .safeIntegers(true)
        .pluck()
        .iterate(id))
        add("white_board_contents", page);
  };
  const collect = (change: CapturedRow): boolean => {
    if (change.retained) return false;
    if (!inputs.has(change.table)) return true;
    const table = tables.get(change.table);
    if (!table || change.table === "library_identity") return false;
    const index = (name: string) => table.columns.findIndex(column => column.name === name);
    const before = change.oldValues,
      after = change.newValues;
    if (affected.has(change.table)) {
      add(change.table, before[index("id")]);
      add(change.table, after[index("id")]);
    }
    for (const { target, key, discriminator } of columns.get(change.table) ?? []) {
      if (key < 0 || discriminator === -1) return false;
      if (
        discriminator !== undefined &&
        after[discriminator] !== undefined &&
        after[key] === undefined
      )
        return false;
      add(target, before[key]);
      add(target, after[key]);
    }
    if (change.table === "entity_identities") {
      const kind = index("entity_kind"),
        local = index("local_id");
      const name = after[kind] ?? before[kind];
      const target = targetTable(name);
      if (target) {
        add(target, before[local]);
        add(target, after[local]);
        const entity = index("entity_id");
        if (before[local] === undefined && after[local] === undefined)
          relation(String(name), String(after[entity] ?? before[entity]));
      }
    }
    // 级联删除已经移除了旧边，无法从当前目录推断被解除的持有。
    if (
      (change.table === "content_documents" || change.table === "whiteboard_documents") &&
      change.operation === "delete"
    )
      return false;
    if (change.table === "white_boards" && !isBoardMetadata(change, profile)) {
      const pages = index("white_board_content_ids");
      if (pages < 0 || (after[index("document_id")] !== undefined && after[pages] === undefined))
        return false;
      for (const value of [before[pages], after[pages]]) {
        if (value == null) continue;
        if (typeof value !== "string") return false;
        for (const page of database
          .prepare("SELECT value FROM json_each(?) WHERE type='integer'")
          .safeIntegers(true)
          .pluck()
          .iterate(value))
          add("white_board_contents", page);
      }
    }
    return true;
  };
  const names = [...inputs];
  // 临时命名空间变更可能改绑未改写的SQL读取，不能沿用主库捕获范围。
  const tempSchema = database.pragma("temp.schema_version", { simple: true });
  const shadow = database.prepare(
    `SELECT 1 FROM temp.sqlite_schema WHERE type IN ('table','view') AND name COLLATE NOCASE IN (${names.map(() => "?").join(",")}) LIMIT 1`
  );
  const prepared = targets.map(table => {
    const kind = table === "data_tables" ? "data-table" : "whiteboard-content";
    const owners = retainedReferenceCount(database, profile, table);
    // 先沿实体的本机地址定位稳定身份，避免按资料库和种类逐条回查全部关系。
    const relationCount = (name: string) => `SELECT 1 FROM ${table} t
      CROSS JOIN entity_identities e ON e.local_id=t.id AND e.created_at=t.create_time
      CROSS JOIN library_identity l ON l.id=1
      CROSS JOIN ${name} r ON r.source_id=l.source_id AND r.entity_kind=e.entity_kind AND r.entity_id=e.entity_id
      WHERE e.entity_kind=? AND e.retired_at IS NULL AND t.id=?`;
    const relations = database
      .prepare(`SELECT count(*) FROM (
      ${relationCount("content_entity_relations")} UNION ALL ${relationCount("whiteboard_entity_relations")})`)
      .pluck();
    const pages =
      table === "white_board_contents"
        ? database
            .prepare(
              "SELECT count(*) FROM whiteboard_document_pages p JOIN whiteboard_documents d USING(document_id) WHERE p.content_id=? AND d.board_id IS NOT NULL"
            )
            .pluck()
        : undefined;
    const ids = database.prepare(`SELECT id FROM ${table}`).safeIntegers(true).pluck();
    const update = database.prepare(
      `UPDATE ${table} SET ref_count=? WHERE id=? AND ref_count IS NOT ?`
    );
    let directory: { version: object; counts: Map<number, number> } | undefined;
    return (all: boolean, directoryChanged: boolean) => {
      const version = scope?.input?.()?.version;
      if (all || directoryChanged || version !== directory?.version) directory = undefined;
      const selected = affected.get(table);
      if (!all && !selected?.size) return false;
      // 旧目录没有反向页键。连续提交只在目录或文档绑定变动时再展开。
      const legacy = directory?.counts ?? new Map<number, number>();
      if (pages && !directory) {
        for (const raw of database
          .prepare(
            "SELECT p.value FROM white_boards b CROSS JOIN json_each(b.white_board_content_ids) p WHERE b.document_id IS NULL AND p.type IN ('integer','real')"
          )
          .pluck()
          .iterate()) {
          const id = Number(raw);
          legacy.set(id, (legacy.get(id) ?? 0) + 1);
        }
        if (version && legacy.size <= 32768) directory = { version, counts: legacy };
      }
      let changed = false;
      for (const raw of all ? ids.all() : (selected ?? [])) {
        const id = Number(raw);
        if (!Number.isSafeInteger(id) || id <= 0 || String(id) !== String(raw))
          throw new Error("实体持有地址超过本机业务范围");
        if (scope?.isLocal(table, [id])) continue;
        const count =
          owners(id) +
          Number(relations.get(kind, id, kind, id)) +
          Number(pages?.get(id) ?? 0) +
          (legacy.get(id) ?? 0);
        if (!Number.isSafeInteger(count) || count < 0) throw new Error("实体持有计数无效");
        changed = Boolean(update.run(count, id, count).changes) || changed;
      }
      return changed;
    };
  });
  return {
    tables: targets,
    begin() {
      for (const ids of affected.values()) ids.clear();
    },
    relation,
    board,
    apply(
      changes?: readonly CapturedRow[],
      source?: ReplicaProjectionSource,
      logicalTables?: ReadonlySet<string>
    ) {
      const complete =
        changes !== undefined &&
        (source === "capture" || !!logicalTables) &&
        database.pragma("temp.schema_version", { simple: true }) === tempSchema &&
        !shadow.get(...names) &&
        changes.every(collect);
      const directoryChanged = !!changes?.some(
        row =>
          (row.table === "white_boards" && !isBoardMetadata(row, profile)) ||
          (row.table === "whiteboard_documents" && row.operation !== "update")
      );
      return prepared.reduce(
        (changed, apply) => apply(!complete, directoryChanged) || changed,
        false
      );
    },
  };
}

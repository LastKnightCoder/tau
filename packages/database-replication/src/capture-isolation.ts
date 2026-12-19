import type Database from "better-sqlite3";
import type { ReplicationProfile } from "@tau/db-schema/replication";
import type { CapturedRow } from "./driver";

export interface CaptureIssue {
  batch: string;
  table: string;
  row: string;
  field: string;
  node: string;
  kind: string;
  position: number;
  path: string;
  hash: string;
  expected?: string;
  replacement?: string;
}

export interface CaptureIsolation {
  held: string[];
  issues: CaptureIssue[];
}

export class UnresolvedCapture extends Error {
  constructor(readonly issue: CaptureIssue) {
    super("原捕获含无法核验的资源地址，保留原批次");
  }
}

const isolationKey = "replica_inline_isolation";

export function readIsolation(db: Database.Database) {
  const value = db.prepare("SELECT value FROM schema_meta WHERE key=?").pluck().get(isolationKey);
  if (typeof value === "string")
    return JSON.parse(value) as CaptureIsolation & { digest: string; dirty: boolean };
}

// 同一批次是不可拆分的单位。只有能定位到具体整数主键的引用才细分到行，其余按目标表保守关联。
export class CaptureDependencies {
  private readonly writes = new Map<string, Set<string>>();
  private readonly reads = new Map<string, Set<string>>();
  private readonly touched = new Map<string, Set<string>>();
  private readonly tables;
  private readonly problems: CaptureIssue[] = [];
  private readonly uncertain = new Set<string>();
  private readonly additions = new Map<string, string>();
  private readonly resources = new Set<string>();
  constructor(
    private db: Database.Database,
    profile: ReplicationProfile
  ) {
    this.tables = new Map(profile.tables.map(table => [table.name, table]));
  }
  observe(batch: string, changes: readonly CapturedRow[]) {
    const add = (map: Map<string, Set<string>>, key: string) => {
      const set = map.get(key) ?? new Set<string>();
      set.add(batch);
      map.set(key, set);
    };
    for (const change of changes) {
      const { table: name, oldValues, newValues } = change;
      const table = this.tables.get(name);
      const values = change.operation === "insert" ? newValues : oldValues;
      const id = values[0];
      const simple =
        table?.columns[0]?.name === "id" &&
        table.primaryKey.length === 1 &&
        change.primaryKey[0] &&
        typeof id === "bigint";
      const key = simple ? name + ":" + id : name;
      add(this.touched, name);
      if (
        (name === "resource_blobs" || name === "resource_local_files") &&
        typeof id === "string"
      ) {
        add(this.writes, "resource:" + id);
        if (
          name === "resource_blobs" &&
          change.operation === "insert" &&
          changes.every(
            other =>
              other === change ||
              (other.table === "resource_local_files" &&
                other.operation === "insert" &&
                other.newValues[0] === id)
          )
        )
          this.additions.set(id, batch);
        continue;
      }
      add(this.writes, key);
      if (!simple || table.unique?.length || table.hierarchy || table.slotKey)
        add(this.writes, name);
      const current =
        simple && change.operation !== "delete"
          ? (this.db
              .prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '" WHERE id=?')
              .safeIntegers(true)
              .get(id) as Record<string, unknown> | undefined)
          : undefined;
      for (const value of [...oldValues, ...newValues, ...Object.values(current ?? {})]) {
        if (typeof value !== "string") continue;
        for (const match of value.matchAll(/tau-resource:([a-f0-9]{64})/g))
          add(this.writes, "resource:" + match[1]);
      }
      // 未声明的物理协作者、分块事实和二进制资源引用不能只凭字符串扫描证明独立。
      if (!table || table.chunkedBlob) this.uncertain.add(batch);
      if (!table) continue;
      if (table.allocator !== name) add(this.writes, "allocator:" + table.allocator);
      for (const field of table.fields) {
        if (
          simple &&
          field.columns.every(column => {
            const i = table.columns.findIndex(c => c.name === column);
            return oldValues[i] == null && newValues[i] == null && current?.[column] == null;
          })
        )
          continue;
        const ref = field.reference;
        if (ref) {
          const target = this.tables.get(ref.table);
          if (
            !ref.variants &&
            field.columns.length === 1 &&
            target?.primaryKey.length === 1 &&
            target.primaryKey[0] === ref.columns[0] &&
            target.columns[0]?.name === "id" &&
            simple
          ) {
            const column = field.columns[0],
              i = table.columns.findIndex(c => c.name === column);
            for (const value of [oldValues[i], newValues[i], current?.[column]]) {
              if (typeof value === "bigint") add(this.reads, ref.table + ":" + value);
              else if (value != null) add(this.reads, ref.table);
            }
          } else {
            add(this.reads, ref.table);
            for (const variant of Object.values(ref.variants ?? {}))
              if (variant) add(this.reads, variant);
          }
        }
        for (const link of [...(field.jsonReferences ?? []), ...(field.codecReferences ?? [])]) {
          if (link.targetCatalog) add(this.reads, "*");
          if (link.targetTable !== "resource_blobs") add(this.reads, link.targetTable);
          else if (
            !simple ||
            field.columns.some(name => {
              const index = table.columns.findIndex(c => c.name === name);
              return [oldValues[index], newValues[index], current?.[name]].some(
                v => v instanceof Uint8Array
              );
            })
          )
            this.uncertain.add(batch);
          if ("variants" in link)
            for (const variant of Object.values(link.variants ?? {}))
              if (variant) add(this.reads, variant);
        }
      }
    }
  }
  issue(issue: CaptureIssue) {
    this.problems.push(issue);
  }
  supply(batch: string, reference: string) {
    const id = reference.slice("tau-resource:".length);
    this.resources.add(id);
    const key = "resource:" + id;
    const group = this.writes.get(key) ?? new Set<string>();
    group.add(batch);
    this.writes.set(key, group);
  }
  finish() {
    const held = new Set(this.problems.map(p => p.batch));
    if (held.size) for (const id of this.uncertain) held.add(id);
    const edges = new Map<string, Set<string>>();
    const connect = (members: Iterable<string>) => {
      let first: string | undefined;
      for (const id of members) {
        if (!first) first = id;
        for (const [a, b] of [
          [first, id],
          [id, first],
        ]) {
          const set = edges.get(a) ?? new Set<string>();
          set.add(b);
          edges.set(a, set);
        }
      }
    };
    for (const group of this.writes.values()) connect(group);
    for (const [key, group] of this.reads) {
      const targets =
        key === "*"
          ? Array.from(this.touched.values()).flatMap(set => [...set])
          : (this.touched.get(key) ?? this.writes.get(key));
      if (targets) connect([...group, ...targets]);
    }
    for (const id of held) for (const other of edges.get(id) ?? []) held.add(other);
    const first = [...this.resources]
      .map(id => this.additions.get(id))
      .filter((id): id is string => !!id && !held.has(id));
    return { first: new Set(first), held, issues: this.problems };
  }
}

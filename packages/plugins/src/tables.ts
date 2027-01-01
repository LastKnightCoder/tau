import type { PluginPage } from "./data";
import type { JsonValue } from "./json";

export type PluginTablePermission = "tables:read" | "tables:write" | "tables:delete";

export interface PluginTableQuery {
  text?: string;
  archived?: boolean;
  cursor?: string;
  limit?: number;
}

export interface PluginTableEntryPatch {
  title?: string;
  pinned?: boolean;
  archived?: boolean;
}

export interface PluginTableSummary {
  id: string;
  title: string;
  /** 同一张表也可被项目或正文持有。仅独立数据库有此条目。 */
  entry?: { id: string; revision: string; title: string; pinned: boolean; archived: boolean };
}

export interface PluginTable extends PluginTableSummary {
  schemaRevision: string;
  viewOrderRevision: string;
  fields: PluginTableField[];
  views: PluginTableView[];
}

export interface PluginTableField {
  id: string;
  title: string;
  type: string;
  primary?: boolean;
  options?: Array<{ id: string; name: string; color?: string }>;
  config?: Record<string, JsonValue>;
  dataRevision: string;
  restricted?: boolean;
  writable: boolean;
}

export interface PluginTableView {
  id: string;
  name: string;
  type: string;
  revision: string;
  config: Record<string, JsonValue>;
  restricted?: boolean;
}

export type PluginTableFilter =
  | { fieldId: string; op: string; value?: JsonValue }
  | { logic: "and" | "or"; conditions: PluginTableFilter[] };

export interface PluginTableRowsQuery {
  fields?: string[];
  filter?: PluginTableFilter;
  sort?: Array<{ fieldId: string; direction: "asc" | "desc" }>;
  viewId?: string;
  cursor?: string;
  limit?: number;
}

export interface PluginTableRow {
  id: string;
  revision: string;
  cells: Record<string, JsonValue>;
  detail?: string;
  restricted?: string[];
  errors?: Record<string, string>;
}

export interface PluginTableRowsPage extends PluginPage<PluginTableRow> {
  schemaRevision: string;
}

export interface PluginTableFieldInput {
  key: string;
  type: string;
  title: string;
  primary?: boolean;
  options?: Array<{ key: string; name: string; color?: string }>;
  config?: Record<string, JsonValue>;
}

export interface PluginTableViewInput {
  key?: string;
  name: string;
  type: "table" | "gallery" | "kanban" | "timeline" | "chart" | "calendar";
  groupBy?: string;
  config?: Record<string, JsonValue>;
}

export interface PluginTableCreateInput {
  title: string;
  fields: PluginTableFieldInput[];
  rows?: Array<{ cells: Record<string, JsonValue> }>;
  views?: PluginTableViewInput[];
}

export interface PluginTableWriteOptions {
  /** 一次业务操作一个 ID。仅在重试原操作时复用。 */
  requestId: string;
}

export type PluginTableRowChange =
  | { op: "create"; cells: Record<string, JsonValue> }
  | { op: "update"; rowId: string; expectedRevision: string; cells: Record<string, JsonValue> }
  | { op: "delete"; rowId: string; expectedRevision: string };

export type PluginTableFieldPatch = Partial<
  Pick<PluginTableField, "title" | "primary" | "options" | "config">
>;
export type PluginTableFieldChange =
  | { op: "create"; field: PluginTableFieldInput }
  | { op: "update"; fieldId: string; patch: PluginTableFieldPatch }
  | { op: "delete"; fieldId: string; expectedDataRevision: string }
  | { op: "convert"; fieldId: string; expectedDataRevision: string; type: string }
  | { op: "reorder"; ids: string[] };

export type PluginTableViewChange =
  | { op: "create"; view: PluginTableViewInput }
  | {
      op: "update";
      viewId: string;
      expectedRevision: string;
      patch: Partial<Pick<PluginTableView, "name" | "config">>;
    }
  | { op: "delete"; viewId: string; expectedRevision: string }
  | { op: "reorder"; ids: string[]; expectedOrderRevision: string };

export interface PluginTableBatch<T> {
  expectedSchemaRevision: string;
  changes: T[];
}

export interface PluginTableReceipt {
  tableId: string;
  schemaRevision: string;
  entryId?: string;
  entryRevision?: string;
  fieldIds: Record<string, string>;
  optionIds: Record<string, Record<string, string>>;
  viewIds: Record<string, string>;
  rows: Array<{ id: string; revision: string }>;
  views?: Array<{ id: string; revision: string }>;
  viewOrderRevision?: string;
}

type ApplyChanges<T> = (
  tableId: string,
  input: PluginTableBatch<T>,
  options: PluginTableWriteOptions
) => Promise<PluginTableReceipt>;

export interface PluginTables {
  query(query?: PluginTableQuery): Promise<PluginPage<PluginTableSummary>>;
  get(tableId: string): Promise<PluginTable | null>;
  create(
    input: PluginTableCreateInput,
    options: PluginTableWriteOptions
  ): Promise<PluginTableReceipt>;
  readonly rows: {
    get(tableId: string, rowId: string): Promise<PluginTableRow | null>;
    query(tableId: string, query?: PluginTableRowsQuery): Promise<PluginTableRowsPage>;
    apply: ApplyChanges<PluginTableRowChange>;
  };
  readonly fields: { apply: ApplyChanges<PluginTableFieldChange> };
  readonly views: {
    get(tableId: string, viewId: string): Promise<PluginTableView | null>;
    apply: ApplyChanges<PluginTableViewChange>;
  };
  readonly entries: {
    update(
      entryId: string,
      patch: PluginTableEntryPatch,
      options: PluginTableWriteOptions & { expectedRevision: string }
    ): Promise<PluginTableReceipt>;
    delete(
      entryId: string,
      options: PluginTableWriteOptions & { expectedRevision: string }
    ): Promise<PluginTableReceipt>;
  };
}

export type PluginTableRead =
  | { action: "query"; query: PluginTableQuery }
  | { action: "get"; tableId: string }
  | { action: "rows.query"; tableId: string; query: PluginTableRowsQuery }
  | { action: "rows.get"; tableId: string; rowId: string }
  | { action: "views.get"; tableId: string; viewId: string };

export type PluginTableWrite =
  | { action: "create"; input: PluginTableCreateInput }
  | {
      action: "entries.update";
      entryId: string;
      patch: PluginTableEntryPatch;
      expectedRevision: string;
    }
  | { action: "entries.delete"; entryId: string; expectedRevision: string }
  | { action: "rows.apply"; tableId: string; input: PluginTableBatch<PluginTableRowChange> }
  | { action: "fields.apply"; tableId: string; input: PluginTableBatch<PluginTableFieldChange> }
  | { action: "views.apply"; tableId: string; input: PluginTableBatch<PluginTableViewChange> };

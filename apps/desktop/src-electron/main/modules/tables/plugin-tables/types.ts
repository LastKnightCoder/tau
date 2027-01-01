export interface TableAccess {
  binding: string;
  can(permission: "tables:read" | "tables:write" | "tables:delete", tableId: string): boolean;
  canCreate: boolean;
  deleted(snapshot: TableDeletion): void;
  changed(id: number, deletedItemId?: number): void;
  canDescribe?(kind: string, id: number): boolean;
}

export interface TableSnapshot {
  data_tables?: Record<string, unknown>[];
  data_table_views?: Record<string, unknown>[];
  database_item?: Record<string, unknown>[];
}

export interface TableDeletion {
  kind: "rows" | "fields" | "views" | "entry";
  title: string;
  tableId: number;
  birth: number;
  before: TableSnapshot;
  after: TableSnapshot;
}

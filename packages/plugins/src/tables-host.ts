import type { PluginContext } from "./contract";
import type { PluginChangesPage, PluginChangesQuery } from "./data-changes";
import type { PermissionsAdapter, PluginOwner } from "./host";
import { PluginPermissionError, type PluginPermission } from "./permissions";
import type {
  PluginTablePermission,
  PluginTableRead,
  PluginTableReceipt,
  PluginTables,
  PluginTableWrite,
} from "./tables";
import { copyJson } from "./values";

export interface TableDataAdapter {
  read(context: PluginContext, request: PluginTableRead): Promise<unknown>;
  write(
    context: PluginContext,
    request: PluginTableWrite,
    requestId: string
  ): Promise<PluginTableReceipt>;
  changes(context: PluginContext, request: PluginChangesQuery): Promise<PluginChangesPage>;
}

interface TableDeps {
  context: PluginContext;
  owner: PluginOwner;
  assertDeclared(permissions: readonly PluginPermission[]): void;
  permissionsAdapter(): PermissionsAdapter;
  dataAdapter(): { tables?: TableDataAdapter };
  deliver<T>(value: unknown): T;
}

function requiredString(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("数据库身份或版本无效");
  return value;
}

export async function readTableData<T>(deps: TableDeps, read: () => Promise<unknown>): Promise<T> {
  deps.assertDeclared(["tables:read"]);
  await deps.permissionsAdapter().ensure(deps.context, deps.owner, ["tables:read"]);
  deps.context.signal.throwIfAborted();
  let changed = false;
  const unsubscribe = deps.permissionsAdapter().subscribe?.(() => {
    changed = true;
  });
  try {
    const result = await read();
    if (
      (await deps.permissionsAdapter().query(deps.context, "tables:read")) !== "granted" ||
      changed
    )
      throw new PluginPermissionError("tables:read", "denied");
    return deps.deliver<T>(result);
  } finally {
    unsubscribe?.();
  }
}

function getTables(deps: TableDeps) {
  const tables = deps.dataAdapter().tables;
  if (!tables) throw new Error("当前宿主不支持数据库");
  return tables;
}

export function tableChanges(deps: TableDeps, query: PluginChangesQuery) {
  return readTableData<PluginChangesPage>(deps, () => getTables(deps).changes(deps.context, query));
}

function writePermissions(request: PluginTableWrite): PluginTablePermission[] {
  if (request.action === "entries.delete") return ["tables:delete"];
  if (request.action === "entries.update" || request.action === "create") return ["tables:write"];
  const changes = request.input.changes;
  if (!Array.isArray(changes) || !changes.length) throw new Error("数据库变更不能为空");
  const permissions = new Set<PluginTablePermission>();
  for (const change of changes) {
    if (!change || !["create", "update", "convert", "reorder", "delete"].includes(change.op))
      throw new Error("数据库变更无效");
    permissions.add(change.op === "delete" ? "tables:delete" : "tables:write");
  }
  return [...permissions];
}

export function buildTableContext(deps: TableDeps): PluginTables {
  const read = async <T>(input: PluginTableRead): Promise<T> => {
    const request = copyJson(input) as PluginTableRead;
    return readTableData<T>(deps, () => getTables(deps).read(deps.context, request));
  };
  const write = async (input: PluginTableWrite, requestId: string): Promise<PluginTableReceipt> => {
    if (typeof requestId !== "string" || !requestId.trim() || requestId.length > 128)
      throw new Error("请指定有效的 requestId");
    const request = copyJson(input) as PluginTableWrite;
    const permissions = writePermissions(request);
    deps.assertDeclared(permissions);
    await deps.permissionsAdapter().ensure(deps.context, deps.owner, permissions);
    deps.context.signal.throwIfAborted();
    return deps.deliver(await getTables(deps).write(deps.context, request, requestId));
  };
  const api: PluginTables = {
    query: (query = {}) => read({ action: "query", query }),
    get: tableId => read({ action: "get", tableId }),
    create: (input, options) => write({ action: "create", input }, options?.requestId),
    rows: {
      get: (tableId, rowId) => read({ action: "rows.get", tableId, rowId }),
      query: (tableId, query = {}) => read({ action: "rows.query", tableId, query }),
      apply: (tableId, input, options) =>
        write({ action: "rows.apply", tableId, input }, options?.requestId),
    },
    fields: {
      apply: (tableId, input, options) =>
        write({ action: "fields.apply", tableId, input }, options?.requestId),
    },
    views: {
      get: (tableId, viewId) => read({ action: "views.get", tableId, viewId }),
      apply: (tableId, input, options) =>
        write({ action: "views.apply", tableId, input }, options?.requestId),
    },
    entries: {
      update: (entryId, patch, options) =>
        write(
          { action: "entries.update", entryId, patch, expectedRevision: options?.expectedRevision },
          options?.requestId
        ),
      delete: (entryId, options) =>
        write(
          { action: "entries.delete", entryId, expectedRevision: options?.expectedRevision },
          options?.requestId
        ),
    },
  };
  Object.freeze(api.entries);
  Object.freeze(api.rows);
  Object.freeze(api.fields);
  Object.freeze(api.views);
  return Object.freeze(api);
}

export function parseTableContentRef(ref: string) {
  if (!ref.startsWith("table:")) return null;
  const value: unknown = JSON.parse(ref.slice(6));
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    !Number.isSafeInteger(value[1]) ||
    value[1] <= 0 ||
    !Number.isSafeInteger(value[2])
  )
    throw new Error("数据库正文引用无效");
  return {
    tableId: requiredString(value[0]),
    contentId: Number(value[1]),
    createdAt: Number(value[2]),
  };
}

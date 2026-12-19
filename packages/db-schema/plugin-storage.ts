import {
  assertContentResourceSpecs,
  declaredResourceSlots,
  isPersistentResourceUrl,
  type ContentResourceSpec,
} from "./content-resources";
import { canonicalJson, mapJsonPath, readObject } from "./replication";
import type { DataJson } from "./content-contracts";

export interface PluginStoredValue {
  /** 不透明的迁移项标识；当前值与已有恢复快照共用回调。 */
  readonly id: string;
  readonly key?: string;
  readonly raw: string;
  readonly version: number;
  readonly revision: string;
}
export interface PluginMigratedValue {
  readonly value: Readonly<Record<string, DataJson>>;
  readonly key?: string;
}
export interface PluginStorageScope {
  readonly type: "entity" | "record";
  readonly name: string;
}
export interface PluginStorageUpdate {
  readonly original: PluginStoredValue;
  readonly migrated: PluginMigratedValue;
}

export const PLUGIN_REFERENCE_TABLES = Object.freeze({
  card: "cards",
  article: "articles",
  document: "project_item",
  diary: "diary_segments",
  whiteboard: "white_boards",
  project: "project",
  notebook: "vibe_learning_project",
  "plugin-entity": "plugin_entities",
  "chat-session": "chat_session",
  record: "plugin_records",
  content: "contents",
  todo: "todo_item",
  event: "calendar_event_records",
  "todo-list": "todo_group",
  calendar: "calendar",
  excerpt: "excerpt",
  "pdf-annotation": "pdf_annotations",
  "ebook-annotation": "ebook_annotations",
  "web-clip": "web_clip",
} as const);

export type PluginStoredReferenceKind =
  | keyof typeof PLUGIN_REFERENCE_TABLES
  | "entity"
  | "material";
export const pluginCreateTargets = {
  todo: PLUGIN_REFERENCE_TABLES.todo,
  event: PLUGIN_REFERENCE_TABLES.event,
  "todo-list": PLUGIN_REFERENCE_TABLES["todo-list"],
  calendar: PLUGIN_REFERENCE_TABLES.calendar,
};
export interface PluginStoredReference {
  /** 相对于 data 或 meta；* 表示数组成员。 */
  readonly path: readonly string[];
  /** entity 为完整 {kind,id}；其余类型为宿主返回的不透明 ID。 */
  readonly kind: PluginStoredReferenceKind;
}
export interface PluginStorageDeclaration {
  readonly version?: number;
  readonly references?: readonly PluginStoredReference[];
  readonly resources?: readonly ContentResourceSpec[];
}

export function pluginCreateInputStorage(entity: string, input: unknown) {
  if (!["todo", "event", "todo-list", "calendar"].includes(entity))
    throw new Error("插件创建类型无效");
  const references: PluginStoredReference[] =
    entity === "todo"
      ? [
          { path: ["input", "listId"], kind: "todo-list" },
          { path: ["input", "parentId"], kind: "todo" },
        ]
      : entity === "event"
        ? [{ path: ["input", "calendarId"], kind: "calendar" }]
        : [];
  const body = entity === "todo" ? "description" : entity === "event" ? "notes" : undefined;
  if (body) references.push({ path: ["input", body, "copyOf"], kind: "content" });
  const declaration = readPluginStorageDeclaration({ version: 1, references });
  return input === undefined
    ? { input_value: null, input_contract: null }
    : {
        input_value: canonicalJson({ entity, input: readObject(input) }),
        input_contract: canonicalJson(declaration),
      };
}

export function preparedPluginCreateInput(
  input: unknown,
  body: "description" | "notes",
  prepared?: { content: unknown; contracts?: unknown }
) {
  if (input === undefined) return;
  const value = readObject(input),
    content = value[body];
  if (!content || typeof content !== "object" || !("nodes" in content)) return input;
  if (!prepared) throw new Error("插件创建参数的正文尚未准备");
  return { ...value, [body]: { nodes: prepared.content, contracts: prepared.contracts } };
}

export function matchesPluginCreateInput(
  stored: string | null | undefined,
  input: unknown,
  originalHash: string,
  incomingHash: string
): boolean {
  if (!stored || input === undefined) return originalHash === incomingHash;
  const value = readObject(JSON.parse(stored));
  return canonicalJson(value.input) === canonicalJson(input);
}

export function readPluginStorageDeclaration(value: unknown): PluginStorageDeclaration {
  const raw = value === undefined ? {} : readObject(value);
  const version = raw.version ?? 1;
  if (!Number.isSafeInteger(version) || (version as number) < 1)
    throw new Error("插件存储版本无效");
  const references = raw.references ?? [],
    resources = raw.resources ?? [];
  if (!Array.isArray(references) || references.length > 32 || !Array.isArray(resources))
    throw new Error("插件存储声明无效");
  assertContentResourceSpecs(resources);
  const seen = new Set<string>();
  const paths = references.map(value => {
    const ref = readObject(value);
    if (
      !Array.isArray(ref.path) ||
      !ref.path.length ||
      ref.path.length > 16 ||
      ref.path.some(
        part =>
          typeof part !== "string" ||
          !part ||
          ["__proto__", "constructor", "prototype"].includes(part)
      ) ||
      typeof ref.kind !== "string" ||
      !(
        Object.hasOwn(PLUGIN_REFERENCE_TABLES, ref.kind) ||
        ["entity", "material"].includes(ref.kind)
      )
    )
      throw new Error("插件存储引用声明无效");
    const key = JSON.stringify(ref.path);
    if (seen.has(key)) throw new Error("插件存储引用路径重复");
    seen.add(key);
    return { path: [...ref.path] as string[], kind: ref.kind as PluginStoredReferenceKind };
  });
  for (const a of paths)
    for (const b of paths)
      if (
        a !== b &&
        a.path.every(
          (part, index) => part === b.path[index] || part === "*" || b.path[index] === "*"
        )
      )
        throw new Error("插件存储引用路径重叠");
  const overlaps = (a: readonly string[], b: readonly string[]) =>
    a
      .slice(0, Math.min(a.length, b.length))
      .every((part, index) => part === b[index] || part === "*" || b[index] === "*");
  for (const resource of resources) {
    const path = resource.path
      .split(".")
      .flatMap((part: string) => (part.endsWith("[]") ? [part.slice(0, -2), "*"] : [part]));
    const addresses = [
      path,
      ...(resource.preview ? [[...path.slice(0, -1), resource.preview]] : []),
    ];
    if (paths.some(reference => addresses.some(address => overlaps(reference.path, address))))
      throw new Error("插件引用与资源路径重叠");
  }
  return {
    version: version as number,
    references: paths,
    resources: resources.map(spec => ({ ...spec })),
  };
}

export interface PluginStoredAddress {
  readonly table: string;
  readonly id: string;
  readonly prefix: string;
  readonly suffix: string;
  readonly number: boolean;
  readonly kind?: string;
  readonly extra?: Readonly<Record<string, unknown>>;
  readonly createdAt?: string;
}

/** 只解释作者声明的位置，不扫描任意 JSON 中相似的数字或属性名。 */
export function parsePluginStoredAddress(
  value: unknown,
  declaration: PluginStoredReferenceKind
): PluginStoredAddress | undefined {
  if (value === null || value === "") return;
  let kind: string = declaration;
  let id: unknown = value;
  if (kind === "entity") {
    const ref = readObject(value);
    kind = String(ref.kind);
    id = ref.id;
  }
  if (typeof id !== "string" && typeof id !== "number") throw new Error("插件持久引用地址无效");
  const text = String(id);
  let prefix = "",
    suffix = "",
    address = text,
    createdAt: string | undefined;
  if (kind === "todo") {
    const match = /^(todo|document):([1-9][0-9]*):([0-9]+)(:([^@]+))?(@\d{4}-\d{2}-\d{2})?$/.exec(
      text
    );
    if (!match || (match[1] === "document") !== Boolean(match[4]))
      throw new Error("插件持久任务引用无效");
    prefix = `${match[1]}:`;
    address = match[2];
    suffix = text.slice(prefix.length + address.length);
    createdAt = match[3];
    kind = match[1] === "todo" ? "todo" : "content";
  } else if (kind === "event" || kind === "content") {
    const match = /^([1-9][0-9]*):([0-9]+)(@\d{4}-\d{2}-\d{2})?$/.exec(text);
    if (!match || (kind === "content" && match[3])) throw new Error("插件持久出生引用无效");
    address = match[1];
    suffix = text.slice(address.length);
    createdAt = match[2];
  } else if (kind === "material") {
    const match = /^(excerpt|pdf-annotation|web-clip):([1-9][0-9]*)$/.exec(text);
    if (!match) throw new Error("插件持久材料引用无效");
    kind = match[1];
    prefix = `${kind}:`;
    address = match[2];
  }
  const table = Object.hasOwn(PLUGIN_REFERENCE_TABLES, kind)
    ? PLUGIN_REFERENCE_TABLES[kind as keyof typeof PLUGIN_REFERENCE_TABLES]
    : undefined;
  if (!table || !address || address.length > 512) throw new Error("插件持久引用类型无效");
  if (
    !["chat_session", "plugin_records"].includes(table) &&
    (!/^[1-9][0-9]*$/.test(address) || !Number.isSafeInteger(Number(address)))
  )
    throw new Error("插件持久引用编号无效");
  return {
    table,
    id: address,
    prefix,
    suffix,
    number: typeof id === "number",
    ...(declaration === "entity"
      ? {
          kind: String(readObject(value).kind),
          extra: Object.fromEntries(
            Object.entries(readObject(value)).filter(([key]) => !["kind", "id"].includes(key))
          ),
        }
      : {}),
    ...(createdAt === undefined ? {} : { createdAt }),
  };
}

export function projectPluginStoredAddress(address: PluginStoredAddress, id: unknown): unknown {
  if (typeof id !== "string" && typeof id !== "number") throw new Error("插件持久引用尚未物化");
  const value = address.number ? Number(id) : `${address.prefix}${id}${address.suffix}`;
  return address.kind ? { ...address.extra, kind: address.kind, id: value } : value;
}

export function validatePluginStorageValue(
  value: unknown,
  input: PluginStorageDeclaration | undefined
): void {
  const declaration = readPluginStorageDeclaration(input);
  for (const rule of declaration.references ?? [])
    mapJsonPath(value, rule.path, reference => {
      parsePluginStoredAddress(reference, rule.kind);
      return reference;
    });
  for (const slot of declaredResourceSlots(value, declaration.resources))
    for (const field of [slot.field, ...(slot.spec.preview ? [slot.spec.preview] : [])]) {
      const reference = slot.owner[field];
      if (reference !== undefined && reference !== null && typeof reference !== "string")
        throw new Error("插件声明资源必须是地址文本");
    }
}

export async function preparePluginStorageValue<T>(
  value: T,
  input: PluginStorageDeclaration | undefined,
  prepare: (reference: string) => Promise<string>
): Promise<T> {
  const declaration = readPluginStorageDeclaration(input),
    result = structuredClone(value);
  validatePluginStorageValue(result, declaration);
  const mapped = new Map<string, string>();
  for (const slot of declaredResourceSlots(result, declaration.resources)) {
    for (const field of [slot.field, ...(slot.spec.preview ? [slot.spec.preview] : [])]) {
      const reference = slot.owner[field];
      if (reference === undefined || reference === null || reference === "") continue;
      if (typeof reference !== "string") throw new Error("插件声明资源必须是地址文本");
      if (isPersistentResourceUrl(reference)) continue;
      let next = mapped.get(reference);
      if (next === undefined) {
        next = await prepare(reference);
        mapped.set(reference, next);
      }
      slot.owner[field] = next;
    }
  }
  return result;
}

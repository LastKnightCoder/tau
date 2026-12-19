export { isToolImageProjection } from "./session-tool-images";
import { SessionToolImages } from "./session-tool-images";
import {
  sessionFileBytes,
  type SessionFileEntry as SessionEntry,
  type SessionHeader,
} from "@tau/shared/session-file";
import {
  readSessionLog,
  sessionLogRecord,
  sessionInlineBytes,
  type SessionLog,
  type SessionLogRecord,
} from "@tau/collaboration/replication";
import { canonicalJson, readObject } from "@tau/db-schema/replication";
import { isPersistentResourceUrl } from "@tau/db-schema/content-resources";

export interface SessionLogPreparation {
  bytes(bytes: Uint8Array): Promise<string>;
  resource(reference: string): Promise<string>;
  toolImage?(reference: string): Promise<string | undefined>;
  read?(reference: string): Promise<Uint8Array | string>;
  onPrefix?(keys: ReadonlyMap<string, string | null>): void;
  check(): void;
}

export function isSessionProjectionCursor(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const entry = input as Record<string, unknown>,
    data = entry.data;
  return (
    entry.type === "custom" &&
    entry.customType === "desktop-leaf" &&
    typeof entry.id === "string" &&
    entry.id.startsWith("replica_cursor_") &&
    data !== null &&
    typeof data === "object" &&
    !Array.isArray(data) &&
    (data as Record<string, unknown>).reason === "replica"
  );
}

function entryLinks(entry: SessionEntry, keys: ReadonlyMap<string, string | null>) {
  const links: Record<string, string> = Object.create(null);
  const add = (path: string, target: unknown) => {
    if (target === null || target === undefined) return;
    const key = typeof target === "string" ? keys.get(target) : undefined;
    if (!key) throw new Error("会话记录引用未知历史，原文件保留");
    links[path] = key;
  };
  if (entry.type === "context_edit" || entry.type === "label") add("targetId", entry.targetId);
  if (entry.type === "compaction") add("firstKeptEntryId", entry.firstKeptEntryId);
  if (entry.type === "branch_summary") add("fromId", entry.fromId);
  return links;
}

async function entryAssets(entry: SessionEntry, access: SessionLogPreparation) {
  const assets: Record<string, string> = Object.create(null);
  const unverifiedAssets: string[] = [];
  if (entry.type !== "custom" || entry.customType !== "desktop-display")
    return { assets, unverifiedAssets };
  const data = readObject(entry.data);
  if (!Array.isArray(data.content)) throw new Error("会话展示记录缺少内容，原文件保留");
  for (const [index, raw] of data.content.entries()) {
    const item = readObject(raw);
    const archive = async (field: string) => {
      const reference = item[field];
      if (typeof reference !== "string" || !reference) throw new Error("会话附件引用无效");
      // 原始会话行已经保存外链，只有需要在接收端替换的本机地址才建立附件映射。
      if (isPersistentResourceUrl(reference)) return;
      if (
        field === "image" &&
        (reference.startsWith("data:image/") ||
          (reference.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(reference)))
      )
        return;
      access.check();
      const path = `data.content.${index}.${field}`;
      assets[path] = await access.resource(reference);
      if (!reference.startsWith("tau-resource:")) unverifiedAssets.push(path);
    };
    if (item.type === "file") await archive("file");
    if (item.type === "image") {
      await archive("image");
      if (item.path) await archive("path");
    }
  }
  return { assets, unverifiedAssets };
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function storeLine(
  text: string,
  access: SessionLogPreparation
): Promise<SessionLogRecord["line"]> {
  const bytes = new TextEncoder().encode(text);
  return bytes.length <= sessionInlineBytes ? text : { blob: await access.bytes(bytes) };
}

async function originalLine({ line }: SessionLogRecord, access: SessionLogPreparation) {
  if (typeof line === "string") return line;
  if (!access.read) throw new Error("会话接收原字节尚未就绪，原文件保留");
  const value = await access.read(line.blob);
  return typeof value === "string" ? value : decoder.decode(value);
}

/** 保留已接管的原行和分支，接收投影只参与核对。 */
export async function prepareSessionLog(
  session: string,
  bytes: Uint8Array,
  previous: string,
  access: SessionLogPreparation
): Promise<string> {
  return canonicalJson(await prepareSessionRecords(session, bytes, JSON.parse(previous), access));
}

export async function prepareSessionRecords(
  session: string,
  bytes: Uint8Array,
  previous: SessionLog,
  access: SessionLogPreparation
): Promise<SessionLog> {
  access.check();
  const document = sessionFileBytes(bytes);
  if (document.header.id !== session) throw new Error("会话文件身份不一致或尾部未完成，原文件保留");
  const before = readSessionLog(previous);
  if (Object.values(before).some(record => record.session !== session))
    throw new Error("会话材料拥有者不一致，原资料保留");
  const images = new SessionToolImages(before);
  const entriesByNative = new Map<string, string[]>();
  for (const [id, record] of Object.entries(before)) {
    if (record.kind !== "entry") continue;
    const entries = entriesByNative.get(record.nativeId) ?? [];
    entries.push(id);
    entriesByNative.set(record.nativeId, entries);
  }
  const aliases = await displayAliases(before, entriesByNative, id =>
    originalLine(before[id], access)
  );
  const log: Record<string, SessionLogRecord> = Object.assign(Object.create(null), before);
  const append = (record: SessionLogRecord) => {
    const item = sessionLogRecord(record);
    Object.assign(log, item);
    return Object.keys(item)[0];
  };
  const base = {
    session,
    nativeId: session,
    parent: null,
    links: {},
    assets: {},
    unverifiedAssets: [],
  } as const;
  const headers = Object.values(before).filter(record => record.kind === "header");
  const headerIdentity = (value: Record<string, unknown>) => {
    const header = { ...value };
    delete header.cwd;
    delete header.parentSession;
    return canonicalJson(header);
  };
  let knownHeader = false;
  for (const record of headers) {
    const original = readObject(JSON.parse(await originalLine(record, access)));
    if (headerIdentity(document.header) === headerIdentity(original)) {
      knownHeader = true;
      break;
    }
  }
  if (!knownHeader)
    append({ ...base, kind: "header", line: await storeLine(document.rawHeader, access) });
  const keys = new Map<string, string | null>();
  const toolResults: SessionEntry[] = [];
  for (const { entry, text } of document.entries) {
    if (!headers.length && (isSessionProjectionCursor(entry) || before[entry.id]?.kind === "entry"))
      throw new Error("接收会话的原始材料尚未到齐，原文件保留");
    if (
      access.toolImage &&
      entry.type === "message" &&
      readObject(entry.message).role === "toolResult"
    )
      toolResults.push(entry);
    access.check();
    const cursor = sessionLogCursor(entry, keys, before, aliases);
    if (cursor !== undefined) {
      keys.set(entry.id, cursor);
      continue;
    }
    const parent = entry.parentId === null ? null : keys.get(entry.parentId);
    if (parent === undefined) throw new Error("会话记录父节点缺失，原文件保留");
    const links = entryLinks(entry, keys);
    const projected = before[entry.id];
    if (projected?.kind === "entry") {
      const raw = JSON.parse(await originalLine(projected, access));
      if (
        !matchesSessionProjection(entry, projected, parent, links, raw, images, entry.id, aliases)
      )
        throw new Error("会话接收投影与原件矛盾，原文件保留");
      keys.set(entry.id, entry.id);
      continue;
    }
    const candidates = (entriesByNative.get(entry.id) ?? []).filter(id =>
      matchesEdges(before[id], parent, links, aliases)
    );
    let known: string | undefined;
    for (const id of candidates) {
      const record = before[id];
      const original =
        typeof record.line === "string"
          ? record.line
          : await originalLine(record, access).catch(() => undefined);
      access.check();
      if (original === text || (original && images.matchesNative(id, original, entry))) {
        known = id;
        break;
      }
    }
    if (known) {
      keys.set(entry.id, known);
      continue;
    }
    const line = await storeLine(text, access);
    const restored =
      typeof line === "string"
        ? undefined
        : candidates.find(id => {
            const original = before[id].line;
            return typeof original !== "string" && original.blob === line.blob;
          });
    if (restored) {
      keys.set(entry.id, restored);
      continue;
    }
    const material = await entryAssets(entry, access);
    keys.set(
      entry.id,
      append({ session, kind: "entry", nativeId: entry.id, parent, links, line, ...material })
    );
  }
  if (access.toolImage) {
    for (const entry of toolResults) {
      const target = keys.get(entry.id);
      if (target && entry.type === "message")
        await images.capture(entry, target, session, access.toolImage, append);
    }
  }
  access.check();
  for (const record of Object.values(log))
    for (const target of [
      ...Object.values(record.links),
      ...(record.parent ? [record.parent] : []),
    ])
      if (log[target]?.kind !== "entry" || log[target].session !== session)
        throw new Error("会话材料缺少同会话历史引用，原资料保留");
  const verified = readSessionLog(log);
  if (!toolResults.length) access.onPrefix?.(keys);
  return verified;
}

function setSessionPath(input: Record<string, unknown>, path: string, value: unknown) {
  const parts = path.split(".");
  let current: Record<string, unknown> | unknown[] = input;
  if (parts.some(part => ["__proto__", "constructor", "prototype"].includes(part)))
    throw new Error("会话原件引用路径无效");
  for (const part of parts.slice(0, -1)) {
    if (!Object.hasOwn(current, part)) throw new Error("会话原件引用路径不存在");
    const next: unknown = (current as Record<string, unknown>)[part];
    if (!next || typeof next !== "object") throw new Error("会话原件引用路径无效");
    current = next as Record<string, unknown>;
  }
  const last = parts.at(-1);
  if (!last || !Object.hasOwn(current, last)) throw new Error("会话原件引用路径不存在");
  (current as Record<string, unknown>)[last] = value;
}

function matchesSessionProjection(
  entry: SessionEntry,
  record: SessionLogRecord,
  parent: string | null,
  links: Readonly<Record<string, string>>,
  raw: unknown,
  images: SessionToolImages,
  id: string,
  aliases: ReadonlyMap<string, string>
) {
  if (!matchesEdges(record, parent, links, aliases)) return false;
  const expected = structuredClone(readObject(raw));
  expected.id = entry.id;
  expected.parentId = entry.parentId;
  for (const path of Object.keys(record.links)) setSessionPath(expected, path, entry[path]);
  for (const [path, reference] of Object.entries(record.assets))
    setSessionPath(expected, path, reference);
  images.project(id, expected, entry);
  return canonicalJson(expected) === canonicalJson(entry);
}

function sessionLogCursor(
  entry: SessionEntry,
  keys: ReadonlyMap<string, string | null>,
  log: SessionLog,
  aliases: ReadonlyMap<string, string>
): string | null | undefined {
  if (!entry.id.startsWith("replica_cursor_")) return undefined;
  const parent = entry.parentId === null ? null : keys.get(entry.parentId);
  const data = readObject(entry.data);
  const watermark = typeof data.watermark === "string" ? data.watermark : "";
  const encoded = entry.id.slice("replica_cursor_".length, -watermark.length - 1);
  const cursorParent =
    parent && (aliases.get(encoded) ?? encoded) === (aliases.get(parent) ?? parent)
      ? encoded
      : parent;
  if (
    parent === undefined ||
    log[watermark]?.kind !== "entry" ||
    canonicalJson(entry) !==
      canonicalJson({
        type: "custom",
        id: `replica_cursor_${cursorParent ?? "root"}_${watermark}`,
        parentId: entry.parentId,
        timestamp: entry.timestamp,
        customType: "desktop-leaf",
        data: { reason: "replica", watermark },
      })
  )
    throw new Error("会话本机分支投影无效，原文件保留");
  return parent;
}

function matchesEdges(
  record: SessionLogRecord,
  parent: string | null,
  links: Readonly<Record<string, string>>,
  aliases: ReadonlyMap<string, string>
) {
  const same = (a: string | null, b: string | null) =>
    a === b || (a !== null && b !== null && (aliases.get(a) ?? a) === (aliases.get(b) ?? b));
  return (
    same(record.parent, parent) &&
    Object.keys(links).length === Object.keys(record.links).length &&
    Object.entries(links).every(
      ([path, ref]) => Object.hasOwn(record.links, path) && same(record.links[path], ref)
    )
  );
}

/** 只认同一原行因旧版额外托管长期地址而产生的双份记录。沿父链和内部引用逐条验证。 */
async function displayAliases(
  log: SessionLog,
  native: ReadonlyMap<string, string[]>,
  line: (id: string) => string | Promise<string>
) {
  const aliases = new Map<string, string>();
  if (
    ![...native.values()].some(
      ids => ids.length > 1 && ids.some(id => log[id].unverifiedAssets.length)
    )
  )
    return aliases;
  for (const { id } of newSessionLogRecords(log, new Set())) {
    const row = log[id];
    const pair = native.get(row.nativeId);
    if (row.kind !== "entry" || !pair || pair.length < 2) continue;
    const parent = row.parent && (aliases.get(row.parent) ?? row.parent);
    const links = Object.fromEntries(
      Object.entries(row.links).map(([key, ref]) => [key, aliases.get(ref) ?? ref])
    );
    const assets = { ...row.assets };
    if (row.unverifiedAssets.length) {
      const raw = readObject(JSON.parse(await line(id)));
      if (raw.type === "custom" && raw.customType === "desktop-display") {
        const { content } = readObject(raw.data);
        if (!Array.isArray(content)) continue;
        for (const path of row.unverifiedAssets) {
          const match = /^data\.content\.(0|[1-9]\d*)\.(file|image|path)$/.exec(path);
          if (!match || !content[Number(match[1])]) continue;
          const item = readObject(content[Number(match[1])]);
          const field = match[2];
          if (item.type !== (field === "file" ? "file" : "image")) continue;
          const reference = item[field];
          if (typeof reference === "string" && isPersistentResourceUrl(reference))
            delete assets[path];
        }
      }
    }
    const unverifiedAssets = row.unverifiedAssets.filter(path => Object.hasOwn(assets, path));
    // 第三份原件迟到时，已安装的前缀仍需认回之前精确匹配的那一对。
    const [other] = Object.keys(
      sessionLogRecord({ ...row, assets, unverifiedAssets, parent, links })
    );
    if (other !== id && log[other]) aliases.set(id, other);
  }
  return aliases;
}

/** SDK 保留已安装的编号。只有展示用的边改指向，原始日志、附件依赖及分支不变。 */
function sessionView(
  log: SessionLog,
  aliases: ReadonlyMap<string, string>,
  installed: ReadonlyMap<string, string>,
  images: SessionToolImages
): SessionLog {
  if (!aliases.size) return log;
  const hidden = new Map<string, string>();
  const supplemented = new Set([...images.supplements].map(id => log[id].parent));
  const keep = new Set<string>();
  const seen = new Set<string>();
  for (const current of aliases.values()) {
    if (seen.has(current)) keep.add(current);
    seen.add(current);
  }
  for (const [old, current] of aliases) {
    if (keep.has(current)) continue;
    // 补件绑定具体原记录，只能折叠未安装且不持有补件的副本。
    if (!installed.has(old) && !supplemented.has(old)) hidden.set(old, current);
    else if (!installed.has(current) && !supplemented.has(current)) hidden.set(current, old);
  }
  const view: Record<string, SessionLogRecord> = Object.create(null);
  for (const [id, row] of Object.entries(log)) {
    if (hidden.has(id)) continue;
    const parent = row.parent && (hidden.get(row.parent) ?? row.parent);
    const links = Object.fromEntries(
      Object.entries(row.links).map(([key, ref]) => [key, hidden.get(ref) ?? ref])
    );
    view[id] = { ...row, parent, links };
  }
  return view;
}

/** SDK 文件只作接收投影；原字节与全局引用继续由不可变记录保管。 */
export async function projectSessionLog(
  session: string,
  input: SessionLog,
  current: Uint8Array | undefined,
  cwd: string,
  access: {
    read(reference: string): Promise<Uint8Array | string | undefined>;
    check(): void;
    onBranches?(branches: number): void;
    onDocument?(document: {
      header: SessionHeader;
      entries: SessionEntry[];
      diagnostics: [];
    }): void;
  }
): Promise<Uint8Array | undefined> {
  const log = readSessionLog(input);
  if (Object.values(log).some(record => record.session !== session))
    throw new Error("会话接收材料属于另一会话");
  const header = Object.keys(log)
    .sort()
    .find(id => log[id].kind === "header");
  if (!header) return undefined;
  const images = new SessionToolImages(log);
  const raw = new Map<string, string>();
  const nativeEntries = new Map<string, string[]>();
  const overflow: { id: string; blob: string }[] = [];
  for (const [id, record] of Object.entries(log)) {
    if (typeof record.line === "string") raw.set(id, record.line);
    else overflow.push({ id, blob: record.line.blob });
    if (record.kind === "entry") {
      const entries = nativeEntries.get(record.nativeId) ?? [];
      entries.push(id);
      nativeEntries.set(record.nativeId, entries);
    }
  }
  for (let offset = 0; offset < overflow.length; offset += 4) {
    access.check();
    const reads = await Promise.allSettled(
      overflow.slice(offset, offset + 4).map(async ({ id, blob }) => {
        const value = await access.read(blob);
        return {
          id,
          line: typeof value === "string" || value === undefined ? value : decoder.decode(value),
        };
      })
    );
    access.check();
    for (const result of reads) {
      if (result.status === "rejected") throw result.reason;
      const { id, line } = result.value;
      if (line === undefined) return undefined;
      raw.set(id, line);
    }
  }
  const decoded = (id: string) => {
    const line = raw.get(id);
    if (!line) throw new Error("会话接收原件缺失");
    return line;
  };
  const parsed = (id: string) => readObject(JSON.parse(decoded(id)));
  const aliases = await displayAliases(log, nativeEntries, decoded);
  const known = new Map<string, string | null>();
  const ids = new Map<string, string>();
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  const output = () => {
    const bytes =
      parts.length === 1
        ? parts[0]
        : new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    if (parts.length > 1) {
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.length;
      }
    }
    const verified = sessionFileBytes(bytes);
    const entries = access.onDocument ? ([] as SessionEntry[]) : undefined;
    for (const { entry } of verified.entries) {
      access.check();
      entries?.push(entry);
    }
    if (entries) access.onDocument?.({ header: verified.header, entries, diagnostics: [] });
    access.check();
    return bytes;
  };
  let leaf: string | null = null,
    timestamp: string;
  if (current) {
    const document = sessionFileBytes(current);
    if (document.header.id !== session) throw new Error("会话本机原件身份或尾部无效，原文件保留");
    timestamp = document.header.timestamp;
    let copied = 0;
    for (const { entry, text, start, end } of document.entries) {
      access.check();
      const cursor = sessionLogCursor(entry, known, log, aliases);
      if (cursor !== undefined) {
        known.set(entry.id, cursor);
        leaf = entry.id;
        timestamp = entry.timestamp;
        continue;
      }
      const parent = entry.parentId === null ? null : known.get(entry.parentId);
      const links = entryLinks(entry, known);
      const candidates =
        log[entry.id]?.kind === "entry"
          ? [entry.id]
          : (nativeEntries.get(entry.id) ?? []).filter(
              id => decoded(id) === text || images.matchesNative(id, decoded(id), entry)
            );
      const id = candidates.find(
        id =>
          parent !== undefined &&
          (id === entry.id
            ? matchesSessionProjection(
                entry,
                log[id],
                parent,
                links,
                parsed(id),
                images,
                id,
                aliases
              )
            : matchesEdges(log[id], parent, links, aliases))
      );
      if (!id) throw new Error("会话本机记录尚未归档或已改写，原文件保留");
      if (images.project(id, entry)) {
        parts.push(current.subarray(copied, start), encoder.encode(JSON.stringify(entry)));
        copied = end;
      }
      known.set(entry.id, id);
      ids.set(id, entry.id);
      leaf = entry.id;
      timestamp = entry.timestamp;
    }
    if (copied < current.length) parts.push(current.subarray(copied));
  } else {
    const value = parsed(header);
    if (value.type !== "session" || value.id !== session)
      throw new Error("会话接收文件头与目录不一致");
    value.cwd = cwd;
    delete value.parentSession;
    parts.push(encoder.encode(JSON.stringify(value) + "\n"));
    timestamp = String(value.timestamp);
  }
  const view = sessionView(log, aliases, ids, images);
  const addedRecords = newSessionLogRecords(view, new Set(ids.keys()));
  const children = new Map<string | null, string[]>();
  for (const [id, record] of Object.entries(view)) {
    if (record.kind !== "entry" || images.supplements.has(id)) continue;
    const siblings = children.get(record.parent) ?? [];
    siblings.push(id);
    children.set(record.parent, siblings);
  }
  const branches = [...children.values()].reduce((sum, group) => sum + group.length - 1, 0);
  if (branches) access.onBranches?.(branches);
  const pending = addedRecords.filter(
    item => view[item.id].kind === "entry" && !images.supplements.has(item.id)
  );
  const final = pending.at(-1);
  if (!final) {
    if (!access.onDocument && parts.length === 1 && current && parts[0].length === current.length)
      return current;
    return output();
  }
  if (parts.at(-1)?.at(-1) !== 10) parts.push(Uint8Array.of(10));
  const append = (value: unknown) => parts.push(encoder.encode(JSON.stringify(value) + "\n"));
  for (const { id } of pending) {
    access.check();
    const record = view[id],
      entry = structuredClone(parsed(id));
    if (entry.id !== record.nativeId || entry.type === "session")
      throw new Error("会话接收原件身份与记录不一致");
    entry.id = id;
    entry.parentId = record.parent === null ? null : ids.get(record.parent);
    if (entry.parentId === undefined) throw new Error("会话接收缺少父节点");
    for (const [path, target] of Object.entries(record.links)) {
      const local = ids.get(target);
      if (!local) throw new Error("会话接收缺少内部引用");
      setSessionPath(entry, path, local);
    }
    for (const [path, reference] of Object.entries(record.assets))
      setSessionPath(entry, path, reference);
    images.project(id, entry);
    ids.set(id, id);
    append(entry);
  }
  {
    const initial = leaf === null ? null : known.get(leaf);
    if (initial === undefined) throw new Error("会话本机分支尚未接管");
    let parent: string | null = initial;
    const added = new Set(pending.map(record => record.id));
    while (current) {
      const next: string[] = children.get(parent) ?? [];
      const child = next[0];
      if (next.length !== 1 || !child || !added.has(child)) break;
      parent = child;
      leaf = ids.get(child) ?? null;
      timestamp = String(parsed(child).timestamp);
    }
    if (!current) {
      const latest = pending
        .filter(record => !children.has(record.id))
        .map(record => ({ id: record.id, at: Date.parse(String(parsed(record.id).timestamp)) }))
        .sort(
          (left, right) =>
            left.at - right.at || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
        )
        .at(-1);
      if (!latest) throw new Error("会话接收缺少初始分支");
      parent = latest.id;
      leaf = ids.get(parent) ?? null;
      timestamp = String(parsed(parent).timestamp);
    }
    const watermark = final.id;
    const cursor = {
      type: "custom",
      id: `replica_cursor_${parent ?? "root"}_${watermark}`,
      parentId: leaf,
      timestamp,
      customType: "desktop-leaf",
      data: { reason: "replica", watermark },
    };
    append(cursor);
  }
  return output();
}

/** 分页提交先写依赖，重试只补不存在的不可变记录。 */
export function newSessionLogRecords(log: SessionLog, known: ReadonlySet<string>) {
  const pending = new Map(Object.entries(log).filter(([id]) => !known.has(id)));
  const degrees = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  const ready: string[] = [];
  for (const [id, record] of pending) {
    const targets = new Set([
      ...Object.values(record.links),
      ...(record.parent ? [record.parent] : []),
    ]);
    let degree = 0;
    for (const target of targets) {
      if (log[target]?.kind !== "entry" || log[target].session !== record.session)
        throw new Error("会话材料缺少同会话历史引用，原资料保留");
      if (pending.has(target)) {
        degree++;
        const list = dependents.get(target) ?? [];
        list.push(id);
        dependents.set(target, list);
      }
    }
    degrees.set(id, degree);
    if (!degree) ready.push(id);
  }
  const records: { id: string; material: string }[] = [];
  for (let index = 0; index < ready.length; index++) {
    const id = ready[index];
    records.push({ id, material: canonicalJson(pending.get(id)) });
    for (const child of dependents.get(id) ?? []) {
      const degree = degrees.get(child);
      if (degree === undefined) throw new Error("会话历史引用依赖缺失");
      degrees.set(child, degree - 1);
      if (degree === 1) ready.push(child);
    }
  }
  if (records.length !== pending.size) throw new Error("会话历史引用成环，原资料保留");
  return records;
}

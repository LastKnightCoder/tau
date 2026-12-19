import type Database from "better-sqlite3";
import * as Y from "yjs";
import {
  hasLocalResourcePreview,
  inspectNodeDocumentResources,
  isSafeResource,
  readDocumentState,
} from "@tau/collaboration";
import { isResourceAppearanceLiteral, mediaSourceLocation } from "@tau/collaboration/replication";
import {
  BUILTIN_CONTENT_RESOURCES,
  collectContentResources,
  declaredResourceSlots,
  contentResourceValues,
} from "@tau/db-schema/content-resources";
import {
  readPluginStorageDeclaration,
  validatePluginStorageValue,
} from "@tau/db-schema/plugin-storage";
import {
  isUnavailableResource,
  readObject,
  readResourceMaterial,
  resourceReferenceId,
  resourceValueReference,
  type RowReference,
} from "@tau/db-schema/replication";
import { isLegacyResourceUrl, normalizeLocalResourcePath } from "@tau/shared/resource-path";
import { readLegacyInlineDocument } from "./inline-documents";
import { bytesHash } from "../objects";
import { RecoveryRowStore } from "../recovery-rows";
import { knownRecoveryColumns } from "./recovery-columns";
import {
  duplicateRecoveryKeys,
  visitRecoveryHistory,
  type RecoveryVersion,
} from "./recovery-history";

type Original = ReturnType<RecoveryRowStore["read"]>;
type Cells = Record<string, string | null | Uint8Array>;
const invalid = (): never => {
  throw new Error("REPLICA_ROOTS_INVALID: 恢复材料无法确认附件依赖");
};

function cellsOf({ header, values }: Original): Cells {
  if (!knownRecoveryColumns(header)) return invalid();
  const cells: Cells = Object.create(null);
  const decoder = new TextDecoder(header.encoding, { fatal: true, ignoreBOM: true });
  for (const [index, column] of header.columns.entries()) {
    const cell = values[index];
    if (!cell) return invalid();
    if (cell.type === "blob") cells[column.name] = cell.bytes;
    else if (cell.type === "text") cells[column.name] = decoder.decode(cell.bytes);
    else if (cell.type === "integer") cells[column.name] = cell.value;
    else cells[column.name] = null;
  }
  return cells;
}

function text(cells: Cells, key: string): string {
  const value = cells[key];
  return typeof value === "string" ? value : invalid();
}

// 仅接纳已知迁移写出的原行；未声明的二进制、来源和编码不得推定为无引用。
const documents = [
  "content_documents",
  "content_document_states",
  "content_document_blocks",
  "content_document_node_blocks",
  "content_document_block_counts",
];
const recurrences = [
  "todo_recurrence",
  "todo_recurrence_completion",
  "todo_recurrence_history",
  "todo_occurrence_override",
  "todo_schedule_occurrence",
  "todo_calendar_mapping",
];
const questions = ["flashcards", "vl_quiz_item"];
const descriptions = ["project", "database_item", "vibe_learning_project"];
const pluginTables = ["plugin_entities", "plugin_records", "plugin_operations"];
const localFormats: Record<string, readonly string[]> = {
  "plugin-storage-version": pluginTables,
  "local-storage-undeclared": pluginTables,
};
const formats: Record<string, readonly string[]> = {
  "legacy-schema-columns": ["articles", "cards", "project_item"],
  "recurrence-initial-normalization": recurrences,
  "legacy-missing-reference": [
    "data_tables",
    "cards",
    "doc_task_group_names",
    "entity_identities",
    ...recurrences,
    "walk_daily_decks",
    "walk_visits",
    "web_view_preference",
  ],
  "pomodoro-calendar-provenance": [
    "calendar_event",
    "calendar_event_origins",
    "pomodoro_calendar_mapping",
  ],
  "todo-calendar-provenance": [
    "calendar_event",
    "calendar_event_records",
    "calendar_event_origins",
    "todo_calendar_mapping",
  ],
  "legacy-resource-original-missing": ["contents", ...documents],
  "legacy-content-header": documents,
  "legacy-inline-question": questions,
  "legacy-inline-description": descriptions,
  "legacy-media-source": [
    "diary_entries",
    "articles",
    "video_notes",
    "audio_note_sources",
    "web_link",
    "resource_sync_blacklist",
    "transcriptions",
    // 移动端 file_source_preparation 对以下原行沿用同一迁移原因。
    "data_tables",
    ...questions,
    ...descriptions,
    "vibe_learning_resources",
    "ebook_annotations",
  ],
  "legacy-table-resources": ["data_tables"],
  "legacy-pdf-source": ["pdfs", "ebooks"],
  "legacy-pdf-annotation": ["pdf_annotations"],
  "legacy-ebook-annotation": ["ebook_annotations"],
  "legacy-learning-source": ["vibe_learning_resources"],
  "orphan-pdf-bookmark": ["pdf_bookmarks"],
  "plugin-execution-split": ["plugin_operations", "task_assistant_operation"],
  "legacy-history-payload": ["content_history_versions"],
};

type Parse = (raw: string, scanPaths?: boolean) => unknown;

function pluginResourceFields(
  name: string,
  cells: Cells,
  parse: Parse,
  link: (value: string) => void
) {
  const operation = name === "plugin_operations";
  const row = operation ? readObject(readObject(parse(text(cells, "payload"), false)).row) : cells;
  if (
    operation &&
    (cells.entity !== "plugin-entity" ||
      cells.action !== "delete" ||
      row.plugin_id !== cells.plugin_id)
  )
    return invalid();
  const raw = row[name === "plugin_records" ? "data" : "meta"];
  if (typeof raw !== "string") return invalid();
  // 有声明的普通文本可能是接口路径；资源字段仍按声明逐个核实。
  const payload = readObject(parse(raw, row.storage_contract == null));
  if (row.storage_contract != null) {
    if (typeof row.storage_contract !== "string") return invalid();
    const declaration = readObject(parse(row.storage_contract, false));
    if (Object.keys(declaration).some(key => !["version", "resources", "references"].includes(key)))
      return invalid();
    const spec = readPluginStorageDeclaration(declaration);
    validatePluginStorageValue(payload, spec);
    for (const slot of declaredResourceSlots(payload, spec.resources))
      for (const value of contentResourceValues(slot)) link(value);
  }
}

function notebookImages(cells: Cells, parse: Parse, link: (value: string) => void) {
  const images = readObject(parse(text(cells, "markdown_images"), false));
  const source = cells.markdown_resource ?? cells.original_path;
  if (
    typeof source !== "string" ||
    !source.startsWith("tau-resource:") ||
    images.source !== source ||
    images.pending !== false ||
    !Array.isArray(images.images) ||
    Object.keys(images).some(key => !["source", "images", "pending"].includes(key))
  )
    return invalid();
  link(source);
  const known = new Set<string>();
  for (const raw of images.images) {
    const image = readObject(raw);
    if (
      typeof image.id !== "string" ||
      typeof image.url !== "string" ||
      known.has(image.url) ||
      Object.keys(image).some(key => key !== "id" && key !== "url") ||
      (image.url !== `tau-resource:${image.id}` &&
        !/^~\/\.editor\/resources\/[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\.(?:png|jpe?g|webp|gif|avif)$/i.test(
          image.url
        ))
    )
      return invalid();
    known.add(image.url);
    link(`tau-resource:${image.id}`);
  }
}

function historyPart(cells: Cells, load: RecoveryVersion["load"]): RecoveryVersion {
  if (
    !(
      cells.payload instanceof Uint8Array ||
      (cells.payload === null && cells.retired === "1" && cells.payload_codec === "raw")
    ) ||
    (cells.retired !== "0" && cells.retired !== "1") ||
    (cells.checkpoint !== "0" && cells.checkpoint !== "1")
  )
    return invalid();
  const sequence = BigInt(text(cells, "sequence"));
  if (sequence < 0n) return invalid();
  return {
    document: text(cells, "document_id"),
    key: text(cells, "version_key"),
    previous: cells.previous_key === null ? null : text(cells, "previous_key"),
    checkpoint: Number(cells.checkpoint),
    retired: Number(cells.retired),
    pruned: cells.payload === null,
    target: cells.target_key === null ? null : text(cells, "target_key"),
    metadata: text(cells, "metadata"),
    load,
    codec: text(cells, "payload_codec"),
  };
}

export function recoveryResourceRoots(
  db: Database.Database,
  table: string,
  source: string
): Iterable<RowReference> | undefined {
  if (table !== "recovery_records" && table !== "local_recovery_records") return;
  const local = table === "local_recovery_records";
  const allowed = local ? localFormats : formats;
  const parts = local ? "local_recovery_record_parts" : "recovery_record_parts";
  if (
    db
      .prepare(
        `SELECT 1 FROM ${parts} p WHERE NOT EXISTS(SELECT 1 FROM ${table} r WHERE r.id=p.record_id) LIMIT 1`
      )
      .get()
  )
    return invalid();
  const store = new RecoveryRowStore(
    db,
    source,
    new Set(Object.values(allowed).flat()),
    local ? "local" : "replicated"
  );
  const references = new Set<string>();
  const history: RecoveryVersion[] = [];
  const missing = new Map<string, string>();
  const manifest = db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck();
  const unresolved = (hash: string) => {
    if (!missing.size) {
      for (const row of db
        .prepare(
          "SELECT id,manifest FROM resource_blobs WHERE json_extract(manifest,'$.format')='tau-resource-unavailable'"
        )
        .iterate() as Iterable<{ id: string; manifest: string }>) {
        const m = readResourceMaterial(JSON.parse(row.manifest), bytesHash);
        if (!isUnavailableResource(m) || m.rootHash !== row.id || m.sourceId !== source)
          return invalid();
        if (missing.has(m.referenceHash)) return invalid();
        missing.set(m.referenceHash, m.rootHash);
      }
    }
    references.add(missing.get(hash) ?? invalid());
  };
  const document = (doc: Y.Doc) => {
    if (doc.store.pendingStructs || doc.store.pendingDs) return invalid();
    const proof = inspectNodeDocumentResources(doc, bytesHash, "retention");
    for (const id of proof.resources) references.add(id);
    for (const hash of proof.unresolved) unresolved(hash);
  };
  const link = (value: string) => {
    if (!value) return;
    if (value.startsWith("tau-resource:")) references.add(resourceReferenceId(value));
    else if (
      !(/^https?:\/\//i.test(value) && isSafeResource(value) && !hasLocalResourcePreview(value))
    )
      unresolved(bytesHash(new TextEncoder().encode(value)));
  };
  // 旧插件可能没有声明。保全格式内的规范地址必须独立保留，重复键不能被 JSON.parse 覆盖。
  const duplicate = duplicateRecoveryKeys(db);
  const json = db.prepare("SELECT json_valid(?)").pluck();
  const reference = (value: string, scanPaths = true) => {
    const path = normalizeLocalResourcePath(value);
    if (!scanPaths && /tau-resource:/i.test(value)) {
      // 说明中的完整地址只保留相应原件。残缺、不明确的引用仍须暂停。
      const rest = value.replace(
        /(?:^|\s)(tau-resource:[a-f0-9]{64})(?=\s|$)/g,
        (_, uri: string) => {
          link(uri);
          return "";
        }
      );
      if (/tau-resource:/i.test(rest)) invalid();
    } else if (
      /^tau-resource:/i.test(path) ||
      (scanPaths &&
        (/^(?:tau-collab|~\/|[a-z]:\/|file:|asset:|blob:|\/[^/]*\/)/i.test(path) ||
          isLegacyResourceUrl(value) ||
          /^https?:\/\//i.test(value)))
    )
      link(value);
    else if (/tau-resource:/i.test(value)) invalid();
  };
  const parse = (
    raw: string,
    scanPaths = true,
    depth = 0,
    textColumns?: ReadonlySet<string>
  ): unknown => {
    if (depth > 16 || duplicate.get(raw)) return invalid();
    const root: unknown = JSON.parse(raw);
    const scan = (item: unknown, level: number, paths: boolean) => {
      if (typeof item === "string") {
        if (/^\s*[\[{\"]/.test(item) && json.get(item)) parse(item, scanPaths, depth + 1);
        else reference(item, paths);
      } else if (item && typeof item === "object") {
        for (const [key, value] of Object.entries(item)) {
          if (key) reference(key, scanPaths);
          // 仅表格行直接持有的普通文字单元格免做路径推断，嵌套数据仍逐项核实。
          const text = level === 1 && textColumns?.has(key) && typeof value === "string";
          scan(value, level + 1, scanPaths && !text);
        }
      }
    };
    scan(root, 0, scanPaths);
    return root;
  };
  for (const id of db.prepare(`SELECT id FROM ${table}`).pluck().iterate() as Iterable<string>) {
    const original = store.read(id, 16 * 1024 * 1024);
    const { table: name, reason } = original.header;
    if (
      original.header.source !== source ||
      !Object.hasOwn(allowed, reason) ||
      !allowed[reason]?.includes(name)
    )
      return invalid();
    const cells = cellsOf(original);
    if (name === "content_history_versions") {
      if (cells.payload === null) readObject(parse(text(cells, "metadata")));
      history.push(historyPart(cells, () => cellsOf(store.read(id, 16 * 1024 * 1024)).payload));
      continue;
    }
    if (name === "content_document_states") {
      if (!(cells.state instanceof Uint8Array)) return invalid();
      const state = readDocumentState(cells.state);
      if (bytesHash(state) !== text(cells, "state_hash")) return invalid();
      const doc = new Y.Doc({ gc: false });
      try {
        Y.applyUpdate(doc, state);
        document(doc);
      } finally {
        doc.destroy();
      }
      continue;
    }
    if (local) {
      pluginResourceFields(name, cells, parse, link);
      continue;
    }
    if (name === "data_tables") {
      const columns = parse(text(cells, "columns"));
      if (!Array.isArray(columns)) return invalid();
      const fields = new Map<string, string>();
      const textColumns = new Set<string>();
      for (const column of columns) {
        const { type, id } = readObject(column);
        if (typeof id !== "string" || !id || fields.has(id) || typeof type !== "string" || !type)
          return invalid();
        fields.set(id, type);
        if (type === "text") textColumns.add(id);
      }
      const rows = parse(text(cells, "rows"), true, 0, textColumns);
      if (!Array.isArray(rows)) return invalid();
      for (const raw of rows) {
        const row = readObject(raw);
        for (const [id, type] of fields) {
          if (type !== "attachment" && type !== "image") continue;
          const files = row[id];
          if (files == null) continue;
          if (!Array.isArray(files)) return invalid();
          for (const file of files) {
            const value = readObject(file)[type === "image" ? "url" : "filePath"];
            if (typeof value !== "string") return invalid();
            link(value);
          }
        }
      }
      continue;
    }
    if (name === "resource_sync_blacklist") {
      // 旧版纯文件名只记录排除规则，今天的同名文件不能证明当时的附件身份。
      if (original.header.columns.some(c => c.name === "resource_id" && c.storage !== "null"))
        references.add(text(cells, "resource_id"));
      continue;
    }
    for (const column of original.header.columns) {
      if (column.storage !== "text") continue;
      const value = text(cells, column.name);
      if (["content", "prompt", "detail", "desc"].includes(column.name) && value) {
        const inline = ["prompt", "detail", "desc"].includes(column.name);
        const nodes = inline ? readLegacyInlineDocument(value) : parse(value);
        if (!Array.isArray(nodes)) return invalid();
        if (inline && /^\s*\[/.test(value) && json.get(value)) parse(value);
        for (const resource of collectContentResources(nodes, BUILTIN_CONTENT_RESOURCES))
          link(resource.url);
      } else if (name === "vibe_learning_resources" && column.name === "markdown_images") {
        notebookImages(cells, parse, link);
      } else if (name === "project_item" && column.name === "white_board_data") {
        if (Object.keys(readObject(parse(value))).length) return invalid();
      } else if (
        [
          "file_path",
          "source_path",
          "original_path",
          "markdown_resource",
          "thumbnail_resource",
        ].includes(column.name) ||
        (name === "web_link" && column.name === "url")
      )
        link(value);
      else if (["banner_bg", "cover_path"].includes(column.name)) {
        if (!isResourceAppearanceLiteral(value) || hasLocalResourcePreview(value)) link(value);
      } else if (["meta_info", "weather", "mood"].includes(column.name) && value) {
        const location = mediaSourceLocation(parse(value));
        if (location) link(location.reference);
      } else if (
        [
          "data",
          "notes",
          "area_data",
          "bookmark_payload",
          "request_json",
          "payload",
          "source_meta_info",
        ].includes(column.name) &&
        value
      )
        parse(value);
      else reference(value, column.name !== "title");
    }
  }
  visitRecoveryHistory(duplicate, history, document, source, "recovery");
  return [...references].map(id => {
    const raw = manifest.get(id);
    if (typeof raw !== "string") return invalid();
    const material = readResourceMaterial(JSON.parse(raw), bytesHash);
    if (
      material.rootHash !== id ||
      (isUnavailableResource(material) && material.sourceId !== source)
    )
      return invalid();
    return resourceValueReference(`tau-resource:${id}`).target;
  });
}

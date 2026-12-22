import { ebooksT } from "./i18n";
import { compareCfi } from "@tau/epub-engine";
import { richTextPlainText } from "@tau/shared/rich-text-text";
import type { Descendant } from "slate";
import type {
  BookAnnotationRecord,
  BookHighlightColor,
  BookKind,
  BookMarkupStyle,
  BookReadingStatus,
  UnifiedBookEntry,
} from "../../services/ebooks";

export type BookFormatFilter = "all" | string;
export type BookStatusFilter = "all" | BookReadingStatus;
export type BookViewMode = "grid" | "list";
export type BookSortKey = "recent" | "added" | "title" | "progress";
export type AnnotationFilter = "all" | "notes" | BookHighlightColor;

export interface BookFilterState {
  format: BookFormatFilter;
  status: BookStatusFilter;
  tag: string;
  query: string;
  sort: BookSortKey;
}

export const DEFAULT_BOOK_FILTER: BookFilterState = {
  format: "all",
  status: "all",
  tag: "",
  query: "",
  sort: "recent",
};

export interface BookTagNode {
  path: string;
  label: string;
  level: number;
  count: number;
}

export interface StoredNoteEntry {
  id: string;
  note: Descendant[];
  createTime: number;
  updateTime: number;
}

export const PICKABLE_COLORS: readonly {
  key: BookHighlightColor;
  label: string;
  swatchClass: string;
  dotColor: string;
  bgTint: string;
  pdfHex: string;
}[] = [
  {
    key: "yellow",
    get label() {
      return ebooksT("reading.yellow");
    },
    swatchClass: "bg-tag-4",
    dotColor: "var(--tau-tag-4)",
    bgTint: "rgba(235, 198, 92, 0.34)",
    pdfHex: "#fde58b",
  },
  {
    key: "red",
    get label() {
      return ebooksT("reading.red");
    },
    swatchClass: "bg-tag-5",
    dotColor: "var(--tau-tag-5)",
    bgTint: "rgba(217, 118, 106, 0.26)",
    pdfHex: "#ffb3b3",
  },
  {
    key: "green",
    get label() {
      return ebooksT("reading.greenColor");
    },
    swatchClass: "bg-tag-1",
    dotColor: "var(--tau-tag-1)",
    bgTint: "rgba(118, 168, 115, 0.26)",
    pdfHex: "#b2f1b7",
  },
  {
    key: "blue",
    get label() {
      return ebooksT("reading.blue");
    },
    swatchClass: "bg-tag-2",
    dotColor: "var(--tau-tag-2)",
    bgTint: "rgba(112, 152, 190, 0.26)",
    pdfHex: "#b8d3ff",
  },
  {
    key: "purple",
    get label() {
      return ebooksT("reading.purple");
    },
    swatchClass: "bg-tag-3",
    dotColor: "var(--tau-tag-3)",
    bgTint: "rgba(154, 134, 190, 0.28)",
    pdfHex: "#dcb8ff",
  },
];

export const MARKUP_STYLES: readonly { key: BookMarkupStyle; label: string }[] = [
  {
    key: "highlight",
    get label() {
      return ebooksT("reading.highlight");
    },
  },
  {
    key: "underline",
    get label() {
      return ebooksT("reading.underline");
    },
  },
  {
    key: "squiggly",
    get label() {
      return ebooksT("reading.squiggly");
    },
  },
  {
    key: "strikeout",
    get label() {
      return ebooksT("reading.strikeout");
    },
  },
];

const SUPPORTED_EXTS = [".epub", ".pdf", ".mobi", ".azw3", ".txt"] as const;

export function isSupportedBookFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return SUPPORTED_EXTS.some(ext => lower.endsWith(ext));
}

export function detectBookKindAndFormat(fileName: string): { kind: BookKind; format: string } {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".pdf")) return { kind: "pdf", format: "pdf" };
  if (lower.endsWith(".mobi")) return { kind: "ebook", format: "mobi" };
  if (lower.endsWith(".azw3")) return { kind: "ebook", format: "azw3" };
  if (lower.endsWith(".txt")) return { kind: "ebook", format: "txt" };
  return { kind: "ebook", format: "epub" };
}

export function bookMimeType(format: string): string {
  switch (format.toLowerCase()) {
    case "pdf":
      return "application/pdf";
    case "epub":
      return "application/epub+zip";
    case "mobi":
    case "azw3":
      return "application/x-mobipocket-ebook";
    case "txt":
      return "text/plain";
    default:
      return "application/octet-stream";
  }
}

export function readingStatusLabel(status: BookReadingStatus): string {
  switch (status) {
    case "reading":
      return ebooksT("status.reading");
    case "done":
      return ebooksT("status.done");
    case "archived":
      return ebooksT("status.archived");
    default:
      return ebooksT("status.unread");
  }
}

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 无图封面从书籍 key 派生暖纸系渐变，避免花哨随机色 */
const COVER_GRADIENTS = [
  "linear-gradient(148deg, #8c5238 0%, #5b3424 100%)",
  "linear-gradient(150deg, #4b6778 0%, #2c414f 100%)",
  "linear-gradient(150deg, #5d745a 0%, #384936 100%)",
  "linear-gradient(150deg, #74678e 0%, #483d5e 100%)",
  "linear-gradient(150deg, #9a7c48 0%, #5c4824 100%)",
  "linear-gradient(150deg, #7d5b5b 0%, #4b3135 100%)",
] as const;

export function coverGradientForBook(key: string): string {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return COVER_GRADIENTS[hash % COVER_GRADIENTS.length] ?? COVER_GRADIENTS[0];
}

export function availableBookFormats(items: readonly UnifiedBookEntry[]): string[] {
  const present = new Set<string>();
  for (const item of items) {
    if (item.format) present.add(item.format.toLowerCase());
  }
  const preferredOrder = ["epub", "pdf", "txt", "mobi", "azw3", "fb2", "cbz"];
  const ordered = preferredOrder.filter(f => present.has(f));
  for (const f of present) {
    if (!ordered.includes(f)) ordered.push(f);
  }
  return ordered;
}

export function buildBookTagTree(items: readonly UnifiedBookEntry[]): BookTagNode[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (item.readingStatus === "archived") continue;
    const seen = new Set<string>();
    for (const raw of item.tags) {
      const parts = raw
        .split("/")
        .map(p => p.trim())
        .filter(Boolean);
      let acc = "";
      for (const part of parts) {
        acc = acc ? `${acc}/${part}` : part;
        if (!seen.has(acc)) {
          seen.add(acc);
          counts.set(acc, (counts.get(acc) ?? 0) + 1);
        }
      }
    }
  }
  const paths = [...counts.keys()].sort((a, b) => a.localeCompare(b, "zh-CN"));
  return paths.map(path => {
    const parts = path.split("/");
    return {
      path,
      label: parts[parts.length - 1] ?? path,
      level: parts.length - 1,
      count: counts.get(path) ?? 0,
    };
  });
}

export function filterBooks(
  items: readonly UnifiedBookEntry[],
  filter: BookFilterState
): UnifiedBookEntry[] {
  const q = filter.query.trim().toLowerCase();
  const list = items.filter(item => {
    if (filter.status === "all") {
      if (item.readingStatus === "archived") return false;
    } else if (item.readingStatus !== filter.status) {
      return false;
    }
    if (filter.format !== "all" && item.format.toLowerCase() !== filter.format.toLowerCase()) {
      return false;
    }
    if (filter.tag) {
      const prefix = `${filter.tag}/`;
      const matched = item.tags.some(t => t === filter.tag || t.startsWith(prefix));
      if (!matched) return false;
    }
    if (q) {
      const hay = [item.title, item.author ?? "", item.publisher ?? "", item.format, ...item.tags]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const sorted = [...list];
  switch (filter.sort) {
    case "added":
      sorted.sort((a, b) => b.createTime - a.createTime);
      break;
    case "title":
      sorted.sort((a, b) => a.title.localeCompare(b.title, "zh-CN"));
      break;
    case "progress":
      sorted.sort((a, b) => b.progress - a.progress);
      break;
    case "recent":
    default:
      sorted.sort((a, b) => (b.lastOpenTime ?? b.createTime) - (a.lastOpenTime ?? a.createTime));
      break;
  }
  return sorted;
}

export function parseAnnotationNotes(raw: string): StoredNoteEntry[] {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as StoredNoteEntry[];
  } catch {
    // 兼容历史纯文本批注
    return [
      {
        id: "legacy",
        note: [{ type: "paragraph", children: [{ type: "formatted", text: raw }] } as Descendant],
        createTime: Date.now(),
        updateTime: Date.now(),
      },
    ];
  }
  return [];
}

export function annotationNotePlainText(rawNotes: string): string {
  const entries = parseAnnotationNotes(rawNotes);
  return entries
    .map(entry => {
      if (typeof entry.note === "string") return (entry.note as string).trim();
      return richTextPlainText(entry.note).trim();
    })
    .filter(Boolean)
    .join("\n\n");
}

export function updateTextNote(raw: string, id: string, text: string): string {
  const entries = parseAnnotationNotes(raw);
  const target = entries.find(entry => entry.id === id);
  if (!text.trim()) return JSON.stringify(entries.filter(entry => entry.id !== id));
  const now = Date.now();
  const note: StoredNoteEntry = {
    ...target,
    id,
    note: text
      .split("\n")
      .map(line => ({ type: "paragraph", children: [{ type: "formatted", text: line }] })),
    createTime: target?.createTime ?? now,
    updateTime: now,
  };
  return JSON.stringify(
    target ? entries.map(entry => (entry === target ? note : entry)) : [...entries, note]
  );
}

// 只有能无损映射到 textarea 的正文允许原位修改，其他笔记保留并允许追加。
export function editableNoteText(entry: StoredNoteEntry): string | null {
  if (!Array.isArray(entry.note)) return null;
  const lines: string[] = [];
  for (const node of entry.note) {
    if (
      !("children" in node) ||
      node.type !== "paragraph" ||
      node.children.length !== 1 ||
      Object.keys(node).some(key => !["type", "children", "collabId", "tauContract"].includes(key))
    )
      return null;
    const leaf = node.children[0];
    if (
      !("text" in leaf) ||
      Object.keys(leaf).some(key => !["type", "text", "collabId"].includes(key))
    )
      return null;
    lines.push(leaf.text);
  }
  return lines.join("\n");
}

export function sortBookAnnotations(list: readonly BookAnnotationRecord[]): BookAnnotationRecord[] {
  return [...list].sort((a, b) => {
    if (a.kind === "pdf" && b.kind === "pdf") {
      if (a.pageNum !== b.pageNum) return a.pageNum - b.pageNum;
      return a.createTime - b.createTime;
    }
    if (a.spineIndex !== b.spineIndex) return a.spineIndex - b.spineIndex;
    if (a.cfi && b.cfi) {
      const cmp = compareCfi(a.cfi, b.cfi);
      if (cmp !== 0) return cmp;
    }
    return a.createTime - b.createTime;
  });
}

export function filterBookAnnotations(
  list: readonly BookAnnotationRecord[],
  filter: AnnotationFilter
): BookAnnotationRecord[] {
  if (filter === "all") return [...list];
  if (filter === "notes")
    return list.filter(item => annotationNotePlainText(item.notes).length > 0);
  return list.filter(item => item.color === filter);
}

export function formatBookAnnotationsMarkdown(
  book: Pick<UnifiedBookEntry, "title" | "author" | "publisher" | "pubYear">,
  annotations: readonly BookAnnotationRecord[],
  options: { groupByChapter: boolean; includeNotes: boolean },
  translate: typeof ebooksT = ebooksT
): string {
  const lines: string[] = [translate("reading.heading", { title: book.title })];
  const meta = [book.author, book.publisher, book.pubYear ? String(book.pubYear) : null]
    .filter(Boolean)
    .join(" · ");
  if (meta) lines.push("", `_${meta}_`);

  const sorted = sortBookAnnotations(annotations);
  const renderOne = (ann: BookAnnotationRecord) => {
    const out: string[] = [];
    const quote = ann.quoteText.trim();
    if (quote) out.push(`> ${quote.replace(/\n+/g, "\n> ")}`);
    const loc =
      ann.kind === "pdf"
        ? translate("page", { page: ann.pageNum + 1 })
        : [ann.chapterTitle || null, `${Math.round(ann.progress * 100)}%`]
            .filter(Boolean)
            .join(" · ");
    if (loc) out.push(`> — _${loc}_`);
    const note = annotationNotePlainText(ann.notes);
    if (options.includeNotes && note) out.push("", note);
    return out.join("\n");
  };

  if (options.groupByChapter) {
    const groups = new Map<string, BookAnnotationRecord[]>();
    for (const ann of sorted) {
      const key =
        ann.chapterTitle.trim() ||
        (ann.kind === "pdf"
          ? translate("page", { page: ann.pageNum + 1 })
          : translate("chapter", { index: ann.spineIndex + 1 }));
      const arr = groups.get(key) ?? [];
      arr.push(ann);
      groups.set(key, arr);
    }
    for (const [ch, arr] of groups) {
      lines.push("", `## ${ch}`);
      for (const ann of arr) {
        const block = renderOne(ann);
        if (block) lines.push("", block);
      }
    }
  } else {
    for (const ann of sorted) {
      const block = renderOne(ann);
      if (block) lines.push("", block);
    }
  }

  return `${lines.join("\n").trim()}\n`;
}

export function formatPdfBibTeX(book: UnifiedBookEntry): string {
  const authorPart =
    (book.author || "unknown")
      .split(/[,;&\s]+/)[0]
      ?.replace(/[^a-zA-Z0-9]/g, "")
      .toLowerCase() || "ref";
  const year = book.pubYear ?? new Date(book.createTime).getFullYear();
  const key = `${authorPart}${year}`;
  const fields: string[] = [`  title = {${book.title}}`];
  if (book.author) fields.push(`  author = {${book.author}}`);
  if (book.publisher) fields.push(`  booktitle = {${book.publisher}}`);
  if (book.pubYear) fields.push(`  year = {${book.pubYear}}`);
  if (book.doi) fields.push(`  doi = {${book.doi}}`);
  return `@article{${key},\n${fields.join(",\n")}\n}`;
}

export function buildAnnotationsAiContext(
  annotations: readonly BookAnnotationRecord[],
  maxChars = 6000
): string {
  const sorted = sortBookAnnotations(annotations);
  const lines: string[] = [];
  let used = 0;
  for (const ann of sorted) {
    const loc =
      ann.chapterTitle || (ann.kind === "pdf" ? ebooksT("page", { page: ann.pageNum + 1 }) : "");
    const quote = ann.quoteText.trim().replace(/\s+/g, " ");
    const note = annotationNotePlainText(ann.notes).replace(/\s+/g, " ");
    const line = note
      ? ebooksT("reading.contextNote", { location: loc, quote: quote, note: note })
      : `- [${loc}] 「${quote}」`;
    if (used + line.length > maxChars && lines.length > 0) break;
    lines.push(line);
    used += line.length;
  }
  return lines.join("\n");
}

export function textNotePatch(
  row: Pick<BookAnnotationRecord, "notes" | "createTime">,
  id: string,
  text: string
) {
  const expected = parseAnnotationNotes(row.notes).find(entry => entry.id === id);
  if (expected && editableNoteText(expected) === null) throw new Error("EBOOK_NOTE_CONFLICT");
  const replacement = parseAnnotationNotes(
    updateTextNote(JSON.stringify(expected ? [expected] : []), id, text)
  )[0];
  return { id, expected, replacement, annotationCreatedAt: row.createTime };
}

export type MetaFields = Pick<
  UnifiedBookEntry,
  "createTime" | "title" | "author" | "publisher" | "pubYear" | "isbn" | "doi" | "summary" | "tags"
>;

export function bookMetaPatch(base: MetaFields, draft: Omit<MetaFields, "createTime">) {
  const { createTime, title, author, publisher, pubYear, isbn, doi, summary, tags } = base;
  const fields: Partial<import("../../services/ebooks").BookUpdateMetaPayload> = {
    expectedMeta: { createTime, title, author, publisher, pubYear, isbn, doi, summary, tags },
  };
  for (const key of ["title", "author", "publisher", "isbn", "doi", "summary"] as const) {
    const value = draft[key]?.trim() ?? "";
    if (value !== (base[key]?.trim() ?? "")) fields[key] = value;
  }
  if (draft.pubYear !== base.pubYear) {
    if (draft.pubYear === null) fields.clearPubYear = true;
    else fields.pubYear = draft.pubYear;
  }
  if (JSON.stringify(draft.tags) !== JSON.stringify(base.tags)) fields.tags = draft.tags;
  return fields;
}

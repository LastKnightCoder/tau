import { checkPdfInkDrafts, withPdfInkDeletion } from "@tau/pdf-ink/drafts";
import { mobileContentMetrics } from "../app/plugins/content";
import { invoke } from "@tauri-apps/api/core";
import type { Descendant } from "slate";
import {
  assertContentWriteContext,
  captureContentWriteContext,
  type ContentWriteContext,
} from "./content-write-context";
import { runLibraryRequest } from "./database-runtime";
import { resolveLibraryResource, importMediaOriginal, prepareCreatedContent } from "./tauri";

export type BookKind = "ebook" | "pdf";
export type BookReadingStatus = "unread" | "reading" | "done" | "archived";
export type BookHighlightColor = "yellow" | "red" | "green" | "blue" | "purple";
export type BookMarkupStyle = "highlight" | "underline" | "squiggly" | "strikeout";

export interface BookRef {
  kind: BookKind;
  id: number;
}

export interface UnifiedBookEntry {
  key: string;
  kind: BookKind;
  id: number;
  format: string;
  createTime: number;
  updateTime: number;
  isLocal: boolean;
  fileName: string;
  filePath: string;
  remoteUrl: string;
  title: string;
  author: string | null;
  publisher: string | null;
  pubYear: number | null;
  isbn: string | null;
  doi: string | null;
  language: string | null;
  summary: string | null;
  tags: string[];
  readingStatus: BookReadingStatus;
  lastOpenTime: number | null;
  lastCfi: string | null;
  lastChapterTitle: string | null;
  lastPage: number | null;
  pageCount: number | null;
  progress: number;
  chapterCount: number | null;
  coverPath: string | null;
  contentHash: string | null;
  parseOptions: string | null;
  annotationCount: number;
  bookmarkCount: number;
  sourceId: string | null;
  fileUnavailable: boolean;
  filePending: boolean;
  fileSize: number | null;
}

export interface BookStatusCounts {
  all: number;
  reading: number;
  unread: number;
  done: number;
  archived: number;
}

export interface BookListResponse {
  items: UnifiedBookEntry[];
  total: number;
  counts: BookStatusCounts;
  continueItems: UnifiedBookEntry[];
}

export interface BookAnnotationRecord {
  rowType: string | null;
  id: number;
  kind: BookKind;
  bookId: number;
  createTime: number;
  updateTime: number;
  cfi: string;
  spineIndex: number;
  chapterTitle: string;
  pageNum: number;
  progress: number;
  quoteText: string;
  quoteContext: string;
  color: BookHighlightColor | string;
  style: BookMarkupStyle | string;
  notes: string;
  annotationPayload: string | null;
  areaData: string | null;
  annotationKey: string | null;
}

export interface BookBookmarkRecord {
  id: number;
  kind: BookKind;
  bookId: number;
  createTime: number;
  updateTime: number;
  cfi: string;
  spineIndex: number;
  pageNum: number;
  chapterTitle: string;
  excerpt: string;
  progress: number;
  bookmarkPayload: string | null;
}

export interface BookRelatedDoc {
  kind: "article" | "card" | string;
  id: number;
  contentId: number | null;
  title: string;
  updateTime: number;
}

export interface BookRelatedResponse {
  documents: BookRelatedDoc[];
  chats: { id: string; title: string; updateTime: number }[];
}

export interface BookImportPayload {
  kind: BookKind;
  format: string;
  fileName: string;
  filePath: string;
  remoteUrl?: string;
  isLocal?: boolean;
  title?: string | null;
  author?: string | null;
  publisher?: string | null;
  pubYear?: number | null;
  isbn?: string | null;
  doi?: string | null;
  language?: string | null;
  summary?: string | null;
  tags?: string[];
  chapterCount?: number | null;
  pageCount?: number | null;
  coverPath?: string | null;
  parseOptions?: string | null;
}

export interface BookImportResult {
  book: UnifiedBookEntry;
  created: boolean;
}

export interface BookUpdateMetaPayload {
  expectedMeta?: Pick<
    UnifiedBookEntry,
    | "createTime"
    | "title"
    | "author"
    | "publisher"
    | "pubYear"
    | "isbn"
    | "doi"
    | "summary"
    | "tags"
  >;
  kind: BookKind;
  id: number;
  title?: string;
  author?: string;
  publisher?: string;
  pubYear?: number;
  clearPubYear?: boolean;
  resplit?: Awaited<ReturnType<typeof import("@tau/epub-engine/resplit").prepareTxtResplit>> & {
    expectedUpdateTime: number;
    expectedParseOptions: string | null;
  };
  isbn?: string;
  doi?: string;
  language?: string;
  summary?: string;
  tags?: string[];
  readingStatus?: BookReadingStatus;
  parseOptions?: string;
  coverPath?: string;
}

export interface BookBatchUpdatePayload {
  refs: BookRef[];
  readingStatus?: BookReadingStatus;
  addTags?: string[];
}

export type BookOrigin = { createdAt: number; updatedAt: number; parseOptions: string | null };
export interface BookProgressPayload {
  linearChapterCount?: number;
  origin: BookOrigin;
  kind: BookKind;
  id: number;
  progress: number;
  lastCfi?: string | null;
  lastChapterTitle?: string | null;
  lastPage?: number | null;
  pageCount?: number | null;
  chapterCount?: number | null;
}

export interface BookProgressResult {
  readingStatus: BookReadingStatus;
  autoCompleted: boolean;
}

export interface BookNotePatch {
  id: string;
  annotationCreatedAt: number;
  expected?: unknown;
  replacement?: unknown;
}
export interface BookAnnotationUpsertPayload {
  origin: BookOrigin;
  notePatch?: BookNotePatch;
  expectedUpdateTime?: number;
  restoreCreatedAt?: number;
  rowType?: string | null;
  id?: number;
  kind: BookKind;
  bookId: number;
  cfi?: string;
  spineIndex?: number;
  chapterTitle?: string;
  pageNum?: number;
  progress?: number;
  quoteText?: string;
  quoteContext?: string;
  color?: string;
  style?: string;
  notes?: string;
  annotationPayload?: string;
  areaData?: string;
  annotationKey?: string;
}

export interface BookBookmarkUpsertPayload {
  origin: BookOrigin;
  id?: number;
  kind: BookKind;
  bookId: number;
  cfi?: string;
  spineIndex?: number;
  pageNum?: number;
  chapterTitle?: string;
  excerpt?: string;
  progress?: number;
  bookmarkPayload?: string;
}

export interface BookDeleteImpact {
  context: ContentWriteContext;
  inkRevision: string;
  bookCount: number;
  ebookCount: number;
  pdfCount: number;
  annotationCount: number;
  bookmarkCount: number;
  relatedCount: number;
}

export interface BookCreateRelatedDocPayload {
  requireEmpty?: boolean;
  kind: BookKind;
  bookId: number;
  docKind: "article" | "card";
  title: string;
  initialContent?: Descendant[];
}

async function scopedContext(existing?: ContentWriteContext): Promise<ContentWriteContext> {
  const ctx = existing ?? (await captureContentWriteContext());
  assertContentWriteContext(ctx);
  return ctx;
}

export async function listBooks(): Promise<BookListResponse> {
  const context = await scopedContext();
  return runLibraryRequest("ebook_list", () => invoke<BookListResponse>("ebook_list", { context }));
}

export async function getBook(
  kind: BookKind,
  id: number,
  original?: ContentWriteContext
): Promise<UnifiedBookEntry> {
  const context = await scopedContext(original);
  return runLibraryRequest("ebook_get", () =>
    invoke<UnifiedBookEntry>("ebook_get", { payload: { kind, id }, context })
  );
}

export async function uploadBookBinary(
  fileName: string,
  bytes: Uint8Array,
  mimeType: string,
  original?: ContentWriteContext
): Promise<string> {
  const context = await scopedContext(original);
  const data =
    bytes.buffer instanceof ArrayBuffer
      ? (bytes as Uint8Array<ArrayBuffer>)
      : Uint8Array.from(bytes);
  return importMediaOriginal(new File([data], fileName, { type: mimeType }), context);
}

export async function readSharedBook(
  batchId: string,
  attachmentId: string,
  context: ContentWriteContext
) {
  assertContentWriteContext(context);
  const buffer = await runLibraryRequest("incoming_share_read_book", () =>
    invoke<ArrayBuffer>("incoming_share_read_book", { batchId, attachmentId })
  );
  assertContentWriteContext(context);
  return new Uint8Array(buffer);
}

export async function importBook(
  payload: BookImportPayload,
  original: ContentWriteContext
): Promise<BookImportResult> {
  const context = await scopedContext(original);
  const result = await runLibraryRequest("ebook_import", () =>
    invoke<BookImportResult>("ebook_import", { payload, context })
  );
  assertContentWriteContext(context);
  return result;
}

export async function updateBookMeta(payload: BookUpdateMetaPayload): Promise<UnifiedBookEntry> {
  const context = await scopedContext();
  return runLibraryRequest("ebook_update_meta", () =>
    invoke<UnifiedBookEntry>("ebook_update_meta", { payload, context })
  );
}

export async function batchUpdateBooks(payload: BookBatchUpdatePayload): Promise<number> {
  const context = await scopedContext();
  return runLibraryRequest("ebook_batch_update", () =>
    invoke<number>("ebook_batch_update", { payload, context })
  );
}

export async function renameBookTag(
  from: string,
  to: string
): Promise<{ affectedPdfs: number; affectedEbooks: number }> {
  const context = await scopedContext();
  return runLibraryRequest("ebook_rename_tag", () =>
    invoke("ebook_rename_tag", { payload: { from, to }, context })
  );
}

export async function deleteBookTag(
  tag: string
): Promise<{ affectedPdfs: number; affectedEbooks: number }> {
  const context = await scopedContext();
  return runLibraryRequest("ebook_delete_tag", () =>
    invoke("ebook_delete_tag", { payload: { tag }, context })
  );
}

export async function recordBookProgress(
  payload: BookProgressPayload,
  original: ContentWriteContext
): Promise<BookProgressResult> {
  const context = await scopedContext(original);
  return runLibraryRequest("ebook_record_progress", () =>
    invoke<BookProgressResult>("ebook_record_progress", { payload, context })
  );
}

export async function listBookAnnotations(
  kind: BookKind,
  id: number,
  original?: ContentWriteContext
): Promise<BookAnnotationRecord[]> {
  const context = await scopedContext(original);
  return runLibraryRequest("ebook_annotations_list", () =>
    invoke<BookAnnotationRecord[]>("ebook_annotations_list", { payload: { kind, id }, context })
  );
}

export type BookRecordVersion = {
  origin: BookOrigin;
  kind: BookKind;
  bookId: number;
  id: number;
  expectedUpdateTime: number;
};

async function prepareAnnotation(item: BookAnnotationUpsertPayload, context: ContentWriteContext) {
  const replacement = item.notePatch?.replacement;
  if (!replacement && (!item.notes || item.notes === "[]")) return item;
  const { preparePdfAnnotationMaterial } =
    await import("@tau/database-replication/main/pdf-annotations");
  const prepared = await preparePdfAnnotationMaterial(
    { notes: replacement ? [replacement] : JSON.parse(item.notes ?? "[]") },
    {
      content: (nodes, contracts) => prepareCreatedContent(nodes, contracts, context),
      check: () => assertContentWriteContext(context),
      resource: async reference => {
        if (!reference.startsWith("tau-resource:")) throw new Error("RESOURCE_INVALID");
        return reference;
      },
    }
  );
  if (item.notePatch)
    return { ...item, notePatch: { ...item.notePatch, replacement: prepared.notes[0] } };
  return { ...item, notes: JSON.stringify(prepared.notes) };
}

export async function saveBookAnnotations(
  items: BookAnnotationUpsertPayload[],
  original?: ContentWriteContext
) {
  const context = await scopedContext(original);
  const payload = await Promise.all(items.map(item => prepareAnnotation(item, context)));
  assertContentWriteContext(context);
  return runLibraryRequest("ebook_annotation_upsert", () =>
    invoke<BookAnnotationRecord[]>("ebook_annotation_upsert", { payload, context })
  );
}

export async function upsertBookAnnotation(
  payload: BookAnnotationUpsertPayload,
  original?: ContentWriteContext
) {
  const [row] = await saveBookAnnotations([payload], original);
  if (!row) throw new Error("EBOOK_ANNOTATION_CONFLICT");
  return row;
}

export async function deleteBookAnnotation(payload: BookRecordVersion): Promise<boolean> {
  const context = await scopedContext();
  return runLibraryRequest("ebook_annotation_delete", () =>
    invoke<boolean>("ebook_annotation_delete", { payload, context })
  );
}

export async function listBookBookmarks(
  kind: BookKind,
  id: number,
  original?: ContentWriteContext
): Promise<BookBookmarkRecord[]> {
  const context = await scopedContext(original);
  return runLibraryRequest("ebook_bookmarks_list", () =>
    invoke<BookBookmarkRecord[]>("ebook_bookmarks_list", { payload: { kind, id }, context })
  );
}

export async function upsertBookBookmark(
  payload: BookBookmarkUpsertPayload
): Promise<BookBookmarkRecord> {
  const context = await scopedContext();
  return runLibraryRequest("ebook_bookmark_upsert", () =>
    invoke<BookBookmarkRecord>("ebook_bookmark_upsert", { payload, context })
  );
}

export async function deleteBookBookmark(payload: BookRecordVersion): Promise<boolean> {
  const context = await scopedContext();
  return runLibraryRequest("ebook_bookmark_delete", () =>
    invoke<boolean>("ebook_bookmark_delete", { payload, context })
  );
}

function selectedPdfIds(refs: BookRef[]) {
  return refs.filter(ref => ref.kind === "pdf").map(ref => ref.id);
}

export async function getBookDeleteImpact(refs: BookRef[]): Promise<BookDeleteImpact> {
  const context = await scopedContext();
  await checkPdfInkDrafts(context.database, context.generation, selectedPdfIds(refs));
  assertContentWriteContext(context);
  const impact = await runLibraryRequest("ebook_delete_impact", () =>
    invoke<Omit<BookDeleteImpact, "context">>("ebook_delete_impact", { refs, context })
  );
  assertContentWriteContext(context);
  return { ...impact, context };
}

export async function deleteBooksBatch({
  refs,
  impact,
}: {
  refs: BookRef[];
  impact: BookDeleteImpact;
}): Promise<number> {
  const { context, inkRevision } = impact;
  assertContentWriteContext(context);
  return withPdfInkDeletion(context.database, context.generation, selectedPdfIds(refs), () => {
    assertContentWriteContext(context);
    return runLibraryRequest("ebook_delete_batch", () =>
      invoke<number>("ebook_delete_batch", { refs, context, inkRevision })
    );
  });
}

export async function listBookRelated(kind: BookKind, id: number): Promise<BookRelatedResponse> {
  const context = await scopedContext();
  return runLibraryRequest("ebook_related_list", () =>
    invoke<BookRelatedResponse>("ebook_related_list", { payload: { kind, id }, context })
  );
}

export async function createBookRelatedDoc(
  payload: BookCreateRelatedDocPayload
): Promise<BookRelatedDoc> {
  const context = await scopedContext();
  const document = await prepareCreatedContent(
    payload.initialContent ?? [{ type: "paragraph", children: [{ type: "formatted", text: "" }] }],
    undefined,
    context
  );
  assertContentWriteContext(context);
  return runLibraryRequest("ebook_create_related_doc", () =>
    invoke<BookRelatedDoc>("ebook_create_related_doc", {
      payload: {
        ...payload,
        initialContent: document.content,
        contracts: document.contracts,
        wordCount: mobileContentMetrics.count(document.content),
      },
      context,
    })
  );
}

export async function linkBookRelated(
  kind: BookKind,
  bookId: number,
  dstKind: string,
  dstId: string,
  relation = "linked",
  source?: { origin: BookOrigin; context: ContentWriteContext }
): Promise<void> {
  const context = await scopedContext(source?.context);
  await runLibraryRequest("ebook_link_related", () =>
    invoke<void>("ebook_link_related", {
      payload: { kind, bookId, dstKind, dstId, relation, origin: source?.origin },
      context,
    })
  );
}

export async function nativePdfEnabled() {
  const platform = import.meta.env.TAURI_ENV_PLATFORM;
  return platform === "android" || (platform === "ios" && (await invoke<boolean>("pdf_available")));
}
export type NativePdfSource = { context: ContentWriteContext; payload: BookFileIdentity };
export type BookSource = Uint8Array | NativePdfSource;
type BookFileIdentity = Pick<
  UnifiedBookEntry,
  | "kind"
  | "id"
  | "filePath"
  | "updateTime"
  | "createTime"
  | "sourceId"
  | "contentHash"
  | "remoteUrl"
>;
export async function loadBookSource(
  book: BookFileIdentity,
  options: { allowDownload?: boolean; context?: ContentWriteContext } = {}
): Promise<BookSource> {
  const context = await scopedContext(options.context);
  if (options.allowDownload && book.filePath.startsWith("tau-resource:")) {
    await resolveLibraryResource(
      book.filePath,
      book.sourceId ? { context, sourceId: book.sourceId } : undefined
    );
    assertContentWriteContext(context);
  }
  const payload = {
    kind: book.kind,
    id: book.id,
    filePath: book.filePath,
    remoteUrl: book.remoteUrl,
    contentHash: book.contentHash,
    sourceId: book.sourceId,
    createTime: book.createTime,
    updateTime: book.updateTime,
  };
  if (book.kind === "pdf" && (await nativePdfEnabled())) return { context, payload };
  const buffer = await runLibraryRequest("ebook_read_file_bytes", () =>
    invoke<ArrayBuffer>("ebook_read_file_bytes", {
      payload,
      context,
    })
  );
  assertContentWriteContext(context);
  return new Uint8Array(buffer);
}

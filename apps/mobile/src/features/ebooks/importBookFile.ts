import { validateEpubArchiveEntries } from "@tau/epub-engine/archive-limits";
import { ebooksT } from "./i18n";
import { bookCacheKey, PDF_THUMB_STORAGE_PREFIX } from "./bookCache";
import {
  assertContentWriteContext,
  type ContentWriteContext,
} from "../../services/content-write-context";
import { importMediaOriginal } from "../../services/tauri";
import { BlobWriter, TextWriter, Uint8ArrayReader, ZipReader } from "@zip.js/zip.js";
import { isMobiBytes, isMobiDrmProtected } from "@tau/epub-engine";
import { parseMobiBuffer } from "@tau/epub-engine/mobi";
import {
  DEFAULT_TXT_PARSE_OPTIONS,
  serializeEbookParseOptions,
  decodeTxtBytes,
  type TxtParseOptions,
} from "@tau/epub-engine/txt";
import {
  importBook,
  type UnifiedBookEntry,
  uploadBookBinary,
  type BookImportResult,
} from "../../services/ebooks";
import { bookMimeType, detectBookKindAndFormat, isSupportedBookFileName } from "./model";

export interface ExtractedBookMeta {
  title?: string | null;
  author?: string | null;
  publisher?: string | null;
  pubYear?: number | null;
  isbn?: string | null;
  language?: string | null;
  summary?: string | null;
  chapterCount?: number | null;
  pageCount?: number | null;
  coverBytes?: Uint8Array | null;
  coverMime?: string | null;
}

function resolveZipRelativePath(baseFile: string, href: string): string {
  const dir = baseFile.includes("/") ? baseFile.slice(0, baseFile.lastIndexOf("/") + 1) : "";
  const cleanHref = decodeURIComponent(href.split("#")[0] ?? href);
  const stack = `${dir}${cleanHref}`.split("/");
  const out: string[] = [];
  for (const seg of stack) {
    if (!seg || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return out.join("/");
}

/** 从 EPUB ZIP 提取 OPF 元数据、章节数与封面二进制（纯前端，零原生依赖） */
export async function extractEpubMetadata(bytes: Uint8Array): Promise<ExtractedBookMeta> {
  const reader = new ZipReader(new Uint8ArrayReader(bytes));
  try {
    const entries = await reader.getEntries();
    validateEpubArchiveEntries(entries);
    const byName = new Map(entries.map(e => [e.filename, e]));
    const containerEntry = byName.get("META-INF/container.xml");
    if (!containerEntry || containerEntry.directory) throw new Error(ebooksT("import.invalid"));

    const containerXml = await containerEntry.getData(new TextWriter());
    const parser = new DOMParser();
    const containerDoc = parser.parseFromString(containerXml, "application/xml");
    const rootfilePath = containerDoc.querySelector("rootfile")?.getAttribute("full-path")?.trim();
    if (!rootfilePath) throw new Error(ebooksT("import.invalid"));

    const opfEntry = byName.get(rootfilePath);
    if (!opfEntry || opfEntry.directory) throw new Error(ebooksT("import.invalid"));
    const opfXml = await opfEntry.getData(new TextWriter());
    const opfDoc = parser.parseFromString(opfXml, "application/xml");

    if (opfDoc.querySelector("parsererror") || !opfDoc.querySelector("spine"))
      throw new Error(ebooksT("import.invalid"));
    const textOf = (selectors: string[]): string | null => {
      for (const sel of selectors) {
        const node = opfDoc.querySelector(sel);
        const val = node?.textContent?.trim();
        if (val) return val;
      }
      return null;
    };

    const title = textOf(["metadata title", "title", "dc\\:title"]);
    const author = textOf(["metadata creator", "creator", "dc\\:creator"]);
    const publisher = textOf(["metadata publisher", "publisher", "dc\\:publisher"]);
    const language = textOf(["metadata language", "language", "dc\\:language"]);
    const summary = textOf(["metadata description", "description", "dc\\:description"]);
    const dateRaw = textOf(["metadata date", "date", "dc\\:date"]);
    const yearMatch = dateRaw?.match(/\b(1[5-9]\d{2}|20\d{2})\b/);
    const pubYear = yearMatch ? Number(yearMatch[1]) : null;

    let isbn: string | null = null;
    opfDoc.querySelectorAll("identifier, dc\\:identifier").forEach(node => {
      if (isbn) return;
      const val = node.textContent?.trim() ?? "";
      if (/isbn/i.test(val) || /^(97[89][-\s]?)?\d[-\d\s]{8,14}[\dXx]$/.test(val)) {
        isbn = val.replace(/^urn:isbn:/i, "").trim();
      }
    });

    const chapterCount = opfDoc.querySelectorAll("spine itemref").length || null;

    // 尝试提取封面图片
    let coverHref: string | null = null;
    let coverMime: string | null = null;
    const coverPropItem = opfDoc.querySelector('manifest item[properties~="cover-image"]');
    if (coverPropItem) {
      coverHref = coverPropItem.getAttribute("href");
      coverMime = coverPropItem.getAttribute("media-type");
    } else {
      const coverMetaId = opfDoc
        .querySelector('metadata meta[name="cover"]')
        ?.getAttribute("content")
        ?.trim();
      if (coverMetaId) {
        const coverItem = opfDoc.querySelector(`manifest item[id="${CSS.escape(coverMetaId)}"]`);
        if (coverItem) {
          coverHref = coverItem.getAttribute("href");
          coverMime = coverItem.getAttribute("media-type");
        }
      }
    }

    let coverBytes: Uint8Array | null = null;
    if (coverHref) {
      const coverPath = resolveZipRelativePath(rootfilePath, coverHref);
      const coverEntry = byName.get(coverPath);
      if (coverEntry && !coverEntry.directory && coverEntry.uncompressedSize <= 8 * 1024 * 1024) {
        const blob = await coverEntry.getData(new BlobWriter(coverMime || "image/jpeg"));
        const buf = await blob.arrayBuffer();
        if (buf.byteLength > 0 && buf.byteLength <= 8 * 1024 * 1024) {
          coverBytes = new Uint8Array(buf);
        }
      }
    }

    return {
      title,
      author,
      publisher,
      pubYear,
      isbn,
      language,
      summary,
      chapterCount,
      coverBytes,
      coverMime,
    };
  } catch {
    throw new Error(ebooksT("import.invalid"));
  } finally {
    await reader.close();
  }
}

async function extractMobiMetadata(bytes: Uint8Array): Promise<ExtractedBookMeta> {
  try {
    const parsed = await parseMobiBuffer(bytes);
    const meta = parsed.metadata as Record<string, unknown>;
    const pickStr = (v: unknown): string | null => {
      if (typeof v === "string") return v.trim() || null;
      if (Array.isArray(v)) {
        const parts = v
          .map(item =>
            typeof item === "string"
              ? item.trim()
              : item && typeof item === "object" && "name" in item
                ? String((item as { name?: unknown }).name ?? "").trim()
                : ""
          )
          .filter(Boolean);
        return parts.length ? parts.join(", ") : null;
      }
      if (v && typeof v === "object" && "name" in v) {
        return String((v as { name?: unknown }).name ?? "").trim() || null;
      }
      return null;
    };
    const ext = parsed.coverExt ?? ".jpg";
    const coverMime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
    return {
      title: pickStr(meta.title),
      author: pickStr(meta.author),
      publisher: pickStr(meta.publisher),
      language: pickStr(meta.language),
      summary: pickStr(meta.description),
      isbn: pickStr(meta.identifier),
      chapterCount: parsed.chapterCount || null,
      coverBytes: parsed.coverBytes,
      coverMime,
    };
  } catch {
    throw new Error(ebooksT("import.invalid"));
  }
}

async function extractPdfMetadata(bytes: Uint8Array): Promise<{
  meta: ExtractedBookMeta;
  thumbDataUrl: string | null;
}> {
  try {
    const { getMobilePdfEngine } = await import("./reader/pdfEngine");
    const engine = getMobilePdfEngine();
    const doc = await engine.open({ kind: "bytes", bytes });
    try {
      const [info, pageList] = await Promise.all([
        doc.metadata.get().catch(() => null),
        doc.pages.list().catch(() => null),
      ]);
      let thumbDataUrl: string | null = null;
      const firstPage = pageList?.pages?.[0];
      if (firstPage) {
        try {
          const rendered = await doc.page(firstPage.ref).render.image({
            viewport: { kind: "width", width: 320 },
            rotation: firstPage.rotation,
            format: "webp",
            quality: 0.78,
          });
          const blob = await rendered.blob();
          thumbDataUrl = await new Promise<string | null>(resolve => {
            const reader = new FileReader();
            reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
            reader.onerror = () => resolve(null);
            reader.readAsDataURL(blob);
          });
        } catch {
          thumbDataUrl = null;
        }
      }
      return {
        meta: {
          title: info?.title?.trim() || null,
          author: info?.author?.trim() || null,
          pageCount: pageList?.pageCount ?? null,
        },
        thumbDataUrl,
      };
    } finally {
      await doc.close().catch(() => undefined);
    }
  } catch (error) {
    if ((error as { code?: string })?.code !== "DocPasswordRequired")
      throw new Error(ebooksT("import.invalid"));
    return { meta: {}, thumbDataUrl: null };
  }
}

export function readCachedPdfThumbnail(book: UnifiedBookEntry): string | null {
  try {
    return localStorage.getItem(`${PDF_THUMB_STORAGE_PREFIX}${bookCacheKey(book)}`);
  } catch {
    return null;
  }
}

export function cachePdfThumbnail(book: UnifiedBookEntry, dataUrl: string): void {
  try {
    if (dataUrl.length < 180_000) {
      localStorage.setItem(`${PDF_THUMB_STORAGE_PREFIX}${bookCacheKey(book)}`, dataUrl);
    }
  } catch {
    // localStorage 满时静默降级为文字纸页封面
  }
}

export async function importBookFromBytes(params: {
  fileName: string;
  bytes: Uint8Array;
  tags?: string[];
  context: ContentWriteContext;
  original?: File;
  txtOptions?: TxtParseOptions;
}): Promise<BookImportResult> {
  assertContentWriteContext(params.context);
  if (!isSupportedBookFileName(params.fileName) || !params.bytes.length)
    throw new Error(ebooksT("import.invalid"));
  const { kind, format } = detectBookKindAndFormat(params.fileName);
  const header = new TextDecoder("latin1").decode(params.bytes.subarray(0, 1024));
  if (
    (format === "pdf" && !header.includes("%PDF-")) ||
    (format === "epub" && !header.startsWith("PK")) ||
    ((format === "mobi" || format === "azw3") && !isMobiBytes(params.bytes))
  )
    throw new Error(ebooksT("import.invalid"));

  if ((format === "mobi" || format === "azw3") && isMobiDrmProtected(params.bytes)) {
    throw new Error(ebooksT("import.drmBlocked"));
  }

  let extracted: ExtractedBookMeta = {};
  let parseOptionsJson: string | null = null;
  let pdfThumbDataUrl: string | null = null;

  if (format === "epub") {
    extracted = await extractEpubMetadata(params.bytes);
  } else if (format === "mobi" || format === "azw3") {
    extracted = await extractMobiMetadata(params.bytes);
  } else if (format === "pdf") {
    const inspected = await extractPdfMetadata(
      params.original ? params.bytes : params.bytes.slice()
    );
    extracted = inspected.meta;
    pdfThumbDataUrl = inspected.thumbDataUrl;
  } else if (format === "txt") {
    const opts = params.txtOptions ?? DEFAULT_TXT_PARSE_OPTIONS;
    const { splitTxtInWorker } = await import("@tau/epub-engine/txt-worker");
    const decoded = decodeTxtBytes(params.bytes, opts.encoding);
    const split = await splitTxtInWorker(
      decoded.text,
      opts,
      decoded.detectedEncoding,
      new AbortController().signal
    );
    extracted = {
      chapterCount: split.chapters.length,
    };
    parseOptionsJson = serializeEbookParseOptions({ txt: opts });
  }

  assertContentWriteContext(params.context);
  const filePath = params.original
    ? await importMediaOriginal(params.original, params.context)
    : await uploadBookBinary(params.fileName, params.bytes, bookMimeType(format), params.context);

  let coverPath: string | null = null;
  if (kind === "ebook" && extracted.coverBytes && extracted.coverBytes.length > 0) {
    const mime = extracted.coverMime || "image/jpeg";
    const ext = mime.includes("png") ? "png" : mime.includes("webp") ? "webp" : "jpg";
    coverPath = await uploadBookBinary(
      `cover_${Date.now()}.${ext}`,
      extracted.coverBytes,
      mime,
      params.context
    );
  }

  const result = await importBook(
    {
      kind,
      format,
      fileName: params.fileName,
      filePath,
      isLocal: true,
      title: extracted.title ?? null,
      author: extracted.author ?? null,
      publisher: extracted.publisher ?? null,
      pubYear: extracted.pubYear ?? null,
      isbn: extracted.isbn ?? null,
      language: extracted.language ?? null,
      summary: extracted.summary ?? null,
      tags: params.tags ?? [],
      chapterCount: extracted.chapterCount ?? null,
      pageCount: extracted.pageCount ?? null,
      coverPath,
      parseOptions: parseOptionsJson,
    },
    params.context
  );

  if (kind === "pdf" && pdfThumbDataUrl) {
    cachePdfThumbnail(result.book, pdfThumbDataUrl);
  }

  return result;
}

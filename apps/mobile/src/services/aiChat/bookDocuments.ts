import type {
  PdfOutlineNode,
  PdfReadSource,
  EbookReadSource,
} from "@tau/shared/src/book-tools/contracts";
import type { UnifiedBookEntry, BookSource } from "../ebooks";
import { flattenEbookToc } from "../../features/ebooks/reader/toc";

type ContentReader<Source> = Omit<Source, "annotations" | "bookmarks"> & { close(): Promise<void> };

export async function openPdf(
  book: UnifiedBookEntry,
  source: BookSource,
  check: () => void
): Promise<ContentReader<PdfReadSource>> {
  const { getMobilePdfEngine, pdfInput } = await import("../../features/ebooks/reader/pdfEngine");
  check();
  const doc = await getMobilePdfEngine(source).open(pdfInput(source));
  try {
    const { pages, pageCount } = await doc.pages.list();
    const numbers = new Map(pages.map((page, index) => [page.ref.objectNumber, index + 1]));
    const pdfId = book.id;
    return {
      close: async () => {
        await doc.close();
      },
      async info() {
        return {
          pdfId,
          fileName: book.fileName,
          pageCount,
          indexStatus: { pdfId, state: "ready", pageCount, updatedAt: book.updateTime },
        };
      },
      async pages(start, end) {
        const result = [];
        for (let pageNumber = start; pageNumber <= Math.min(pageCount, end); pageNumber++) {
          check();
          const { text, charCount } = await doc.page(pages[pageNumber - 1].ref).text.get();
          result.push({ pdfId, pageNumber, content: text, charCount });
        }
        return result;
      },
      async search(query, limit) {
        const results = [];
        let cursor: string | undefined;
        do {
          check();
          const slice = await doc.search.query({
            text: query,
            snippets: true,
            limit: { matches: limit - results.length, pages: 16 },
            cursor,
          });
          for (const match of slice.matches) {
            const pageNumber = numbers.get(match.page.objectNumber);
            if (!pageNumber || !match.snippet) continue;
            const { before, match: hit, after } = match.snippet;
            results.push({
              pageNumber,
              chunkIndex: results.length,
              snippet: before + hit + after,
              charStart: match.start,
              charEnd: match.start + match.count,
              source: "keyword",
              score: 1,
            });
          }
          cursor = slice.nextCursor ?? undefined;
        } while (cursor && results.length < limit);
        return results;
      },
      async outline() {
        const { items } = await doc.outline.get();
        const roots: PdfOutlineNode[] = [];
        const byObject = new Map<number, PdfOutlineNode>();
        for (const item of items) {
          const parent = item.parent && byObject.get(item.parent.objectNumber);
          const siblings = parent ? parent.children : roots;
          const pageNumber =
            item.target?.kind === "goto"
              ? numbers.get(item.target.destination.page.objectNumber)
              : null;
          const node: PdfOutlineNode = {
            id: String(item.ref.objectNumber),
            title: item.title,
            pageNumber: pageNumber ?? null,
            orderIndex: siblings.length,
            children: [],
          };
          siblings.push(node);
          byObject.set(item.ref.objectNumber, node);
        }
        return roots;
      },
    };
  } catch (error) {
    await doc.close();
    throw error;
  }
}

function chapterText(doc: Document) {
  const root = doc.body ?? doc.documentElement;
  root.querySelectorAll("script,style,noscript,template,[hidden]").forEach(el => el.remove());
  for (const block of root.querySelectorAll(
    "p,br,li,div,h1,h2,h3,h4,h5,h6,td,tr,section,blockquote"
  ))
    block.after("\n");
  return (root.textContent ?? "")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ *\n[ \n]*/g, "\n")
    .trim();
}

export async function openEbook(
  book: UnifiedBookEntry,
  bytes: BookSource,
  check: () => void
): Promise<ContentReader<EbookReadSource>> {
  if (!(bytes instanceof Uint8Array)) throw Error("EBOOK_INVALID");
  const { openEpubBook } = await import("@tau/epub-engine");
  check();
  const file = new File(
    [
      bytes.buffer instanceof ArrayBuffer
        ? (bytes as Uint8Array<ArrayBuffer>)
        : Uint8Array.from(bytes),
    ],
    book.fileName || "book.epub"
  );
  const model = await openEpubBook(file);
  const sections = model.sections ?? [];
  const chapterCount = sections.length;
  const bookId = book.id;
  const titles = new Map<number, { title: string; depth: number }>();
  try {
    for (const item of flattenEbookToc(model.toc)) {
      check();
      if (!item.href) continue;
      const location = await model.resolveHref?.(item.href);
      if (location && !titles.has(location.index))
        titles.set(location.index, { title: item.label, depth: item.level });
    }
  } catch (error) {
    model.destroy?.();
    throw error;
  }
  async function chapter(index: number) {
    check();
    const section = sections[index];
    const doc = await section.createDocument?.();
    if (!doc || doc.querySelector("parsererror")) throw new Error("CHAPTER_UNAVAILABLE");
    const toc = titles.get(index);
    const title =
      toc?.title || doc.querySelector("h1,h2,h3,title")?.textContent?.trim() || `第${index + 1}章`;
    return { title, href: section.id, depth: toc?.depth ?? 0, content: chapterText(doc) };
  }
  return {
    async close() {
      await model.destroy?.();
    },
    async info() {
      const {
        format,
        fileName,
        title,
        author,
        publisher,
        pubYear,
        isbn,
        language,
        readingStatus,
        progress,
      } = book;
      return {
        bookId,
        format,
        fileName,
        title,
        author,
        publisher,
        pubYear,
        isbn,
        language,
        readingStatus,
        progress,
        chapterCount,
        indexStatus: { bookId, chapterCount, state: "ready", updatedAt: book.updateTime },
      };
    },
    async outline() {
      const result = [];
      for (let index = 0; index < chapterCount; index++) {
        const { title, depth, href, content } = await chapter(index);
        result.push({ index, title, href, depth, charCount: content.length });
      }
      return result;
    },
    async chapters(start, end, charOffset, maxChars) {
      const result = [];
      let remaining = maxChars;
      for (let index = start; index <= Math.min(chapterCount - 1, end) && remaining > 0; index++) {
        const { title, href, content } = await chapter(index);
        const offset = index === start ? charOffset : 0;
        const slice = content.slice(offset, offset + remaining);
        result.push({
          chapterIndex: index,
          chapterTitle: title,
          href,
          content: slice,
          totalChars: content.length,
          charOffset: offset,
          truncated: offset + slice.length < content.length,
        });
        remaining -= slice.length;
      }
      return result;
    },
    async search(query, limit) {
      const results = [];
      const needle = query.toLowerCase().replace(/\s+/g, " ");
      for (let index = 0; index < chapterCount && results.length < limit; index++) {
        const { content, title, href } = await chapter(index);
        const text = content.replace(/\s+/g, " ");
        const folded = text.toLowerCase();
        let offset = folded.indexOf(needle);
        while (offset >= 0 && results.length < limit) {
          const snippet = text.slice(Math.max(0, offset - 90), offset + needle.length + 90);
          results.push({
            chapterIndex: index,
            chapterTitle: title,
            href,
            progress: (index + offset / text.length) / chapterCount,
            snippet,
            score: 1,
          });
          offset = folded.indexOf(needle, offset + needle.length);
        }
      }
      return results;
    },
  };
}

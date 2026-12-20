type Parameter = {
  type: string;
  description?: string;
  enum?: string[];
  items?: Parameter;
};

// 两端共用模型可见的参数和返回值，原件读取和索引生命周期由宿主负责。
export interface BookReadTool<Context> {
  name: string;
  risk: "read";
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, Parameter>;
    required: string[];
    additionalProperties: false;
  };
  executor(args: Record<string, unknown>, context: Context): Promise<{ content: string }>;
}

export interface PdfOutlineNode {
  id: string;
  title: string;
  pageNumber: number | null;
  orderIndex: number;
  children: PdfOutlineNode[];
}

interface IndexStatus {
  state: string;
  error?: string;
  updatedAt: number | null;
}

export interface PdfReadSource {
  info(): Promise<{
    pdfId: number;
    fileName: string;
    pageCount: number;
    indexStatus: IndexStatus & { pdfId: number; pageCount: number };
  }>;
  search(
    query: string,
    limit: number
  ): Promise<
    Array<{
      pageNumber: number;
      chunkIndex: number;
      snippet: string;
      score: number;
      source: string;
      charStart: number;
      charEnd: number;
      rrfScore?: number;
    }>
  >;
  pages(
    startPage: number,
    endPage: number
  ): Promise<
    Array<{
      pdfId: number;
      pageNumber: number;
      content: string;
      charCount: number;
    }>
  >;
  outline(): Promise<PdfOutlineNode[]>;
  bookmarks(): Promise<
    Array<{ id: number; pdfId: number; title: string; pageNumber: number | null }>
  >;
  annotations(): Promise<
    Array<{
      id: number;
      pdfId: number;
      pageNumber: number;
      type: string;
      color?: string;
      snippet?: string;
      notes: unknown[];
      areaData?: unknown;
    }>
  >;
}

export interface EbookReadSource {
  info(): Promise<{
    bookId: number;
    format: string;
    fileName: string;
    title: string;
    author: string | null;
    publisher: string | null;
    pubYear: number | null;
    isbn: string | null;
    language: string | null;
    chapterCount: number;
    readingStatus: string;
    progress: number;
    indexStatus: IndexStatus & { bookId: number; chapterCount: number };
  }>;
  ensureIndex?(): Promise<unknown>;
  search(
    query: string,
    limit: number
  ): Promise<
    Array<{
      chapterIndex: number;
      chapterTitle: string;
      href: string;
      progress: number;
      snippet: string;
      score: number;
    }>
  >;
  chapters(
    startChapter: number,
    endChapter: number,
    charOffset: number,
    maxChars: number
  ): Promise<
    Array<{
      chapterIndex: number;
      chapterTitle: string;
      href: string;
      content: string;
      totalChars: number;
      charOffset: number;
      truncated: boolean;
    }>
  >;
  outline(): Promise<
    Array<{ index: number; title: string; href: string; depth: number; charCount: number }>
  >;
  bookmarks(): Promise<
    Array<{
      id: number;
      bookId: number;
      spineIndex: number;
      chapterTitle: string;
      cfi: string;
      excerpt: string;
      progress: number;
    }>
  >;
  annotations(): Promise<
    Array<{
      id: number;
      bookId: number;
      spineIndex: number;
      chapterTitle: string;
      cfi: string;
      progress: number;
      color: string;
      style: string;
      quoteText: string;
      notes: Array<{ note: unknown }>;
    }>
  >;
}

export const parsePositiveInt = (value: unknown) => {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};
export const parseLimit = (value: unknown, fallback: number, max: number) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.min(Math.floor(parsed), max) : fallback;
};
export type StructureSection = "info" | "outline" | "bookmarks";
export function structureSections(value: unknown): StructureSection[] {
  const sections = Array.isArray(value)
    ? value.filter(
        (item): item is StructureSection =>
          item === "info" || item === "outline" || item === "bookmarks"
      )
    : [];
  return sections.length ? sections : ["info", "outline"];
}

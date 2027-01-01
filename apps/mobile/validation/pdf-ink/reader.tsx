import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { I18nRuntimeProvider } from "@tau/i18n/react";
import { mobileI18n } from "@/services/i18n";
import { setActiveDatabase } from "@/services/database-runtime";
import type { BookAnnotationRecord, UnifiedBookEntry } from "@/services/ebooks";
import { PdfFlowReader, type PdfFlowReaderHandle } from "@/features/ebooks/reader/PdfFlowReader";
import worksheet from "@validation/ink/fixtures/worksheet.pdf?url";
import "@/styles.css";

declare global {
  interface Window {
    pdfInkCommand: (cmd: string, args: unknown) => Promise<unknown>;
  }
}

setActiveDatabase("ink.db");
mockIPC(
  (cmd, args) => (cmd === "database_generation" ? "current" : window.pdfInkCommand(cmd, args)),
  { shouldMockEvents: true }
);

window.addEventListener("replica", event => {
  if (event instanceof CustomEvent)
    void emit("database:replica-committed", {
      database: "ink.db",
      generation: "current",
      tables: [event.detail],
    });
});

const book: UnifiedBookEntry = {
  id: 1,
  key: "pdf:1",
  kind: "pdf",
  format: "pdf",
  createTime: 12,
  updateTime: 12,
  isLocal: true,
  fileName: "worksheet.pdf",
  filePath: "worksheet.pdf",
  remoteUrl: "",
  title: "练习册",
  author: null,
  publisher: null,
  pubYear: null,
  isbn: null,
  doi: null,
  language: null,
  summary: null,
  tags: [],
  readingStatus: "unread",
  lastOpenTime: null,
  lastCfi: null,
  lastChapterTitle: null,
  lastPage: 1,
  pageCount: 2,
  progress: 0,
  chapterCount: null,
  coverPath: null,
  contentHash: null,
  parseOptions: null,
  annotationCount: 0,
  bookmarkCount: 0,
  sourceId: "ink",
  fileUnavailable: false,
  filePending: false,
  fileSize: null,
};

const bookmarks = new Set<number>();
const annotations: BookAnnotationRecord[] = [];
const ignore = () => undefined;

export function Reader({ source }: { source: Uint8Array }) {
  const reader = useRef<PdfFlowReaderHandle>(null);
  const [active, setActive] = useState(false);
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const [page, setPage] = useState(0);
  const [zoom, setZoom] = useState(0);
  const ink = { inkActive: active, inkToolbar: slot, onExitInk: () => setActive(false) };

  return (
    <main className="flex h-dvh flex-col" data-current={page} data-zoom={zoom}>
      <PdfFlowReader
        ref={reader}
        {...ink}
        source={source}
        book={book}
        pageTheme="paper"
        annotations={annotations}
        bookmarkedPages={bookmarks}
        onPageChange={index => setPage(index + 1)}
        onZoomChange={setZoom}
        onAreaSnipped={snip => void window.pdfInkCommand("snip", snip)}
        onUnavailable={reason => {
          throw reason;
        }}
        onClickAnnotation={ignore}
        onSelectText={ignore}
        onTapCenter={ignore}
        onOutlineLoaded={ignore}
        onToolbarPosition={ignore}
        onSnipEnd={ignore}
      />
      <div ref={setSlot} className="z-20 shrink-0" />
      <footer className="flex shrink-0 gap-4">
        <button onClick={() => setActive(v => !v)} data-action="write" aria-pressed={active}>
          手写
        </button>
        <button onClick={() => reader.current?.toggleSnapshotMode()} data-action="snip">
          框选
        </button>
        <button onClick={() => reader.current?.rotateClockwise()} data-action="rotate">
          旋转
        </button>
      </footer>
    </main>
  );
}

const bytes = new Uint8Array(await (await fetch(worksheet)).arrayBuffer());
const root = document.querySelector("#root");
if (!root) throw new Error("缺少移动验证容器");
createRoot(root).render(
  <I18nRuntimeProvider runtime={mobileI18n}>
    <Reader source={bytes} />
  </I18nRuntimeProvider>
);

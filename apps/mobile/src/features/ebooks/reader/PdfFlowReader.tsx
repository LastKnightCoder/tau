import { ReaderRequest } from "./request";
import { createPortal } from "react-dom";
import { PdfInkLayer, PdfInkInput, PdfInkToolbar, PdfInkNotice } from "@tau/pdf-ink";
import "@tau/pdf-ink/styles.css";
import { mobileI18n } from "../../../services/i18n";
import { pdfPen } from "./pdfPen";
import { useMobilePdfInk } from "./useMobilePdfInk";
import { pageSelectionRange } from "@tau/shared/pdf-selection";
import { nativeSourceKey, nativeOverlayKeys, reconcilePdfRows } from "./pdfAnnotationAdapter";
import { useMemoizedFn } from "ahooks";
import { toast } from "../../../components/toast";
import { ebooksT } from "../i18n";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { Bookmark, Eye, EyeOff, Loader2, Lock } from "lucide-react";
import type { AnnotationRef, OutlineItem } from "@embedpdf/engine";
import {
  AnnotationLayer,
  type AnnotationRenderer,
  annotationPlugin,
  useAnnotation,
  useAnnotationState,
} from "@embedpdf/react/annotation";
import { interactionPlugin, useInteraction } from "@embedpdf/react/interaction";
import { LinkLayer, linkPlugin } from "@embedpdf/react/link";
import { outlinePlugin, useOutlineState } from "@embedpdf/react/outline";
import {
  RenderLayer,
  renderPlugin,
  SNAPSHOT_MAX_PIXELS,
  SNAPSHOT_TOOL,
  SnapshotLayer,
  useRender,
} from "@embedpdf/react/render";
import {
  annotationKey,
  DocumentGate,
  Viewer,
  useDocuments,
  usePageList,
  type AnyPlugin,
  type Kernel,
} from "@embedpdf/react/runtime";
import { SearchLayer, searchPlugin, useSearch } from "@embedpdf/react/search";
import {
  SelectionLayer,
  selectionPlugin,
  useSelection,
  useSelectionState,
} from "@embedpdf/react/selection";
import {
  Stage,
  stagePlugin,
  useStage,
  useStageSettings,
  useStageState,
} from "@embedpdf/react/stage";
import type { EbookPageTheme } from "@tau/epub-engine";
import { cn } from "@tau/ui";
import type {
  BookAnnotationRecord,
  BookSource,
  BookHighlightColor,
  BookMarkupStyle,
  UnifiedBookEntry,
} from "../../../services/ebooks";
import type { FlattenedTocItem } from "./toc";
import {
  nativePdfOverlays,
  buildMobileAnnotationBundle,
  createPdfMarkup,
  pdfOverlayRect,
  isEngineMarkupAnnotation,
  parseStoredPdfAnnotation,
} from "./pdfAnnotationAdapter";
import { NativePdfLinks } from "./NativePdfLinks";
import { nativePdf } from "./nativePdf";
import { getMobilePdfEngine, pdfInput } from "./pdfEngine";
import { PdfTouchSelection, type PdfToolbarPosition } from "./PdfTouchSelection";

export interface PdfSelectionInfo {
  pageNum: number;
  quoteText: string;
}

export interface PdfCreatedAnnotation {
  pageNum: number;
  quoteText: string;
  annotationPayload: string;
  annotationKey: string;
}

export interface PdfFlowReaderHandle {
  flushInk: () => Promise<boolean>;
  goToPage: (pageIndex: number, opts?: { flash?: boolean }) => void;
  prevPage: () => void;
  nextPage: () => void;
  cycleZoom: () => number;
  rotateClockwise: () => void;
  toggleSpread: () => boolean;
  toggleSnapshotMode: () => boolean;
  search: (query: string) => Promise<number>;
  nextHit: () => void;
  prevHit: () => void;
  clearSearch: () => void;
  clearSelection: () => void;
  createAnnotationFromSelection: (
    color: BookHighlightColor,
    style: BookMarkupStyle
  ) => Promise<PdfCreatedAnnotation[]>;
}

interface PdfFlowReaderProps {
  inkActive?: boolean;
  inkBlocked?: boolean;
  inkToolbar?: HTMLElement | null;
  onExitInk?: () => void;
  book: UnifiedBookEntry;
  source: BookSource;
  annotations: BookAnnotationRecord[];
  bookmarkedPages: ReadonlySet<number>;
  pageTheme: EbookPageTheme;
  initialPage?: number | null;
  onUnavailable: (reason: unknown) => void;
  onOutlineLoaded: (toc: FlattenedTocItem[]) => void;
  onZoomChange: (percent: number) => void;
  onSnipEnd: () => void;
  onPageChange: (pageIndex: number, pageCount: number) => void;
  onSelectText: (selection: PdfSelectionInfo | null) => void;
  onToolbarPosition: (position: PdfToolbarPosition) => void;
  onClickAnnotation: (annotationId: number) => void;
  onToggleBookmarkPage?: (pageIndex: number) => void;
  onAreaSnipped: (params: { pageIndex: number; dataUrl: string }) => void;
  onTapCenter: () => void;
}

function flattenOutline(
  items: readonly OutlineItem[],
  pageIndexByObjNum: ReadonlyMap<number, number>
): FlattenedTocItem[] {
  const byObj = new Map<number, OutlineItem>();
  for (const item of items) byObj.set(item.ref.objectNumber, item);

  const depthOf = (item: OutlineItem): number => {
    let depth = 0;
    let cur = item.parent;
    const seen = new Set<number>([item.ref.objectNumber]);
    while (cur && !seen.has(cur.objectNumber)) {
      seen.add(cur.objectNumber);
      depth += 1;
      cur = byObj.get(cur.objectNumber)?.parent ?? null;
    }
    return depth;
  };

  return items.map(item => {
    const pageIndex =
      item.target?.kind === "goto"
        ? pageIndexByObjNum.get(item.target.destination.page.objectNumber)
        : undefined;
    return {
      id: `pdf-toc-${item.ref.objectNumber}`,
      label: item.title?.trim() || ebooksT("untitled"),
      pageIndex,
      level: depthOf(item),
    };
  });
}

function buildMobilePdfPlugins(): AnyPlugin[] {
  return [
    stagePlugin({
      zoom: { mode: "fit-width" },
      padding: { top: 14, right: 12, bottom: 84, left: 12 },
      gap: 14,
      zoomGestures: true,
      panFallback: true,
      responsive: [],
    }),
    renderPlugin({ snapshot: { scale: 2 } }),
    interactionPlugin(),
    selectionPlugin({ handles: { color: "var(--tau-accent)" } }),
    annotationPlugin({
      editable: false,
      afterCreate: { select: false, tool: "default", editText: false },
    }),
    linkPlugin(),
    searchPlugin(),
    outlinePlugin(),
  ];
}

const PDF_IDENTITY = { displayName: "Tau Mobile" } as const;
// 页底和阴影由圆角页容器绘制，避免引擎的直角底板露出。
const PDF_PAGE_APPEARANCE = { background: "transparent", shadow: "none" } as const;

function PdfUnlockPrompt({
  docId,
  fileName,
  initialError,
  onUnlocked,
}: {
  docId: string;
  fileName: string;
  initialError?: boolean;
  onUnlocked: (password: string) => void;
}) {
  const documents = useDocuments();
  const [password, setPassword] = useState("");
  const [showPwd, setShowPwd] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(initialError ? ebooksT("pdf.wrong") : null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!password) {
      setErrMsg(ebooksT("pdf.password"));
      return;
    }
    setSubmitting(true);
    setErrMsg(null);
    try {
      await documents.unlock(docId, { password });
      onUnlocked(password);
    } catch {
      setErrMsg(ebooksT("pdf.wrong"));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="bg-surface flex flex-1 items-center justify-center p-6">
      <form
        onSubmit={e => void handleSubmit(e)}
        className="border-line-1 bg-surface shadow-float flex w-full max-w-[340px] flex-col gap-3.5 rounded-2xl border p-5"
      >
        <div className="flex items-center gap-3">
          <div className="bg-accent-soft text-accent-text grid h-10 w-10 shrink-0 place-items-center rounded-xl">
            <Lock size={18} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-ink-1 text-[15px] font-bold">{ebooksT("pdf.locked")}</div>
            <div className="text-ink-3 truncate text-[12px]">{fileName}</div>
          </div>
        </div>
        <div className="relative">
          <input
            type={showPwd ? "text" : "password"}
            value={password}
            onChange={e => setPassword(e.target.value)}
            placeholder={ebooksT("pdf.password")}
            className="border-line-1 bg-surface text-ink-1 h-10 w-full rounded-xl border pr-10 pl-3 text-[14px] outline-none"
          />
          <button
            type="button"
            onClick={() => setShowPwd(v => !v)}
            aria-label={showPwd ? ebooksT("pdf.hide") : ebooksT("pdf.show")}
            className="text-ink-3 absolute top-1/2 right-2 -translate-y-1/2 p-1.5"
          >
            {showPwd ? <EyeOff size={16} /> : <Eye size={16} />}
          </button>
        </div>
        {errMsg && <div className="text-danger text-[12px]">{errMsg}</div>}
        <button
          type="submit"
          disabled={submitting}
          className="bg-accent text-ink-inverse inline-flex h-10 items-center justify-center gap-2 rounded-xl text-[13.5px] font-bold disabled:opacity-60"
        >
          {submitting && <Loader2 size={14} className="animate-spin" />}
          <span>{submitting ? ebooksT("pdf.unlocking") : ebooksT("pdf.unlock")}</span>
        </button>
      </form>
    </div>
  );
}

interface InnerStageProps extends PdfFlowReaderProps {
  readerHandleRef: React.MutableRefObject<PdfFlowReaderHandle | null>;
}

function PdfInnerStage({
  inkActive = false,
  inkBlocked = false,
  inkToolbar,
  onExitInk,
  book,
  source,
  annotations,
  bookmarkedPages,
  pageTheme,
  initialPage,
  readerHandleRef,
  onOutlineLoaded,
  onPageChange,
  onZoomChange,
  onSnipEnd,
  onSelectText,
  onToolbarPosition,
  onClickAnnotation,
  onToggleBookmarkPage,
  onAreaSnipped,
  onTapCenter,
}: InnerStageProps) {
  const stage = useStage();
  const stageState = useStageState();
  const spreadMode = useStageSettings(s => s.spread);
  const pages = usePageList();
  const outlineItems = useOutlineState(state => state.items);
  const selection = useSelection();
  const reportPage = useMemoizedFn(onPageChange);
  const reportSelection = useMemoizedFn(onSelectText);
  const reportZoom = useMemoizedFn(onZoomChange);
  const finishSnip = useMemoizedFn(onSnipEnd);
  const reportSnip = useMemoizedFn(onAreaSnipped);
  const selectedRange = useSelectionState(state => (state.isSelecting ? null : state.range));
  useEffect(() => {
    if (stageState.zoomLevel > 0) reportZoom(Math.round(stageState.zoomLevel * 100));
  }, [stageState.zoomLevel, reportZoom]);
  const hasSelection = useSelectionState(state => state.hasSelection);
  const annotationCap = useAnnotation();
  const annotationStatus = useAnnotationState(state => state.status);
  const selectedEngineAnnKey = useAnnotationState(state =>
    state.selected[0] ? annotationKey(state.selected[0].ref) : ""
  );
  const search = useSearch();
  const findRequest = useRef(new ReaderRequest()).current;
  useEffect(() => () => findRequest.cancel(), [findRequest]);
  const interaction = useInteraction();
  const renderCap = useRender();
  const [zoomIdx, setZoomIdx] = useState(0);
  const [snipping, setSnipping] = useState(false);
  const [flashPageIndex, setFlashPageIndex] = useState<number | null>(null);
  const initialJumpedRef = useRef<number | null>(null);
  const flashTimerRef = useRef<number | null>(null);

  const recordIdByEngineKeyRef = useRef(new Map<string, number>());
  const managed = useRef(
    new Map<string, { ref: AnnotationRef; page: number; payload: string | null }>()
  );
  const syncTail = useRef(Promise.resolve());
  const [retrySync, setRetrySync] = useState(0);
  const [restoreFailed, setRestoreFailed] = useState(false);
  const snipRequest = useRef(new ReaderRequest()).current;
  const committedSelection = useRef<ReturnType<typeof selection.getSnapshot> | null>(null);
  const zoomPresets = [1, 1.25, 1.5, 0.85];

  const pageIndexByObjNum = useMemo(() => {
    const map = new Map<number, number>();
    pages.forEach((p, idx) => {
      map.set(p.ref.objectNumber, idx);
    });
    return map;
  }, [pages]);

  const currentPageIndex = useMemo(() => {
    const cur = stageState.currentPage;
    if (!cur) return 0;
    return pageIndexByObjNum.get(cur.objectNumber) ?? 0;
  }, [pageIndexByObjNum, stageState.currentPage]);

  useEffect(() => {
    onOutlineLoaded(flattenOutline(outlineItems, pageIndexByObjNum));
  }, [outlineItems, onOutlineLoaded, pageIndexByObjNum]);

  useEffect(() => {
    if (!pages.length) return;
    if (initialJumpedRef.current === null) {
      const target = Math.max(
        0,
        Math.min(pages.length - 1, (initialPage ?? book.lastPage ?? 1) - 1)
      );
      initialJumpedRef.current = target;
      if (target !== currentPageIndex) stage.goToPage(target, { behavior: "instant" });
    }
    if (!stageState.currentPage) return;
    if (initialJumpedRef.current >= 0 && initialJumpedRef.current !== currentPageIndex) return;
    initialJumpedRef.current = -1;
    reportPage(currentPageIndex, pages.length);
  }, [
    book.lastPage,
    currentPageIndex,
    initialPage,
    pages.length,
    reportPage,
    stage,
    stageState.currentPage,
  ]);
  useEffect(
    () => () => {
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    },
    []
  );

  const needsFingerprint = useMemo(
    () =>
      !book.contentHash &&
      annotations.some(row => {
        const key = parseStoredPdfAnnotation(row.annotationPayload)?.nativeSourceKey;
        return typeof key === "string" && key.includes(":file:");
      }),
    [annotations, book.contentHash]
  );
  const { ink, revision } = useMobilePdfInk(book, source, pages.length, inkActive);
  const { ready: inkReady, laser: laserActive, toggleLaser } = ink;
  const sourceHash = book.contentHash || revision;
  useEffect(() => {
    if (!inkActive || inkBlocked) return;
    const handleInkKey = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        (event.target instanceof Element &&
          event.target.closest("input,textarea,select,[contenteditable=true]"))
      )
        return;
      const key = event.key.toLowerCase();
      const history = (event.ctrlKey || event.metaKey) && (key === "z" || key === "y");
      const laserKey =
        !event.ctrlKey && !event.metaKey && !event.shiftKey && key === "k" && inkReady;
      if (!history && !laserKey && key !== "escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (laserKey || (key === "escape" && laserActive)) {
        if (!event.repeat) toggleLaser();
      } else if (key === "escape") onExitInk?.();
      else if (event.shiftKey || key === "y") void ink.session?.redo();
      else void ink.session?.undo();
    };
    window.addEventListener("keydown", handleInkKey, true);
    return () => window.removeEventListener("keydown", handleInkKey, true);
  }, [inkActive, inkBlocked, ink.session, inkReady, laserActive, toggleLaser, onExitInk]);
  useEffect(() => {
    if (!inkActive) return;
    selection.clear();
    annotationCap.selection.clear();
    interaction.activateTool("pointer");
    setSnipping(false);
    reportSelection(null);
  }, [inkActive, selection, annotationCap, interaction, reportSelection]);
  useLayoutEffect(() => {
    if (source instanceof Uint8Array) return;
    const changed = nativePdf(source).setOverlays(nativePdfOverlays(annotations, sourceHash));
    const affected = changed.filter(index => !!pages[index]);
    if (affected.length) renderCap.invalidate({ pages: affected });
  }, [source, annotations, sourceHash, renderCap, pages]);

  const suppressed = useMemo(() => ({ source, keys: new Set<string>() }), [source]);
  const nativeRenderers = useMemo<AnnotationRenderer[]>(() => {
    for (const record of annotations)
      for (const key of nativeOverlayKeys(record)) suppressed.keys.add(key);
    return [
      {
        id: "tau-native-overlay",
        interactive: true,
        component: () => null,
        for: ann =>
          (ann.subtype === "square" || ann.subtype === "text") &&
          suppressed.keys.has(
            nativeSourceKey(ann, pageIndexByObjNum.get(ann.page.objectNumber) ?? -1, sourceHash)
          ),
      },
    ];
  }, [annotations, pageIndexByObjNum, sourceHash, suppressed]);

  useEffect(() => {
    if (annotationStatus !== "ready" || !pages.length || (needsFingerprint && !sourceHash)) return;
    let stale = false;
    const reconcile = async () => {
      if (stale) return;
      const bundle = buildMobileAnnotationBundle(annotations, pages);
      const keyOf = (page: number, nm: string) => JSON.stringify([page, nm]);
      const records = new Map(
        annotations.map(row => [
          keyOf(
            row.pageNum,
            parseStoredPdfAnnotation(row.annotationPayload)?.id ||
              row.annotationKey ||
              "tau-pdf-" + row.id
          ),
          row,
        ])
      );
      const wanted = new Map(
        bundle.items.map(item => [
          keyOf(pageIndexByObjNum.get(item.data.page.objectNumber) ?? -1, item.data.nm ?? ""),
          item,
        ])
      );
      const bindings = managed.current;
      const ids = recordIdByEngineKeyRef.current;
      const keys = Array.from(new Set([...bindings.keys(), ...wanted.keys()]));
      const failed = await reconcilePdfRows(
        keys,
        async key => {
          const item = wanted.get(key),
            record = records.get(key),
            previous = bindings.get(key);
          const current = annotationCap.list();
          if (!item) {
            if (previous) {
              const id = annotationKey(previous.ref);
              if (current.some(ann => annotationKey(ann.ref) === id))
                await annotationCap.delete(previous.ref);
              if (annotationCap.list().some(ann => annotationKey(ann.ref) === id)) return false;
              bindings.delete(key);
              ids.delete(id);
            }
            return true;
          }
          const desired = item.data;
          if (!record || !desired.nm || !isEngineMarkupAnnotation(desired)) return false;
          const native = parseStoredPdfAnnotation(record.annotationPayload)?.nativeSourceKey;
          const find = (rows: typeof current) =>
            rows.find(
              ann =>
                pageIndexByObjNum.get(ann.page.objectNumber) === record.pageNum &&
                isEngineMarkupAnnotation(ann) &&
                (ann.nm === desired.nm ||
                  (!!native && native === nativeSourceKey(ann, record.pageNum, sourceHash)) ||
                  (previous && annotationKey(previous.ref) === annotationKey(ann.ref)))
            );
          let existing = find(current);
          if (!existing) {
            const result = await annotationCap.import(
              { ...bundle, items: [item] },
              { history: false, attribution: "restore" }
            );
            existing = find(result.annotations) ?? find(annotationCap.list());
            if (!existing) return false;
          } else if (
            !previous ||
            previous.payload !== record.annotationPayload ||
            annotationKey(previous.ref) !== annotationKey(existing.ref)
          ) {
            await annotationCap.update(existing.ref, {
              subtype: desired.subtype,
              color: desired.color,
              opacity: desired.opacity,
              quadPoints: desired.quadPoints,
              blendMode: desired.blendMode,
              contents: desired.contents,
            });
          }
          if (previous) ids.delete(annotationKey(previous.ref));
          bindings.set(key, {
            ref: existing.ref,
            page: record.pageNum,
            payload: record.annotationPayload,
          });
          ids.set(annotationKey(existing.ref), record.id);
          return true;
        },
        () => stale
      );
      if (!stale) setRestoreFailed(failed.length > 0);
    };
    syncTail.current = syncTail.current.then(reconcile).catch(() => {
      if (!stale) setRestoreFailed(true);
    });
    return () => {
      stale = true;
    };
  }, [
    annotationCap,
    annotationStatus,
    annotations,
    sourceHash,
    needsFingerprint,
    pageIndexByObjNum,
    pages,
    retrySync,
  ]);

  // 监听点击纸面已有标注 → 呼出划线浮条
  const lastClickedAnnKeyRef = useRef<string>("");
  useEffect(() => {
    const firstKey = selectedEngineAnnKey;
    if (!firstKey) {
      lastClickedAnnKeyRef.current = "";
      return;
    }
    if (firstKey === lastClickedAnnKeyRef.current) return;
    lastClickedAnnKeyRef.current = firstKey;
    const recId = recordIdByEngineKeyRef.current.get(firstKey);
    if (typeof recId === "number") {
      onClickAnnotation(recId);
    }
  }, [onClickAnnotation, selectedEngineAnnKey]);

  useLayoutEffect(() => {
    if (!selectedRange) {
      committedSelection.current = null;
      reportSelection(null);
      return;
    }
    let stale = false;
    committedSelection.current = null;
    const snapshot = structuredClone(selection.getSnapshot());
    if (!snapshot.range) return;
    void selection
      .readTextInRange(snapshot.range)
      .then(text => {
        if (stale || selection.isSelecting() || selection.getRange() !== selectedRange) return;
        const quoteText = text.replace(/\s+/g, " ").trim();
        const first = snapshot.pages.find(entry => entry.segments.length);
        const pageNum = first ? pageIndexByObjNum.get(first.page.objectNumber) : undefined;
        if (!quoteText || pageNum === undefined) {
          reportSelection(null);
          return;
        }
        committedSelection.current = snapshot;
        reportSelection({ pageNum, quoteText });
      })
      .catch(() => {
        if (!stale) reportSelection(null);
      });
    return () => {
      stale = true;
    };
  }, [selectedRange, selection, reportSelection, pageIndexByObjNum]);

  // 监听区域框选快照（公式 / 图表截选）
  useEffect(() => {
    let active = true;
    const off = renderCap.onSnapshotChanged(({ snapshot: captured }) => {
      if (!captured) return;
      const task = snipRequest.start();
      const current = () => active && snipRequest.current(task);
      const pageIndex = pageIndexByObjNum.get(captured.page.objectNumber);
      if (pageIndex === undefined) return;
      setSnipping(false);
      finishSnip();
      interaction.activateTool("pointer");
      const area = Math.max(1, captured.rect.width * captured.rect.height);
      const scale = Math.min(2, Math.sqrt(SNAPSHOT_MAX_PIXELS / area));
      void renderCap
        .renderPage(captured.page, {
          rect: captured.rect,
          scale,
          rotation:
            stage
              .listVisiblePages()
              .find(page => page.ref.objectNumber === captured.page.objectNumber)?.transform
              .rotation ?? 0,
          format: "png",
        })
        .then(image => image.blob())
        .then(blob => {
          if (!current()) return;
          const reader = new FileReader();
          reader.onload = () => {
            if (typeof reader.result === "string") {
              if (current()) reportSnip({ pageIndex, dataUrl: reader.result });
            }
          };
          reader.onerror = () => {
            if (current()) toast.error(ebooksT("snip.failed"));
          };
          reader.readAsDataURL(blob);
        })
        .catch(() => {
          if (current()) toast.error(ebooksT("snip.failed"));
        });
      renderCap.clearSnapshot();
    });
    return () => {
      active = false;
      snipRequest.cancel();
      off();
    };
  }, [interaction, reportSnip, finishSnip, stage, pageIndexByObjNum, renderCap, snipRequest]);

  readerHandleRef.current = {
    flushInk: () => ink.session?.leave() ?? Promise.resolve(true),
    goToPage: (idx, opts) => {
      if (pages.length === 0) return;
      const safe = Math.max(0, Math.min(pages.length - 1, idx));
      stage.goToPage(safe, { behavior: "smooth" });
      if (opts?.flash) {
        setFlashPageIndex(safe);
        if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
        flashTimerRef.current = window.setTimeout(() => setFlashPageIndex(null), 1600);
      }
    },
    prevPage: () => {
      stage.goToPage(Math.max(0, currentPageIndex - 1), { behavior: "smooth" });
    },
    nextPage: () => {
      stage.goToPage(Math.min(Math.max(0, pages.length - 1), currentPageIndex + 1), {
        behavior: "smooth",
      });
    },
    cycleZoom: () => {
      const nextIdx = (zoomIdx + 1) % zoomPresets.length;
      setZoomIdx(nextIdx);
      const level = zoomPresets[nextIdx] ?? 1;
      stage.zoomTo(level);
      return Math.round(level * 100);
    },
    rotateClockwise: () => {
      stage.rotateViewBy(90);
    },
    toggleSpread: () => {
      const nextSpread = spreadMode === "none";
      stage.updateSettings({ spread: nextSpread ? "odd" : "none" });
      return nextSpread;
    },
    toggleSnapshotMode: () => {
      snipRequest.cancel();
      const next = !snipping;
      if (next && !interaction.hasTool(SNAPSHOT_TOOL)) return false;
      if (next) selection.clear();
      setSnipping(next);
      interaction.activateTool(next ? SNAPSHOT_TOOL : "pointer");
      return next;
    },
    search: async query => {
      const task = findRequest.start();
      const q = query.trim();
      if (!q) {
        search.clear();
        return 0;
      }
      const result = await search.search({ text: q });
      if (!findRequest.current(task)) return 0;
      // 恢复批注会让引擎自动重扫。只有同一查询的最后一次扫描才能决定命中数。
      if (result.status === "superseded" && search.getStatus() === "searching") {
        await new Promise<void>(resolve => {
          const done = () => {
            for (const off of unsubscribe) off();
            task.signal.removeEventListener("abort", done);
            resolve();
          };
          const unsubscribe = [
            search.onCompleted(done),
            search.onFailed(done),
            search.onCleared(done),
            search.onCancelled(({ reason }) => {
              if (reason !== "superseded") done();
            }),
          ];
          task.signal.addEventListener("abort", done, { once: true });
        });
      }
      if (
        !findRequest.current(task) ||
        search.getStatus() !== "complete" ||
        search.getQuery()?.text !== q
      )
        return 0;
      const count = search.getHitCount();
      if (count > 0) search.goToHit(0);
      return count;
    },
    nextHit: () => {
      if (search.getHitCount() > 0) search.nextHit();
    },
    prevHit: () => {
      if (search.getHitCount() > 0) search.previousHit();
    },
    clearSearch: () => {
      findRequest.cancel();
      search.clear();
    },
    clearSelection: () => {
      selection.clear();
      annotationCap.selection.clear();
      lastClickedAnnKeyRef.current = "";
    },
    createAnnotationFromSelection: async (color, style) => {
      const snapshot = committedSelection.current;
      if (!snapshot?.range || !selection.getSnapshot().range) return [];
      const parts = [];
      for (const entry of snapshot.pages.filter(page => page.segments.length)) {
        const range = pageSelectionRange(snapshot.range, entry.page, pages);
        const quoteText = (await selection.readTextInRange(range)).replace(/\s+/g, " ").trim();
        if (committedSelection.current !== snapshot || !quoteText) return [];
        const pageNum = pageIndexByObjNum.get(entry.page.objectNumber);
        if (pageNum === undefined) throw new Error("EBOOK_PDF_PAGE");
        const stored = createPdfMarkup(
          pageNum,
          entry.segments.map(segment => segment.quad),
          quoteText,
          color,
          style
        );
        parts.push({
          pageNum,
          quoteText,
          annotationPayload: JSON.stringify(stored),
          annotationKey: stored.id,
        });
      }
      return parts;
    },
  };

  // 与桌面端 paper.ts 对齐的纸色与夜间反色滤镜
  const stageBgClass =
    pageTheme === "night"
      ? "bg-[#1a1714]"
      : pageTheme === "green"
        ? "bg-[#e9f0e4]"
        : pageTheme === "white"
          ? "bg-[#f5f5f5]"
          : "bg-surface";

  const pageFilterStyle =
    pageTheme === "night"
      ? "invert(0.88) hue-rotate(180deg)"
      : pageTheme === "green"
        ? "sepia(0.08) hue-rotate(55deg) brightness(0.97)"
        : pageTheme === "paper"
          ? "sepia(0.06) brightness(0.99)"
          : undefined;

  return (
    <div
      className={cn("relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden", stageBgClass)}
      onClick={e => {
        const target = e.target as HTMLElement;
        if (target.closest("button, input, textarea, a, [role='toolbar']")) return;
        if (inkActive || hasSelection || snipping || selectedEngineAnnKey) return;
        onTapCenter();
      }}
    >
      {restoreFailed && (
        <button
          type="button"
          className="text-accent-text p-2"
          onClick={() => setRetrySync(value => value + 1)}
        >
          {ebooksT("annotation.retry")}
        </button>
      )}
      <Stage
        className="min-h-0 min-w-0 flex-1"
        overlay={
          <>
            {!snipping && !inkActive && <PdfTouchSelection onToolbarPosition={onToolbarPosition} />}
            {!inkBlocked && (
              <PdfInkInput
                ink={ink}
                stage={stage}
                native={pdfPen()}
                night={pageTheme === "night"}
              />
            )}
            <PdfInkNotice ink={ink} runtime={mobileI18n} />
          </>
        }
      >
        {pageCtx => {
          const isBookmarked = bookmarkedPages.has(pageCtx.pageIndex);
          const isFlashing = flashPageIndex === pageCtx.pageIndex;
          return (
            <div
              data-page-number={pageCtx.pageIndex + 1}
              className={cn(
                "border-line-1 shadow-card relative isolate h-full w-full overflow-hidden rounded-[6px] border transition-shadow",
                isFlashing && "ring-accent/60 ring-2"
              )}
            >
              <div className="absolute inset-0 bg-white" style={{ filter: pageFilterStyle }}>
                <RenderLayer />
              </div>
              <AnnotationLayer renderers={nativeRenderers} />
              {source instanceof Uint8Array ? (
                <LinkLayer />
              ) : (
                !snipping && (
                  <NativePdfLinks
                    source={source}
                    index={pageCtx.pageIndex}
                    transform={pageCtx.transform}
                  />
                )
              )}
              <SelectionLayer />
              <SearchLayer />
              {annotations
                .filter(
                  record =>
                    record.pageNum === pageCtx.pageIndex &&
                    (record.rowType === "area" || record.rowType === "margin")
                )
                .map(record => {
                  const box = pdfOverlayRect(record);
                  if (!box) return null;
                  const viewBox = pageCtx.transform.pageToViewRect(box);
                  const margin = record.rowType === "margin";
                  return (
                    <button
                      key={record.id}
                      type="button"
                      className={
                        margin
                          ? "bg-accent text-ink-inverse absolute z-10 rounded-full"
                          : "bg-accent/10 border-accent absolute z-10 border"
                      }
                      style={{
                        left: margin
                          ? "min(calc(100% - 24px), " + Math.max(0, viewBox.x) + "px)"
                          : viewBox.x,
                        top: Math.max(0, viewBox.y),
                        width: margin ? 22 : viewBox.width,
                        height: margin ? 22 : viewBox.height,
                      }}
                      aria-label={ebooksT("reader.annotations")}
                      onClick={e => {
                        e.stopPropagation();
                        onClickAnnotation(record.id);
                      }}
                    >
                      {margin ? "✎" : null}
                    </button>
                  );
                })}
              {pages[pageCtx.pageIndex] && (
                <PdfInkLayer
                  ink={ink}
                  night={pageTheme === "night"}
                  index={pageCtx.pageIndex}
                  size={pages[pageCtx.pageIndex].size}
                  transform={pageCtx.transform}
                />
              )}
              <SnapshotLayer />

              {isBookmarked && (
                <button
                  type="button"
                  onClick={e => {
                    e.stopPropagation();
                    onToggleBookmarkPage?.(pageCtx.pageIndex);
                  }}
                  disabled={!onToggleBookmarkPage}
                  aria-label={ebooksT("pdf.bookmarked")}
                  className="text-accent absolute top-2 right-2 z-10 grid h-7 w-7 place-items-center rounded-lg bg-white/85 shadow-sm"
                >
                  <Bookmark size={15} fill="currentColor" />
                </button>
              )}
            </div>
          );
        }}
      </Stage>
      {inkActive &&
        inkToolbar &&
        onExitInk &&
        createPortal(
          <PdfInkToolbar ink={ink} runtime={mobileI18n} onDone={onExitInk} mobile />,
          inkToolbar
        )}

      {snipping && (
        <div
          role="status"
          className="pointer-events-none absolute inset-x-3 top-3 z-20 flex justify-center"
        >
          <span className="bg-ink-1 text-ink-inverse shadow-float truncate rounded-full px-3 py-1 text-[12px] font-semibold">
            {ebooksT("pdf.capture")}
          </span>
        </div>
      )}
    </div>
  );
}

export const PdfFlowReader = forwardRef<PdfFlowReaderHandle, PdfFlowReaderProps>(
  function PdfFlowReader(props, ref) {
    const plugins = useMemo(buildMobilePdfPlugins, []);
    const onUnavailable = useMemoizedFn(props.onUnavailable);
    useLayoutEffect(() => {
      if (props.source instanceof Uint8Array) return;
      return nativePdf(props.source).onUnavailable(onUnavailable);
    }, [props.source, onUnavailable]);
    const innerHandleRef = useRef<PdfFlowReaderHandle | null>(null);
    const passwordRef = useRef<string | undefined>(undefined);

    useImperativeHandle(
      ref,
      () => ({
        flushInk: () => innerHandleRef.current?.flushInk() ?? Promise.resolve(true),
        goToPage: (idx, opts) => innerHandleRef.current?.goToPage(idx, opts),
        prevPage: () => innerHandleRef.current?.prevPage(),
        nextPage: () => innerHandleRef.current?.nextPage(),
        cycleZoom: () => innerHandleRef.current?.cycleZoom() ?? 100,
        rotateClockwise: () => innerHandleRef.current?.rotateClockwise(),
        toggleSpread: () => innerHandleRef.current?.toggleSpread() ?? false,
        toggleSnapshotMode: () => innerHandleRef.current?.toggleSnapshotMode() ?? false,
        search: q => innerHandleRef.current?.search(q) ?? Promise.resolve(0),
        nextHit: () => innerHandleRef.current?.nextHit(),
        prevHit: () => innerHandleRef.current?.prevHit(),
        clearSearch: () => innerHandleRef.current?.clearSearch(),
        clearSelection: () => innerHandleRef.current?.clearSelection(),
        createAnnotationFromSelection: (color, style) =>
          innerHandleRef.current?.createAnnotationFromSelection(color, style) ??
          Promise.resolve([]),
      }),
      []
    );

    const openDocument = (kernel: Kernel) => {
      void kernel.documents
        .open(pdfInput(props.source), { name: props.book.fileName, password: passwordRef.current })
        .catch(() => undefined);
    };

    return (
      <div className={cn("bg-surface relative flex min-h-0 min-w-0 flex-1 flex-col")}>
        <Viewer
          key={`pdf-${props.book.id}-${props.book.updateTime}`}
          engine={getMobilePdfEngine(props.source)}
          plugins={plugins}
          onReady={openDocument}
          identity={PDF_IDENTITY}
          page={PDF_PAGE_APPEARANCE}
          fallback={
            <div className="flex flex-1 flex-col items-center justify-center gap-2">
              <Loader2 size={24} className="text-accent animate-spin" />
              <span className="text-ink-2 text-[13px]">{ebooksT("pdf.loading")}</span>
            </div>
          }
          renderError={() => (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
              <div className="text-danger text-[14px] font-bold">{ebooksT("pdf.failed")}</div>
              <div className="text-ink-2 text-[12.5px]">{ebooksT("reader.pdfHint")}</div>
            </div>
          )}
        >
          <DocumentGate
            fallback={
              <div className="flex flex-1 flex-col items-center justify-center gap-2">
                <Loader2 size={24} className="text-accent animate-spin" />
                <span className="text-ink-2 text-[13px]">{ebooksT("pdf.parsing")}</span>
              </div>
            }
            locked={doc => (
              <PdfUnlockPrompt
                docId={doc.id}
                fileName={props.book.fileName}
                initialError={doc.passwordProvided}
                onUnlocked={pwd => {
                  passwordRef.current = pwd;
                }}
              />
            )}
            error={() => (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
                <div className="text-danger text-[14px] font-bold">{ebooksT("pdf.failed")}</div>
                <div className="text-ink-2 text-[12.5px]">{ebooksT("reader.pdfHint")}</div>
              </div>
            )}
          >
            <PdfInnerStage {...props} readerHandleRef={innerHandleRef} />
          </DocumentGate>
        </Viewer>
      </div>
    );
  }
);

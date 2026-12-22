import { openUrl } from "@tauri-apps/plugin-opener";
import { splitTxtInWorker } from "@tau/epub-engine/txt-worker";
import { toast } from "../../../components/toast";
import { bookErrorMessage, ebooksT } from "../i18n";
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import {
  applyRendererLayout,
  buildEbookContentCss,
  createFoliateViewElement,
  createTxtBookFromSplit,
  drawFlashOutline,
  extractQuoteContext,
  findQuoteRangeInDocument,
  getOverlayerDrawer,
  isLikelyFootnoteAnchor,
  isMobiDrmProtected,
  isSafeEbookExternalUrl,
  parseEbookParseOptionsJson,
  resolveEbookPalette,
  resolveFootnotePreview,
  decodeTxtBytes,
  normalizeTxtParseOptions,
  type EbookDrawAnnotationDetail,
  type EbookFootnoteContent,
  type EbookLinkDetail,
  type EbookLoadDetail,
  type EbookMarkupStyle,
  type EbookPaletteColors,
  type EbookQuoteContext,
  type EbookRelocateDetail,
  type EbookShowAnnotationDetail,
  type EbookTypographyPrefs,
  type FoliateViewElement,
} from "@tau/epub-engine";
import { Loader2 } from "lucide-react";
import type {
  BookAnnotationRecord,
  BookHighlightColor,
  UnifiedBookEntry,
} from "../../../services/ebooks";
import { PICKABLE_COLORS } from "../model";
import { flattenEbookToc, type FlattenedTocItem } from "./toc";

export interface EpubSelectionInfo {
  cfi: string;
  spineIndex: number;
  chapterTitle: string;
  progress: number;
  quoteText: string;
  quoteContext: EbookQuoteContext;
}

export interface EpubSearchMatch {
  cfi: string;
  excerpt: string;
  chapterTitle: string;
}

export interface EpubFlowReaderHandle {
  currentAnchor: () => { text: string; context?: EbookQuoteContext };
  prev: () => void;
  next: () => void;
  goTo: (target: string | number, opts?: { flash?: boolean }) => Promise<void>;
  goToFraction: (fraction: number) => Promise<void>;
  search: (query: string) => Promise<EpubSearchMatch[]>;
  clearSearch: () => void;
  clearSelection: () => void;
}

export interface EpubMarginPin {
  annotation: BookAnnotationRecord;
  top: number;
}

interface EpubFlowReaderProps {
  book: UnifiedBookEntry;
  bytes: Uint8Array;
  typography: EbookTypographyPrefs;
  effectiveSpread: boolean;
  annotations: BookAnnotationRecord[];
  continuousHighlight: boolean;
  continuousColor: BookHighlightColor;
  continuousStyle: EbookMarkupStyle;
  initialCfi?: string | null;
  initialChapter?: number;
  onTocLoaded: (toc: FlattenedTocItem[]) => void;
  onRelocate: (loc: {
    cfi: string;
    chapterTitle: string;
    spineIndex: number;
    progress: number;
    chapterCount: number;
    linearChapterCount: number;
    href: string | null;
  }) => void;
  onTapCenter: () => void;
  onSelectRange: (selection: EpubSelectionInfo) => void;
  onContinuousCreate: (selection: EpubSelectionInfo) => void;
  onClickAnnotation: (annotationId: number) => void;
  onFootnotePreview: (footnote: EbookFootnoteContent) => void;
  onImageClick: (img: { src: string; alt: string }) => void;
  onMarginPinsChange?: (pins: EpubMarginPin[]) => void;
}

function readHostPaperPalette(): EbookPaletteColors {
  const styles = getComputedStyle(document.documentElement);
  const isDark = document.documentElement.getAttribute("data-mode") === "dark";
  return {
    background:
      styles.getPropertyValue("--tau-bg-surface").trim() || (isDark ? "#2e2820" : "#fffdf9"),
    foreground: styles.getPropertyValue("--tau-ink-1").trim() || (isDark ? "#ece2d0" : "#43392c"),
    muted: styles.getPropertyValue("--tau-ink-2").trim() || (isDark ? "#a89a85" : "#6a5c49"),
    accent: styles.getPropertyValue("--tau-accent").trim() || "#a05236",
    selection: "rgba(217, 119, 87, 0.24)",
    line: styles.getPropertyValue("--tau-line-1").trim() || (isDark ? "#3a3227" : "#e9e1d2"),
    isDark,
  };
}

function colorHexForAnnotation(color: string, style: string): string {
  const spec = PICKABLE_COLORS.find(c => c.key === color) ?? PICKABLE_COLORS[0];
  if (style === "highlight") return spec.pdfHex;
  switch (spec.key) {
    case "red":
      return "#b06a5e";
    case "green":
      return "#61795f";
    case "blue":
      return "#5c7d99";
    case "purple":
      return "#8a7aa6";
    case "yellow":
    default:
      return "#a38c4d";
  }
}

export const EpubFlowReader = forwardRef<EpubFlowReaderHandle, EpubFlowReaderProps>(
  function EpubFlowReader(
    {
      book,
      bytes,
      typography,
      effectiveSpread,
      annotations,
      continuousHighlight,
      initialCfi,
      initialChapter,
      onTocLoaded,
      onRelocate,
      onTapCenter,
      onSelectRange,
      onContinuousCreate,
      onClickAnnotation,
      onFootnotePreview,
      onImageClick,
      onMarginPinsChange,
    },
    ref
  ) {
    const hostRef = useRef<HTMLDivElement>(null);
    const viewRef = useRef<FoliateViewElement | null>(null);
    const flashTimerRef = useRef<number | null>(null);
    // 记录每个 overlayer 实例已绘制过的标注 key，确保删除标注后不会残留幽灵高亮
    const renderedKeysByLayerRef = useRef(new WeakMap<object, Set<string>>());
    const [loading, setLoading] = useState(true);
    const [openError, setOpenError] = useState<string | null>(null);
    const currentLocRef = useRef({
      cfi: "",
      chapterTitle: book.lastChapterTitle ?? "",
      spineIndex: 0,
      progress: book.progress,
    });
    const annotationsRef = useRef(annotations);
    annotationsRef.current = annotations;

    const callbacksRef = useRef({
      onTocLoaded,
      onRelocate,
      onTapCenter,
      onSelectRange,
      onContinuousCreate,
      onClickAnnotation,
      onFootnotePreview,
      onImageClick,
      onMarginPinsChange,
      continuousHighlight,
    });
    callbacksRef.current = {
      onTocLoaded,
      onRelocate,
      onTapCenter,
      onSelectRange,
      onContinuousCreate,
      onClickAnnotation,
      onFootnotePreview,
      onImageClick,
      onMarginPinsChange,
      continuousHighlight,
    };

    const effectiveTypography = useMemo<EbookTypographyPrefs>(
      () => ({
        ...typography,
        spread: typography.spread && typography.flow === "paginated" && effectiveSpread,
      }),
      [typography, effectiveSpread]
    );

    const effectiveTypographyRef = useRef(effectiveTypography);
    effectiveTypographyRef.current = effectiveTypography;

    const resolveRange = (view: FoliateViewElement, doc: Document, index: number, cfi: string) => {
      try {
        const target = view.resolveCFI(cfi);
        const anchor = target?.index === index ? target.anchor(doc) : null;
        return anchor && "startContainer" in anchor ? anchor : null;
      } catch {
        return null;
      }
    };

    const annotationRange = (
      view: FoliateViewElement,
      doc: Document,
      index: number,
      ann: BookAnnotationRecord
    ) => {
      const range = resolveRange(view, doc, index, ann.cfi);
      if (
        range &&
        range.toString().replace(/\s+/g, " ").trim() === ann.quoteText.replace(/\s+/g, " ").trim()
      )
        return range;
      if (!ann.quoteText) return null;
      let ctx: EbookQuoteContext = {};
      try {
        ctx = JSON.parse(ann.quoteContext || "{}") ?? {};
      } catch {
        /* 旧引文可能没有上下文 */
      }
      return findQuoteRangeInDocument(doc, ann.quoteText, ctx);
    };

    const syncOverlays = () => {
      const view = viewRef.current;
      const renderer = view?.renderer;
      if (!view || !renderer) return;
      const contents = renderer.getContents?.() ?? [];
      for (const item of contents) {
        const { doc, index, overlayer } = item;
        if (!doc || !overlayer) continue;
        // 清理该 overlayer 上此前绘制过的全部标注（含已被删除的标注）
        const prevKeys = renderedKeysByLayerRef.current.get(overlayer);
        if (prevKeys) {
          for (const key of prevKeys) {
            try {
              overlayer.remove(key);
            } catch {
              // 忽略已销毁层
            }
          }
          prevKeys.clear();
        }
        const nextKeys = prevKeys ?? new Set<string>();
        renderedKeysByLayerRef.current.set(overlayer, nextKeys);

        const chapterAnns = annotationsRef.current.filter(a => a.spineIndex === index);
        for (const ann of chapterAnns) {
          const style = (ann.style || "highlight") as EbookMarkupStyle;
          const drawer = getOverlayerDrawer(style);
          const color = colorHexForAnnotation(ann.color, style);
          const drawOpts =
            style === "highlight"
              ? { color, opacity: 0.42 }
              : { color, width: style === "squiggly" ? 1.6 : 2 };

          const range = annotationRange(view, doc, index, ann);
          if (!range) continue;
          const overlayKey = `ann:${ann.id}`;
          try {
            overlayer.add(overlayKey, range, drawer, drawOpts);
            nextKeys.add(overlayKey);
          } catch {
            // 单条损坏标注不阻塞整章渲染
          }
        }
        overlayer.redraw();
      }
      computeMarginPins();
    };

    const computeMarginPins = () => {
      const cb = callbacksRef.current.onMarginPinsChange;
      if (!cb) return;
      const view = viewRef.current;
      const host = hostRef.current;
      const contents = view?.renderer?.getContents?.() ?? [];
      if (!view || !host || contents.length === 0) {
        cb([]);
        return;
      }
      const hostRect = host.getBoundingClientRect();
      const raw: EpubMarginPin[] = [];
      for (const item of contents) {
        const { doc, index } = item;
        if (!doc) continue;
        const frameRect = (
          doc.defaultView?.frameElement as HTMLElement | null
        )?.getBoundingClientRect();
        const frameTopOffset = (frameRect?.top ?? hostRect.top) - hostRect.top;
        const chapterAnns = annotationsRef.current.filter(
          a => a.spineIndex === index && a.notes && a.notes !== "[]"
        );
        for (const ann of chapterAnns) {
          const range = annotationRange(view, doc, index, ann);
          if (!range) continue;
          const rect = range.getBoundingClientRect();
          if (rect.width === 0 && rect.height === 0) continue;
          const left = (frameRect?.left ?? hostRect.left) + rect.left;
          if (
            left + rect.width < hostRect.left ||
            left > hostRect.right ||
            frameTopOffset + rect.bottom < 0 ||
            frameTopOffset + rect.top > hostRect.height
          )
            continue;
          const top = Math.max(8, Math.round(frameTopOffset + rect.top));
          raw.push({ annotation: ann, top });
        }
      }
      raw.sort((a, b) => a.top - b.top);
      // 简单垂直防碰撞（每张边注卡预留 96px 最小间距）
      const spaced: EpubMarginPin[] = [];
      let nextMinTop = 8;
      for (const pin of raw) {
        const y = Math.max(pin.top, nextMinTop);
        spaced.push({ annotation: pin.annotation, top: y });
        nextMinTop = y + 104;
      }
      cb(spaced);
    };

    useImperativeHandle(
      ref,
      () => ({
        currentAnchor: () => {
          const range = viewRef.current?.lastLocation?.range;
          const doc = range?.startContainer.ownerDocument;
          return {
            text: range?.toString().trim().slice(0, 120) ?? "",
            context: range && doc ? { prefix: extractQuoteContext(doc, range).prefix } : undefined,
          };
        },
        prev: () => {
          void viewRef.current?.prev?.();
        },
        next: () => {
          void viewRef.current?.next?.();
        },
        goTo: async (target, opts) => {
          const view = viewRef.current;
          if (!view?.goTo) return;
          await view.goTo(target);
          if (opts?.flash && typeof target === "string" && target.startsWith("epubcfi(")) {
            if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
            flashTimerRef.current = window.setTimeout(() => {
              if (viewRef.current !== view) return;
              const contents = view.renderer?.getContents?.() ?? [];
              for (const { doc, overlayer, index } of contents) {
                if (!doc || !overlayer) continue;
                try {
                  overlayer.remove("jump-flash");
                  const r = resolveRange(view, doc, index, target);
                  if (r) {
                    overlayer.add("jump-flash", r, drawFlashOutline, {});
                    overlayer.redraw();
                    flashTimerRef.current = window.setTimeout(() => {
                      try {
                        overlayer.remove("jump-flash");
                        overlayer.redraw();
                      } catch {
                        // 忽略清理失败
                      }
                    }, 1800);
                  }
                } catch {
                  // 忽略跨章闪烁异常
                }
              }
            }, 120);
          }
        },
        goToFraction: async fraction => {
          await viewRef.current?.goToFraction?.(Math.max(0, Math.min(1, fraction)));
        },
        search: async query => {
          const view = viewRef.current;
          const q = query.trim();
          if (!view?.search || !q) return [];
          const matches: EpubSearchMatch[] = [];
          try {
            for await (const item of view.search({ query: q })) {
              if (!item || typeof item !== "object") continue;
              const rec = item as {
                label?: string;
                cfi?: string;
                excerpt?: { pre?: string; match?: string; post?: string };
                subitems?: Array<{
                  cfi?: string;
                  excerpt?: { pre?: string; match?: string; post?: string };
                }>;
              };
              if (Array.isArray(rec.subitems)) {
                for (const sub of rec.subitems) {
                  if (!sub.cfi) continue;
                  const ex = sub.excerpt;
                  matches.push({
                    cfi: sub.cfi,
                    chapterTitle: rec.label || "",
                    excerpt: `${ex?.pre ?? ""}${ex?.match ?? q}${ex?.post ?? ""}`.trim(),
                  });
                }
              } else if (rec.cfi) {
                const ex = rec.excerpt;
                matches.push({
                  cfi: rec.cfi,
                  chapterTitle: rec.label || "",
                  excerpt: `${ex?.pre ?? ""}${ex?.match ?? q}${ex?.post ?? ""}`.trim(),
                });
              }
              if (matches.length >= 60) break;
            }
          } catch {
            // 部分格式或取消搜索忽略
          }
          return matches;
        },
        clearSearch: () => {
          viewRef.current?.clearSearch?.();
        },
        clearSelection: () => {
          const contents = viewRef.current?.renderer?.getContents?.() ?? [];
          for (const { doc } of contents) {
            doc.defaultView?.getSelection()?.removeAllRanges();
          }
        },
      }),
      []
    );

    // 挂载并打开电子书（EPUB / MOBI / AZW3 / TXT）
    const resume = useRef({
      initialCfi,
      initialChapter,
      lastCfi: book.lastCfi,
      progress: book.progress,
    });
    resume.current = { initialCfi, initialChapter, lastCfi: book.lastCfi, progress: book.progress };
    useEffect(() => {
      const { initialCfi, initialChapter, lastCfi, progress } = resume.current;
      const container = hostRef.current;
      if (!container) return;

      let disposed = false;
      const lifetime = new AbortController();
      const documents = new Map<Document, AbortController>();
      let pinFrame = 0;
      const removeOldDocuments = () => {
        const contents = view.renderer?.getContents() ?? [];
        for (const [doc, controller] of documents) {
          if (!contents.some(item => item.doc === doc)) {
            controller.abort();
            documents.delete(doc);
          }
        }
        syncOverlays();
      };
      setLoading(true);
      setOpenError(null);

      const view = createFoliateViewElement();
      let previousWidth = container.clientWidth;
      const resize = new ResizeObserver(() => {
        if (disposed || !view.renderer || previousWidth === container.clientWidth) return;
        previousWidth = container.clientWidth;
        const typography = effectiveTypographyRef.current;
        if (!typography.spread) return;
        const palette = resolveEbookPalette(typography.pageTheme, readHostPaperPalette());
        applyRendererLayout(
          view.renderer,
          typography,
          buildEbookContentCss(typography, palette),
          previousWidth
        );
      });
      resize.observe(container);
      view.style.width = "100%";
      view.style.height = "100%";
      view.style.display = "block";
      container.innerHTML = "";
      container.appendChild(view);
      viewRef.current = view;

      const onRelocateEvent = (event: Event) => {
        const detail = (event as CustomEvent<EbookRelocateDetail>).detail;
        if (!detail) return;
        const cfi = detail.cfi ?? "";
        const chapterTitle = detail.tocItem?.label?.trim() || "";
        const progress = Number.isFinite(detail.fraction) ? detail.fraction : 0;
        const chapterCount = detail.section?.total ?? detail.linearSectionCount ?? 1;
        currentLocRef.current = {
          cfi,
          chapterTitle,
          spineIndex: detail.index ?? 0,
          progress,
        };
        callbacksRef.current.onRelocate({
          cfi,
          chapterTitle,
          spineIndex: detail.index ?? 0,
          progress,
          chapterCount,
          linearChapterCount: detail.linearSectionCount,
          href: detail.tocItem?.href ?? null,
        });
        cancelAnimationFrame(pinFrame);
        pinFrame = requestAnimationFrame(computeMarginPins);
      };

      const onLoadEvent = (event: Event) => {
        const detail = (event as CustomEvent<EbookLoadDetail>).detail;
        if (!detail?.doc) return;
        const { doc, index } = detail;
        documents.get(doc)?.abort();
        const controller = new AbortController();
        documents.set(doc, controller);
        const { signal } = controller;

        const handleSelectionEnd = () => {
          if (
            signal.aborted ||
            disposed ||
            !view.renderer?.getContents().some(item => item.doc === doc)
          )
            return;
          const sel = doc.defaultView?.getSelection();
          if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
          const quoteText = sel.toString().trim();
          if (!quoteText) return;
          const range = sel.getRangeAt(0);
          let cfi: string;
          try {
            cfi = view.getCFI?.(index, range) ?? "";
          } catch {
            return;
          }
          if (!cfi) return;
          const quoteContext = extractQuoteContext(doc, range);
          const payload: EpubSelectionInfo = {
            cfi,
            spineIndex: index,
            chapterTitle: currentLocRef.current.chapterTitle,
            progress: currentLocRef.current.progress,
            quoteText,
            quoteContext,
          };
          if (callbacksRef.current.continuousHighlight) {
            sel.removeAllRanges();
            callbacksRef.current.onContinuousCreate(payload);
          } else {
            callbacksRef.current.onSelectRange(payload);
          }
        };

        let previewTimer: number | undefined;
        let frame: number | undefined;
        let touching = false;
        const cancel = () => {
          touching = false;
          clearTimeout(previewTimer);
          if (frame !== undefined) cancelAnimationFrame(frame);
          frame = undefined;
        };
        const start = () => {
          cancel();
          touching = true;
        };
        const end = () => {
          if (!touching) return;
          cancel();
          // iOS 最后一次 selectionchange 可能晚于 touchend。只允许这次手势触发提交。
          frame = requestAnimationFrame(() => {
            frame = undefined;
            handleSelectionEnd();
          });
        };
        signal.addEventListener("abort", cancel, { once: true });
        doc.addEventListener(
          "pointerdown",
          event => {
            if (event.pointerType !== "touch") start();
          },
          { signal }
        );
        doc.addEventListener(
          "touchstart",
          event => {
            if (event.touches.length === 1) start();
            else cancel();
          },
          { signal, passive: true }
        );
        doc.addEventListener(
          "pointerup",
          event => {
            if (event.pointerType !== "touch") end();
          },
          { signal }
        );
        doc.addEventListener(
          "pointercancel",
          event => {
            if (event.pointerType !== "touch") cancel();
          },
          { signal }
        );
        doc.addEventListener("touchend", end, { signal });
        doc.addEventListener("touchcancel", cancel, { signal });
        doc.addEventListener(
          "selectionchange",
          () => {
            clearTimeout(previewTimer);
            if (touching || frame !== undefined || callbacksRef.current.continuousHighlight) return;
            previewTimer = window.setTimeout(() => {
              if (!callbacksRef.current.continuousHighlight) handleSelectionEnd();
            }, 200);
          },
          { signal }
        );

        doc.addEventListener(
          "click",
          (clickEvent: MouseEvent) => {
            const target = clickEvent.target as HTMLElement | null;
            if (!target) return;
            const layer = view.renderer?.getContents().find(item => item.doc === doc)?.overlayer;
            if (layer?.hitTest(clickEvent)[0]?.startsWith("ann:")) return;

            // 插图点击进灯箱
            if (target.tagName === "IMG") {
              const img = target as HTMLImageElement;
              if (img.src) {
                clickEvent.preventDefault();
                clickEvent.stopPropagation();
                callbacksRef.current.onImageClick({ src: img.src, alt: img.alt || "" });
                return;
              }
            }

            if (target.closest("a")) return;
            const sel = doc.defaultView?.getSelection();
            if (sel && !sel.isCollapsed && sel.toString().trim()) return;

            // 翻页热区：左 24% 上一页、右 24% 下一页、中央 52% 切换 HUD
            const frame = doc.defaultView?.frameElement?.getBoundingClientRect();
            const host = container.getBoundingClientRect();
            const x = clickEvent.clientX + (frame?.left ?? host.left) - host.left;
            const rtl = doc.documentElement.dir === "rtl";
            const ratio = rtl ? 1 - x / Math.max(1, host.width) : x / Math.max(1, host.width);
            if (effectiveTypographyRef.current.flow === "paginated") {
              if (ratio < 0.24) {
                void view.prev?.();
                return;
              }
              if (ratio > 0.76) {
                void view.next?.();
                return;
              }
            }
            callbacksRef.current.onTapCenter();
          },
          { signal }
        );
      };

      const onDrawAnnotation = (event: Event) => {
        const detail = (event as CustomEvent<EbookDrawAnnotationDetail>).detail;
        if (!detail) return;
        detail.draw(drawFlashOutline, {});
      };

      const onShowAnnotation = (event: Event) => {
        const detail = (event as CustomEvent<EbookShowAnnotationDetail>).detail;
        if (!detail?.value) return;
        if (detail.value.startsWith("ann:")) {
          const id = Number.parseInt(detail.value.slice(4), 10);
          if (Number.isFinite(id)) {
            callbacksRef.current.onClickAnnotation(id);
          }
        }
      };

      const onLinkEvent = (event: Event) => {
        const detail = (event as CustomEvent<EbookLinkDetail>).detail;
        if (!detail?.a || !detail.href) return;
        if (!isLikelyFootnoteAnchor(detail.a)) return;
        event.preventDefault();
        const fallback = () => {
          if (!disposed) void view.goTo(detail.href);
        };
        void resolveFootnotePreview(view.book, detail.href, detail.a.textContent ?? "").then(
          preview => {
            if (!preview) return fallback();
            if (!disposed) callbacksRef.current.onFootnotePreview(preview);
          },
          fallback
        );
      };
      const external = (event: Event) => {
        event.preventDefault();
        const href = (event as CustomEvent<EbookLinkDetail>).detail?.href;
        if (href && isSafeEbookExternalUrl(href))
          void openUrl(href).catch(() => toast.error(ebooksT("link.failed")));
      };
      view.addEventListener("external-link", external, { signal: lifetime.signal });
      view.addEventListener("create-overlay", removeOldDocuments, { signal: lifetime.signal });
      view.addEventListener("relocate", onRelocateEvent);
      view.addEventListener("load", onLoadEvent);
      view.addEventListener("draw-annotation", onDrawAnnotation);
      view.addEventListener("show-annotation", onShowAnnotation);
      view.addEventListener("link", onLinkEvent);

      void (async () => {
        try {
          if ((book.format === "mobi" || book.format === "azw3") && isMobiDrmProtected(bytes)) {
            throw new Error(ebooksT("reading.drm"));
          }

          if (book.format === "txt") {
            const parsedOpts = parseEbookParseOptionsJson(book.parseOptions);
            const options = normalizeTxtParseOptions(parsedOpts?.txt);
            const decoded = decodeTxtBytes(bytes, options.encoding);
            const split = await splitTxtInWorker(
              decoded.text,
              options,
              decoded.detectedEncoding,
              lifetime.signal
            );
            if (disposed) return;
            const txtBook = createTxtBookFromSplit(split, book.fileName);
            await view.open(txtBook);
          } else {
            const safeCopy =
              bytes.buffer instanceof ArrayBuffer
                ? (bytes as Uint8Array<ArrayBuffer>)
                : Uint8Array.from(bytes);
            const file = new File([safeCopy], book.fileName || `book.${book.format}`);
            await view.open(file);
          }

          if (disposed) return;

          const palette = resolveEbookPalette(
            effectiveTypographyRef.current.pageTheme,
            readHostPaperPalette()
          );
          const css = buildEbookContentCss(effectiveTypographyRef.current, palette);
          applyRendererLayout(
            view.renderer,
            effectiveTypographyRef.current,
            css,
            container.clientWidth
          );

          callbacksRef.current.onTocLoaded(flattenEbookToc(view.book?.toc));

          const startTarget = initialCfi || (initialChapter === undefined ? lastCfi : null);
          let restored = false;
          if (startTarget) {
            try {
              const location = view.resolveCFI(startTarget);
              if (
                location &&
                view.book?.sections?.[location.index] &&
                view.book.sections[location.index].linear !== "no"
              ) {
                await view.init({ lastLocation: startTarget });
                restored = Boolean(view.renderer?.getContents().length);
              }
            } catch {
              /* 旧 CFI 失效时按章节或比例恢复 */
            }
          }
          if (!restored && !disposed) {
            await view.init({ showTextStart: true });
            if (initialChapter !== undefined) await view.goTo(initialChapter);
            else if (progress > 0) await view.goTo({ fraction: progress });
          }
          if (!disposed) {
            setLoading(false);
            syncOverlays();
          }
        } catch (err) {
          if (!disposed) {
            setOpenError(bookErrorMessage(err, ebooksT("reading.parseFailed")));
            setLoading(false);
          }
        }
      })();

      return () => {
        disposed = true;
        resize.disconnect();
        lifetime.abort();
        cancelAnimationFrame(pinFrame);
        for (const controller of documents.values()) controller.abort();
        documents.clear();
        if (flashTimerRef.current !== null) {
          window.clearTimeout(flashTimerRef.current);
          flashTimerRef.current = null;
        }
        view.removeEventListener("relocate", onRelocateEvent);
        view.removeEventListener("load", onLoadEvent);
        view.removeEventListener("draw-annotation", onDrawAnnotation);
        view.removeEventListener("show-annotation", onShowAnnotation);
        view.removeEventListener("link", onLinkEvent);
        try {
          view.close?.();
        } catch {
          // 卸载清理忽略
        }
        view.remove();
        viewRef.current = null;
      };
      // 仅当书籍身份、文件重载键或 TXT parseOptions 变化时重新打开原书
    }, [book.id, book.updateTime, book.format, book.fileName, book.parseOptions, bytes]);

    // 排版、纸色与双栏切换实时生效且不重载原书
    useEffect(() => {
      const view = viewRef.current;
      if (!view?.renderer) return;
      const palette = resolveEbookPalette(effectiveTypography.pageTheme, readHostPaperPalette());
      const css = buildEbookContentCss(effectiveTypography, palette);
      applyRendererLayout(view.renderer, effectiveTypography, css, hostRef.current?.clientWidth);
      const frame = requestAnimationFrame(syncOverlays);
      return () => cancelAnimationFrame(frame);
    }, [effectiveTypography]);

    // 标注集合变更时刷新 SVG Overlayer
    useEffect(() => {
      syncOverlays();
    }, [annotations]);

    const stageBg =
      effectiveTypography.pageTheme === "white"
        ? "#ffffff"
        : effectiveTypography.pageTheme === "green"
          ? "#e9f0e4"
          : effectiveTypography.pageTheme === "night"
            ? "#1a1714"
            : "var(--tau-bg-surface)";

    return (
      <div
        className="relative min-h-0 min-w-0 flex-1 overflow-hidden"
        style={{ background: stageBg }}
      >
        <div ref={hostRef} className="h-full w-full" />
        {loading && (
          <div className="bg-surface/90 absolute inset-0 z-10 flex flex-col items-center justify-center gap-2">
            <Loader2 size={24} className="text-accent animate-spin" />
            <span className="text-ink-2 text-[13px]">{ebooksT("reading.openBook")}</span>
          </div>
        )}
        {openError && (
          <div className="bg-surface absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 px-6 text-center">
            <div className="text-danger text-[14px] font-bold">{ebooksT("reading.cannotOpen")}</div>
            <div className="text-ink-2 text-[12.5px]">{openError}</div>
          </div>
        )}
      </div>
    );
  }
);

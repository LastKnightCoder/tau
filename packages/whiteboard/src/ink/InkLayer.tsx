import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createStore, useStore } from "zustand";
import { AlertCircle, LockKeyhole, X } from "lucide-react";
import { TouchSelection } from "../components/Toolbar/TouchSelection";
import { touchSelectionStoreOf } from "../components/Toolbar/touch/touchSelectionState";
import { useActiveTool, useBoard, useSelection } from "../hooks";
import { BOARD_TO_CONTAINER } from "../constants/map";
import { HANDWRITE_TOOL_ID, SELECT_TOOL_ID } from "../constants/tools";
import { stopCanvasEvents } from "../chrome";
import { useWhiteboardI18n } from "../i18n";
import { Dock, SelectionBar, type Layout, type Panel } from "./Dock";
import { InkPreview, PendingPreview } from "./Painted";
import { installInput, type Feedback } from "./input";
import { readPreferences, remember, type Mode, type Preferences } from "./preferences";
import { brushFor, type InkInput } from "./model";
import { brushForTool, checkShortLine, usesContour } from "@tau/ink";
import useTheme from "../hooks/useTheme";
import { colorOf } from "./preferences";

import { failedInputs, stored } from "./failed-inputs";
function exportDraft(input: InkInput[]) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(input)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = "ink-" + input[0].id + ".json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function InkLayer({ readonly }: { readonly: boolean }) {
  const board = useBoard(),
    activeTool = useActiveTool(),
    selection = useSelection();
  const viewport = useSyncExternalStore(board.subscribe, () => board.viewPort);
  const children = useSyncExternalStore(board.subscribe, () => board.children);
  const ink = board.document?.ink;
  if (!ink) return null;
  return (
    <InkControls
      key={JSON.stringify([ink.model.binding.options.inkDraftScope, ink.model.page])}
      {...{ ink, board, activeTool, readonly, viewport, children, selection }}
    />
  );
}
function InkControls({
  ink,
  board,
  activeTool,
  readonly,
  viewport,
  children,
  selection,
}: {
  ink: import("./workspace").InkWorkspace;
  board: ReturnType<typeof useBoard>;
  activeTool: string;
  readonly: boolean;
  viewport: import("../types").ViewPort;
  children: import("../types").BoardElement[];
  selection: ReturnType<typeof useSelection>;
}) {
  const { model } = ink,
    { t } = useWhiteboardI18n();
  const { isDark } = useTheme();
  const [prefs, setPrefs] = useState(() => readPreferences(model.binding.touchControls));
  const [mode, setMode] = useState<Mode>(prefs.last);
  const [panel, open] = useState<Panel>(null);
  const [append, setAppend] = useState(false);
  // 笔尖位置与临时路径每帧变化，只有移动选区的开始和结束需要更新工具栏。
  const [feedback] = useState(() => createStore<Feedback>(() => ({})));
  const draw = useCallback((value: Feedback) => feedback.setState(value, true), [feedback]);
  const [error, setError] = useState("");
  const scope = model.binding.options.inkDraftScope ?? model.binding.options.documentId ?? "";
  const queue = useMemo(() => failedInputs(scope, model.page), [scope, model.page]);
  const { drafts, volatile } = useSyncExternalStore(queue.subscribe, queue.current);
  const pending = drafts.length > 0;
  const [later, setLater] = useState(false);
  const [legacy, setLegacy] = useState(() =>
    model.binding.model.doc.share.has("meta")
      ? []
      : stored(
          "tau:ink-draft:" + JSON.stringify([model.binding.options.documentId, model.page]),
          model.page
        )
  );
  const { zoom, minX, minY } = viewport;
  const surface = useRef<HTMLDivElement>(null);
  const controller = useRef<ReturnType<typeof installInput> | null>(null);
  const active = activeTool === HANDWRITE_TOOL_ID && !readonly;
  const touch = useMemo(() => matchMedia("(pointer: coarse)"), []);
  const tablet = useSyncExternalStore(
    cb => {
      touch.addEventListener("change", cb);
      return () => touch.removeEventListener("change", cb);
    },
    () => touch.matches
  );
  const layout: Layout = model.binding.touchControls
    ? "tablet"
    : viewport.width * zoom < 760
      ? "compact"
      : tablet
        ? "tablet"
        : "desktop";
  const packs = model.blocks.packs;
  const status = useSyncExternalStore(packs.subscribe, () => packs.status);
  const waiting = useStore(model.building) && status !== "failed" ? "loading" : status;
  const loading = !readonly && waiting === "loading";
  const selected = useMemo(() => {
    const entries = selection?.selectedElements ?? [];
    if (
      waiting !== "ready" ||
      !entries.length ||
      entries.some(e => e.type !== "handwrite" || model.blocks.waiting(e.id))
    )
      return [];
    const ids = new Set(entries.map(e => e.id));
    const selected = model.selected(ids);
    return selected.length === entries.length ? selected : [];
  }, [selection, model, waiting]);
  const invalid = useMemo(
    () => waiting !== "ready" || model.hasUnavailable(children),
    [children, model, waiting]
  );
  function change(patch: Partial<Preferences>) {
    const next = { ...prefs, ...patch };
    remember(next);
    setPrefs(next);
    draw({});
  }
  function select(ids: string[]) {
    board.extensions?.api.select(ids);
    setAppend(false);
  }
  function choose(next: Mode) {
    if (readonly) return;
    controller.current?.cancelErase();
    open(null);
    setMode(next);
    draw({});
    setAppend(false);
    if (next !== "eraser" && next !== "lasso") change({ last: next });
    if (next !== "lasso" || !active) select([]);
    if (!active) board.setActiveTool(HANDWRITE_TOOL_ID);
  }
  const failed = useCallback(
    (reason: unknown, draft?: InkInput) => {
      setError(reason instanceof Error ? reason.message : String(reason));
      if (!draft) return;
      setLater(false);
      queue.append(draft);
    },
    [queue]
  );
  function retry() {
    if (!pending || !board.captureSubmission()()) return;
    const saved = new Set<string>();
    try {
      for (const draft of queue.current().drafts) {
        if (
          !model.blocks.hasKey(draft.id) &&
          !model.binding.model.readElementIdentity(draft.id, { includeRemoved: true })
        )
          model.save(draft);
        saved.add(draft.id);
      }
      setError("");
    } catch (error) {
      failed(error);
    } finally {
      queue.remove(saved);
    }
  }
  const input = {
    mode,
    prefs,
    selection: selected,
    append,
    blocked: (pending && !later) || invalid,
    dismiss: () => open(null),
    back: () => choose(prefs.last),
    previewCuts: ink.previewCuts,
    select,
    draw,
    failed,
  };
  const current = useRef(input);
  useLayoutEffect(() => {
    current.current = input;
  });
  useLayoutEffect(() => {
    const el = surface.current;
    if (!active || !el) return;
    const session = installInput(el, board, model, () => current.current);
    controller.current = session;
    return () => {
      controller.current = null;
      session.dispose();
    };
  }, [board, active, model, invalid]);
  const blocked = input.blocked;
  useLayoutEffect(() => {
    const element = surface.current;
    if (
      !ink.attachPen ||
      !element ||
      !active ||
      blocked ||
      panel ||
      mode === "eraser" ||
      mode === "lasso"
    )
      return;
    const style = prefs.pens[mode];
    const brush = brushForTool(brushFor(mode, style), mode);
    const page = model.page;
    const rgb = Number.parseInt(colorOf(style.color, isDark).replace("#", ""), 16);
    if (!Number.isFinite(rgb)) return;
    let start: { minX: number; minY: number; canCommit: () => boolean } | undefined;
    const release = ink.attachPen({
      element,
      brush,
      zoom,
      rgb,
      alpha: style.opacity,
      refine: usesContour(brush.mode, mode),
      checkShortLine: checkShortLine(brush.mode, mode),
      finger(sample) {
        controller.current?.finger(sample);
      },
      contact(down) {
        if (down) {
          const { minX, minY } = board.viewPort;
          start = { minX, minY, canCommit: board.captureWriteSession() };
        }
        controller.current?.contact(down);
      },
      commit(samples) {
        if (!start) return false;
        const { minX, minY, canCommit } = start;
        start = undefined;
        // 只把相对坐标转一次画布位置。保留原始压力与时间，由共享引擎统一结算。
        const x = samples[0],
          y = samples[1];
        const rows = new Array<number>(samples.length);
        let hasPressure = false;
        for (let i = 0; i < samples.length; i += 4) {
          const pressure = samples[i + 2];
          rows[i] = samples[i] - x;
          rows[i + 1] = samples[i + 1] - y;
          // 原生的 -1 表示此点没有压力，文档只接受归一化压力值。
          rows[i + 2] = pressure === -1 ? 0.5 : pressure;
          rows[i + 3] = samples[i + 3];
          if (pressure !== -1) hasPressure = true;
        }
        const draft: InkInput = {
          id: crypto.randomUUID(),
          page,
          style,
          tool: mode,
          pen: hasPressure,
          origin: [minX + x, minY + y],
          rows,
        };
        try {
          if (!canCommit() || page !== model.page) throw new Error("页面或写入权限已变化");
          model.save(draft);
          return true;
        } catch (error) {
          // 迟到的抬笔只能进落笔时的页面队列。
          failed(error, draft);
          return false;
        }
      },
    });
    return release;
  }, [ink, active, blocked, panel, mode, prefs, model, board, zoom, isDark, failed]);
  useEffect(() => {
    const root = BOARD_TO_CONTAINER.get(board);
    if (!root) return;
    root.dataset.inkLayout = layout;
    // 避免画布每次增删 SVG 节点都触发整张白板的 :has() 样式失效。
    const sheet =
      prefs.left && tablet
        ? root.parentElement?.closest<HTMLElement>(".wb-sheet-area, [data-whiteboard-root]")
        : null;
    if (sheet?.classList.contains("wb-sheet-area")) sheet.dataset.inkLeft = "";
    return () => {
      delete root.dataset.inkLayout;
      if (sheet?.classList.contains("wb-sheet-area")) delete sheet.dataset.inkLeft;
    };
  }, [board, layout, prefs.left, tablet]);
  useEffect(() => {
    if (!volatile) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [volatile]);
  useLayoutEffect(() => {
    open(null);
    draw({});
    setAppend(false);
    if (active && board.selection.selectedElements.length) board.extensions?.api.select([]);
    if (activeTool === SELECT_TOOL_ID) setMode(current.current.prefs.last);
  }, [board, active, activeTool, draw]);
  useEffect(() => {
    if (!panel) return;
    const dismiss = (event: PointerEvent) => {
      if (
        event.target instanceof Element &&
        !event.target.closest(".wb-ink button,.wb-ink .tau-popover,.wb-ink .sel-legacy-note")
      )
        open(null);
    };
    window.addEventListener("pointerdown", dismiss, true);
    return () => window.removeEventListener("pointerdown", dismiss, true);
  }, [panel]);
  useLayoutEffect(() => {
    ink.editSelection = (targets, next) => {
      if (!board.captureSubmission()()) {
        failed(t(board.readonly ? "ink.readonly" : "ink.invalid"));
        return;
      }
      try {
        model.change(targets, next);
        setError("");
        open(null);
        if (next === "delete") select([]);
      } catch (error) {
        failed(error);
      }
    };
    ink.dismissPanel = () => {
      if (panel) {
        open(null);
        return true;
      }
      const touchState = touchSelectionStoreOf(board).getState();
      if (touchState.panel) {
        touchState.setPanel(null);
        return true;
      }
      if (touchState.multi) {
        touchState.setMulti(false);
        return true;
      }
      return false;
    };
    ink.keyDown = e => {
      if (
        readonly ||
        board.isEditingElements.length ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        e.shiftKey
      )
        return false;
      const key = e.key.toLowerCase();
      if (e.repeat && ["e", "p", "l", "1", "2", "3"].includes(key) && active) return true;
      if (key === "escape" && panel) open(null);
      else if (!active) return false;
      else if (key === "escape" && selected.length) select([]);
      else if (key === "escape" || key === "v") board.setActiveTool(SELECT_TOOL_ID);
      else if (key === "p" || (key === "e" && mode === "eraser")) choose(prefs.last);
      else if (key === "e") choose("eraser");
      else if (key === "l") choose("lasso");
      else if (key === "1" || key === "2" || key === "3")
        choose(key === "1" ? "pen" : key === "2" ? "mono" : "high");
      else return false;
      e.preventDefault();
      e.stopPropagation();
      return true;
    };
    return () => {
      ink.editSelection = undefined;
      ink.dismissPanel = undefined;
      ink.keyDown = undefined;
    };
  });
  useLayoutEffect(() => {
    if (!active || mode !== "eraser" || invalid) return;
    ink.erasing(true);
    return () => ink.erasing(false);
  }, [ink, active, mode, invalid]);
  const moving = useStore(feedback, state => !!state.move);
  useLayoutEffect(() => {
    if (!moving || !selected.length) return;
    const ids = new Set(selected.map(t => t.node.id));
    const items = Array.from(
      BOARD_TO_CONTAINER.get(board)?.querySelectorAll<SVGGraphicsElement>("[data-wb-stroke]") ?? []
    ).filter(el => ids.has(el.dataset.wbStroke ?? ""));
    for (const el of items) el.style.visibility = "hidden";
    return () => {
      for (const el of items) el.style.removeProperty("visibility");
    };
  }, [moving, selected, board, children]);
  const transform = `scale(${zoom}) translate(${-minX} ${-minY})`;
  return (
    <div
      className={"wb-ink " + layout}
      onKeyDownCapture={e => {
        if (e.key === "Escape" && panel) {
          e.stopPropagation();
          e.preventDefault();
          open(null);
          BOARD_TO_CONTAINER.get(board)?.focus({ preventScroll: true });
        }
      }}
      onMouseDownCapture={e => {
        if (e.target instanceof Element && e.target.closest("button")) {
          e.preventDefault();
          BOARD_TO_CONTAINER.get(board)?.focus({ preventScroll: true });
        }
      }}
    >
      {/* 准备期间可以选笔。输入面和选区操作仍等原件就绪并通过逐笔校验。 */}
      {!readonly && (!invalid || loading) && (
        <Dock {...{ model, layout, active, mode, prefs, panel, open, change, choose, loading }} />
      )}
      {/* 触屏宿主会提示具体的只读原因，原件异常仍由笔迹层处理。 */}
      {((readonly && !model.binding.touchControls) || invalid) && (
        <div className={"ink-notice " + (loading ? "ink-loading" : "ink-readonly")} role="status">
          <LockKeyhole size={15} />
          {waiting === "loading" ? t("ink.loading") : t(invalid ? "ink.invalid" : "ink.readonly")}
          {waiting === "failed" && (
            <button type="button" onClick={packs.retry}>
              {t("ink.retryLoad")}
            </button>
          )}
        </div>
      )}
      {active && !invalid && (
        <div
          className={"ink-input " + mode}
          data-ink-input={mode}
          ref={surface}
          onMouseDown={e => {
            if (e.button === 0) e.stopPropagation();
          }}
          onClick={e => e.stopPropagation()}
          onDoubleClick={e => e.stopPropagation()}
        >
          <svg width="100%" height="100%" aria-hidden>
            <g transform={transform}>
              <InkPreview
                feedback={feedback}
                selection={selected}
                whole={prefs.whole}
                zoom={zoom}
              />
            </g>
          </svg>
        </div>
      )}
      {model.binding.touchControls &&
        !readonly &&
        !invalid &&
        !panel &&
        activeTool === SELECT_TOOL_ID && <TouchSelection compact={viewport.width * zoom < 600} />}
      {!readonly &&
        !invalid &&
        (!model.binding.touchControls || active) &&
        selected.length > 0 &&
        !moving && (
          <SelectionBar
            {...{
              selection: selected,
              layout,
              active,
              panel,
              open,
              add: append,
              setAdd: setAppend,
            }}
            edit={next => ink.editSelection?.(selected, next)}
          />
        )}
      {pending && (
        <svg className="ink-pending-preview" aria-hidden width="100%" height="100%">
          <g transform={transform}>
            {drafts.map(draft => (
              <PendingPreview key={draft.id} draft={draft} model={model} />
            ))}
          </g>
        </svg>
      )}
      {!pending && !error && legacy.length > 0 && (
        <div className="ink-notice ink-error" role="status" {...stopCanvasEvents}>
          {t("ink.legacy")}
          <button type="button" onClick={() => exportDraft(legacy)}>
            {t("ink.download")}
          </button>
          <button type="button" aria-label={t("ink.close")} onClick={() => setLegacy([])}>
            <X size={14} />
          </button>
        </div>
      )}
      {(pending || error) && (
        <div className="ink-notice ink-error" role="status" {...stopCanvasEvents}>
          <AlertCircle size={15} />
          {pending ? t("ink.pending", { count: drafts.length }) : error}
          {pending && later ? (
            <button type="button" onClick={() => setLater(false)}>
              {t("ink.recover")}
            </button>
          ) : pending ? (
            <>
              <button type="button" disabled={readonly} onClick={retry}>
                {t("ink.retry")}
              </button>
              <button type="button" disabled={volatile} onClick={() => setLater(true)}>
                {t("ink.later")}
              </button>
              <button type="button" onClick={() => exportDraft(drafts)}>
                {t("ink.download")}
              </button>
              {volatile && t("ink.volatile")}
            </>
          ) : (
            <button type="button" aria-label={t("ink.close")} onClick={() => setError("")}>
              <X size={14} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { selectionActions, type ActionItem } from "./touch/selectionActions";
import { Lock, LockOpen, PanelRight, SquareCheckBig, X } from "lucide-react";
import { stopCanvasEvents } from "../../chrome";
import { useBoard, useSelection } from "../../hooks";
import useTheme from "../../hooks/useTheme";
import { useWhiteboardI18n } from "../../i18n";
import type { BoardElement, MindNodeElement } from "../../types";
import { dropSelectedDescendants } from "../../utils";
import { FloatingTouchBar } from "../AttributeSetter/FloatingAttrBar";
import { AdditiveCheckOverlay } from "./touch/AdditiveCheckOverlay";
import { TouchMindPanel, type MindPreviewActions } from "./touch/TouchMindPanel";
import { TouchAlignPanel, TouchMorePanel } from "./touch/TouchMorePanel";
import { TouchStylePanel } from "./touch/TouchStylePanel";
import {
  touchSelectionStoreOf,
  useTouchSelectionStore,
  useSelectionPanel,
  selectionLocked,
  selectedMindRoot,
  type TouchSubPanel,
} from "./touch/touchSelectionState";

function useIsPhoneHost(fallbackCompact: boolean, hasHostInsert: boolean) {
  const mq = useMemo(
    () =>
      hasHostInsert && typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(max-width: 599.98px)")
        : null,
    [hasHostInsert]
  );
  return useSyncExternalStore(
    useMemo(
      () => (cb: () => void) => {
        mq?.addEventListener("change", cb);
        return () => mq?.removeEventListener("change", cb);
      },
      [mq]
    ),
    () => (mq ? mq.matches : fallbackCompact),
    () => fallbackCompact
  );
}

function InspectorBody({
  elements,
  panel,
  compact,
  docked,
  onClose,
  bindMindActions,
}: {
  elements: BoardElement[];
  panel: TouchSubPanel;
  compact: boolean;
  docked: boolean;
  onClose(): void;
  bindMindActions?: (actions: MindPreviewActions | null) => void;
}) {
  const board = useBoard();
  const { t } = useWhiteboardI18n();
  if (!elements.length) {
    return (
      <p className="text-ink-3 py-4 text-[12.5px] leading-relaxed">{t("touch.emptyInspector")}</p>
    );
  }
  if (selectionLocked(board, elements)) {
    return (
      <div className="touch-panel-section">
        <div className="touch-section-head">
          <span>{t("touch.lockedBadge")}</span>
        </div>
        <button
          type="button"
          className="touch-row-action"
          onClick={() => void board.extensions?.execute("tau.selection.toggle-lock")}
        >
          <LockOpen size={16} />
          <span>{t("touch.unlockEdit")}</span>
        </button>
      </div>
    );
  }
  const root = selectedMindRoot(board, elements);
  const activePanel: Exclude<TouchSubPanel, null> =
    panel ??
    (root
      ? "mind-theme"
      : elements.length > 1 && elements.some(el => el.type !== "handwrite")
        ? "align"
        : "style");

  if ((activePanel === "mind-layout" || activePanel === "mind-theme") && root) {
    return (
      <TouchMindPanel
        key={root.id}
        element={elements[0] as MindNodeElement}
        tab={activePanel}
        compact={compact}
        docked={docked}
        bindActions={bindMindActions}
      />
    );
  }
  if (activePanel === "align") {
    return <TouchAlignPanel elements={elements} />;
  }
  if (activePanel === "more") {
    return <TouchMorePanel elements={elements} onClose={onClose} />;
  }
  return (
    <TouchStylePanel
      elements={elements}
      mode={activePanel === "endpoints" ? "endpoints" : "style"}
    />
  );
}

/** 宽屏平板右侧纸内停靠选区属性栏（与画布并排，不遮挡顶栏与选中对象） */
export function TouchInspectorDock({ onClose }: { onClose(): void }) {
  const board = useBoard();
  const selection = useSelection();
  const { t } = useWhiteboardI18n();
  const store = touchSelectionStoreOf(board);
  const [mindActions, setMindActions] = useState<MindPreviewActions | null>(null);

  useEffect(() => {
    store.getState().setDocked(true);
    return () => {
      store.getState().setDocked(false);
    };
  }, [store]);

  const selected = useMemo(
    () => dropSelectedDescendants(board, selection?.selectedElements ?? []),
    [board, selection]
  );
  const panel = useSelectionPanel(board, selected);
  const isMind = !!selectedMindRoot(board, selected);
  const effectivePanel = panel ?? (isMind ? "mind-theme" : selected.length > 1 ? "align" : "style");

  return (
    <aside
      className="touch-docked-inspector"
      aria-label={t("touch.dockedTitle")}
      {...stopCanvasEvents}
    >
      <div className="touch-panel-head">
        <div className="flex min-w-0 items-center gap-1.5">
          <h4 className="touch-panel-title">{t("touch.dockedTitle")}</h4>
          {isMind && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-pressed={effectivePanel === "mind-layout"}
                className="touch-mini-chip"
                onClick={() => store.getState().setPanel("mind-layout")}
              >
                {t("touch.layoutTab")}
              </button>
              <button
                type="button"
                aria-pressed={effectivePanel === "mind-theme"}
                className="touch-mini-chip"
                onClick={() => store.getState().setPanel("mind-theme")}
              >
                {t("touch.themeTab")}
              </button>
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {mindActions?.dirty && (
            <button
              type="button"
              className="touch-mini-chip is-solid"
              onClick={() => mindActions.apply()}
            >
              {t("touch.applyPreview")}
            </button>
          )}
          <button
            type="button"
            aria-label={t("touch.undock")}
            className="chrome-btn"
            style={{ width: 30, height: 30 }}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
      </div>
      <div className="touch-panel-body">
        <InspectorBody
          elements={selected}
          panel={panel}
          compact={false}
          docked={true}
          onClose={() => store.getState().setPanel(null)}
          bindMindActions={setMindActions}
        />
      </div>
    </aside>
  );
}

export function TouchSelection({ compact }: { compact: boolean }) {
  const board = useBoard();
  const { t } = useWhiteboardI18n();
  const { isDark } = useTheme();
  const selection = useSelection();
  const store = touchSelectionStoreOf(board);
  const multi = useTouchSelectionStore(board, s => s.multi);
  const docked = useTouchSelectionStore(board, s => s.docked);
  const [mindActions, setMindActions] = useState<MindPreviewActions | null>(null);

  const isPhone = useIsPhoneHost(compact, Boolean(board.document?.onOpenInsert));
  const selected = useMemo(() => {
    const raw = selection?.selectedElements ?? [];
    return raw.length > 1 ? dropSelectedDescendants(board, raw) : raw;
  }, [board, selection]);
  const panel = useSelectionPanel(board, selected);
  const empty = selected.length === 0;

  const allLocked = selectionLocked(board, selected);

  useEffect(() => {
    if (empty || allLocked) {
      const state = store.getState();
      if (state.multi) state.setMulti(false);
      if (state.panel) state.setPanel(null);
    }
  }, [allLocked, empty, store]);

  useEffect(
    () => () => {
      const state = store.getState();
      if (state.multi) state.setMulti(false);
      if (!state.docked && state.panel) state.setPanel(null);
    },
    [store]
  );

  const runtime = board.extensions;
  if (empty || selection?.selectArea || !runtime || board.readonly) return null;

  const { items, badge, swatch } = selectionActions(
    board,
    runtime,
    selected,
    panel,
    allLocked,
    isPhone,
    isDark,
    t
  );
  const renderTile = (item: ActionItem) => (
    <button
      key={item.key}
      type="button"
      disabled={item.disabled}
      aria-pressed={item.pressed}
      className={
        "touch-act-tile" + (item.primary ? " is-primary" : "") + (item.danger ? " is-danger" : "")
      }
      onClick={item.onPress}
    >
      {item.swatch ? (
        <span className="touch-swatch-ring" style={{ background: item.swatch }} />
      ) : (
        item.Icon && <item.Icon strokeWidth={1.85} />
      )}
      <span>{item.label}</span>
    </button>
  );

  const isMindPreview = panel === "mind-layout" || panel === "mind-theme";
  const panelTitle = isMindPreview
    ? t("toolbar.mind")
    : panel === "more"
      ? t("touch.moreTitle")
      : panel === "align"
        ? t("touch.alignTitle")
        : panel === "endpoints"
          ? t("touch.endpoints")
          : t("touch.styleTitle");

  const subPanelView = !docked && !allLocked && panel && (
    <div
      role="dialog"
      aria-label={panelTitle}
      className={"touch-subpanel" + (isPhone ? "" : " is-tablet")}
      {...stopCanvasEvents}
    >
      <div className="touch-panel-head">
        <div className="flex min-w-0 items-center gap-1.5">
          <h4 className="touch-panel-title">{panelTitle}</h4>
          {isMindPreview && (
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                aria-pressed={panel === "mind-layout"}
                className="touch-mini-chip"
                onClick={() => store.getState().setPanel("mind-layout")}
              >
                {t("touch.layoutTab")}
              </button>
              <button
                type="button"
                aria-pressed={panel === "mind-theme"}
                className="touch-mini-chip"
                onClick={() => store.getState().setPanel("mind-theme")}
              >
                {t("touch.themeTab")}
              </button>
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {isMindPreview && mindActions?.dirty && (
            <button
              type="button"
              className="touch-mini-chip is-solid"
              onClick={() => mindActions.apply()}
            >
              {t("touch.applyPreview")}
            </button>
          )}
          {!isPhone && board.document?.onToggleProperties && (
            <button
              type="button"
              aria-label={t("touch.dockRight")}
              title={t("touch.dockRight")}
              className="chrome-btn"
              style={{ width: 30, height: 30 }}
              onClick={() => {
                store.getState().setPanel(panel);
                board.document?.onToggleProperties?.();
              }}
            >
              <PanelRight size={15} />
            </button>
          )}
          <button
            type="button"
            aria-label={t("ink.close")}
            className="chrome-btn"
            style={{ width: 30, height: 30 }}
            onClick={() => store.getState().setPanel(null)}
          >
            <X size={16} />
          </button>
        </div>
      </div>
      <div className="touch-panel-body">
        <InspectorBody
          elements={selected}
          panel={panel}
          compact={isPhone}
          docked={false}
          onClose={() => store.getState().setPanel(null)}
          bindMindActions={setMindActions}
        />
      </div>
    </div>
  );

  if (isPhone) {
    return (
      <>
        {multi && <AdditiveCheckOverlay />}
        {subPanelView}
        <div
          role="toolbar"
          aria-label={t("toolbar.selection")}
          className="touch-phone-sel-dock touch-selection"
          {...stopCanvasEvents}
        >
          <div className="touch-sel-dock-head">
            <span className="touch-sel-badge">
              <i
                className="touch-sel-badge-dot"
                style={{ background: swatch ?? "var(--tau-accent)" }}
              />
              <span className="truncate">{badge}</span>
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              {!allLocked && (
                <button
                  type="button"
                  aria-pressed={multi}
                  className="touch-mini-chip"
                  onClick={() => store.getState().setMulti(!multi)}
                >
                  <SquareCheckBig size={12} />
                  <span>
                    {multi
                      ? t("touch.addSelecting", { count: selected.length })
                      : `+ ${t("touch.addSelect")}`}
                  </span>
                </button>
              )}
              <button
                type="button"
                className="touch-mini-chip"
                onClick={() => {
                  store.getState().setMulti(false);
                  store.getState().setPanel(null);
                  runtime.api.select([]);
                }}
              >
                {t("touch.done")}
              </button>
            </div>
          </div>
          <div
            className="touch-sel-dock-row"
            style={{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }}
          >
            {items.map(renderTile)}
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      {multi && <AdditiveCheckOverlay />}
      {subPanelView}
      <FloatingTouchBar label={t("toolbar.selection")} elements={selected}>
        {allLocked && (
          <span className="text-ink-3 inline-flex flex-col items-center justify-center gap-0.5 px-2 text-[10.5px] font-bold">
            <Lock size={16} />
            <span>{badge}</span>
          </span>
        )}
        {items.map(renderTile)}
        {!allLocked && (
          <>
            <span className="chrome-sep" style={{ height: 28 }} aria-hidden />
            <button
              type="button"
              aria-pressed={multi}
              className="touch-act-tile"
              onClick={() => store.getState().setMulti(!multi)}
            >
              <SquareCheckBig strokeWidth={1.85} />
              <span>
                {multi ? t("touch.addSelecting", { count: selected.length }) : t("touch.addSelect")}
              </span>
            </button>
          </>
        )}
      </FloatingTouchBar>
    </>
  );
}

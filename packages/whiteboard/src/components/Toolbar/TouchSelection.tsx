import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { produce } from "immer";
import {
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  CornerDownRight,
  Ellipsis,
  ExternalLink,
  Group,
  Layers,
  Lock,
  LockOpen,
  MoveUpRight,
  Network,
  Palette,
  PanelRight,
  Pencil,
  Plus,
  Scan,
  Sparkles,
  SquareCheckBig,
  Trash2,
  Ungroup,
  X,
  type LucideIcon,
} from "lucide-react";
import { stopCanvasEvents } from "../../chrome";
import { useBoard, useSelection } from "../../hooks";
import useTheme from "../../hooks/useTheme";
import { useWhiteboardI18n } from "../../i18n";
import type { BoardElement, ColumnElement, FrameElement, MindNodeElement } from "../../types";
import {
  ColumnUtil,
  FrameUtil,
  MindUtil,
  commitElementChanges,
  dropSelectedDescendants,
  getLockTargets,
  isElementLocked,
  isLockedOnBoard,
} from "../../utils";
import { FloatingTouchBar } from "../AttributeSetter/FloatingAttrBar";
import { AdditiveCheckOverlay } from "./touch/AdditiveCheckOverlay";
import { TouchMindPanel, type MindPreviewActions } from "./touch/TouchMindPanel";
import { TouchAlignPanel, TouchMorePanel } from "./touch/TouchMorePanel";
import { TouchStylePanel } from "./touch/TouchStylePanel";
import {
  elementAccentSwatch,
  touchSelectionStoreOf,
  useTouchSelectionStore,
  type TouchSubPanel,
} from "./touch/touchSelectionState";

interface ActionItem {
  key: string;
  label: string;
  Icon?: LucideIcon;
  swatch?: string;
  pressed?: boolean;
  primary?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onPress(): void;
}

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
  const lockTargets = getLockTargets(board, elements);
  const allLocked =
    (lockTargets.length > 0 && lockTargets.every(isElementLocked)) ||
    elements.every(el => isLockedOnBoard(board, el));
  if (allLocked) {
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
  const activePanel: Exclude<TouchSubPanel, null> =
    panel ??
    (elements.every(el => el.type === "mind-node")
      ? "mind-theme"
      : elements.length > 1 && elements.some(el => el.type !== "handwrite")
        ? "align"
        : "style");

  if (
    (activePanel === "mind-layout" || activePanel === "mind-theme") &&
    elements[0].type === "mind-node"
  ) {
    return (
      <TouchMindPanel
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
  const panel = useTouchSelectionStore(board, s => s.panel);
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
  const isMind = selected.length > 0 && selected[0].type === "mind-node";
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
  const panel = useTouchSelectionStore(board, s => s.panel);
  const docked = useTouchSelectionStore(board, s => s.docked);
  const [mindActions, setMindActions] = useState<MindPreviewActions | null>(null);

  const isPhone = useIsPhoneHost(compact, Boolean(board.document?.onOpenInsert));
  const selected = useMemo(() => {
    const raw = selection?.selectedElements ?? [];
    return raw.length > 1 ? dropSelectedDescendants(board, raw) : raw;
  }, [board, selection]);
  const empty = selected.length === 0;

  const lockTargets = getLockTargets(board, selected);
  const allLocked =
    !empty &&
    ((lockTargets.length > 0 && lockTargets.every(isElementLocked)) ||
      selected.every(el => isLockedOnBoard(board, el)));

  useEffect(() => {
    if (empty) {
      if (store.getState().multi) store.getState().setMulti(false);
      if (store.getState().panel) store.getState().setPanel(null);
    } else if (allLocked && store.getState().panel) {
      store.getState().setPanel(null);
    }
  }, [allLocked, empty, store]);

  useEffect(() => {
    return () => {
      board.additiveSelection = false;
    };
  }, [board]);

  const runtime = board.extensions;
  if (empty || selection?.selectArea || !runtime || board.readonly) return null;

  const first = selected[0];
  const single = selected.length === 1;

  const runCmd = (command: string) => {
    if (!runtime.isCommandEnabled(command)) return;
    store.getState().setMulti(false);
    void runtime.execute(command);
  };

  const openPanel = (target: Exclude<TouchSubPanel, null>) => {
    if (docked) {
      store.getState().setPanel(target);
      return;
    }
    store.getState().togglePanel(target);
  };

  const swatch = elementAccentSwatch(board, selected, isDark);
  let badge = t("touch.selectedCount", { count: selected.length });
  const items: ActionItem[] = [];

  if (allLocked) {
    badge = t("touch.lockedBadge");
    items.push({
      key: "unlock",
      label: t("touch.unlockEdit"),
      Icon: LockOpen,
      primary: true,
      onPress: () => runCmd("tau.selection.toggle-lock"),
    });
    if (runtime.isCommandEnabled("tau.clipboard.duplicate")) {
      items.push({
        key: "dup",
        label: t("touch.duplicate"),
        Icon: Copy,
        onPress: () => runCmd("tau.clipboard.duplicate"),
      });
    }
    if (!isPhone) {
      items.push({
        key: "done",
        label: t("touch.done"),
        Icon: Check,
        onPress: () => runtime.api.select([]),
      });
    }
  } else if (selected.every(el => el.type === "handwrite")) {
    const ink = board.document?.ink;
    const inkTargets = ink?.model.selected(new Set(selected.map(el => el.id))) ?? [];
    const faded = inkTargets.length > 0 && inkTargets.every(item => item.view.opacity <= 0.55);
    badge = t("touch.strokeCount", { count: selected.length });
    items.push(
      {
        key: "ink-style",
        label: t("touch.inkStyle"),
        swatch: swatch ?? "var(--tau-ink-1)",
        pressed: panel === "style",
        onPress: () => openPanel("style"),
      },
      {
        key: "ink-alpha",
        label: t(faded ? "touch.inkFaded" : "touch.inkSolid"),
        Icon: Sparkles,
        pressed: faded,
        onPress: () => {
          if (ink && inkTargets.length) {
            ink.model.change(inkTargets, { opacity: faded ? 1 : 0.5 });
          }
        },
      }
    );
    if (runtime.isCommandEnabled("tau.clipboard.duplicate")) {
      items.push({
        key: "dup",
        label: t("touch.duplicate"),
        Icon: Copy,
        onPress: () => runCmd("tau.clipboard.duplicate"),
      });
    }
    items.push(
      {
        key: "del",
        label: t("touch.delete"),
        Icon: Trash2,
        danger: true,
        onPress: () => runCmd("tau.selection.delete"),
      },
      {
        key: "more",
        label: t("touch.more"),
        Icon: Ellipsis,
        pressed: panel === "more",
        onPress: () => openPanel("more"),
      }
    );
  } else if (!single) {
    const allMind = selected.every(el => el.type === "mind-node");
    if (allMind) {
      badge = t("touch.mindSiblings", { count: selected.length });
      items.push(
        {
          key: "summary",
          label: t("touch.summary"),
          Icon: Group,
          primary: true,
          disabled: !runtime.isCommandEnabled("tau.mind.multi.mod-shift-s"),
          onPress: () => runCmd("tau.mind.multi.mod-shift-s"),
        },
        {
          key: "boundary",
          label: t("touch.boundary"),
          Icon: Scan,
          disabled: !runtime.isCommandEnabled("tau.mind.multi.mod-shift-b"),
          onPress: () => runCmd("tau.mind.multi.mod-shift-b"),
        },
        {
          key: "del",
          label: t("touch.delete"),
          Icon: Trash2,
          danger: true,
          onPress: () => runCmd("tau.selection.delete"),
        },
        {
          key: "more",
          label: t("touch.more"),
          Icon: Ellipsis,
          pressed: panel === "more",
          onPress: () => openPanel("more"),
        }
      );
    } else {
      const canUngroup = runtime.isCommandEnabled("tau.selection.ungroup");
      const canGroup = runtime.isCommandEnabled("tau.selection.group");
      items.push({
        key: "align",
        label: t("touch.alignArrange"),
        Icon: Layers,
        pressed: panel === "align",
        onPress: () => openPanel("align"),
      });
      if (canUngroup || canGroup) {
        items.push({
          key: "group",
          label: t(canUngroup ? "menus.edit.ungroup" : "menus.edit.group"),
          Icon: canUngroup ? Ungroup : Group,
          primary: !canUngroup,
          onPress: () => runCmd(canUngroup ? "tau.selection.ungroup" : "tau.selection.group"),
        });
      }
      items.push(
        {
          key: "style",
          label: t("touch.batchStyle"),
          Icon: Palette,
          pressed: panel === "style",
          onPress: () => openPanel("style"),
        },
        {
          key: "del",
          label: t("touch.delete"),
          Icon: Trash2,
          danger: true,
          onPress: () => runCmd("tau.selection.delete"),
        },
        {
          key: "more",
          label: t("touch.more"),
          Icon: Ellipsis,
          pressed: panel === "more",
          onPress: () => openPanel("more"),
        }
      );
    }
  } else if (first.type === "mind-node") {
    const mindNode = first as MindNodeElement;
    const isRoot = MindUtil.isRoot(mindNode);
    badge = t(isRoot ? "touch.mindRoot" : "touch.mindBranch");
    if (isRoot) {
      items.push(
        {
          key: "child",
          label: t("menus.mind.child"),
          Icon: CornerDownRight,
          primary: true,
          disabled: !runtime.isCommandEnabled("tau.mind.key.tab"),
          onPress: () => runCmd("tau.mind.key.tab"),
        },
        {
          key: "layout",
          label: t("touch.mindLayout"),
          Icon: Network,
          pressed: panel === "mind-layout",
          onPress: () => openPanel("mind-layout"),
        },
        {
          key: "theme",
          label: t("touch.mindTheme"),
          Icon: Palette,
          pressed: panel === "mind-theme",
          onPress: () => openPanel("mind-theme"),
        },
        {
          key: "edit",
          label: t("touch.editText"),
          Icon: Pencil,
          onPress: () => board.emit("tau.mind.edit", mindNode.id),
        },
        {
          key: "more",
          label: t("touch.more"),
          Icon: Ellipsis,
          pressed: panel === "more",
          onPress: () => openPanel("more"),
        }
      );
    } else {
      const linked = Boolean(mindNode.contentId);
      items.push(
        {
          key: "child",
          label: t("menus.mind.child"),
          Icon: CornerDownRight,
          primary: true,
          disabled: !runtime.isCommandEnabled("tau.mind.key.tab"),
          onPress: () => runCmd("tau.mind.key.tab"),
        },
        {
          key: "sibling",
          label: t("touch.sibling"),
          Icon: Plus,
          disabled: !runtime.isCommandEnabled("tau.mind.key.enter"),
          onPress: () => runCmd("tau.mind.key.enter"),
        },
        {
          key: "edit",
          label: t("touch.editText"),
          Icon: Pencil,
          onPress: () => board.emit("tau.mind.edit", mindNode.id),
        },
        {
          key: "note",
          label: t(linked ? "touch.openNote" : "touch.linkNote"),
          Icon: BookOpen,
          pressed: linked,
          onPress: () => {
            if (linked) board.emit("tau.note.open", mindNode.contentId, mindNode.contentTitle);
            else board.emit("tau.mind.select-note", mindNode.id);
          },
        },
        {
          key: "more",
          label: t("touch.more"),
          Icon: Ellipsis,
          pressed: panel === "more",
          onPress: () => openPanel("more"),
        }
      );
    }
  } else if (first.entity || first.source?.entity || first.type === "webview") {
    const isPdf = first.entityRef?.kind === "pdf";
    badge = t(first.type === "excerpt" ? "touch.typeExcerpt" : "touch.typeDoc");
    if (board.document?.onOpenSource) {
      items.push({
        key: "open",
        label: t("touch.openSource"),
        Icon: ExternalLink,
        primary: true,
        onPress: () => board.document?.onOpenSource?.(first),
      });
    }
    if (isPdf) {
      items.push(
        {
          key: "prev",
          label: t("touch.prevPage"),
          Icon: ChevronLeft,
          onPress: () => runCmd("tau.document.page-prev"),
        },
        {
          key: "next",
          label: t("touch.nextPage"),
          Icon: ChevronRight,
          onPress: () => runCmd("tau.document.page-next"),
        }
      );
    } else if (runtime.api.getShortcut("tau.document.related")) {
      items.push({
        key: "related",
        label: t("touch.related"),
        Icon: Sparkles,
        onPress: () => runCmd("tau.document.related"),
      });
    } else {
      items.push({
        key: "style",
        label: t("touch.style"),
        Icon: Palette,
        pressed: panel === "style",
        onPress: () => openPanel("style"),
      });
    }
    if (runtime.isCommandEnabled("tau.clipboard.duplicate")) {
      items.push({
        key: "dup",
        label: t("touch.duplicate"),
        Icon: Copy,
        onPress: () => runCmd("tau.clipboard.duplicate"),
      });
    }
    if (!isPdf) {
      items.push({
        key: "del",
        label: t("touch.delete"),
        Icon: Trash2,
        danger: true,
        onPress: () => runCmd("tau.selection.delete"),
      });
    }
    items.push({
      key: "more",
      label: t("touch.more"),
      Icon: Ellipsis,
      pressed: panel === "more",
      onPress: () => openPanel("more"),
    });
  } else if (first.type === "arrow") {
    badge = t("touch.typeArrow");
    items.push(
      {
        key: "style",
        label: t("touch.lineStyle"),
        swatch: swatch ?? "var(--tau-ink-1)",
        pressed: panel === "style",
        onPress: () => openPanel("style"),
      },
      {
        key: "ends",
        label: t("touch.endpoints"),
        Icon: MoveUpRight,
        pressed: panel === "endpoints",
        onPress: () => openPanel("endpoints"),
      },
      {
        key: "label",
        label: t("touch.label"),
        Icon: Pencil,
        onPress: () => board.emit("internal:edit-text", first.id),
      },
      {
        key: "del",
        label: t("touch.delete"),
        Icon: Trash2,
        danger: true,
        onPress: () => runCmd("tau.selection.delete"),
      },
      {
        key: "more",
        label: t("touch.more"),
        Icon: Ellipsis,
        pressed: panel === "more",
        onPress: () => openPanel("more"),
      }
    );
  } else if (first.type === "frame") {
    badge = t("touch.typeFrame");
    items.push(
      {
        key: "style",
        label: t("touch.style"),
        swatch: swatch ?? "var(--tau-accent)",
        pressed: panel === "style",
        onPress: () => openPanel("style"),
      },
      {
        key: "fit",
        label: t("touch.fitContent"),
        Icon: Scan,
        onPress: () => {
          const frame = first as FrameElement;
          const b = FrameUtil.calculateFrameFitBounds(board, frame);
          commitElementChanges(
            board,
            [
              produce(frame, d => {
                d.x = b.x;
                d.y = b.y;
                d.width = b.width;
                d.height = b.height;
              }),
            ],
            [frame]
          );
        },
      },
      {
        key: "dup",
        label: t("touch.duplicate"),
        Icon: Copy,
        onPress: () => runCmd("tau.clipboard.duplicate"),
      },
      {
        key: "del",
        label: t("touch.delete"),
        Icon: Trash2,
        danger: true,
        onPress: () => runCmd("tau.selection.delete"),
      },
      {
        key: "more",
        label: t("touch.more"),
        Icon: Ellipsis,
        pressed: panel === "more",
        onPress: () => openPanel("more"),
      }
    );
  } else if (first.type === "column") {
    const col = first as ColumnElement;
    badge = t("touch.typeColumn");
    items.push(
      {
        key: "style",
        label: t("touch.style"),
        swatch: swatch ?? "var(--tau-line-1)",
        pressed: panel === "style",
        onPress: () => openPanel("style"),
      },
      {
        key: "fold",
        label: t(col.collapsed ? "menus.mind.expand" : "menus.mind.collapse"),
        Icon: col.collapsed ? ChevronsUpDown : ChevronsDownUp,
        onPress: () => ColumnUtil.toggleCollapsed(board, col),
      },
      {
        key: "dup",
        label: t("touch.duplicate"),
        Icon: Copy,
        onPress: () => runCmd("tau.clipboard.duplicate"),
      },
      {
        key: "del",
        label: t("touch.delete"),
        Icon: Trash2,
        danger: true,
        onPress: () => runCmd("tau.selection.delete"),
      },
      {
        key: "more",
        label: t("touch.more"),
        Icon: Ellipsis,
        pressed: panel === "more",
        onPress: () => openPanel("more"),
      }
    );
  } else {
    const canEditText = first.type === "geometry" || first.type === "richtext";
    badge = t(
      first.type === "geometry"
        ? "touch.typeShape"
        : first.type === "richtext"
          ? "touch.typeNote"
          : first.type === "image"
            ? "touch.typeImage"
            : "touch.typeMedia"
    );
    items.push({
      key: "style",
      label: t("touch.style"),
      swatch,
      Icon: swatch ? undefined : Palette,
      pressed: panel === "style",
      onPress: () => openPanel("style"),
    });
    if (canEditText) {
      items.push({
        key: "edit",
        label: t(first.type === "richtext" ? "touch.editNote" : "touch.editText"),
        Icon: Pencil,
        primary: first.type === "richtext",
        onPress: () => board.emit("internal:edit-text", first.id),
      });
    }
    if (runtime.isCommandEnabled("tau.clipboard.duplicate")) {
      items.push({
        key: "dup",
        label: t("touch.duplicate"),
        Icon: Copy,
        onPress: () => runCmd("tau.clipboard.duplicate"),
      });
    }
    items.push(
      {
        key: "del",
        label: t("touch.delete"),
        Icon: Trash2,
        danger: true,
        onPress: () => runCmd("tau.selection.delete"),
      },
      {
        key: "more",
        label: t("touch.more"),
        Icon: Ellipsis,
        pressed: panel === "more",
        onPress: () => openPanel("more"),
      }
    );
  }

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

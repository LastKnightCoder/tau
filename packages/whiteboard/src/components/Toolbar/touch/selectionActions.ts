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
  LockOpen,
  MoveUpRight,
  Network,
  Palette,
  Pencil,
  Plus,
  Scan,
  Sparkles,
  Trash2,
  Ungroup,
  type LucideIcon,
} from "lucide-react";
import type {
  Board,
  BoardElement,
  ColumnElement,
  FrameElement,
  MindNodeElement,
} from "../../../types";
import { ColumnUtil, MindUtil } from "../../../utils";
import type { useWhiteboardI18n } from "../../../i18n";
import {
  elementAccentSwatch,
  fitSelectedFrame,
  touchSelectionStoreOf,
  type TouchSubPanel,
} from "./touchSelectionState";

export interface ActionItem {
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

export function selectionActions(
  board: Board,
  runtime: NonNullable<Board["extensions"]>,
  selected: BoardElement[],
  panel: TouchSubPanel,
  allLocked: boolean,
  isPhone: boolean,
  isDark: boolean,
  t: ReturnType<typeof useWhiteboardI18n>["t"]
) {
  const store = touchSelectionStoreOf(board);
  const first = selected[0];
  const single = selected.length === 1;

  const runCmd = (command: string) => {
    if (!runtime.isCommandEnabled(command)) return;
    store.getState().setMulti(false);
    void runtime.execute(command);
  };

  const openPanel = (target: Exclude<TouchSubPanel, null>) => {
    if (store.getState().docked) {
      store.getState().setPanel(target);
      return;
    }
    store.getState().togglePanel(target);
  };

  const swatch = elementAccentSwatch(board, selected, isDark);
  let badge = t("touch.selectedCount", { count: selected.length });
  const items: ActionItem[] = [];

  const duplicate: ActionItem = {
    disabled: !runtime.isCommandEnabled("tau.clipboard.duplicate"),
    key: "dup",
    label: t("touch.duplicate"),
    Icon: Copy,
    onPress: () => runCmd("tau.clipboard.duplicate"),
  };
  const remove: ActionItem = {
    disabled: !runtime.isCommandEnabled("tau.selection.delete"),
    key: "del",
    label: t("touch.delete"),
    Icon: Trash2,
    danger: true,
    onPress: () => runCmd("tau.selection.delete"),
  };
  const more: ActionItem = {
    key: "more",
    label: t("touch.more"),
    Icon: Ellipsis,
    pressed: panel === "more",
    onPress: () => openPanel("more"),
  };
  if (allLocked) {
    badge = t("touch.lockedBadge");
    items.push({
      key: "unlock",
      label: t("touch.unlockEdit"),
      Icon: LockOpen,
      primary: true,
      onPress: () => runCmd("tau.selection.toggle-lock"),
    });
    if (!duplicate.disabled) {
      items.push(duplicate);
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
        disabled: inkTargets.length !== selected.length,
        label: t("touch.inkStyle"),
        swatch: swatch ?? "var(--tau-ink-1)",
        pressed: panel === "style",
        onPress: () => openPanel("style"),
      },
      {
        key: "ink-alpha",
        disabled: inkTargets.length !== selected.length,
        label: t(faded ? "touch.inkFaded" : "touch.inkSolid"),
        Icon: Sparkles,
        pressed: faded,
        onPress: () => {
          if (ink && inkTargets.length === selected.length) {
            ink.editSelection?.(inkTargets, { opacity: faded ? 1 : 0.5 });
          }
        },
      }
    );
    if (!duplicate.disabled) {
      items.push(duplicate);
    }
    items.push(remove, more);
  } else if (!single) {
    const allMind = selected.every(el => el.type === "mind-node");
    if (allMind) {
      if (runtime.isCommandEnabled("tau.mind.multi.mod-shift-s"))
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
        remove,
        more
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
        remove,
        more
      );
    }
  } else if (first.type === "mind-node") {
    const addChild: ActionItem = {
      key: "child",
      label: t("menus.mind.child"),
      Icon: CornerDownRight,
      primary: true,
      disabled: !runtime.isCommandEnabled("tau.mind.key.tab"),
      onPress: () => runCmd("tau.mind.key.tab"),
    };
    const mindNode = first as MindNodeElement;
    const isRoot = MindUtil.isRoot(mindNode);
    badge = t(isRoot ? "touch.mindRoot" : "touch.mindBranch");
    if (isRoot) {
      items.push(
        addChild,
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
          onPress: () => runCmd("tau.mind.edit"),
        },
        more
      );
    } else {
      const linked = Boolean(mindNode.contentId || first.entity);
      items.push(
        addChild,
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
          onPress: () => runCmd("tau.mind.edit"),
        },
        ...(board.document?.canLinkEntities
          ? [
              {
                key: "note",
                label: t(linked ? "touch.openNote" : "touch.linkNote"),
                Icon: BookOpen,
                pressed: linked,
                onPress: () => {
                  if (linked) board.document?.onOpenSource?.(first);
                  else board.emit("tau.mind.select-note", mindNode.id);
                },
              },
            ]
          : []),
        more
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
    if (!duplicate.disabled) {
      items.push(duplicate);
    }
    if (!isPdf) {
      items.push(remove);
    }
    items.push(more);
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
        onPress: () => board.emit("tau.arrow.description-edit", { id: first.id }),
      },
      remove,
      more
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
        onPress: () => fitSelectedFrame(board, first as FrameElement),
      },
      duplicate,
      remove,
      more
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
      duplicate,
      remove,
      more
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
    if (!duplicate.disabled) {
      items.push(duplicate);
    }
    items.push(remove, more);
  }

  return { items, badge, swatch };
}

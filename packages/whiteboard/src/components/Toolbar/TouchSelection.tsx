import { useEffect, useState } from "react";
import {
  BringToFront,
  ExternalLink,
  Plus,
  CornerDownRight,
  Link2,
  ChevronsUpDown,
  Copy,
  Group,
  Lock,
  LockOpen,
  Pencil,
  SendToBack,
  SlidersHorizontal,
  SquareMousePointer,
  Trash2,
  Ungroup,
} from "lucide-react";
import { useBoard, useSelection } from "../../hooks";
import { stopCanvasEvents } from "../../chrome";
import { getLockTargets, isElementLocked, isLockedOnBoard } from "../../utils";
import { useWhiteboardI18n } from "../../i18n";
import { FloatingTouchBar } from "../AttributeSetter/FloatingAttrBar";

export function TouchSelection({ compact }: { compact: boolean }) {
  const board = useBoard();
  const { t } = useWhiteboardI18n();
  const selection = useSelection();
  const [multi, setMulti] = useState(false);
  const selected = selection?.selectedElements ?? [];
  const empty = !selected.length;
  useEffect(() => {
    if (empty) setMulti(false);
    board.additiveSelection = multi && !empty;
    return () => {
      board.additiveSelection = false;
    };
  }, [board, multi, empty]);
  const runtime = board.extensions;
  if (empty || selection?.selectArea || !runtime || board.readonly) return null;
  const first = selected[0],
    single = selected.length === 1;
  const hasSource =
    single && Boolean(first.entity || first.source?.entity || first.type === "webview");
  const edit =
    single &&
    (first.type === "richtext" || first.type === "geometry") &&
    !isLockedOnBoard(board, first);
  const mind = single && first.type === "mind-node";
  const unlock = getLockTargets(board, selected).every(isElementLocked);
  const ungroup = runtime.isCommandEnabled("tau.selection.ungroup");
  function action(label: string, Icon: typeof Copy, command: string) {
    if (!runtime?.isCommandEnabled(command)) return null;
    return (
      <button
        type="button"
        className="chrome-btn"
        aria-label={label}
        onClick={() => {
          setMulti(false);
          void runtime.execute(command);
        }}
      >
        <Icon />
      </button>
    );
  }
  const actions = (
    <>
      <button
        type="button"
        className="chrome-btn"
        aria-label={t("toolbar.multi")}
        aria-pressed={multi}
        onClick={() => setMulti(!multi)}
      >
        <SquareMousePointer />
      </button>
      {hasSource && board.document?.onOpenSource && (
        <button
          type="button"
          className="chrome-btn"
          aria-label={t("toolbar.openSource")}
          onClick={() => board.document?.onOpenSource?.(first)}
        >
          <ExternalLink />
        </button>
      )}
      {board.document?.onToggleProperties && (
        <button
          type="button"
          className="chrome-btn"
          aria-label={t("toolbar.properties")}
          onClick={() => board.document?.onToggleProperties?.()}
        >
          <SlidersHorizontal />
        </button>
      )}
      {edit && (
        <button
          type="button"
          className="chrome-btn"
          aria-label={t("toolbar.editText")}
          onClick={() => board.emit("internal:edit-text", first.id)}
        >
          <Pencil />
        </button>
      )}
      {mind && (
        <>
          {action(t("toolbar.editText"), Pencil, "tau.mind.edit")}
          {action(t("menus.mind.child"), CornerDownRight, "tau.mind.key.tab")}
          {action(t("menus.mind.nextSibling"), Plus, "tau.mind.key.enter")}
          {action(
            t(first.collapsed ? "menus.mind.expand" : "menus.mind.collapse"),
            ChevronsUpDown,
            "tau.mind.key.mod-"
          )}
          {action(t("menus.mind.relation"), Link2, "tau.mind.key.mod-l")}
        </>
      )}
      {action(
        t("menus.edit.duplicate"),
        Copy,
        mind ? "tau.mind.key.mod-d" : "tau.clipboard.duplicate"
      )}
      {ungroup
        ? action(t("menus.edit.ungroup"), Ungroup, "tau.selection.ungroup")
        : action(t("menus.edit.group"), Group, "tau.selection.group")}
      {action(
        t(unlock ? "menus.edit.unlock" : "menus.edit.lock"),
        unlock ? LockOpen : Lock,
        "tau.selection.toggle-lock"
      )}
      {action(
        t("menus.clipboard.deleteSelected"),
        Trash2,
        mind ? "tau.mind.key.delete" : "tau.selection.delete"
      )}
      {action(t("menus.clipboard.top"), BringToFront, "tau.arrange.order-top")}
      {action(t("menus.clipboard.bottom"), SendToBack, "tau.arrange.order-bottom")}
    </>
  );
  if (mind)
    return (
      <FloatingTouchBar label={t("toolbar.selection")} elements={selected}>
        {actions}
      </FloatingTouchBar>
    );

  const { minY, zoom, height } = board.viewPort;
  let above = Infinity,
    below = -Infinity;
  for (const item of selected) {
    const box = board.getBounds(item);
    if (!box) continue;
    above = Math.min(above, (box.minY - minY) * zoom);
    below = Math.max(below, (box.maxY - minY) * zoom);
  }
  const start = compact ? 64 : 76;
  const end = Math.max(start, height * zoom - (compact ? 148 : 74));
  const rawTop =
    above - 70 >= start
      ? Math.min(end, above - 70)
      : below + 16 <= end
        ? Math.max(start, below + 16)
        : start;
  const clampedTop = `clamp(calc(var(--mobile-safe-top, 0px) + ${start}px), ${Math.round(rawTop)}px, calc(100% - var(--mobile-screen-safe-bottom, 0px) - ${compact ? 156 : 76}px))`;
  return (
    <div
      className="chrome-bar touch-selection"
      style={{ top: clampedTop, left: "50%", transform: "translateX(-50%)" }}
      role="toolbar"
      aria-label={t("toolbar.selection")}
      {...stopCanvasEvents}
    >
      {actions}
    </div>
  );
}

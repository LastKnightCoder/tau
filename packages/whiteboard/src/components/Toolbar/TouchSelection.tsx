import { useEffect, useState } from "react";
import {
  BringToFront,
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
  SquareMousePointer,
  Trash2,
  Ungroup,
} from "lucide-react";
import { useBoard, useSelection } from "../../hooks";
import { stopCanvasEvents } from "../../chrome";
import { getLockTargets, isElementLocked, isLockedOnBoard } from "../../utils";
import { useWhiteboardI18n } from "../../i18n";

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
  const { minY, zoom, height } = board.viewPort;
  let above = Infinity,
    below = -Infinity;
  for (const item of selected) {
    const box = board.getBounds(item);
    if (!box) continue;
    above = Math.min(above, (box.minY - minY) * zoom);
    below = Math.max(below, (box.maxY - minY) * zoom);
  }
  const first = selected[0],
    single = selected.length === 1;
  const edit =
    single &&
    (first.type === "richtext" || first.type === "geometry") &&
    !isLockedOnBoard(board, first);
  const mind = single && first.type === "mind-node";
  const unlock = getLockTargets(board, selected).every(isElementLocked);
  const ungroup = runtime.isCommandEnabled("tau.selection.ungroup");
  const start = compact ? 8 : 76;
  const end = Math.max(start, height * zoom - (compact ? 144 : 64));
  const top =
    above - 70 >= start
      ? Math.min(end, above - 70)
      : below + 16 <= end
        ? Math.max(start, below + 16)
        : start;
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
  return (
    <div
      className="chrome-bar touch-selection"
      style={{ top }}
      role="toolbar"
      aria-label={t("toolbar.selection")}
      {...stopCanvasEvents}
    >
      <button
        type="button"
        className="chrome-btn"
        aria-label={t("toolbar.multi")}
        aria-pressed={multi}
        onClick={() => setMulti(!multi)}
      >
        <SquareMousePointer />
      </button>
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
    </div>
  );
}

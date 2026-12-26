import { useMemo, useSyncExternalStore } from "react";
import { Check } from "lucide-react";
import { stopCanvasEvents } from "../../../chrome";
import { BOARD_TO_CONTAINER } from "../../../constants";
import { useBoard, useSelection, useViewPort } from "../../../hooks";
import { useWhiteboardI18n } from "../../../i18n";
import { SelectTransforms } from "../../../transforms";
import type { BoardElement, MindNodeElement } from "../../../types";
import {
  MindUtil,
  collectGroupMembers,
  expandSelectionByGroup,
  getElementGroupId,
  isLockedOnBoard,
} from "../../../utils";

interface CheckBadgeTarget {
  id: string;
  element: BoardElement;
  left: number;
  top: number;
  selected: boolean;
}

function collectMindNodes(node: MindNodeElement, out: BoardElement[]) {
  out.push(node);
  if (MindUtil.isCollapsed(node)) return;
  node.children.forEach((child, index) => {
    const side = child.direction ?? (index % 2 === 0 ? "right" : "left");
    if ((side === "left" && node.isLeftFold) || (side === "right" && node.isRightFold)) return;
    collectMindNodes(child, out);
  });
}

function collectCandidates(children: readonly BoardElement[], out: BoardElement[]) {
  for (const el of children) {
    if (el.type === "mind-node") {
      collectMindNodes(el as MindNodeElement, out);
      continue;
    }
    out.push(el);
    if ((el.type === "frame" || el.type === "column") && Array.isArray(el.children)) {
      collectCandidates(el.children as BoardElement[], out);
    }
  }
}

/**
 * 开启「+ 加选」模式时，在画布可见元素右上角叠放可直点的 ○ / ● 勾选圆环；
 * 点按圆环直接切换该元素（或其所属组合）的选中状态，点按元素本体仍走画布加选状态机。
 */
export function AdditiveCheckOverlay() {
  const board = useBoard();
  const { t } = useWhiteboardI18n();
  const selection = useSelection();
  const viewPort = useViewPort();
  const container = BOARD_TO_CONTAINER.get(board);

  const selectedIds = useMemo(
    () => new Set((selection?.selectedElements ?? []).map(el => el.id)),
    [selection]
  );

  const cw = container?.clientWidth ?? 0;
  const ch = container?.clientHeight ?? 0;
  const scale = viewPort.width > 0 && cw > 0 ? cw / viewPort.width : viewPort.zoom;
  const children = board.children;
  const previewLayouts = useSyncExternalStore(
    board.mindThemePreviewStore.subscribe,
    () => board.mindThemePreviewStore.getState().layouts
  );

  const badges = useMemo(() => {
    if (cw <= 0 || ch <= 0) return [];
    const candidates: BoardElement[] = [];
    collectCandidates(children, candidates);
    const result: CheckBadgeTarget[] = [];
    for (const el of candidates) {
      if (isLockedOnBoard(board, el) && !selectedIds.has(el.id)) continue;
      let bounds;
      if (el.type === "mind-node") {
        const root = MindUtil.getRoot(board, el as MindNodeElement);
        const node = (root && previewLayouts[root.id]?.nodes.get(el.id)) ?? (el as MindNodeElement);
        bounds = {
          minX: node.x,
          minY: node.y,
          maxX: node.x + node.width,
          maxY: node.y + node.height,
        };
      } else {
        bounds = board.getBounds(el);
      }
      if (!bounds) continue;
      const right = (bounds.maxX - viewPort.minX) * scale;
      const top = (bounds.minY - viewPort.minY) * scale;
      const left = (bounds.minX - viewPort.minX) * scale;
      const bottom = (bounds.maxY - viewPort.minY) * scale;
      if (right < 8 || bottom < 8 || left > cw - 8 || top > ch - 8) continue;
      result.push({
        id: el.id,
        element: el,
        left: Math.min(cw - 28, Math.max(4, right - 14)),
        top: Math.min(ch - 28, Math.max(4, top - 12)),
        selected: selectedIds.has(el.id),
      });
      if (result.length >= 64) break;
    }
    return result;
  }, [board, ch, children, cw, previewLayouts, scale, selectedIds, viewPort.minX, viewPort.minY]);

  if (!badges.length) return null;

  const toggleElement = (target: BoardElement) => {
    let next = expandSelectionByGroup(board, board.selection.selectedElements);
    const groupId = getElementGroupId(target);
    if (groupId && groupId !== board.enteredGroupId) {
      const members = collectGroupMembers(board, groupId);
      const ids = new Set(next.map(el => el.id));
      if (members.every(m => ids.has(m.id))) {
        const drop = new Set(members.map(m => m.id));
        next = next.filter(el => !drop.has(el.id));
      } else {
        const merged = new Map(next.map(el => [el.id, el]));
        members.forEach(m => merged.set(m.id, m));
        next = Array.from(merged.values());
      }
    } else {
      const idx = next.findIndex(el => el.id === target.id);
      next = idx >= 0 ? [...next.slice(0, idx), ...next.slice(idx + 1)] : [...next, target];
    }
    SelectTransforms.updateSelectArea(board, {
      selectArea: null,
      selectedElements: expandSelectionByGroup(board, next),
    });
  };

  return (
    <div className="touch-additive-layer">
      {badges.map(badge => (
        <button
          key={badge.id}
          type="button"
          aria-label={t("touch.addSelect")}
          aria-pressed={badge.selected}
          className={badge.selected ? "touch-add-ring is-checked" : "touch-add-ring"}
          style={{ left: badge.left, top: badge.top }}
          {...stopCanvasEvents}
          onClick={e => {
            e.stopPropagation();
            toggleElement(badge.element);
          }}
        >
          {badge.selected && <Check size={13} strokeWidth={2.8} />}
        </button>
      ))}
    </div>
  );
}

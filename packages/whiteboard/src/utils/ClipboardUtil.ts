import {
  WHITEBOARD_FILE_LIMITS,
  WHITEBOARD_LIMITS,
  type WhiteboardTransfer,
  type TransferElement,
} from "@tau/collaboration";
import { Board, BoardElement, Point } from "../types";
import { isValid } from "./common";
import { sanitizeOrthogonalWaypoints } from "./orthogonalWaypoints";

const CLIPBOARD_SOURCE = "editor-white-board";

// 剪切只检查选区自身能否装进空白板。目标文档剩余额度仍在粘贴时核验。
function canCutTransfer(bundle: WhiteboardTransfer, ids: readonly string[]) {
  const missing = new Set(ids);
  let count = bundle.presentations.reduce((n, s) => n + 1 + s.frames.length, 0);
  function visit(node: TransferElement): boolean {
    if (++count > WHITEBOARD_LIMITS.elements) return false;
    missing.delete(node.id);
    return node.children.every(visit);
  }
  return bundle.pages.every(page => page.elements.every(visit)) && !missing.size;
}

export function exceedsClipboardBudget(text: string) {
  const limit = WHITEBOARD_FILE_LIMITS.data;
  return (
    text.length > limit ||
    (text.length * 3 > limit && new TextEncoder().encode(text).byteLength > limit)
  );
}

export const buildClipboardPayload = (
  board: Board,
  elements: BoardElement[],
  action: "copy" | "cut" = "copy"
): string | null => {
  if (!elements.length) return null;

  if (board.document?.exportTransfer) {
    const ids = elements.map(element => element.id);
    const bundle = board.document.exportTransfer(ids);
    if (action === "cut" && !canCutTransfer(bundle, ids)) return null;
    return JSON.stringify(bundle);
  }

  const clonedElements: BoardElement[] = JSON.parse(JSON.stringify(elements));

  const processedElements = clonedElements
    .map(element => {
      if (typeof element.x === "number" && typeof element.y === "number") {
        return board.moveElement(element, 20, 20);
      }
      // 对于具有 points 数组的元素（如箭头），移动其路径点
      if (element.points && Array.isArray(element.points)) {
        element.points = element.points.map((point: Point) => ({
          x: point.x + 20,
          y: point.y + 20,
        }));
        if (element.type === "arrow" && Array.isArray(element.waypoints)) {
          element.waypoints = sanitizeOrthogonalWaypoints(element.waypoints).map(point => ({
            x: point.x + 20,
            y: point.y + 20,
          }));
        }
        return element;
      }
      return element;
    })
    .filter(isValid);

  if (
    !processedElements.length ||
    (action === "cut" && processedElements.length !== elements.length)
  )
    return null;

  return JSON.stringify({
    source: CLIPBOARD_SOURCE,
    elements: processedElements,
  });
};

// 事件数据存储可能缺失、只读或静默忽略写入。单独的文本摘要不能还原结构。
export function writeClipboardEvent(
  event: ClipboardEvent,
  payload: string,
  plainText: string | null
): boolean {
  const data = event.clipboardData;
  if (!data || !event.cancelable || event.defaultPrevented) return false;
  event.preventDefault();
  event.stopImmediatePropagation();
  try {
    data.setData("application/json", payload);
    data.setData("text/plain", plainText ?? payload);
    return data.getData("application/json") === payload || data.getData("text/plain") === payload;
  } catch {
    return false;
  }
}

/**
 * plainText 缺省时纯文本也写白板 JSON。只能写一种格式的兜底通道（writeText）
 * 始终写白板 JSON，保证粘回白板不丢结构。
 */
export const writeClipboardPayload = async (
  payload: string,
  plainText: string | null = null
): Promise<boolean> => {
  if (!payload) return false;
  const text = plainText ?? payload;

  try {
    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      "write" in navigator.clipboard &&
      typeof window !== "undefined" &&
      typeof window.ClipboardItem !== "undefined"
    ) {
      const clipboardItem = new window.ClipboardItem({
        "application/json": new Blob([payload], {
          type: "application/json",
        }),
        "text/plain": new Blob([text], { type: "text/plain" }),
      });
      await navigator.clipboard.write([clipboardItem]);
      return true;
    }
  } catch (error) {
    console.warn("Failed to write clipboard item", error);
  }

  if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(payload);
      return true;
    } catch (error) {
      console.warn("Failed to write clipboard text", error);
    }
  }

  if (typeof document === "undefined" || typeof document.execCommand !== "function") {
    return false;
  }

  // execCommand 的返回值只表示命令执行，仍须确认这次 copy 事件接收了白板包。
  let written = false;
  const handleCopy = (event: ClipboardEvent) => {
    written = writeClipboardEvent(event, payload, text);
  };
  document.addEventListener("copy", handleCopy, true);
  try {
    return document.execCommand("copy") && written;
  } catch {
    return false;
  } finally {
    document.removeEventListener("copy", handleCopy, true);
  }
};

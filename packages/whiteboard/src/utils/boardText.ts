import type { ContentNode } from "@tau/collaboration";
import type Board from "../Board";
import type { BoardElement } from "../types";
import { BoardUtil } from "./BoardUtil";
import { commitElementChanges, isLockedOnBoard } from "./ElementEditUtil";
import { supportsFontScale } from "./fontScale";
import { textRuns, textMarks, type BoardFont, type BoardTextFormat } from "./textFormat";

export function elementText(element: BoardElement): readonly ContentNode[] {
  if (element.entity || element.contentId || element.entityRef || element.readonly) return [];
  const body =
    element.type === "geometry"
      ? element.text?.content
      : element.type === "arrow"
        ? element.description
        : element.content;
  return Array.isArray(body) ? body : [];
}

function liveTargets(board: Board, targets: readonly BoardElement[]) {
  if (!board.captureSubmission()()) return [];
  return targets.flatMap(target => {
    const el = BoardUtil.getElementById(board, target.id);
    return el && supportsFontScale(el.type) && !isLockedOnBoard(board, el) ? [el] : [];
  });
}

export function changeBoardFont(
  board: Board,
  targets: readonly BoardElement[],
  fontFamily: BoardFont
) {
  const current = liveTargets(board, targets);
  commitElementChanges(
    board,
    current.map(element => {
      const next = { ...element };
      if (fontFamily === "default") delete next.fontFamily;
      else next.fontFamily = fontFamily;
      return next;
    }),
    current
  );
}

export function formatSelectionText(
  board: Board,
  targets: readonly BoardElement[],
  format: Omit<BoardTextFormat, "match">
) {
  const current = liveTargets(board, targets).filter(el => elementText(el).length);
  if (!current.length) return;
  if (board.document) {
    board.document.formatText?.(
      current.map(el => el.id),
      format
    );
    return;
  }
  const marks = textMarks(format);
  const updated = current.map(element => {
    const body = structuredClone(elementText(element));
    for (const { leaf } of textRuns(body)) {
      for (const [key, value] of Object.entries(marks)) {
        if (value === null) delete leaf[key];
        else leaf[key] = value;
      }
    }
    if (element.type === "geometry")
      return { ...element, text: { ...element.text, content: body } };
    if (element.type === "arrow") return { ...element, description: body };
    return { ...element, content: body };
  });
  commitElementChanges(board, updated, current);
}

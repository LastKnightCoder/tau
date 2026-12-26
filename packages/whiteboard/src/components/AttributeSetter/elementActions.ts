import { produce } from "immer";
import type { TextStyle } from "../../constants";
import type { RichTextElement } from "../../plugins";
import {
  FRAME_DEFAULT_STYLES,
  type Board,
  type ArrowElement,
  type FrameElement,
  type FrameBorderStyle,
  type FrameTitlePosition,
} from "../../types";
import { BoardUtil, FrameUtil, RichTextUtil, saveArrowStylePresetFromElement } from "../../utils";

export function arrowStyleEditor(element: ArrowElement, onChange: (next: ArrowElement) => void) {
  return (recipe: (draft: ArrowElement) => void) => {
    const next = produce(element, recipe);
    onChange(next);
    saveArrowStylePresetFromElement(next);
  };
}

export function changeTextStyle(
  element: RichTextElement,
  style: TextStyle,
  onChange: (next: RichTextElement) => void
) {
  onChange(
    produce(element, draft => {
      draft.variant = style.variant;
      if (style.tone) draft.tone = style.tone;
      else delete draft.tone;
    })
  );
  RichTextUtil.save(style);
}

export async function fitRichText(
  board: Board,
  element: RichTextElement,
  axis: "width" | "height",
  onChange: (next: RichTextElement) => void
) {
  const base = BoardUtil.getElementById(board, element.id);
  if (!base || base.type !== "richtext" || base.locked) return;
  const valid = board.captureSubmission(base);
  const current = () =>
    valid() &&
    board.selection.selectedElements.length === 1 &&
    board.selection.selectedElements[0].id === base.id &&
    BoardUtil.getElementById(board, base.id) === base;
  const measure = board.capabilityService.getMeasurementCapability(base.type);
  if (!current() || !measure.measureHeightForWidth) return;
  let width = base.width;
  if (axis === "width") {
    if (!measure.measureNaturalWidth) return;
    // 留出亚像素余量，避免换入编辑态时末字折行。
    const natural = await measure.measureNaturalWidth(base, board);
    if (!current() || !Number.isFinite(natural) || natural <= 0) return;
    width = natural + 2;
  }
  const height = Math.ceil(await measure.measureHeightForWidth(base, width, board));
  if (!current() || !Number.isFinite(height) || height <= 0) return;
  onChange(
    produce(element, draft => {
      draft.height = height;
      if (axis === "height") {
        draft.maxHeight = height;
      } else {
        draft.width = width;
        draft.maxWidth = width;
        draft.maxHeight = Math.max(draft.maxHeight, height);
        draft.resized = false;
      }
    })
  );
}

export function frameActions(
  board: Board,
  element: FrameElement,
  onChange: (next: FrameElement) => void
) {
  return {
    style(index: number) {
      const { backgroundColor, borderColor, borderWidth, borderRadius } =
        FRAME_DEFAULT_STYLES[index];
      onChange({ ...element, backgroundColor, borderColor, borderWidth, borderRadius });
      FrameUtil.setLocalStorage("backgroundColor", backgroundColor);
      FrameUtil.setLocalStorage("borderColor", borderColor);
      FrameUtil.setLocalStorage("borderWidth", String(borderWidth));
      FrameUtil.setLocalStorage("borderRadius", String(borderRadius));
    },
    title(titlePosition: FrameTitlePosition) {
      onChange({ ...element, titlePosition });
      FrameUtil.setLocalStorage("titlePosition", titlePosition);
    },
    border(borderStyle: FrameBorderStyle) {
      onChange({ ...element, borderStyle });
      FrameUtil.setLocalStorage("borderStyle", borderStyle);
    },
    fit() {
      const { x, y, width, height } = FrameUtil.calculateFrameFitBounds(board, element);
      onChange({ ...element, x, y, width, height });
    },
  };
}

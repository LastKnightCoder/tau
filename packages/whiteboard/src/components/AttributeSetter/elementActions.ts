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
import { FrameUtil, RichTextUtil, saveArrowStylePresetFromElement } from "../../utils";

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

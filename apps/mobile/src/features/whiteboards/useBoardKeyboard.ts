import { useEffect, useRef, useState } from "react";
import { ViewPortTransforms } from "@tau/whiteboard";
import type { createWhiteboardBinding } from "@tau/whiteboard/collaboration";
import { useKeyboardViewport } from "../../components/KeyboardViewportProvider";

export function useBoardKeyboard(binding: ReturnType<typeof createWhiteboardBinding>) {
  const paper = useRef<HTMLDivElement>(null);
  const [typing, setTyping] = useState(false);
  const { viewportTop, viewportHeight } = useKeyboardViewport();
  useEffect(() => {
    const host = paper.current;
    if (!host) return;
    let frame = 0;
    function reveal() {
      const board = binding.board;
      const api = board?.extensions?.api;
      const input = document.activeElement;
      const editing =
        input instanceof HTMLElement && host?.contains(input) && input.isContentEditable;
      setTyping(!!editing);
      if (!editing || !host || !board || !api) return;
      const selection = window.getSelection();
      if (!selection?.rangeCount || !input.contains(selection.focusNode)) return;
      const caret = selection.getRangeAt(0).getBoundingClientRect();
      const rect = host.getBoundingClientRect();
      if (!caret.height || !rect.height) return;
      // 键盘已由壳层扣除。只移动仍被挡住的光标，不能再缩短一次画布。
      const top = Math.max(rect.top, viewportTop) + 12;
      const toolbar = host.parentElement?.querySelector("[data-mobile-editor-toolbar]");
      const bottom =
        Math.min(
          rect.bottom,
          viewportTop + viewportHeight,
          toolbar?.getBoundingClientRect().top ?? Infinity
        ) - 12;
      if (bottom - top < caret.height) return;
      const dy = caret.bottom > bottom ? caret.bottom - bottom : Math.min(0, caret.top - top);
      const dx =
        caret.right > rect.right - 12
          ? caret.right - rect.right + 12
          : Math.min(0, caret.left - rect.left - 12);
      const { minX, minY, zoom } = board.viewPort;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1)
        ViewPortTransforms.moveViewPort(api, minX + dx / zoom, minY + dy / zoom);
    }
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(reveal);
    };
    schedule();
    host.addEventListener("focusin", schedule);
    host.addEventListener("focusout", schedule);
    document.addEventListener("selectionchange", schedule);
    return () => {
      cancelAnimationFrame(frame);
      host.removeEventListener("focusin", schedule);
      host.removeEventListener("focusout", schedule);
      document.removeEventListener("selectionchange", schedule);
    };
  }, [binding, viewportTop, viewportHeight]);
  return {
    paper,
    typing,
    finish: () => {
      const input = document.activeElement;
      if (input instanceof HTMLElement && paper.current?.contains(input)) {
        const root = paper.current.querySelector<HTMLElement>("[data-whiteboard-root]");
        root?.focus({ preventScroll: true });
        if (document.activeElement === input) input.blur();
        // 输入法结束时编辑器可能在同一帧恢复焦点。
        requestAnimationFrame(() => {
          if (document.activeElement === input) root?.focus({ preventScroll: true });
        });
      }
      binding.flushInputs();
    },
  };
}

import type { PenSurface } from "@tau/whiteboard/collaboration";
import { presentPen, penBusy, type MobilePenSurface } from "../../services/pen-surface";

const coverSelector = ".chrome-bar,.ink-notice,.selection-attr-bar";
function controls(element: HTMLElement) {
  const canvas = element.parentElement?.querySelectorAll<HTMLElement>(coverSelector);
  // 页签和导航在手写层之外，只取当前白板上可命中的胶囊，保留中间的书写空隙。
  const host = element
    .closest(".mobile-whiteboard")
    ?.querySelectorAll<HTMLElement>(".wb-float-pill");
  return [...(canvas ?? []), ...(host ?? [])];
}

export function createBoardPen() {
  let mounted: MobilePenSurface | undefined;
  let release: (() => void) | undefined;
  let enabled = true;
  const sync = () => {
    if (!mounted) return;
    if (enabled && !document.hidden) {
      release = presentPen(mounted);
    } else {
      release?.();
      release = undefined;
    }
  };
  return {
    attach(surface: PenSurface) {
      const frame = { ...surface, controls: () => controls(surface.element) };
      mounted = frame;
      const observer = new ResizeObserver(sync);
      const root = surface.element.parentElement;
      const watch = () => {
        observer.disconnect();
        observer.observe(surface.element);
        for (const item of controls(surface.element)) observer.observe(item);
      };
      watch();
      const overlays = new MutationObserver(records => {
        if (
          records.some(row =>
            [...row.addedNodes, ...row.removedNodes].some(
              node =>
                node instanceof HTMLElement &&
                (node.matches(coverSelector + ",.wb-float-pill") ||
                  node.querySelector(coverSelector + ",.wb-float-pill"))
            )
          )
        ) {
          watch();
          sync();
        }
      });
      if (root) overlays.observe(root, { childList: true, subtree: true });
      const screen = surface.element.closest(".mobile-whiteboard");
      const paper = surface.element.closest(".board-paper");
      // 不观察整棵画布树，平移和逐笔预览不应触发手写通道重配。
      if (screen) overlays.observe(screen, { childList: true });
      if (paper) overlays.observe(paper, { childList: true });
      root?.addEventListener("transitionend", sync);
      document.addEventListener("visibilitychange", sync);
      window.addEventListener("resize", sync);
      sync();
      return () => {
        overlays.disconnect();
        root?.removeEventListener("transitionend", sync);
        observer.disconnect();
        window.removeEventListener("resize", sync);
        document.removeEventListener("visibilitychange", sync);
        if (mounted === frame) {
          release?.();
          release = undefined;
          mounted = undefined;
        }
      };
    },
    enable(value: boolean) {
      if (enabled === value) return;
      enabled = value;
      sync();
    },
    get busy() {
      return penBusy(mounted?.element);
    },
  };
}

import { isTauri } from "@tauri-apps/api/core";
import type { AttachPdfPen } from "@tau/pdf-ink";
import { presentPen } from "../../../services/pen-surface";

const controls = () => Array.from(document.querySelectorAll<HTMLElement>("[data-pdf-ink-ui]"));

/** 原生层按可见页裁切，笔迹始终按起笔时的视口和缩放还原到客户端坐标。 */
const attach: AttachPdfPen = layout => {
  const { element, brush, rgb, alpha, refine, checkShortLine, error } = layout;
  const box = element.getBoundingClientRect();
  if (!box.width || !box.height) return () => undefined;
  const pages = layout.pages.filter(
    page =>
      page.left + page.width > box.left &&
      page.top + page.height > box.top &&
      page.left < box.right &&
      page.top < box.bottom
  );
  const regions = pages.flatMap(page => [
    (page.left - box.left) / box.width,
    (page.top - box.top) / box.height,
    page.width / box.width,
    page.height / box.height,
    box.width / page.zoom,
  ]);
  let finish: ((raw: Float32Array, fitted?: boolean) => boolean) | undefined;
  const surface = {
    element,
    brush,
    rgb,
    alpha,
    refine,
    checkShortLine,
    holdToShape: layout.holdToShape,
    error,
    regions,
    pageIds: pages.map(page => page.id),
    controls,
    refreshPages: layout.refreshPages,
    zoom: 1,
    finger(event: Parameters<typeof layout.finger>[0]) {
      layout.finger({
        ...event,
        x: event.x * box.width + box.left,
        y: event.y * box.height + box.top,
      });
    },
    contact(active: boolean, region = -1) {
      layout.contact(active);
      finish = undefined;
      if (!active) return;
      const page = pages[region];
      const save = page?.begin();
      if (!page || !save) return;
      finish = (raw, fitted) => {
        for (let i = 0; i < raw.length; i += 4) {
          raw[i] = raw[i] * page.zoom + box.left;
          raw[i + 1] = raw[i + 1] * page.zoom + box.top;
        }
        return save(raw, fitted);
      };
    },
    commit(raw: Float32Array, fitted?: boolean) {
      return finish?.(raw, fitted) ?? false;
    },
  };
  const release = presentPen(surface);
  const observer = new MutationObserver(() => presentPen(surface));
  for (const toolbar of controls()) observer.observe(toolbar, { childList: true });
  return () => {
    observer.disconnect();
    release();
  };
};

export function pdfPen(): AttachPdfPen | undefined {
  return isTauri() ? attach : undefined;
}

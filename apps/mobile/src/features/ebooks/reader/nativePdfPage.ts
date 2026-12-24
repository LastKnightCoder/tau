import {
  buildSnippet,
  createTextLayout,
  matchPageText,
  renderSize,
  type PageGeometrySnapshot,
  type PageRef,
  type SearchRequest,
  type SearchSlice,
  type WorkerRequest,
  type WorkerResultPayload,
} from "@embedpdf/engine-core/runtime";

export type PdfCall = <T>(task: Record<string, unknown>) => Promise<T>;
export const pageRef = (index: number): PageRef => ({
  kind: "objectNumber",
  objectNumber: index + 1,
});
export type Size = [number, number, 0 | 90 | 180 | 270];
export interface NativeOverlay {
  names: string[];
  anonymous?: [number, number, number, number];
}

export function pageInfo([width, height, rotation]: Size, index: number) {
  const box = { x: 0, y: 0, width, height };
  return {
    index,
    ref: pageRef(index),
    size: { width, height },
    rotation,
    userUnit: 1,
    label: null,
    tabOrder: null,
    boxes: { media: box, crop: box, trim: box, art: box, bleed: box },
    pdfCropBox: { left: 0, bottom: 0, right: width, top: height },
  };
}

export async function renderPage(
  call: PdfCall,
  req: Extract<WorkerRequest, { kind: "pages.render" }>,
  size: Size,
  overlays?: NativeOverlay[]
): Promise<WorkerResultPayload> {
  const { options = {}, page } = req;
  const [w, h] = size;
  const area =
    options.target?.kind === "rect" ? options.target.rect : { x: 0, y: 0, width: w, height: h };
  const rotation = options.rotation ?? 0;
  const px = renderSize(area, rotation, options.viewport ?? { kind: "scale", scale: 1 });
  const ratio = Math.min(
    1,
    8192 / Math.max(px.width, px.height),
    Math.sqrt(2097152 / (px.width * px.height))
  );
  const width = Math.max(1, Math.floor(px.width * ratio)),
    height = Math.max(1, Math.floor(px.height * ratio));
  const { x, y, width: rw, height: rh } = area;
  const [left, top] =
    rotation === 0
      ? [x, y]
      : rotation === 90
        ? [h - y - rh, x]
        : rotation === 180
          ? [w - x - rw, h - y - rh]
          : [y, w - x - rw];
  const swap = rotation === 90 || rotation === 270;
  const sx = width / (swap ? rh : rw),
    sy = height / (swap ? rw : rh);
  const data = await call<ArrayBuffer>({
    kind: "render",
    index: page.objectNumber - 1,
    region: {
      overlays,
      width,
      height,
      rotation: rotation / 90,
      left: Math.round(left * sx),
      top: Math.round(top * sy),
      fullWidth: Math.round((swap ? h : w) * sx),
      fullHeight: Math.round((swap ? w : h) * sy),
    },
  });
  if (data.byteLength !== width * height * 4) throw Error("PDF_RENDER");
  return {
    tag: "pages.render",
    page,
    area,
    raster: { width, height, stride: width * 4, data, color: "rgba8", premultipliedAlpha: false },
  };
}

interface TextPage {
  text: string;
  glyphs: [number, number, number, number, number][];
}
export async function readText(call: PdfCall, index: number, geometry = false) {
  return call<TextPage>({ kind: "text", index, geometry });
}

export function geometryOf({ text, glyphs }: TextPage): PageGeometrySnapshot {
  const runs: PageGeometrySnapshot["runs"] = [];
  let line = true;
  glyphs.forEach(([x, y, width, height, fontSize], start) => {
    const loose = { x, y, width, height };
    const glyph = {
      loose,
      tight: loose,
      space: /\s/.test(text[start]) ? (true as const) : undefined,
      empty: !width || !height ? (true as const) : undefined,
    };
    const last = runs.at(-1);
    if (
      !line &&
      last &&
      !("rotation" in last) &&
      Math.abs(last.rect.y - y) < Math.max(1, height * 0.3) &&
      last.fontSize === fontSize
    ) {
      const left = Math.min(last.rect.x, x),
        top = Math.min(last.rect.y, y);
      last.rect = {
        x: left,
        y: top,
        width: Math.max(last.rect.x + last.rect.width, x + width) - left,
        height: Math.max(last.rect.y + last.rect.height, y + height) - top,
      };
      last.glyphs.push(glyph);
    } else runs.push({ start, rect: { ...loose }, glyphs: [glyph], fontSize });
    line = text[start] === "\n";
  });
  return { runs };
}

// 每次只占用一小批页面，给翻页与取消请求让出队列。
export async function searchPages(
  call: PdfCall,
  request: SearchRequest,
  pageCount: number
): Promise<SearchSlice> {
  const matches: SearchSlice["matches"] = [];
  const [first, visited, skip] = request.cursor
    ? request.cursor.split("/").map(Number)
    : [(request.from?.objectNumber ?? 1) - 1, 0, 0];
  const limit = Math.max(1, Math.min(100, request.limit?.matches ?? 100));
  let pagesSearched = 0;
  const end = Math.min(pageCount, visited + Math.max(1, Math.min(12, request.limit?.pages ?? 12)));
  for (let n = visited; n < end; n++) {
    const index = (first + n) % pageCount;
    const { text } = await readText(call, index);
    pagesSearched++;
    const ranges = matchPageText(text, request);
    if (!ranges.length) continue;
    const layout = createTextLayout(geometryOf(await readText(call, index, true)));
    for (let i = n === visited ? skip : 0; i < ranges.length; i++) {
      if (matches.length >= limit)
        return { matches, pagesSearched, pageCount, nextCursor: [first, n, i].join("/") };
      const range = ranges[i];
      matches.push({
        page: pageRef(index),
        ...range,
        segments: layout.segments(range),
        ...(request.snippets ? { snippet: buildSnippet(text, range) } : {}),
      });
    }
    if (matches.length >= limit)
      return {
        matches,
        pagesSearched,
        pageCount,
        nextCursor: n + 1 < pageCount ? [first, n + 1, 0].join("/") : null,
      };
  }
  return {
    matches,
    pagesSearched,
    pageCount,
    nextCursor: end < pageCount ? [first, end, 0].join("/") : null,
  };
}

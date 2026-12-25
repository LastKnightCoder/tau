/**
 * EmbedPDF v3 引擎协议 ↔ Tau `pdf_annotations.annotation_payload` 双向适配层。
 * 复制键标识数据库行，PDF 的 NM 使用存储对象 id。
 */

import type { Annotation, AnnotationBundle } from "@embedpdf/engine";
import type { PageInfo } from "@embedpdf/react/runtime";
import type {
  BookAnnotationRecord,
  BookHighlightColor,
  BookMarkupStyle,
} from "../../../services/ebooks";
import { PICKABLE_COLORS } from "../model";

export const PDF_SUBTYPE = {
  HIGHLIGHT: 9,
  UNDERLINE: 10,
  SQUIGGLY: 11,
  STRIKEOUT: 12,
} as const;

const BLENDS = [
  "normal",
  "multiply",
  "screen",
  "overlay",
  "darken",
  "lighten",
  "color-dodge",
  "color-burn",
  "hard-light",
  "soft-light",
  "difference",
  "exclusion",
  "hue",
  "saturation",
  "color",
  "luminosity",
] as const;

export const PDF_BLEND = {
  Normal: 0,
  Multiply: 1,
} as const;

export interface PdfOriginRect {
  origin: { x: number; y: number };
  size: { width: number; height: number };
}

export interface PdfPageQuad {
  upperLeft: { x: number; y: number };
  upperRight: { x: number; y: number };
  lowerLeft: { x: number; y: number };
  lowerRight: { x: number; y: number };
}

export interface StoredPdfAnnotation {
  id: string;
  type: number;
  pageIndex: number;
  rect?: PdfOriginRect;
  segmentRects?: PdfOriginRect[];
  quadPoints?: PdfPageQuad[];
  color?: string;
  opacity?: number;
  blendMode?: number;
  contents?: string;
  custom?: { text?: string; [k: string]: unknown };
  created?: string;
  modified?: string;
  author?: string;
  [k: string]: unknown;
}

export type EngineMarkupSubtype = "highlight" | "underline" | "squiggly" | "strikeout";

export function colorToPdfHex(color: BookHighlightColor | string): string {
  const spec = PICKABLE_COLORS.find(c => c.key === color) ?? PICKABLE_COLORS[0];
  return spec.pdfHex;
}

export function styleToPdfSubtype(style: BookMarkupStyle | string): number {
  switch (style) {
    case "underline":
      return PDF_SUBTYPE.UNDERLINE;
    case "squiggly":
      return PDF_SUBTYPE.SQUIGGLY;
    case "strikeout":
      return PDF_SUBTYPE.STRIKEOUT;
    case "highlight":
    default:
      return PDF_SUBTYPE.HIGHLIGHT;
  }
}

export function pdfSubtypeToEngine(type: number): EngineMarkupSubtype | null {
  switch (type) {
    case PDF_SUBTYPE.HIGHLIGHT:
      return "highlight";
    case PDF_SUBTYPE.UNDERLINE:
      return "underline";
    case PDF_SUBTYPE.SQUIGGLY:
      return "squiggly";
    case PDF_SUBTYPE.STRIKEOUT:
      return "strikeout";
    default:
      return null;
  }
}

export function isEngineMarkupAnnotation(
  ann: Annotation
): ann is Extract<Annotation, { subtype: EngineMarkupSubtype }> {
  return (
    ann.subtype === "highlight" ||
    ann.subtype === "underline" ||
    ann.subtype === "squiggly" ||
    ann.subtype === "strikeout"
  );
}

export function parseStoredPdfAnnotation(
  payload: string | null | undefined
): StoredPdfAnnotation | null {
  if (!payload) return null;
  try {
    const parsed = JSON.parse(payload) as StoredPdfAnnotation;
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

export function isValidOriginRect(rect?: PdfOriginRect | null): rect is PdfOriginRect {
  return Boolean(
    rect &&
    rect.origin &&
    rect.size &&
    isFiniteNum(rect.origin.x) &&
    isFiniteNum(rect.origin.y) &&
    isFiniteNum(rect.size.width) &&
    isFiniteNum(rect.size.height) &&
    rect.size.width > 0 &&
    rect.size.height > 0
  );
}

export function rectToQuad(rect: PdfOriginRect): PdfPageQuad {
  const x1 = rect.origin.x;
  const y1 = rect.origin.y;
  const x2 = x1 + rect.size.width;
  const y2 = y1 + rect.size.height;
  return {
    upperLeft: { x: x1, y: y1 },
    upperRight: { x: x2, y: y1 },
    lowerLeft: { x: x1, y: y2 },
    lowerRight: { x: x2, y: y2 },
  };
}

export function quadToRect(quad: PdfPageQuad): PdfOriginRect {
  const xs = [quad.upperLeft.x, quad.upperRight.x, quad.lowerLeft.x, quad.lowerRight.x];
  const ys = [quad.upperLeft.y, quad.upperRight.y, quad.lowerLeft.y, quad.lowerRight.y];
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const maxX = Math.max(...xs);
  const maxY = Math.max(...ys);
  return {
    origin: { x: minX, y: minY },
    size: { width: maxX - minX, height: maxY - minY },
  };
}

function boundingBox(rects: readonly PdfOriginRect[]) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of rects) {
    minX = Math.min(minX, r.origin.x);
    minY = Math.min(minY, r.origin.y);
    maxX = Math.max(maxX, r.origin.x + r.size.width);
    maxY = Math.max(maxY, r.origin.y + r.size.height);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function resolveGeometry(stored: StoredPdfAnnotation) {
  const quads = (Array.isArray(stored.quadPoints) ? stored.quadPoints : []).filter(q => {
    if (!q) return false;
    const pts = [q.upperLeft, q.upperRight, q.lowerRight, q.lowerLeft];
    return pts.every(p => p && isFiniteNum(p.x) && isFiniteNum(p.y));
  });
  if (quads.length > 0) {
    return {
      rect: isValidOriginRect(stored.rect)
        ? {
            x: stored.rect.origin.x,
            y: stored.rect.origin.y,
            width: stored.rect.size.width,
            height: stored.rect.size.height,
          }
        : boundingBox(quads.map(quadToRect)),
      quadPoints: quads,
    };
  }
  const segs = (Array.isArray(stored.segmentRects) ? stored.segmentRects : []).filter(
    isValidOriginRect
  );
  if (segs.length > 0) {
    return {
      rect: isValidOriginRect(stored.rect)
        ? {
            x: stored.rect.origin.x,
            y: stored.rect.origin.y,
            width: stored.rect.size.width,
            height: stored.rect.size.height,
          }
        : boundingBox(segs),
      quadPoints: segs.map(rectToQuad),
    };
  }
  if (isValidOriginRect(stored.rect)) {
    return {
      rect: {
        x: stored.rect.origin.x,
        y: stored.rect.origin.y,
        width: stored.rect.size.width,
        height: stored.rect.size.height,
      },
      quadPoints: [rectToQuad(stored.rect)],
    };
  }
  return null;
}

/** 将数据库中的 PDF 文本标注打包为 EmbedPDF v3 `AnnotationBundle` 还原到纸面 */
export function buildMobileAnnotationBundle(
  records: readonly BookAnnotationRecord[],
  pages: readonly Pick<PageInfo, "ref" | "index" | "size">[]
): AnnotationBundle {
  const pageByIndex = new Map<number, Pick<PageInfo, "ref" | "index" | "size">>();
  for (const p of pages) pageByIndex.set(p.index, p);

  const usedPages = new Map<
    number,
    { page: PageInfo["ref"]; position: number; size: { width: number; height: number } }
  >();
  const items: Array<AnnotationBundle["items"][number]> = [];
  let nextObjNum = 1;

  for (const rec of records) {
    if (rec.kind !== "pdf" || rec.rowType === "area" || rec.rowType === "margin") continue;
    const stored = parseStoredPdfAnnotation(rec.annotationPayload);
    if (!stored) continue;
    const subtype = pdfSubtypeToEngine(stored.type ?? styleToPdfSubtype(rec.style));
    if (!subtype) continue;
    const pageIndex = typeof stored.pageIndex === "number" ? stored.pageIndex : rec.pageNum;
    const pageInfo = pageByIndex.get(pageIndex);
    if (!pageInfo) continue;

    const geometry = resolveGeometry(stored);
    if (!geometry) continue;

    if (!usedPages.has(pageInfo.index)) {
      usedPages.set(pageInfo.index, {
        page: pageInfo.ref,
        position: pageInfo.index,
        size: { width: pageInfo.size.width, height: pageInfo.size.height },
      });
    }

    const nm = stored.id || rec.annotationKey || `tau-pdf-${rec.id}`;
    const base = {
      quadPoints: geometry.quadPoints,
      rect: geometry.rect,
      color: stored.color || colorToPdfHex(rec.color),
      opacity: isFiniteNum(stored.opacity) ? stored.opacity : 1,
      richText: null,
      ref: { kind: "objectNumber" as const, page: pageInfo.ref, objectNumber: nextObjNum++ },
      page: pageInfo.ref,
      hasAppearance: false,
      appearanceState: null,
      structurePosition: null,
      nm,
      contents: stored.contents || stored.custom?.text || rec.quoteText || null,
      subject: null,
      blendMode:
        BLENDS[stored.blendMode ?? -1] ?? (subtype === "highlight" ? "multiply" : "normal"),
      invisible: false,
      hidden: false,
      print: true,
      noZoom: false,
      noRotate: false,
      noView: false,
      readOnly: false,
      locked: false,
      toggleNoView: false,
      lockedContents: false,
      reply: null,
      popup: null,
      groupId: null,
      author: typeof stored.author === "string" ? stored.author : null,
      createdAt: typeof stored.created === "string" ? stored.created : null,
      modifiedAt: typeof stored.modified === "string" ? stored.modified : null,
      userId: null,
      createdBy: null,
      modifiedBy: null,
      importedBy: null,
      actions: null,
    };

    const data =
      subtype === "strikeout"
        ? ({ ...base, subtype: "strikeout", intent: null } as Annotation)
        : ({ ...base, subtype } as Annotation);

    items.push({ data, resources: {} });
  }

  return {
    format: "embedpdf/annotations",
    version: 1,
    pages: Array.from(usedPages.values()).sort((a, b) => a.position - b.position),
    items,
    resources: {},
  };
}

export function stylePdfMarkup(
  record: BookAnnotationRecord,
  color: BookHighlightColor | undefined,
  style: BookMarkupStyle
) {
  const stored = parseStoredPdfAnnotation(record.annotationPayload);
  if (
    !stored ||
    !pdfSubtypeToEngine(stored.type) ||
    record.rowType === "area" ||
    record.rowType === "margin"
  )
    return undefined;
  const type = styleToPdfSubtype(style);
  return JSON.stringify({
    ...stored,
    type,
    ...(color ? { color: colorToPdfHex(color) } : {}),
    modified: new Date().toISOString(),
    blendMode:
      stored.type === type
        ? stored.blendMode
        : type === PDF_SUBTYPE.HIGHLIGHT
          ? PDF_BLEND.Multiply
          : undefined,
  });
}

export function createPdfMarkup(
  pageIndex: number,
  quadPoints: PdfPageQuad[],
  quote: string,
  color: BookHighlightColor,
  style: BookMarkupStyle
): StoredPdfAnnotation {
  if (!quadPoints.length) throw new Error("EBOOK_LOCATION_MISSING");
  const segmentRects = quadPoints.map(quadToRect);
  const { x, y, width, height } = boundingBox(segmentRects);
  const rect = { origin: { x, y }, size: { width, height } };
  if (!isValidOriginRect(rect) || !segmentRects.every(isValidOriginRect))
    throw new Error("EBOOK_LOCATION_MISSING");
  const date = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    type: styleToPdfSubtype(style),
    pageIndex,
    quadPoints,
    segmentRects,
    rect,
    color: colorToPdfHex(color),
    opacity: 1,
    contents: quote,
    custom: { text: quote },
    created: date,
    modified: date,
    ...(style === "highlight" ? { blendMode: PDF_BLEND.Multiply } : {}),
  };
}

export function pdfOverlayRect(record: BookAnnotationRecord) {
  if (record.rowType === "area" && record.areaData) {
    try {
      const { rect } = JSON.parse(record.areaData);
      if (rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite))
        return {
          x: Number(rect.x),
          y: Number(rect.y),
          width: Number(rect.width),
          height: Number(rect.height),
        };
    } catch {
      return null;
    }
  }
  const rect = parseStoredPdfAnnotation(record.annotationPayload)?.rect;
  if (record.rowType === "margin" && rect?.origin)
    return { x: rect.origin.x, y: rect.origin.y, width: 0, height: 0 };
  return null;
}

export function nativeSourceKey(ann: Pick<Annotation, "ref" | "nm">, page: number, hash?: string) {
  const prefix = "native-v2:" + page + ":";
  if (ann.nm?.trim()) return prefix + "nm:" + ann.nm;
  const object =
    ann.ref.kind === "objectNumber" ? "obj-" + ann.ref.objectNumber : "idx-" + ann.ref.baseIndex;
  return hash ? prefix + "file:" + hash + ":" + object : "";
}

export function nativeOverlayKeys(record: BookAnnotationRecord) {
  if (!pdfOverlayRect(record)) return [];
  const stored = parseStoredPdfAnnotation(record.annotationPayload);
  if (typeof stored?.nativeSourceKey !== "string") return [];
  return [stored.nativeSourceKey, "native-v2:" + record.pageNum + ":nm:" + stored.id];
}

/** 与已恢复的书库记录对应的原件外观由覆盖层绘制。 */
export function nativePdfOverlays(rows: readonly BookAnnotationRecord[], hash?: string) {
  const masks = new Map<number, import("./nativePdfPage").NativeOverlay[]>();
  for (const row of rows) {
    const stored = parseStoredPdfAnnotation(row.annotationPayload);
    if (!stored) continue;
    const page = row.pageNum;
    const source = stored.nativeSourceKey;
    if (row.rowType === "area" || row.rowType === "margin") {
      if (!pdfOverlayRect(row)) continue;
    } else if (
      !pdfSubtypeToEngine(stored.type ?? styleToPdfSubtype(row.style)) ||
      !resolveGeometry(stored)
    )
      continue;
    const names = [stored.id].filter(Boolean);
    const namedPrefix = "native-v2:" + page + ":nm:";
    if (typeof source === "string" && source.startsWith(namedPrefix))
      names.push(source.slice(namedPrefix.length));
    const rect = stored.rect;
    const byFile =
      hash &&
      typeof source === "string" &&
      source.startsWith("native-v2:" + page + ":file:" + hash + ":");
    const group = masks.get(page) ?? [];
    group.push({
      names,
      anonymous:
        byFile && isValidOriginRect(rect)
          ? [rect.origin.x, rect.origin.y, rect.size.width, rect.size.height]
          : undefined,
    });
    masks.set(page, group);
  }
  return masks;
}

/** 每次失败都重新读取引擎状态；上次调用可能已部分生效。 */
export async function reconcilePdfRows<T>(
  rows: readonly T[],
  apply: (row: T) => Promise<boolean>,
  stale: () => boolean
) {
  let pending = rows;
  for (let pass = 0; pass < 2 && pending.length; pass++) {
    const failed: T[] = [];
    for (const row of pending) {
      if (stale()) return [];
      try {
        if (!(await apply(row))) failed.push(row);
      } catch {
        failed.push(row);
      }
    }
    pending = failed;
  }
  return pending;
}

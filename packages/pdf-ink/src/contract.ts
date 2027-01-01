import {
  checkId,
  coordinate,
  decodeInk,
  decodeMask,
  decodeTransform,
  validRevision,
} from "@tau/db-schema/pdf-ink";

export {
  decodeInk,
  decodeMask,
  decodeTransform,
  encodePoints,
  validRevision,
  type PdfInkData,
  type PdfInkMask,
  type PdfInkTransform,
} from "@tau/db-schema/pdf-ink";

/** 只有 pdfId 进入复制引用。其余字段核对本次打开的原件和所属资料库。 */
export interface PdfInkSource {
  pdfId: number;
  createdAt: number;
  sourceId: string | null;
  filePath: string;
  isLocal: boolean;
  remoteUrl: string;
  revision: string;
  pageCount: number;
}

export interface PdfInkPlacement {
  dx: number;
  dy: number;
  placement: string;
}

export interface PdfInkOriginal {
  id: string;
  createdAt: number;
  ink: string;
}

export type PdfInkStroke = PdfInkOriginal & PdfInkPlacement & { transform?: string | null };

export function transformId(transform?: string | null) {
  return transform == null ? null : decodeTransform(transform).id;
}

export interface PdfInkErasure {
  id: string;
  strokeId: string;
  mask: string | null;
}

export interface PdfInkMove extends PdfInkPlacement {
  strokeId: string;
  expected: string;
  expectedTransform?: string | null;
}

export interface PdfInkTransformEdit {
  strokeId: string;
  expected: string;
  expectedTransform: string | null;
  transform: string | null;
}

export interface PdfInkPage {
  pageIndex: number;
  strokes: PdfInkStroke[];
  erasures: PdfInkErasure[];
}

export type PdfInkEdit =
  | { kind: "add"; stroke: PdfInkOriginal }
  | { kind: "move"; moves: PdfInkMove[] }
  | { kind: "transform"; transforms: PdfInkTransformEdit[] }
  | { kind: "erase"; erasures: PdfInkErasure[] }
  | { kind: "restore"; targets: Pick<PdfInkErasure, "id" | "strokeId">[] };

export interface PdfInkOperation {
  /** 仅本机待存使用，依赖这些位移预览的编辑须先核对其提交结果。 */
  requires?: string[];
  id: string;
  pageIndex: number;
  edit: PdfInkEdit;
}

export interface PdfInkWrite {
  source: PdfInkSource;
  /** 重试保留完全相同的字节，允许两端按原始操作核对回执。 */
  packet: string;
}

export type PdfInkResult = "saved" | "conflict";
export interface PdfInkStorage {
  read(pageIndex: number): Promise<PdfInkPage>;
  pending(): Promise<string[]>;
  stage(packet: string): Promise<void>;
  commit(packet: string, pageIndex?: number): Promise<PdfInkResult>;
  subscribe(onChanged: (change?: number | "source" | "reset") => void): () => void;
}

export const pdfInkTables = ["pdf_ink_strokes", "pdf_ink_erasures"] as const;

export function checkSource(source: PdfInkSource) {
  if (
    !source ||
    !Number.isSafeInteger(source.pdfId) ||
    source.pdfId < 1 ||
    !Number.isSafeInteger(source.createdAt) ||
    !Number.isSafeInteger(source.pageCount) ||
    source.pageCount < 1 ||
    typeof source.isLocal !== "boolean" ||
    typeof source.filePath !== "string" ||
    typeof source.remoteUrl !== "string" ||
    !(source.sourceId === null || typeof source.sourceId === "string") ||
    !validRevision(source.revision)
  )
    throw new Error("PDF_INK_SOURCE_CHANGED");
}

export function checkPage(source: PdfInkSource, index: number) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= source.pageCount)
    throw new Error("PDF_INK_PAGE_INVALID");
}

function invalid(): never {
  throw new Error("PDF_INK_INVALID");
}

function unique<T>(items: T[], key: (item: T) => string) {
  if (!Array.isArray(items) || !items.length || items.length > 100_000) invalid();
  const ids = new Set<string>();
  for (const item of items) {
    const id = key(item);
    checkId(id);
    if (ids.has(id)) invalid();
    ids.add(id);
  }
}

export function readOperation(packet: string, source: PdfInkSource): PdfInkOperation {
  if (typeof packet !== "string" || packet.length > 16 * 1024 * 1024) invalid();
  const operation: PdfInkOperation = JSON.parse(packet);
  checkId(operation.id);
  checkPage(source, operation.pageIndex);
  const { edit } = operation;
  if (operation.requires !== undefined) {
    unique(operation.requires, id => id);
    if (
      operation.requires.includes(operation.id) ||
      (edit.kind !== "move" && edit.kind !== "transform" && edit.kind !== "erase")
    )
      invalid();
  }
  switch (edit.kind) {
    case "add":
      checkId(edit.stroke.id);
      if (!Number.isSafeInteger(edit.stroke.createdAt) || edit.stroke.createdAt < 0) invalid();
      decodeInk(edit.stroke.ink);
      break;
    case "move":
      unique(edit.moves, item => item.strokeId);
      for (const move of edit.moves) {
        checkId(move.expected);
        if (move.expectedTransform != null) checkId(move.expectedTransform);
        checkId(move.placement);
        if (!coordinate(move.dx) || !coordinate(move.dy)) invalid();
      }
      break;
    case "transform":
      unique(edit.transforms, item => item.strokeId);
      for (const item of edit.transforms) {
        checkId(item.expected);
        if (item.expectedTransform !== null) checkId(item.expectedTransform);
        if (item.transform === null) {
          if (item.expectedTransform === null) invalid();
        } else if (decodeTransform(item.transform).id === item.expectedTransform) invalid();
      }
      break;
    case "erase":
      unique(edit.erasures, item => item.id);
      for (const item of edit.erasures) {
        checkId(item.strokeId);
        if (item.mask !== null) decodeMask(item.mask);
      }
      break;
    case "restore":
      unique(edit.targets, item => item.id);
      for (const item of edit.targets) checkId(item.strokeId);
      break;
    default:
      invalid();
  }
  return operation;
}

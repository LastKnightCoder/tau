import { motionBrush, naturalBrush } from "@tau/ink";
import {
  encodePoints,
  type PdfInkData,
  type PdfInkEdit,
  type PdfInkSource,
} from "@tau/pdf-ink/contract";

export const workbook: PdfInkSource = {
  pdfId: 1,
  createdAt: 20,
  sourceId: "library",
  isLocal: false,
  filePath: "",
  remoteUrl: "https://example.org/worksheet.pdf",
  revision: "a".repeat(64),
  pageCount: 8,
};

export function packet(id: string, edit: PdfInkEdit, pageIndex = 6) {
  return JSON.stringify({ id, pageIndex, edit });
}

export function writeStroke(id: string, pageIndex = 6, dot = false) {
  const data: PdfInkData = {
    version: 1,
    tool: "pen",
    color: "#354467",
    opacity: 0.9,
    width: 960,
    height: 500,
    brush: dot ? motionBrush(3, 0.8, 1.5) : naturalBrush(3, 0.8),
    samples: encodePoints(
      new Float32Array(dot ? [65, 84, -1, 0] : [8, 40, 0, 0, 94, 40, 0.75, 12])
    ),
  };
  return packet(
    "write-" + id,
    { kind: "add", stroke: { id, createdAt: 42, ink: JSON.stringify(data) } },
    pageIndex
  );
}

export function cutAt(x: number) {
  return JSON.stringify({
    version: 1,
    radius: 2,
    points: encodePoints(new Float32Array([x, 35, x, 45])),
  });
}

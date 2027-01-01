/** 已写入资料库的 v1 形状，不依赖画布、操作历史或宿主的输入对象。 */
export interface PdfInkData {
  version: 1;
  tool: "mono" | "pen" | "high";
  color: string;
  opacity: number;
  brush: {
    mode: number;
    width: number;
    response: number;
    beta: number;
    curve?: number;
    motionScale?: number;
  };
  width: number;
  height: number;
  /** 原页点 x、y、压力（缺失为 -1）、相对毫秒，按小端 Float32 顺序编码。 */
  samples: string;
}

export interface PdfInkMask {
  version: 1;
  radius: number;
  /** 擦除时已逆变换到原笔坐标系的点对。 */
  points: string;
}

/** 在原纸坐标绕原点旋转（度）和等比缩放，补偿中心后再应用独立平移。 */
export interface PdfInkTransform {
  version: 1;
  id: string;
  scale: number;
  rotation: number;
  tx: number;
  ty: number;
}

export function decodeTransform(text: string): PdfInkTransform {
  if (typeof text !== "string" || text.length > 512 || new TextEncoder().encode(text).length > 512)
    invalid();
  let value: PdfInkTransform;
  try {
    value = JSON.parse(text);
  } catch {
    invalid();
  }
  if (
    value?.version !== 1 ||
    !positive(value.scale, 20) ||
    value.scale < 0.05 ||
    !Number.isFinite(value.rotation) ||
    Math.abs(value.rotation) > 180 ||
    !coordinate(value.tx) ||
    !coordinate(value.ty)
  )
    invalid();
  checkId(value.id);
  return value;
}

export function validRevision(revision: string) {
  return typeof revision === "string" && /^[\da-f]{64}$/.test(revision);
}

export function encodePoints(values: Float32Array): string {
  const bytes = new Uint8Array(values.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < values.length; i++) view.setFloat32(i * 4, values[i], true);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

function invalid(): never {
  throw new Error("PDF_INK_INVALID");
}
function positive(n: number, max: number) {
  return Number.isFinite(n) && n > 0 && n <= max;
}
export function coordinate(n: number) {
  return Number.isFinite(n) && Math.abs(n) <= 10_000_000;
}

function decodePoints(value: string, stride: 2 | 4) {
  if (typeof value !== "string" || !value.length || value.length > 8 * 1024 * 1024) invalid();
  const text = atob(value);
  if (!text.length || text.length % (stride * 4) !== 0 || btoa(text) !== value) invalid();
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  const rows = new Float32Array(bytes.length / 4);
  for (let i = 0; i < rows.length; i++) rows[i] = view.getFloat32(i * 4, true);
  let time = 0;
  for (let i = 0; i < rows.length; i += stride) {
    if (!coordinate(rows[i]) || !coordinate(rows[i + 1])) invalid();
    if (stride === 4) {
      const pressure = rows[i + 2];
      if (!(pressure === -1 || (pressure >= 0 && pressure <= 1))) invalid();
      if (!Number.isFinite(rows[i + 3]) || rows[i + 3] < time) invalid();
      time = rows[i + 3];
    }
  }
  return rows;
}

export function decodeInk(text: string) {
  if (typeof text !== "string") invalid();
  const data: PdfInkData = JSON.parse(text);
  const brush = data?.brush;
  if (
    data?.version !== 1 ||
    !["mono", "pen", "high"].includes(data.tool) ||
    typeof data.color !== "string" ||
    !/^#[0-9a-f]{6}$/i.test(data.color) ||
    !positive(data.opacity, 1) ||
    !positive(data.width, 10_000_000) ||
    !positive(data.height, 10_000_000) ||
    !brush ||
    !Number.isInteger(brush.mode) ||
    brush.mode < 0 ||
    brush.mode > 14 ||
    !positive(brush.width, 64) ||
    !(Number.isFinite(brush.response) && brush.response >= 0 && brush.response <= 1) ||
    !(Number.isFinite(brush.beta) && brush.beta >= 0 && brush.beta <= 1) ||
    (brush.curve !== undefined && ![1, 2, 3].includes(brush.curve)) ||
    (brush.motionScale !== undefined &&
      (data.tool !== "pen" || !positive(brush.motionScale, 1_000_000)))
  )
    invalid();
  return { data, rows: decodePoints(data.samples, 4) };
}

export function decodeMask(text: string) {
  if (typeof text !== "string") invalid();
  const data: PdfInkMask = JSON.parse(text);
  if (data?.version !== 1 || !positive(data.radius, 100_000)) invalid();
  return { radius: data.radius, rows: decodePoints(data.points, 2) };
}

export function checkId(id: string) {
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) invalid();
}

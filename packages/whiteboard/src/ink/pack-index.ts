import { assertWhiteboardJson, type WhiteboardData, type WhiteboardJson } from "@tau/collaboration";

const invalid = () => new Error("手写块笔刷参数不完整，已保留原始记录");
const record = (value: unknown): value is WhiteboardData =>
  !!value && typeof value === "object" && !Array.isArray(value);

// 按同一组具名字段读写紧凑样式，避免逐笔动态创建对象属性。
function namedStyle(values: WhiteboardJson[]) {
  return {
    themeColorId: values[0],
    opacity: values[1],
    size: values[2],
    thinning: values[3],
    smoothing: values[4],
    streamline: values[5],
    simulatePressure: values[6],
    startCap: values[7],
    endCap: values[8],
  };
}
const styleKeys = Object.keys(namedStyle([]));
export function encodeStyle(style: WhiteboardData) {
  return Object.keys(style).length === styleKeys.length &&
    styleKeys.every(key => Object.hasOwn(style, key))
    ? styleKeys.map(key => style[key])
    : style;
}
export function decodeStyle(style: WhiteboardData | WhiteboardJson[]): WhiteboardData {
  if (!Array.isArray(style)) return style;
  if (style.length !== styleKeys.length) throw invalid();
  return namedStyle(style);
}

// 只压缩完整识别的笔刷。新增字段沿用具名对象，不能因为显示参数相同而丢失。
function encodeBrush(meta: unknown, count: unknown) {
  if (meta === null) return null;
  if (!record(meta) || meta.count !== count) throw invalid();
  const { version, tool, pen, brush } = meta;
  if (version !== 1 || Object.keys(meta).length !== 5 || !record(brush)) return meta;
  const { mode, curve, width, response, beta, motionScale } = brush;
  if (
    typeof tool !== "string" ||
    typeof pen !== "boolean" ||
    ![mode, curve, width, response, beta].every(Number.isFinite) ||
    (motionScale !== undefined && !Number.isFinite(motionScale)) ||
    Object.keys(brush).length !== (motionScale === undefined ? 5 : 6)
  )
    return meta;
  const encoded = [version, tool, pen, mode, curve, width, response, beta];
  if (motionScale !== undefined) encoded.push(motionScale);
  return encoded;
}

// 参数随块创建，不引用某一笔。删除、改色或撤销首笔不会改变相邻笔的解释。
export class InkPackIndex {
  private initial?: string;
  get profile() {
    if (!this.initial) throw invalid();
    return this.initial;
  }
  encode(tuple: unknown[]) {
    const brush = encodeBrush(tuple[7], tuple[5]);
    const profile = JSON.stringify([tuple[6], brush]);
    this.initial ??= profile;
    if (profile === this.profile) {
      tuple[6] = 0;
      // 草稿恢复只靠 null 区分三列旧笔和四列压感笔。
      tuple[7] = brush === null ? null : 0;
    } else tuple[7] = brush;
    return JSON.stringify(tuple);
  }
}

function decodeBrush(value: unknown) {
  if (value === null) return null;
  if (record(value) && Number.isSafeInteger(value.count)) return value;
  if (!Array.isArray(value) || (value.length !== 8 && value.length !== 9)) throw invalid();
  const [version, tool, pen, mode, curve, width, response, beta, motionScale] = value;
  if (
    version !== 1 ||
    typeof tool !== "string" ||
    typeof pen !== "boolean" ||
    !value.slice(3).every(Number.isFinite)
  )
    throw invalid();
  const brush = { mode, curve, width, response, beta, ...(value.length === 9 && { motionScale }) };
  return { version, tool, pen, brush: Object.freeze(brush) };
}

export function decodePackBrush(value: unknown, count: number) {
  const meta = decodeBrush(value);
  return meta && { count, ...meta };
}

export function readInkProfile(raw: unknown) {
  if (typeof raw !== "string") throw invalid();
  const data = JSON.parse(raw);
  if (!Array.isArray(data) || data.length !== 2 || !data[0] || typeof data[0] !== "object")
    throw invalid();
  const style = Object.freeze(decodeStyle(data[0]));
  const meta = decodeBrush(data[1]);
  assertWhiteboardJson(style);
  assertWhiteboardJson(meta, 1);
  if (meta?.brush && typeof meta.brush === "object") Object.freeze(meta.brush);
  // 公共样式只解析一次，相同点数可共用只读的完整笔刷。具名格式自带的点数也要匹配。
  let previous: WhiteboardData | undefined;
  return {
    raw,
    style,
    brush(code: unknown, count: number) {
      if (code !== (meta === null ? null : 0)) throw invalid();
      if (!meta) return null;
      if (previous?.count === count) return previous;
      const current = Object.freeze({ count, ...meta });
      if (current.count !== count) throw invalid();
      return (previous = current);
    },
  };
}

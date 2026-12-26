import { cutMask } from "../src/editing.mjs";

const sources = { 笔: "pen", 触摸: "touch", 鼠标: "mouse", 合成: "synthetic" };
const labels = Object.fromEntries(Object.entries(sources).map(([key, value]) => [value, key]));

function pack(rows) {
  const data = new DataView(new ArrayBuffer(rows.length * 4));
  rows.forEach((value, i) => data.setFloat32(4 * i, value, true));
  const bytes = new Uint8Array(data.buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

function unpack(text) {
  const binary = atob(text);
  const view = new DataView(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) view.setUint8(i, binary.charCodeAt(i));
  return Float32Array.from({ length: binary.length / 4 }, (_, i) => view.getFloat32(i * 4, true));
}

export function brush({ mode, width, beta, response, curve = 1 }) {
  return { mode, width, response, beta, curve };
}

export function equivalent(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  return (
    Array.isArray(a) === Array.isArray(b) &&
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(key => Object.hasOwn(b, key) && equivalent(a[key], b[key]))
  );
}

export class StrokeIds {
  constructor() {
    this.ids = new WeakMap();
  }
  id(object) {
    let id = this.ids.get(object);
    if (!id) {
      id = Array.from(crypto.getRandomValues(new Uint8Array(16)), n =>
        n.toString(16).padStart(2, "0")
      ).join("");
      this.ids.set(object, id);
    }
    return id;
  }

  cuts(items) {
    return items.map(c => ({ id: this.id(c), points: c.points, radius: c.radius }));
  }

  encode(stroke, config) {
    const { rows, dx, dy, cuts, color, tool, scale, source } = stroke;
    return {
      id: this.id(rows),
      brush: brush(stroke.brush ?? config),
      rows: pack(rows),
      dx,
      dy,
      color,
      tool,
      scale,
      source: sources[source],
      cuts: this.cuts(cuts),
    };
  }

  document(strokes, config) {
    return { config: brush(config), strokes: strokes.map(s => this.encode(s, config)) };
  }

  restore(document, previous = []) {
    const byId = new Map(previous.map(s => [this.id(s.rows), s]));
    const strokes = document.strokes.map(({ id, rows, cuts, source, ...style }) => {
      const old = byId.get(id);
      const samples = old?.rows ?? unpack(rows);
      if (old) {
        const prior = this.encode(old);
        // 互编可以改宽、改色和移动，原始点、笔型与压力算法仍属于同一笔的身份。
        const returned = {
          ...prior,
          ...style,
          rows,
          source,
          dx: prior.dx,
          dy: prior.dy,
          color: prior.color,
          brush: { ...style.brush, width: prior.brush.width },
        };
        if (!equivalent(returned, prior)) throw Error("返回稿修改了已有原笔，请保留两份稿件");
        if (
          old.dx === style.dx &&
          old.dy === style.dy &&
          old.color === style.color &&
          old.brush.width === style.brush.width &&
          equivalent(prior.cuts, cuts)
        )
          return old;
      }
      this.ids.set(samples, id);
      return {
        ...style,
        brush: old && old.brush.width === style.brush.width ? old.brush : style.brush,
        rows: samples,
        source: labels[source],
        cuts: cuts.map(c => {
          const mask = cutMask(c.points, c.radius);
          this.ids.set(mask, c.id);
          return mask;
        }),
      };
    });
    return { config: document.config, strokes };
  }
}

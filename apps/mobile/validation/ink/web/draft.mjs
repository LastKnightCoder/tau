import { cutMask, restore, serialize } from "../../../../../packages/ink/validation/session.mjs";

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

function brush({ mode, width, beta, response, curve = 1 }) {
  return { mode, width, response, beta, curve };
}

// A legacy file with unrecognised fields must not be shadowed by a lossy import.
function equivalent(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  return (
    Array.isArray(a) === Array.isArray(b) &&
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(key => Object.hasOwn(b, key) && equivalent(a[key], b[key]))
  );
}

export function legacyPage(json) {
  const data = restore(json, { mixed: true });
  if (!equivalent(JSON.parse(json), JSON.parse(serialize(data.strokes, data.config))))
    throw Error("旧笔迹包含不能完整读取的内容，已保留原文件");
  return data;
}

// Committed strokes are immutable. Moves and masks reuse the original Float32Array,
// including when undo brings a deleted stroke back at its original position.
export class Draft {
  constructor(key, request) {
    this.key = key;
    this.request = request;
    this.ids = new WeakMap();
    this.strokes = [];
    this.token = null;
    this.revision = 0;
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

  async open() {
    const saved = await this.request(this.key, null);
    if (!saved) return null;
    const strokes = saved.document.strokes.map(({ id, rows, cuts, source, ...style }) => {
      const samples = unpack(rows);
      this.ids.set(samples, id);
      return {
        ...style,
        rows: samples,
        source: labels[source],
        cuts: cuts.map(c => {
          const mask = cutMask(c.points, c.radius);
          this.ids.set(mask, c.id);
          return mask;
        }),
      };
    });
    this.strokes = strokes;
    this.token = saved.token;
    this.revision = saved.revision;
    return { config: saved.document.config, strokes };
  }

  cuts(items) {
    return items.map(c => ({ id: this.id(c), points: c.points, radius: c.radius }));
  }

  diff(strokes, config) {
    const old = new Map(this.strokes.map((s, index) => [s.rows, { s, index }]));
    const insert = [],
      edit = [];
    let cursor = -1;
    for (const [index, stroke] of strokes.entries()) {
      const { rows, dx, dy, cuts, color, tool, scale, source } = stroke;
      const prior = old.get(rows);
      if (prior) {
        if (prior.index <= cursor) throw Error("未支持的笔迹重排");
        cursor = prior.index;
        old.delete(rows);
        if (prior.s === stroke) continue;
        if (
          prior.s.brush !== stroke.brush ||
          prior.s.color !== color ||
          prior.s.scale !== scale ||
          prior.s.source !== source ||
          prior.s.tool !== tool
        )
          throw Error("笔迹身份已变化");
        edit.push({
          id: this.id(rows),
          dx,
          dy,
          cuts: prior.s.cuts === cuts ? null : this.cuts(cuts),
        });
      } else {
        insert.push({
          index,
          stroke: {
            id: this.id(rows),
            brush: brush(stroke.brush),
            rows: pack(rows),
            dx,
            dy,
            color,
            tool,
            scale,
            source: sources[source],
            cuts: this.cuts(cuts),
          },
        });
      }
    }
    return { config, insert, edit, remove: Array.from(old.keys(), rows => this.id(rows)) };
  }

  async send(pending) {
    this.uncertain = pending;
    const result = await this.request(this.key, pending.data);
    if (result.revision !== this.revision + 1 || !result.token) throw Error("手写回执与原稿不符");
    this.token = result.token;
    this.revision = result.revision;
    this.strokes = pending.strokes;
    this.uncertain = null;
    return result;
  }

  // Capture this gesture now, but compare only with the last durable page when the queue runs.
  save(strokes, settings) {
    const config = brush(settings);
    return async () => {
      if (this.uncertain) {
        const stored = await this.request(this.key, null);
        if ((stored?.token ?? null) !== this.token) {
          const prior = this.uncertain;
          const receipt = await this.send(prior);
          if (prior.strokes === strokes && equivalent(prior.config, config)) return receipt;
        } else this.uncertain = null;
      }
      const data = JSON.stringify({ base: this.token, change: this.diff(strokes, config) });
      return this.send({ data, strokes, config });
    };
  }
}

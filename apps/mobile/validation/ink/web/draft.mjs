import { openOutbox, transaction } from "./outbox.mjs";
import { restore, serialize } from "../../../../../packages/ink/validation/session.mjs";
import { brush, equivalent, StrokeIds } from "../../../../../packages/ink/validation/document.mjs";

// A legacy file with unrecognised fields must not be shadowed by a lossy import.
export function legacyPage(json) {
  const data = restore(json, { mixed: true });
  if (!equivalent(JSON.parse(json), JSON.parse(serialize(data.strokes, data.config))))
    throw Error("旧笔迹包含不能完整读取的内容，已保留原文件");
  return data;
}

// Committed strokes are immutable. Moves and masks reuse the original Float32Array,
// including when undo brings a deleted stroke back at its original position.
export class Draft extends StrokeIds {
  constructor(key, request, namespace) {
    super();
    this.key = key;
    this.request = request;
    this.namespace = namespace;
    this.strokes = [];
    this.token = null;
    this.revision = 0;
    this.pending = [];
  }

  async open() {
    let saved = await this.request(this.key, null);
    this.outbox = await openOutbox(this.namespace);
    const raw = await this.queued();
    if (raw !== undefined) {
      const { key, base, revision, changes } = raw;
      const ahead = (saved?.revision ?? 0) - revision;
      if (
        key !== this.key ||
        !Number.isSafeInteger(revision) ||
        revision < 0 ||
        !Array.isArray(changes) ||
        !changes.length ||
        ahead < 0 ||
        (!ahead && (saved?.token ?? null) !== base)
      )
        throw Error("待恢复编辑与原稿不一致，已停止写入");
      this.token = base;
      this.revision = revision;
      // 单次丢回执沿用幂等重送。更早的残留只能按原顺序从已经校验过的历史中逐条确认。
      const recorded = ahead > 1 ? Math.min(ahead, changes.length) : 0;
      for (let i = 0; i < recorded; i++) {
        const confirm = { current: saved.token, revision: this.revision + 1 };
        const data = JSON.stringify({ base: this.token, change: changes[i], confirm });
        const token = await this.request(this.key, data);
        if (typeof token !== "string" || !token) throw Error("缺少手写恢复回执");
        this.token = token;
        this.revision++;
      }
      this.pending = changes.slice(recorded).map(change => ({ change }));
      if (recorded) {
        if (recorded === ahead && this.token !== saved.token) throw Error("手写恢复回执不符");
        await this.stage();
      }
      if (this.pending.length) {
        while (this.pending.length) await this.send();
        saved = await this.request(this.key, null);
        if (saved?.token !== this.token) throw Error("恢复后的版本不符");
      }
      this.recovered = changes.length;
    }
    if (!saved) return null;
    const data = this.restore(saved.document);
    this.strokes = data.strokes;
    this.token = saved.token;
    this.revision = saved.revision;
    return data;
  }

  diff(strokes, config, priorStrokes) {
    const old = new Map(priorStrokes.map((s, index) => [s.rows, { s, index }]));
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
          (prior.s.brush !== stroke.brush &&
            !equivalent(prior.s.brush, { ...stroke.brush, width: prior.s.brush.width })) ||
          prior.s.scale !== scale ||
          prior.s.source !== source ||
          prior.s.tool !== tool
        )
          throw Error("笔迹身份已变化");
        edit.push({
          id: this.id(rows),
          dx,
          dy,
          ...(prior.s.color === color ? {} : { color }),
          ...(prior.s.brush.width === stroke.brush.width ? {} : { width: stroke.brush.width }),
          cuts: prior.s.cuts === cuts ? null : this.cuts(cuts),
        });
      } else {
        insert.push({ index, stroke: this.encode(stroke, config) });
      }
    }
    return { config, insert, edit, remove: Array.from(old.keys(), rows => this.id(rows)) };
  }

  queued() {
    return transaction(this.outbox, this.key);
  }

  // A single row prevents a failed write leaving a gap between queued edits.
  stage() {
    const record = this.pending.length
      ? {
          key: this.key,
          base: this.token,
          revision: this.revision,
          changes: this.pending.map(p => p.change),
        }
      : null;
    this.staged = transaction(this.outbox, this.key, record);
    this.staged.catch(() => {
      /* The queue reports the error when it reaches this edit. */
    });
    return this.staged;
  }

  async send() {
    await this.staged;
    const item = this.pending[0];
    const data = JSON.stringify({ base: this.token, change: item.change });
    const result = await this.request(this.key, data);
    if (result.revision !== this.revision + 1 || !result.token) throw Error("手写回执与原稿不符");
    this.pending.shift();
    this.token = result.token;
    this.revision = result.revision;
    this.strokes = item.strokes;
    this.lowSpace = result.lowSpace;
    // A stale final record only repeats an already durable edit. A nonempty
    // queue must advance its durable base before dispatching the next edit.
    const advanced = this.stage();
    if (this.pending.length) await advanced;
    return result;
  }

  save(strokes, settings) {
    const config = brush(settings);
    const prior = this.pending.at(-1);
    let item = prior;
    if (!prior || prior.strokes !== strokes || !equivalent(prior.change.config, config)) {
      try {
        item = { strokes, change: this.diff(strokes, config, prior?.strokes ?? this.strokes) };
        this.pending.push(item);
      } catch (error) {
        return async () => {
          throw error;
        };
      }
    }
    this.stage();
    return async () => {
      let result;
      while (this.pending.includes(item)) result = await this.send();
      return result;
    };
  }
}

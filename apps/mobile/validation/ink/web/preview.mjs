import { drawPage } from "../../../../../packages/ink/validation/paper.mjs";

// 限制合并范围。最后一包赶上当前刷新时立即画出，不能让第一点等后续输入。
const maxFloats = 64 * 4;

export class PreviewQueue {
  constructor(draw, frameMs, lowerOffset) {
    this.draw = draw;
    this.frameMs = frameMs;
    this.lowerOffset = lowerOffset;
    this.pending = null;
    this.frame = null;
    this.peak = 0;
  }

  reset() {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
    this.pending = null;
  }

  flush() {
    const batch = this.pending;
    this.reset();
    if (batch) this.draw(batch);
  }

  receive(event) {
    if (event.kind !== "preview") {
      if (
        event.kind === "stroke" &&
        this.pending?.id === event.id &&
        this.pending.epoch === event.epoch
      )
        this.flush();
      else this.reset();
      this.draw(event);
      return;
    }
    const { cooked, offset, id, epoch, sentMs } = event;
    if (!cooked?.length || !offset) {
      this.reset();
      this.draw(event);
      return;
    }
    const previous = this.pending;
    if (
      previous &&
      (id !== previous.id ||
        epoch !== previous.epoch ||
        offset !== previous.offset + previous.cooked.length ||
        previous.cooked.length + cooked.length > maxFloats)
    )
      this.flush();
    const late = performance.now() - sentMs + this.lowerOffset >= this.frameMs;
    if (!this.pending && (!late || cooked.length >= maxFloats)) {
      this.draw(event);
      return;
    }
    if (!this.pending) this.pending = { ...event, cooked: Array.from(cooked) };
    else {
      for (const value of cooked) this.pending.cooked.push(value);
      this.pending.sentMs = sentMs;
    }
    this.peak = Math.max(this.peak, this.pending.cooked.length / 4);
    if (!late || this.pending.cooked.length >= maxFloats) this.flush();
    else if (this.frame === null) this.frame = requestAnimationFrame(() => this.flush());
  }
}

// 只在隔离回放的投递边界暂扣连续包，复现线程恢复后一次收到多批的情形。
export class PreviewFeed {
  constructor(native, maxHz, lowerOffset, request, compete) {
    this.native = native;
    this.hold = request.pressure === "burst";
    this.compete = compete;
    this.deferred = [];
    this.issued = [];
    this.arrivals = [];
    this.started = [];
    this.completed = [];
    this.workMs = [];
    this.afterRelease = [];
    this.packets = 0;
    this.draws = 0;
    this.frameMs = 1000 / maxHz;
    if (request.schedule)
      this.queue = new PreviewQueue(e => this.draw(e), this.frameMs, lowerOffset);
  }

  draw(event) {
    const start = performance.now();
    void this.native.accept(event);
    if (event.kind === "preview") {
      this.draws++;
      const now = performance.now();
      const size = event.offset + event.cooked.length;
      while (this.issued.length && this.issued[0].end <= size) {
        const item = this.issued.shift();
        this.started.push(start - item.sent);
        this.completed.push(now - item.sent);
        this.afterRelease.push(now - item.released);
      }
    }
  }

  release() {
    const released = performance.now();
    for (const event of this.deferred) {
      this.issued.push({ end: event.offset + event.cooked.length, sent: event.sentMs, released });
      if (this.queue) this.queue.receive(event);
      else this.draw(event);
    }
    this.deferred.length = 0;
  }

  reset() {
    this.queue?.reset();
    this.deferred.length = 0;
    this.issued.length = 0;
  }

  receive(event) {
    if (event.kind !== "preview") {
      if (event.kind === "stroke") this.release();
      else this.reset();
      if (this.queue) this.queue.receive(event);
      else this.draw(event);
      return;
    }
    if (event.epoch !== this.native.epoch || this.native.applied.has(event.id)) return;
    this.arrivals.push(performance.now() - event.sentMs);
    if (this.compete) {
      const ms = this.compete(event);
      if (ms !== null) this.workMs.push(ms);
    }
    this.packets++;
    this.deferred.push(event);
    if (!this.hold || !event.offset || this.deferred.length >= 6) this.release();
  }
}

// 另一张密集页固定在合成输入的 200、700 ms 等时刻刷新，避免用空转或延时冒充渲染。
export function renderingPressure(editor) {
  const canvas = document.createElement("canvas");
  canvas.style.cssText =
    "position:fixed;left:-2000px;top:0;width:960px;height:500px;visibility:hidden";
  document.body.append(canvas);
  const buffer = document.createElement("canvas");
  const strokes = editor.strokes.slice(0, 800);
  const display = { time: Infinity, colors: editor.colors, selected: new Set() };
  let next = 200;
  return {
    render(event) {
      if (!event.offset) next = 200;
      if (event.cooked.at(-1) < next) return null;
      const begin = performance.now();
      while (event.cooked.at(-1) >= next) {
        drawPage(canvas, buffer, editor.filter, editor.config, strokes, display);
        canvas.getContext("2d").getImageData(0, 0, 1, 1);
        next += 500;
      }
      return performance.now() - begin;
    },
    remove() {
      canvas.remove();
      canvas.width = buffer.width = 0;
    },
  };
}

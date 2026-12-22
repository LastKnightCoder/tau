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
    this.afterRelease = [];
    this.delivered = [];
    this.onsets = [];
    this.dueToSend = [];
    this.dueToDraw = [];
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
        if (this.native.timing) {
          item.done = now;
          if (!event.offset) requestAnimationFrame(() => (item.frame = performance.now()));
          this.delivered.push(item);
        }
      }
    }
  }

  // 用原始点的计划时刻对账，合并绘制的各包共享完成时间，发包前的等待不能漏算。
  finishStroke(start, rows) {
    if (!Number.isFinite(start)) throw Error("缺少回放起始时刻");
    let offset = 0;
    for (const { end, sent, done } of this.delivered) {
      if (end <= offset || end > rows.length || end % 4) throw Error("预览采样范围异常");
      for (; offset < end; offset += 4) {
        const due = start + rows[offset + 3];
        if (!Number.isFinite(sent - due) || !Number.isFinite(done - due))
          throw Error("采样时序无效");
        this.dueToSend.push(sent - due);
        this.dueToDraw.push(done - due);
      }
    }
    if (offset !== rows.length) throw Error("预览时序缺少采样点");
    this.onsets.push({ first: this.delivered[0], due: start + rows[3] });
    this.delivered.length = 0;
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
    this.compete?.(event);
    this.packets++;
    this.deferred.push(event);
    if (!this.hold || !event.offset || this.deferred.length >= 6) this.release();
  }
}

// 另一张密集页固定在合成输入的 200、700 ms 等时刻刷新，避免用空转或延时冒充渲染。
export function renderingPressure(editor, sliced, readOften) {
  const canvas = document.createElement("canvas");
  canvas.style.cssText =
    "position:fixed;left:-2000px;top:0;width:960px;height:500px;visibility:hidden";
  document.body.append(canvas);
  const ctx = readOften
    ? canvas.getContext("2d", { willReadFrequently: true })
    : canvas.getContext("2d");
  const frequent = ctx.getContextAttributes?.().willReadFrequently ?? null;
  const buffer = document.createElement("canvas");
  const strokes = editor.strokes.slice(0, 800);
  const display = { time: Infinity, colors: editor.colors, selected: new Set() };
  let next = 200,
    offset = 0,
    frame,
    failure;
  const pending = [],
    activeMs = [],
    slices = [],
    jobs = [];
  let work = 0,
    backlog = 0,
    sliceSize = 80;

  function paint() {
    const start = performance.now();
    // 提交绘图命令的时间不包括延后的栅格化，单帧还需限制笔数。
    const first = offset;
    const limit = sliced ? Math.min(strokes.length, offset + sliceSize) : strokes.length;
    do {
      const end = sliced ? Math.min(limit, offset + 40) : limit;
      drawPage(canvas, buffer, editor.filter, editor.config, strokes.slice(offset, end), {
        ...display,
        append: offset !== 0,
      });
      offset = end;
    } while (offset < limit && performance.now() - start < 4);
    // 触发实际栅格化，不能把未完成的绘制排除在阻塞时间之外。
    const read = performance.now();
    ctx.getImageData(0, 0, 1, 1);
    const end = performance.now();
    slices.push({ start, read, end, job: jobs.length, first, strokes: offset - first });
    const duration = end - start;
    activeMs.push(duration);
    work += duration;
    // 把像素读回也计入分片预算。短尾片不能用来估计一整个分片的成本。
    if (sliced && duration > 8) sliceSize = Math.max(40, sliceSize - 40);
    else if (sliced && duration < 4 && offset - first === sliceSize)
      sliceSize = Math.min(160, sliceSize + 40);
    if (offset === strokes.length) {
      jobs.push({ cost: work, elapsed: end - pending.shift() });
      offset = work = 0;
    }
  }

  function schedule() {
    if (!pending.length || frame !== undefined || failure) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      try {
        paint();
        schedule();
      } catch (error) {
        failure = error;
      }
    });
  }

  return {
    activeMs,
    slices,
    jobs,
    render(event) {
      if (!event.offset) next = 200;
      while (event.cooked.at(-1) >= next) {
        pending.push(performance.now());
        backlog = Math.max(backlog, pending.length);
        if (sliced) schedule();
        else paint();
        next += 500;
      }
    },
    async drain() {
      while (pending.length) {
        if (failure) throw failure;
        if (performance.now() - pending[0] > 4000) throw Error("密集页刷新积压");
        await new Promise(resolve => requestAnimationFrame(resolve));
      }
    },
    verify(gaps) {
      if (pending.length || offset || !jobs.length) throw Error("密集页未全部绘制");
      const pixels = () =>
        new Uint32Array(ctx.getImageData(0, 0, canvas.width, canvas.height).data.buffer);
      const actual = pixels();
      drawPage(canvas, buffer, editor.filter, editor.config, strokes, display);
      const expected = pixels();
      if (!expected.some(Boolean) || actual.some((pixel, i) => pixel !== expected[i]))
        throw Error("密集页最终像素与整画不同");
      const slowest = slices.reduce((a, b) => (a.end - a.start >= b.end - b.start ? a : b));
      // 只对齐页面同一时钟内的重叠，不能把异步绘制全部计为读回开销。
      const overlaps = (a, b) =>
        (gaps ?? []).filter(([time, dt]) => slices.some(row => row[a] < time + dt && row[b] > time))
          .length;
      return {
        sliced,
        backlog,
        frequent,
        slowest,
        strokes: slices.reduce((sum, row) => sum + row.strokes, 0),
        drawOverlap: overlaps("start", "read"),
        readOverlap: overlaps("read", "end"),
      };
    },
    remove() {
      if (frame !== undefined) cancelAnimationFrame(frame);
      canvas.remove();
      canvas.width = buffer.width = 0;
    },
  };
}

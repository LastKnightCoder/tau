import {
  brushForTool,
  highlighterOpacity,
  checkShortLine,
  usesContour,
} from "../../../../../packages/ink/src/index.mjs";
import { Channel, invoke } from "@tauri-apps/api/core";
import { projection, occlusion } from "./viewport.mjs";
import { contactTransition } from "./continuation.mjs";

export const surface = (action, options = {}) =>
  invoke("surface", { payload: { action, ...options } });
export const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
export const painted = async () => {
  await nextFrame();
  await nextFrame();
};

export function encodeSamples(rows) {
  const bytes = new Uint8Array(rows.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < rows.length; i++) view.setFloat32(i * 4, rows[i], true);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 4096)
    binary += String.fromCharCode(...bytes.subarray(i, i + 4096));
  return btoa(binary);
}

function strokeSamples(value) {
  const binary = atob(value);
  if (!binary.length || binary.length % 32 || binary.length > 200000 * 32)
    throw Error("笔迹数据长度异常");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  // 原始点会进入撤销历史，不能连带保留只用于本次对账的滤波点。
  const raw = new Float32Array(bytes.length / 8);
  const cooked = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    raw[i] = view.getFloat32(i * 4, true);
    cooked[i] = view.getFloat32(raw.byteLength + i * 4, true);
  }
  return [raw, cooked];
}

export class NativeInk {
  constructor(editor, receive, failed) {
    this.editor = editor;
    this.receive = receive;
    this.failed = failed;
    this.epoch = 0;
    this.layouts = new Map();
    this.backend = "native";
    this.channel = new Channel();
    this.channel.onmessage = event => this.dispatch(event);
    this.setup = Promise.resolve();
    this.applied = new Map();
    this.errors = [];
    this.stats = {
      received: 0,
      accepted: 0,
      points: 0,
      compared: 0,
      different: 0,
      duplicates: 0,
      rejected: 0,
    };
    this.trace = [];
  }

  dispatch(event) {
    if (this.feed) this.feed.receive(event);
    else void this.accept(event);
  }

  // 仅隔离回放临时注册数字预览入口，不接收提交、擦除或保存操作。
  async withViewPreview(run) {
    this.viewPreview = true;
    let packets = 0;
    globalThis.tauInkPreview = (epoch, id, sentMs, offset, cooked) => {
      if (this.epoch !== epoch || !this.layout?.directPreview) return;
      // 计时结束后还有取消探针，单独核对画面，不并入测量包。
      if (this.feed) packets++;
      this.dispatch({ kind: "preview", epoch, id, sentMs, offset, cooked });
    };
    try {
      const result = await run();
      const received =
        result.readings?.at(-1).packets ?? result.packets ?? result.delivery?.packets;
      if (!packets || packets !== received || this.errors.length)
        throw Error("没有完成 WebView 预览");
      return { ...result, viewPackets: packets };
    } finally {
      delete globalThis.tauInkPreview;
      this.viewPreview = false;
    }
  }

  async settled() {
    await document.fonts.ready;
    let stable = 0,
      prior;
    const start = performance.now();
    do {
      await nextFrame();
      const rect = this.editor.canvas.getBoundingClientRect();
      const key = [innerWidth, innerHeight, rect.x, rect.y, rect.width, rect.height].join("/");
      if (
        key === prior &&
        rect.width > 0 &&
        rect.height > 0 &&
        Math.abs(document.body.offsetHeight - innerHeight) <= 1
      )
        stable++;
      else stable = 0;
      prior = key;
      if (stable >= 3) return true;
    } while (performance.now() - start < 2500);
    return false;
  }

  async connect() {
    const { epoch, retired, packedStroke } = await invoke("connect", { onEvent: this.channel });
    this.packedStroke = packedStroke === true;
    // 返回试写稿会重新加载页面，原生视图仍保留上一次的布局序号。
    this.retired = retired;
    this.epoch = Math.max(this.epoch, epoch);
    this.key = null;
    await this.update();
  }

  update() {
    const { tool, color, page } = this.editor;
    const config = this.editor.brushFor(tool);
    const frame = projection(this.editor);
    const { box: rect, cos, sin, turn, unit, originX, originY } = frame;
    if (!rect.width || !rect.height) return this.setup;

    const erasing = tool === "erase" || tool === "remove";
    const resolved = brushForTool(config, tool);
    const viewportHeight = document.body.offsetHeight || innerHeight;
    const layout = {
      x: rect.left / innerWidth,
      y: rect.top / viewportHeight,
      width: rect.width / innerWidth,
      height: rect.height / viewportHeight,
      originX,
      originY,
      turn,
      cos,
      sin,
      pdfPage: Boolean(page),
      occlusion: occlusion(this.editor.card && !page, rect),
      units: rect.width * unit,
      refine: usesContour(config.mode, tool),
      checkShortLine: checkShortLine(config.mode, tool),
      mode: erasing ? 0 : config.mode,
      curve: config.curve ?? 1,
      erasing,
      releaseGeometry: this.releaseGeometry === true,
      viewPreview: this.viewPreview === true,
      pagePreview: tool === "high" && this.pagePreview === true,
      directPreview:
        tool === "high" &&
        this.pagePreview === true &&
        this.tiledPreview === true &&
        this.directPreview === true,
      tiledPreview: tool === "high" && this.pagePreview === true && this.tiledPreview === true,
      size: erasing ? this.editor.radii[tool] * 2 : resolved.width,
      response: resolved.response,
      beta: config.beta,
      alpha: tool === "high" ? highlighterOpacity : 1,
      rgb: parseInt(this.editor.colors[color].slice(1), 16),
      webInput:
        !this.suspended &&
        !this.editor.blocked &&
        !page?.pan &&
        (this.backend === "web" || tool === "lasso"),
      enabled:
        !this.suspended &&
        !this.editor.blocked &&
        !page?.pan &&
        this.backend === "native" &&
        ["pen", "mono", "high", "erase", "remove"].includes(tool),
      penOnly: this.editor.penOnly,
    };
    if (layout.webInput && tool === "high" && !this.editor.markerWarm) {
      this.editor.engine.warmPreview();
      this.editor.markerWarm = true;
    }
    const key = JSON.stringify([this.editor.target, tool, layout]);
    if (key === this.key) return this.setup;
    this.editor.clearJoin();
    this.feed?.reset();
    // 切换布局后旧取消消息会被丢弃，要在切换前撤掉这次橡皮的临时效果。
    if (this.eraseId !== undefined) {
      this.eraseId = undefined;
      this.editor.hidden = null;
      this.editor.paint();
    }
    if (this.preview) {
      this.preview = null;
      this.editor.restoreMarker();
    }
    this.key = key;
    layout.epoch = ++this.epoch;
    this.layout = layout;
    this.layouts.set(layout.epoch, {
      layout,
      frame: erasing ? frame : undefined,
      tool,
      color,
      brush: { ...config },
      target: this.editor.target,
    });
    if (this.layouts.size > 32) this.layouts.delete(this.layouts.keys().next().value);
    this.setup = this.setup.catch(() => undefined).then(() => surface("layout", { layout }));
    return this.setup;
  }

  drawPreview({ id, raw, cooked, offset }) {
    const { editor, layout, work } = this;
    if (this.preview?.id !== id) this.preview = { id, rows: [] };
    else if (layout.tiledPreview && !offset) throw Error("重复的荧光起点");
    if (layout.tiledPreview) {
      const color = editor.colors[this.layouts.get(layout.epoch).color];
      const prior = offset ? editor.tiles : null;
      const idle = editor.idleTiles.length;
      const reused = prior?.reused ?? 0;
      const processed = prior?.outlinePoints ?? 0;
      const filled = prior?.fillPoints ?? 0;
      const flattened = prior?.flattened ?? 0;
      const area = editor.extendMarker(offset, cooked, color, layout.alpha);
      if (work) {
        work.points += cooked.length / 4;
        work.processed += editor.tiles.outlinePoints - processed;
        work.fillPoints += editor.tiles.fillPoints - filled;
        work.flattened += editor.tiles.flattened - flattened;
        this.preview.rows.push(cooked);
        work.joins += Number(offset > 0);
        work.pixels += area;
        work.peakPixels = Math.max(work.peakPixels, editor.tiles.pixels);
        work.peakIdle = Math.max(work.peakIdle, idle);
        work.reused += editor.tiles.reused - reused;
      }
      return;
    }
    const { rows } = this.preview;
    for (const value of raw) rows.push(value);
    if (this.patchPreview) editor.previewMarker(rows);
    else editor.gesture(rows, "合成", "high", { preview: true });
    if (work) {
      const area = editor.markerArea;
      work.points += raw.length / 4;
      work.processed += rows.length / 4;
      work.fillPoints += rows.length / 4;
      if (area) work.pixels += area[2] * area[3];
      const base = editor.markerBase;
      if (base) work.peakPixels = Math.max(work.peakPixels, base.width * base.height);
    }
  }

  remember(id, result) {
    this.applied.set(id, result);
    if (this.applied.size > 128) this.applied.delete(this.applied.keys().next().value);
  }

  async accept(event) {
    const begin = performance.now();
    const { id, epoch } = event;
    let { raw, cooked } = event;
    if (event.kind === "interrupted") {
      if (this.preview?.id === id) {
        this.preview = null;
        if (this.editor.tiles) this.editor.restoreMarker();
        else this.editor.paint();
      }
      this.remember(id, { accepted: false, error: event.reason });
      return;
    }
    const preview = this.preview?.id === id ? this.preview : null;
    if (preview && event.kind !== "preview") this.preview = null;
    if (event.kind === "preview") {
      if (epoch !== this.epoch || this.applied.has(id) || !this.layout.pagePreview) return;
      try {
        this.transit?.push(begin - event.sentMs);
        this.drawPreview(event);
        this.previewTimes?.push(performance.now() - begin);
        this.stats.previewBatches = (this.stats.previewBatches ?? 0) + 1;
        this.stats.previewMaxMs = Math.max(this.stats.previewMaxMs ?? 0, performance.now() - begin);
      } catch (error) {
        this.editor.paint();
        this.errors.push(String(error));
        this.failed(error);
      }
      return;
    }
    if (event.kind === "cancel" || event.kind === "erase") {
      // 取消没有落笔回执，也要在最后一次接触后保存诊断。
      if (event.kind === "cancel") this.onDiagnosticChange?.();
      if (epoch !== this.epoch || this.applied.has(id)) return;
      if (event.kind === "cancel") {
        if (!this.layout.erasing && !this.layout.pagePreview) return;
        if (this.layout.erasing && this.eraseId !== id) return;
        this.eraseId = undefined;
        this.editor.hidden = null;
        if (this.editor.tiles) this.editor.restoreMarker();
        else this.editor.paint();
      } else if (this.layout.erasing) {
        try {
          if (this.eraseId !== id) this.onEraseStart?.();
          this.eraseId = id;
          this.editor.gesture(raw, "合成", this.editor.tool, {
            preview: true,
            frame: this.layouts.get(epoch).frame,
            radius: this.layout.size / 2,
          });
        } catch (error) {
          this.editor.hidden = null;
          this.editor.paint();
          this.failed(error);
        }
      }
      return;
    }
    if (event.kind !== "stroke") {
      this.errors.push("采样失败");
      this.failed(Error("采样失败，上一版已保留"));
      return;
    }
    this.stats.received++;
    if (this.eraseId === id) this.eraseId = undefined;
    if (this.applied.has(id)) {
      this.stats.duplicates++;
      return;
    }
    this.remember(id, null);
    let accepted = false,
      changed,
      transition,
      shortLine = false,
      error;
    try {
      // 抬笔时已冻结内容坐标。仅布局改变不应丢弃在途动作，换页后绝不套到新目标。
      const sourceLayout = this.layouts.get(epoch);
      if (!sourceLayout || sourceLayout.target !== this.editor.target)
        throw Error("页面已切换，拒绝旧预览");
      const { layout, tool, color } = sourceLayout;
      const source = { touch: "触摸", pen: "笔", synthetic: "合成" }[event.source];
      if (this.packedStroke) {
        if (typeof event.samples !== "string" || raw !== undefined || cooked !== undefined)
          throw Error("原生笔迹编码与连接约定不符");
        [raw, cooked] = strokeSamples(event.samples);
      } else if (event.samples !== undefined) throw Error("非预期的紧凑笔迹");
      if (!source || !raw?.length || !cooked?.length || raw.length !== cooked.length)
        throw Error("批次长度或来源异常");
      const input = raw instanceof Float32Array ? raw : new Float32Array(raw);
      let reference = this.editor.filter(input, {
        mode: layout.mode,
        curve: layout.curve,
        width: layout.size,
        response: layout.response,
        beta: layout.beta,
      });
      const brush = this.editor.completedBrush(input, source, tool, sourceLayout.brush, reference);
      shortLine = brush.mode !== sourceLayout.brush.mode;
      if (shortLine) reference = this.editor.filter(input, brush);
      let different = 0;
      for (let i = 0; i < cooked.length; i++) {
        if (reference[i] !== Math.fround(cooked[i])) different++;
      }
      if (preview && layout.tiledPreview && this.work) {
        let index = 0;
        for (const batch of preview.rows) {
          for (const value of batch) {
            if (reference[index++] !== Math.fround(value)) throw Error("暂画与落笔几何不符");
          }
        }
        this.work.verified += index / 4;
      }
      this.stats.compared += reference.length;
      this.stats.different += different;
      if (different) throw Error("跨端几何漂移 " + different);
      const previous = this.editor.previousContact;
      changed = this.receive(input, source, tool, color, brush, {
        channel: "native",
        frame: sourceLayout.frame,
        radius: layout.erasing ? layout.size / 2 : undefined,
        epoch,
        id,
        startMs: event.startMs,
      });
      if (changed && source === "笔" && tool === "pen")
        transition = contactTransition(previous, this.editor.previousContact);
      // Ordinary drafts acknowledge native input only after the durable receipt.
      if (changed instanceof Promise) {
        const saving = changed;
        changed = false;
        changed = await saving;
      }
      accepted = true;
      this.stats.accepted++;
      this.stats.points += raw.length / 4;
    } catch (e) {
      this.editor.hidden = null;
      this.editor.paint();
      this.stats.rejected++;
      error = String(e);
      this.errors.push(error);
      this.failed(e);
    }
    const pageMs = performance.now() - begin;
    await (this.beforeAck ?? painted)();
    const ackAt = performance.now();
    let ack;
    try {
      ack = await surface("ack", { id, accepted });
    } catch (e) {
      error = String(e);
      this.failed(e);
    }
    const sample = {
      id,
      accepted,
      changed,
      transition,
      shortLine,
      error,
      batches: event.batches,
      points: raw?.length / 4,
      filterUs: event.filterUs,
      previewEncodeUs: event.previewEncodeUs,
      ...(this.timing && { start: event.startMs, up: event.upMs, receive: begin, ackAt, ack }),
      pageMs,
      ackMs: performance.now() - begin,
    };
    this.remember(id, sample);
    this.trace.push(sample);
    if (this.trace.length > 256) this.trace.shift();
    this.onDiagnosticChange?.();
  }

  async submit(rows, options = {}) {
    await this.update();
    const payload =
      this.packedInput && !options.source && rows.length > 0 && rows.length <= 4096 * 4
        ? { samples: encodeSamples(rows) }
        : { rows: Array.from(rows) };
    const { id } = await surface("simulate", { ...payload, ...options });
    if (["begin", "more", "cancel"].includes(options.phase)) return id;
    return this.wait(id);
  }

  async wait(id) {
    const start = performance.now();
    while (!this.applied.get(id)) {
      if (performance.now() - start > 6000) throw Error("页面未确认 " + id);
      await nextFrame();
    }
    const result = this.applied.get(id);
    if (!result.accepted || result.error) throw Error(result.error ?? "未接纳");
    return result;
  }

  async report() {
    return {
      ...this.stats,
      ...(await surface("metrics")),
      last: this.trace.at(-1),
      errors: this.errors.slice(-4),
    };
  }
}

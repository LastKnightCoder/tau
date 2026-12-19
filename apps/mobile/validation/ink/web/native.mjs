import { Channel, invoke } from "@tauri-apps/api/core";
import { view } from "../../../../../packages/ink/validation/paper.mjs";
import { colors } from "./editor.mjs";

export const surface = (action, options = {}) =>
  invoke("surface", { payload: { action, ...options } });
export const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
export const painted = async () => {
  await nextFrame();
  await nextFrame();
};

export class NativeInk {
  constructor(editor, receive, failed) {
    this.editor = editor;
    this.receive = receive;
    this.failed = failed;
    this.epoch = 0;
    this.backend = "native";
    this.penOnly = false;
    this.channel = new Channel();
    this.channel.onmessage = event => {
      void this.accept(event);
    };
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

  async connect() {
    await invoke("connect", { onEvent: this.channel });
    await this.update();
  }

  update() {
    const { canvas, config, tool, color } = this.editor;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return this.setup;
    const { scale, x, y } = view(canvas);
    const layout = {
      x: rect.left / innerWidth,
      y: rect.top / innerHeight,
      width: rect.width / innerWidth,
      height: rect.height / innerHeight,
      originX: -x / scale,
      originY: -y / scale,
      units: rect.width / scale,
      mode: config.mode,
      size: config.width * (tool === "high" ? 3.5 : 1),
      response: tool === "pen" ? config.response : 0,
      beta: config.beta,
      alpha: tool === "high" ? 0.43 : 1,
      rgb: parseInt(colors[color].slice(1), 16),
      enabled: this.backend === "native" && ["pen", "mono", "high"].includes(tool),
      penOnly: this.penOnly,
    };
    const key = JSON.stringify([tool, layout]);
    if (key === this.key) return this.setup;
    this.key = key;
    layout.epoch = ++this.epoch;
    this.layout = layout;
    this.setup = this.setup.catch(() => {}).then(() => surface("layout", { layout }));
    return this.setup;
  }

  async accept(event) {
    const begin = performance.now();
    const { id, raw, cooked, epoch } = event;
    if (event.kind !== "stroke") {
      this.errors.push("采样失败");
      this.failed(Error("采样失败，上一版已保留"));
      return;
    }
    this.stats.received++;
    if (this.applied.has(id)) {
      this.stats.duplicates++;
      return;
    }
    this.applied.set(id, null);
    if (this.applied.size > 128) this.applied.delete(this.applied.keys().next().value);
    let accepted = false,
      error;
    try {
      if (epoch !== this.epoch) throw Error("画布已变更，拒绝旧预览");
      const layout = this.layout;
      const source = { touch: "触摸", pen: "笔", synthetic: "合成" }[event.source];
      if (!source || !raw?.length || !cooked?.length || raw.length !== cooked.length)
        throw Error("批次长度或来源异常");
      const input = new Float32Array(raw);
      const reference = this.editor.filter(input, {
        mode: layout.mode,
        width: layout.size,
        response: layout.response,
        beta: layout.beta,
      });
      let different = 0;
      for (let i = 0; i < cooked.length; i++) {
        if (reference[i] !== Math.fround(cooked[i])) different++;
      }
      this.stats.compared += reference.length;
      this.stats.different += different;
      if (different) throw Error("跨端几何漂移 " + different);
      this.receive(input, source, this.editor.tool);
      accepted = true;
      this.stats.accepted++;
      this.stats.points += raw.length / 4;
    } catch (e) {
      this.stats.rejected++;
      error = String(e);
      this.errors.push(error);
      this.failed(e);
    }
    const pageMs = performance.now() - begin;
    await painted();
    try {
      await surface("ack", { id, accepted });
    } catch (e) {
      error = String(e);
      this.failed(e);
    }
    const sample = {
      id,
      accepted,
      error,
      batches: event.batches,
      points: raw?.length / 4,
      filterUs: event.filterUs,
      pageMs,
      ackMs: performance.now() - begin,
    };
    this.applied.set(id, sample);
    this.trace.push(sample);
    if (this.trace.length > 256) this.trace.shift();
    this.onAck?.();
  }

  async submit(rows, options = {}) {
    await this.update();
    const { id } = await surface("simulate", { rows: Array.from(rows), ...options });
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

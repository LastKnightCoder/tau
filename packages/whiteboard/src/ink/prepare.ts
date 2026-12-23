import type { InkPreview } from "@tau/ink";
import type { StoredBrush } from "./pressure";

export interface PackedPen {
  encoded: string;
  meta: StoredBrush;
  width: number;
}
export interface PreparedPen {
  points: Float64Array;
  preview: InkPreview;
}

type Lane = {
  worker: Worker;
  idle?: ReturnType<typeof setTimeout>;
  release(): void;
  pending: Array<(result?: PreparedPen[]) => void>;
};

// 同一线程按投递顺序回包。退出、启动失败或超时均放行原件，由主线程正常校验和绘制。
export class InkPreparation {
  private readonly lanes = new Set<Lane>();
  private disabled = false;
  get available() {
    return !this.disabled && typeof Worker !== "undefined";
  }

  constructor(private readonly module: WebAssembly.Module) {}

  private start() {
    const worker = new Worker(new URL("./prepare.worker.ts", import.meta.url), { type: "module" });
    const lane: Lane = {
      worker,
      pending: [],
      release: () => {
        clearTimeout(lane.idle);
        this.lanes.delete(lane);
        worker.terminate();
        for (const done of lane.pending.splice(0)) done();
      },
    };
    this.lanes.add(lane);
    worker.onerror = worker.onmessageerror = () => this.close();
    worker.onmessage = ({ data }: MessageEvent<PreparedPen[] | null>) => {
      const done = lane.pending.shift();
      if (!done) return;
      done(data ?? undefined);
      if (!lane.pending.length) lane.idle = setTimeout(lane.release, 1200);
    };
    worker.postMessage(this.module);
    return lane;
  }

  build(pens: PackedPen[]) {
    if (!this.available) return;
    try {
      const [least] = [...this.lanes].sort((a, b) => a.pending.length - b.pending.length);
      const lane = !least || (least.pending.length && this.lanes.size < 3) ? this.start() : least;
      clearTimeout(lane.idle);
      const task = new Promise<PreparedPen[] | undefined>(resolve => {
        // 后台无响应时同一画板只等一次，避免后续原件逐批重复超时。
        const timeout = setTimeout(() => this.close(), 900);
        lane.pending.push(result => {
          clearTimeout(timeout);
          resolve(result?.length === pens.length ? result : undefined);
        });
      });
      lane.worker.postMessage(pens);
      return task;
    } catch {
      this.close();
    }
  }

  close() {
    this.disabled = true;
    for (const lane of this.lanes) lane.release();
  }
}

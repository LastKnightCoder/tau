import type { InkPreview, PreparedFixedStroke } from "@tau/ink";
import type { HandwriteStyle } from "../utils/HandwriteUtil";
import type { StoredBrush } from "./pressure";

export interface PackedPen {
  encoded: string;
  meta: StoredBrush;
  width: number;
}
export interface PackedFixed {
  encoded: string;
  count: number;
  style: HandwriteStyle;
  width: number;
  height: number;
}
export interface PreparedPen {
  points: Float64Array;
  preview: InkPreview;
}

export type Packed = PackedPen | PackedFixed;
export type Prepared = PreparedPen | (PreparedFixedStroke & { count: number });
type Lane = {
  worker: Worker;
  idle?: ReturnType<typeof setTimeout>;
  release(): void;
  pending: Array<(result?: Prepared[]) => void>;
};

const parallelism = 3;

// 同一线程按投递顺序回包。退出、启动失败或超时均放行原件，由主线程正常校验和绘制。
export class InkPreparation {
  private readonly lanes = new Set<Lane>();
  private disabled = false;
  private active = 0;
  private next?: () => Promise<boolean>;
  get available() {
    return !this.disabled && typeof Worker !== "undefined";
  }

  constructor(private readonly module: WebAssembly.Module) {}

  // 更换视口时只保留最新的待构建集合。旧任务归还槽位后才取新任务，避免连续滚动时堆积。
  schedule(next: () => Promise<boolean>) {
    this.next = next;
    const pull = async () => {
      this.active++;
      try {
        while (this.next) {
          const current = this.next;
          if (!(await current()) && current === this.next) this.next = undefined;
        }
      } finally {
        this.active--;
      }
    };
    for (let i = this.active; i < parallelism; i++) void pull();
    return () => {
      if (this.next === next) this.next = undefined;
    };
  }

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
    worker.onmessage = ({ data }: MessageEvent<Prepared[] | null>) => {
      const done = lane.pending.shift();
      if (!done) return;
      done(data ?? undefined);
      if (!lane.pending.length) lane.idle = setTimeout(lane.release, 1200);
    };
    worker.postMessage(this.module);
    return lane;
  }

  build(pens: Packed[]) {
    if (!this.available) return;
    try {
      const [least] = [...this.lanes].sort((a, b) => a.pending.length - b.pending.length);
      const lane =
        !least || (least.pending.length && this.lanes.size < parallelism) ? this.start() : least;
      clearTimeout(lane.idle);
      const task = new Promise<Prepared[] | undefined>(resolve => {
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

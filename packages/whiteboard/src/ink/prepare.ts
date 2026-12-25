import type { InkPreview, PreparedFixedStroke } from "@tau/ink";
import type { HandwriteStyle } from "../utils/HandwriteUtil";
import type { StoredBrush } from "./pressure";
import type { BoardElement } from "../types";
import { blockType, packType } from "./packs";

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
  started: boolean;
  pending: Array<(result?: Prepared[]) => void>;
};

const parallelism = 3;
const idleMs = 1200;
const spare = new Map<Worker, ReturnType<typeof setTimeout>>();
const createWorker = () =>
  new Worker(new URL("./prepare.worker.ts", import.meta.url), { type: "module" });

// 用块的初始位置和笔数提示是否值得提前启动线程，不作为裁剪或取件依据。
function denseRegion(elements: readonly BoardElement[]) {
  const counts = new Map<string, number>();
  for (const element of elements) {
    if (element?.type !== blockType && element?.type !== packType) continue;
    const count = element.data?.strokeCount;
    const { x, y } = element.geometry ?? element;
    if (!Number.isSafeInteger(count) || count <= 0 || !Number.isFinite(x) || !Number.isFinite(y))
      continue;
    const cell = x + "/" + y;
    const total = (counts.get(cell) ?? 0) + count;
    if (total >= 512) return true;
    counts.set(cell, total);
  }
  return false;
}

// 只缓存尚未接收模块或原笔的空线程，领取后由当前画布独占并负责销毁。
export function prepareInkWorkers(elements: readonly BoardElement[]) {
  if (typeof Worker === "undefined" || spare.size >= parallelism || !denseRegion(elements)) return;
  while (spare.size < parallelism) {
    let worker: Worker;
    try {
      worker = createWorker();
    } catch {
      // 预启动失败不能阻止打开白板。
      return;
    }
    const release = () => {
      clearTimeout(spare.get(worker));
      if (spare.delete(worker)) worker.terminate();
    };
    spare.set(worker, setTimeout(release, idleMs));
    worker.onerror = release;
  }
}

function takeWorker() {
  const first = spare.entries().next();
  if (first.done) return createWorker();
  const [worker, timer] = first.value;
  clearTimeout(timer);
  spare.delete(worker);
  return worker;
}

// 同一线程按投递顺序回包。退出、启动失败或超时均放行原件，由主线程正常校验和绘制。
export class InkPreparation {
  private readonly lanes = new Set<Lane>();
  private disabled = false;
  private failures = 0;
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
    // 最多提前领取一轮后续内联批次，避免主线程挂载路径时后台空等。
    for (let i = this.active; i < parallelism * 2; i++) void pull();
    return () => {
      if (this.next === next) this.next = undefined;
    };
  }

  private start() {
    const worker = takeWorker();
    const lane: Lane = {
      worker,
      started: false,
      pending: [],
      release: () => {
        clearTimeout(lane.idle);
        this.lanes.delete(lane);
        worker.terminate();
        for (const done of lane.pending.splice(0)) done();
      },
    };
    this.lanes.add(lane);
    worker.onerror = worker.onmessageerror = () => this.fail(lane);
    worker.onmessage = ({ data }: MessageEvent<Prepared[] | null>) => {
      const done = lane.pending.shift();
      if (!done) return;
      lane.started = true;
      this.failures = 0;
      done(data ?? undefined);
      if (!lane.pending.length) lane.idle = setTimeout(lane.release, idleMs);
    };
    try {
      worker.postMessage(this.module);
      return lane;
    } catch (error) {
      lane.release();
      throw error;
    }
  }

  private fail(lane?: Lane) {
    if (this.disabled || (lane && !this.lanes.has(lane))) return;
    lane?.release();
    // 只有连续两轮并行任务均无响应时才停止重建，避免单个慢任务拖垮其他线程。
    if (++this.failures >= parallelism * 2) this.close();
  }

  build(pens: Packed[]) {
    if (!this.available) return;
    try {
      const [least] = [...this.lanes].sort((a, b) => a.pending.length - b.pending.length);
      const lane =
        !least || (least.pending.length && this.lanes.size < parallelism) ? this.start() : least;
      clearTimeout(lane.idle);
      const task = new Promise<Prepared[] | undefined>(resolve => {
        // 首批包含模块初始化；后续请求只计计算和排队时间。
        const timeout = setTimeout(() => this.fail(lane), lane.started ? 900 : 1800);
        lane.pending.push(result => {
          clearTimeout(timeout);
          resolve(result?.length === pens.length ? result : undefined);
        });
      });
      try {
        lane.worker.postMessage(pens);
      } catch {
        this.fail(lane);
      }
      return task;
    } catch {
      this.fail();
    }
  }

  close() {
    this.disabled = true;
    for (const lane of this.lanes) lane.release();
  }
}

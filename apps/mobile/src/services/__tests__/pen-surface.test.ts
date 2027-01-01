import { Channel } from "@tauri-apps/api/core";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, expect, it, vi } from "vitest";
import type { MobilePenSurface } from "../pen-surface";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  clearMocks();
  document.body.replaceChildren();
});

async function bridge() {
  vi.resetModules();
  vi.stubGlobal("isTauri", true);
  vi.useFakeTimers();
  const { presentPen, penBusy } = await import("../pen-surface");
  const receipts = new Map<number, boolean>();
  const saved: string[] = [];
  let channel: Channel<unknown> | undefined;
  let epoch = 0;
  mockIPC((command, args) => {
    if (
      command === "board_pen_connect" &&
      args &&
      "onEvent" in args &&
      args.onEvent instanceof Channel
    ) {
      channel = args.onEvent;
      return { epoch };
    }
    if (command !== "board_pen_update" || !args || !("payload" in args)) return;
    const packet = args.payload as
      | { action: "layout"; layout: { epoch: number } }
      | { action: "ack"; id: number; accepted: boolean };
    if (packet.action === "layout") epoch = packet.layout.epoch;
    else receipts.set(packet.id, packet.accepted);
  });
  async function show(
    name: string,
    element = document.body.appendChild(document.createElement("div")),
    pageIds?: string[]
  ) {
    element.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
    let origin = name;
    const surface: MobilePenSurface = {
      element,
      pageIds,
      regions: pageIds?.flatMap((_, i) => [0, i / pageIds.length, 1, 1 / pageIds.length, 800]),
      zoom: 1,
      rgb: 0,
      alpha: 1,
      refine: false,
      checkShortLine: false,
      holdToShape: true,
      brush: { mode: 0, width: 3, response: 0, beta: 0 },
      controls: () => [],
      contact(active, region) {
        if (active && region !== undefined) origin = name + "/" + pageIds?.[region];
      },
      finger: () => undefined,
      commit(rows, fitted) {
        saved.push(origin + "/" + rows[0] + (fitted ? "/shape" : ""));
        return true;
      },
    };
    const prior = epoch;
    const release = presentPen(surface);
    await vi.waitFor(() => expect(epoch).toBeGreaterThan(prior));
    if (!channel) throw Error("缺少原生输入通道");
    const target = channel,
      layout = epoch;
    return {
      element,
      release,
      begin(id: number, region?: number) {
        target.onmessage({ kind: "begin", id, epoch: layout, region });
      },
      end(id: number, fitted = false) {
        const bytes = new Uint8Array(new Float32Array([id, 2, 0.5, 0]).buffer);
        target.onmessage({
          kind: "stroke",
          id,
          epoch: layout,
          fitted,
          rawBytes: btoa(String.fromCharCode(...bytes)),
        });
      },
    };
  }
  return { show, penBusy, receipts, saved };
}

it("切到激光笔后，原生层只结算已接手的笔，退役后才到的落笔仍有拒绝回执", async () => {
  const { show, saved, receipts } = await bridge();
  const pen = await show("old");
  pen.begin(1);
  pen.release();
  pen.end(1, true);
  pen.begin(2);
  pen.end(2);
  await vi.runAllTimersAsync();
  expect(saved).toEqual(["old/1/shape"]);
  expect(receipts.get(1)).toBe(true);
  expect(receipts.get(2)).toBe(false);
});

it("换页后旧表面的落笔不能抢走正在书写的新笔", async () => {
  const { show, saved, receipts, penBusy } = await bridge();
  const old = await show("old");
  const next = await show("new");
  next.begin(3);
  old.begin(4);
  old.end(4);
  expect(penBusy(next.element)).toBe(true);
  next.end(3);
  await vi.runAllTimersAsync();
  expect(saved).toEqual(["new/3"]);
  expect(receipts.get(4)).toBe(false);
  expect(receipts.get(3)).toBe(true);
});

it("同一画布更新布局时接受旧帧的落笔，仍由原布局解释坐标且不重复接笔", async () => {
  const { show, saved, receipts } = await bridge();
  const first = await show("before");
  const resized = await show("after", first.element);
  first.begin(1);
  first.end(1);
  resized.begin(2);
  first.begin(1);
  resized.end(2);
  await vi.runAllTimersAsync();
  expect(saved).toEqual(["before/1", "after/2"]);
  expect(receipts.get(1)).toBe(true);
  expect(receipts.get(2)).toBe(true);
});

it("同一 PDF 表面翻页后只结算已开始的旧笔，换了顺序但仍可见的页按原布局接笔", async () => {
  const { show, saved, receipts, penBusy } = await bridge();
  const before = await show("before", undefined, ["p6", "p7"]);
  before.begin(1, 0);
  const after = await show("after", before.element, ["p7", "p8"]);
  before.end(1);
  before.begin(2, 1);
  before.end(2);
  after.begin(3, 1);
  before.begin(4, 0);
  before.end(4);
  expect(penBusy(after.element)).toBe(true);
  after.end(3);
  await vi.runAllTimersAsync();
  expect(saved).toEqual(["before/p6/1", "before/p7/2", "after/p8/3"]);
  expect(receipts.get(4)).toBe(false);
});

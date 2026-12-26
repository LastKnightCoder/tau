import assert from "node:assert/strict";
import test from "node:test";
import { PreviewFeed, PreviewQueue } from "./preview.mjs";

function setup(t) {
  const frames = new Set();
  t.mock.method(performance, "now", () => 50);
  globalThis.requestAnimationFrame = draw => {
    frames.add(draw);
    return draw;
  };
  globalThis.cancelAnimationFrame = draw => frames.delete(draw);
  t.after(() => {
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  });
  const log = [];
  const queue = new PreviewQueue(event => log.push(event.cooked ?? event.kind), 16, 0);
  const send = (offset, cooked, sentMs = 1) =>
    queue.receive({ kind: "preview", epoch: 3, id: 2, offset, cooked, sentMs });
  const tick = () => {
    for (const callback of [...frames]) callback();
  };
  return { log, queue, send, tick };
}

test("积压合并后仍按每个原始点的到期时刻计算等待，丢失末包时拒绝结算", t => {
  setup(t);
  const drawn = [];
  const native = {
    timing: true,
    epoch: 3,
    applied: new Map(),
    accept(event) {
      if (event.kind === "preview") drawn.push(...event.cooked);
    },
  };
  const feed = new PreviewFeed(native, 60, 0, { schedule: true });
  const rows = [1, 2, 1, 0, 2, 2, 1, 5, 3, 2, 1, 10, 4, 2, 1, 15];
  for (const [offset, end, sentMs] of [
    [0, 4, 1],
    [4, 12, 12],
    [12, 16, 20],
  ]) {
    feed.receive({
      kind: "preview",
      epoch: 3,
      id: 2,
      offset,
      cooked: rows.slice(offset, end),
      sentMs,
    });
  }
  feed.receive({ kind: "stroke", epoch: 3, id: 2 });
  feed.finishStroke(0, rows);
  assert.deepEqual(drawn, rows);
  assert.deepEqual(feed.dueToSend, [1, 7, 2, 5]);
  assert.deepEqual(feed.dueToDraw, [50, 45, 40, 35]);
  assert.throws(() => feed.finishStroke(60, rows));
});

test("首点立即出现，抬笔前排空迟到的连续点，下一帧不能再画一次", t => {
  const { queue, log, send, tick } = setup(t);
  send(0, [1, 2, 3, 4]);
  assert.deepEqual(log, [[1, 2, 3, 4]]);
  send(4, [5, 6, 7, 8]);
  send(8, [9, 10, 11, 12]);
  queue.receive({ kind: "stroke", id: 2, epoch: 3 });
  tick();
  assert.deepEqual(log, [[1, 2, 3, 4], [5, 6, 7, 8, 9, 10, 11, 12], "stroke"]);
});

test("恢复实时交付后立即追上最新一点，孤立的迟到包最迟在下一帧画出", t => {
  const { log, send, tick } = setup(t);
  send(4, [1, 2, 3, 4]);
  send(8, [5, 6, 7, 8], 50);
  assert.deepEqual(log, [[1, 2, 3, 4, 5, 6, 7, 8]]);
  send(12, [9, 10, 11, 12]);
  tick();
  assert.deepEqual(log.flat(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
});

test("取消与切页均不得留下会在下一帧重现的旧墨迹", t => {
  const { queue, log, send, tick } = setup(t);
  send(4, [1, 2, 3, 4]);
  queue.receive({ kind: "cancel", id: 2, epoch: 3 });
  send(4, [5, 6, 7, 8]);
  queue.reset();
  queue.receive({ kind: "preview", id: 3, epoch: 4, offset: 0, cooked: [9, 10, 11, 12] });
  tick();
  assert.deepEqual(log, ["cancel", [9, 10, 11, 12]]);
});

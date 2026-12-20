import assert from "node:assert/strict";
import test from "node:test";
import { PreviewQueue } from "./preview.mjs";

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

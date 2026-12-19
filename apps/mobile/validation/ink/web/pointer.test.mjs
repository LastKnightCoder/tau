import assert from "node:assert/strict";
import test from "node:test";
import { attachPointer } from "./pointer.mjs";

function setup(t) {
  // 在合成的系统事件边界验证跨指针仲裁和提交。坐标按 1:1 的内容画布手算。
  t.mock.method(globalThis, "requestAnimationFrame", () => 1);
  t.mock.method(globalThis, "cancelAnimationFrame", () => {});
  const canvas = {
    ownerDocument: new EventTarget(),
    clientWidth: 960,
    clientHeight: 500,
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    setPointerCapture() {
      throw new Error("系统已转移指针");
    },
  };
  const finished = [];
  attachPointer(
    { canvas, operation: () => "pen", selected: new Set(), paint() {} },
    (rows, source) => finished.push({ rows, source }),
    assert.fail
  );
  function send(type, id, x = 25) {
    const event = new Event("pointer" + type);
    Object.assign(event, {
      pointerType: id === 1 ? "pen" : "touch",
      pointerId: id,
      pressure: 0.5,
      isPrimary: true,
      clientX: x,
      clientY: 50,
    });
    if (type === "down") canvas.onpointerdown(event);
    else canvas.ownerDocument.dispatchEvent(event);
  }
  return { send, finished };
}

test.before(() => {
  globalThis.requestAnimationFrame = () => {};
  globalThis.cancelAnimationFrame = () => {};
  globalThis.devicePixelRatio = 1;
});

test("手掌先落或后落，掌触的取消均不能丢掉笔，重复抬笔也只提交一次", t => {
  const { send, finished } = setup(t);
  for (const palmFirst of [true, false]) {
    if (palmFirst) send("down", 2);
    send("down", 1);
    if (!palmFirst) send("down", 2);
    send("cancel", 2);
    send("up", 1, 125);
    send("up", 1, 145);
  }
  assert.deepEqual(
    finished.map(s => [s.source, s.rows[0], s.rows.at(-4)]),
    [
      ["笔", 25, 125],
      ["笔", 25, 125],
    ]
  );
});

test("所属指针被系统取消后不得写入，紧随其后的同编号短点仍可提交", t => {
  const { send, finished } = setup(t);
  send("down", 1);
  send("cancel", 1);
  send("up", 1, 60);
  send("down", 1, 80);
  send("up", 1, 80);
  assert.deepEqual(
    finished.map(s => s.rows[0]),
    [80]
  );
});

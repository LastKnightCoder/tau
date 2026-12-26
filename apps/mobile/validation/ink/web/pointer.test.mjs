import assert from "node:assert/strict";
import test from "node:test";
import { attachPointer } from "./pointer.mjs";
import { contactTransition, interruptedPair } from "./continuation.mjs";
import { makeStroke } from "../../../../../packages/ink/validation/fixtures.mjs";
import { defaults } from "../../../../../packages/ink/validation/session.mjs";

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
  function send(type, id, x = 25, time = 0, samples = []) {
    const event = new Event("pointer" + type);
    Object.defineProperty(event, "timeStamp", { value: time });
    Object.assign(event, {
      pointerType: id === 1 || id === 3 ? "pen" : "touch",
      pointerId: id,
      pressure: 0.5,
      isPrimary: true,
      clientX: x,
      clientY: 50,
      getCoalescedEvents: () =>
        samples.map(([clientX, timeStamp]) => ({ ...event, clientX, timeStamp })),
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

test("两次快写之间手指点按不会留下黑点，稍后仍能手写", t => {
  const { send, finished } = setup(t);
  send("down", 1, 100, 0);
  send("up", 1, 110, 30);
  send("down", 2, 160, 42);
  send("up", 2, 160, 53);
  send("down", 1, 200, 61);
  send("up", 1, 210, 96);
  send("down", 2, 260, 900);
  send("up", 2, 290, 960);
  assert.deepEqual(
    finished.map(s => [s.source, s.rows[0], s.rows.at(-4)]),
    [
      ["笔", 100, 110],
      ["笔", 200, 210],
      ["触摸", 260, 290],
    ]
  );
});

test("捕获失败后保留越界样本与回入点，其他手指移动不能混入", t => {
  const { send, finished } = setup(t);
  send("down", 1, 120);
  send("move", 1, -10);
  send("move", 2, 320);
  send("move", 1, 640);
  send("up", 1, 660);
  assert.deepEqual(
    finished.map(s => s.rows.filter((_, i) => i % 4 === 0)),
    [[120, -10, 640, 660]]
  );
});

// 快速连写可复用同一指针编号。上次触点的迟到事件不能提前结束下一笔。
test("同编号连写保留第二笔和真正的短点，拒收上一笔的尾包", t => {
  const { send, finished } = setup(t);
  send("down", 1, 10, 10);
  send("up", 1, 10, 14);
  send("down", 1, 110, 18);
  send("move", 1, 130, 21, [
    [11, 13],
    [120, 20],
  ]);
  send("cancel", 1, 11, 15);
  send("up", 1, 11, 16);
  send("up", 1, 150, 24);
  assert.deepEqual(
    finished.map(s => s.rows.filter((_, i) => i % 4 === 0)),
    [
      [10, 10],
      [110, 120, 130, 150],
    ]
  );
});

test("同笔的重叠批次不能倒画旧位置，同一时刻的不同点仍有效", t => {
  const { send, finished } = setup(t);
  send("down", 1, 100, 10);
  send("move", 1, 150, 20);
  send("move", 1, 180, 30, [
    [120, 13],
    [150, 20],
    [160, 20],
    [170, 25],
  ]);
  send("move", 1, -100, 23);
  send("up", 1, 190, 32);
  assert.deepEqual(
    finished.map(s => s.rows.filter((_, i) => i % 4 === 0)),
    [[100, 150, 160, 170, 180, 190]]
  );
});

test("迟到的抬笔结束接触但不能回拉笔锋或提前解除掌触保护", t => {
  const { send, finished } = setup(t);
  send("down", 1, 20, 10);
  send("move", 1, 90, 300);
  send("up", 1, 25, 30);
  send("down", 2, 110, 420);
  send("up", 2, 120, 440);
  send("down", 1, 130, 450);
  send("up", 1, 130, 451);
  assert.deepEqual(
    finished.map(s => [s.source, s.rows.at(-4), s.rows.at(-1)]),
    [
      ["笔", 90, 290],
      ["笔", 130, 1],
    ]
  );
});

test("另一支笔和迟到的落笔不能替换当前触点", t => {
  const { send, finished } = setup(t);
  send("down", 1, 80, 20);
  send("down", 1, 25, 17);
  send("down", 3, 50, 24);
  send("up", 3, 60, 25);
  send("up", 1, 110, 26);
  assert.deepEqual(
    finished.map(s => [s.rows[0], s.rows.at(-4)]),
    [[80, 110]]
  );
});

test("断触候选排除正常提笔、点按、反向、切换输入通道和中途取消", () => {
  const contact = (id, startMs, x, dx = 1, pressure = 0.58) => {
    const rows = Array.from({ length: 12 }, (_, i) => [
      x + i * dx,
      50,
      i === 11 ? 0 : pressure,
      i * 4,
    ]).flat();
    const stroke = makeStroke(rows, "pen", 0, 1, "笔");
    stroke.brush = { ...defaults, width: 5 };
    return { channel: "native", id, epoch: 3, startMs, stroke };
  };
  const a = contact(11, 100, 100);
  const b = contact(12, 156, 115);
  assert.equal(interruptedPair(a, b), true);
  assert.deepEqual(contactTransition(a, b), { gapDistance: 4, firstStep: 1, turnDegrees: 0 });
  // 「是」末尾两次接触距离近却反向。保留折返证据，不能试接成一笔。
  const turn = contact(12, 148, 112, -1);
  assert.equal(interruptedPair(a, turn), false);
  assert.deepEqual(contactTransition(a, turn), { gapDistance: 1, firstStep: 1, turnDegrees: 180 });
  assert.deepEqual(contactTransition(a, contact(12, 148, 112, 0)), {
    gapDistance: 1,
    firstStep: 0,
  });
  assert.equal(contactTransition(a, { ...turn, epoch: 4 }), undefined);
  assert.equal(contactTransition(a, { ...turn, id: 13 }), undefined);
  assert.equal(interruptedPair(contact(11, 100, 100, 1, 0.05), b), false);
  for (const other of [
    { ...b, id: 13 },
    { ...b, epoch: 4 },
    { ...b, channel: "web" },
    { ...b, startMs: 240 },
    { ...b, startMs: 135 },
    { ...b, stroke: { ...b.stroke, source: "触摸" } },
    { ...b, stroke: { ...b.stroke, color: 1 } },
    { ...b, stroke: { ...b.stroke, tool: "erase" } },
    { ...b, stroke: { ...b.stroke, rows: new Float32Array([115, 50, 0.6, 0, 116, 50, 0, 4]) } },
    contact(12, 156, 115, -1),
    contact(12, 156, 108),
    contact(12, 156, 160),
    contact(12, 156, 115, 0),
  ])
    assert.equal(interruptedPair(a, other), false);
});

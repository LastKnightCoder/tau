import assert from "node:assert/strict";
import { createExchangeCodec } from "../../../../packages/ink/validation/codec.mjs";
import { StrokeIds } from "../../../../packages/ink/validation/document.mjs";
import { packSheet } from "../../../../packages/ink/validation/transfer.mjs";
import { openOriginal, joinOriginal } from "./original.mjs";

export const click = (page, name) =>
  page.getByRole("button", { name, exact: true }).click({ timeout: 3000 });
export async function drag(page, ...points) {
  await page.bringToFront();
  await page.mouse.move(...points[0]);
  await page.mouse.down();
  for (const [x, y] of points.slice(1)) await page.mouse.move(x, y, { steps: 4 });
  await page.mouse.up();
}
async function snapshot(page) {
  return page.evaluate(async () => {
    await window.lab.flush();
    const api = window.lab.getApi();
    const error = window.lab.client.getSnapshot().error;
    if (error) throw Error(error);
    return api.children.map(({ id, type, geometry, data }) => ({ id, type, geometry, data }));
  });
}
const cuts = stroke =>
  Object.keys(stroke.data)
    .filter(k => k.startsWith("cut-"))
    .sort();
async function pen(page) {
  const cdp = await page.context().newCDPSession(page);
  for (let step = 0; step <= 21; step++) {
    const type = step === 0 ? "mousePressed" : step === 21 ? "mouseReleased" : "mouseMoved";
    await cdp.send("Input.dispatchMouseEvent", {
      type,
      pointerType: "pen",
      x: 350 + 18 * Math.min(20, step),
      y: 300,
      button: "left",
      buttons: step === 21 ? 0 : 1,
      force: step === 21 ? 0 : 0.25 + step * 0.03,
      clickCount: 1,
    });
  }
  await cdp.detach();
}
export async function verify(pages, sync, wasm) {
  const [left, right] = pages;
  const [legacy] = await snapshot(left);
  assert.equal(legacy.type, "handwrite");
  await pen(left);
  const [, original] = await snapshot(left);
  assert.equal(original?.type, "lab.ink.stroke");
  const codec = createExchangeCodec(wasm);
  const decode = stroke => openOriginal(codec, joinOriginal(stroke.data));
  const { source, rows } = decode(original);
  assert.equal(source, "笔");
  assert.ok(rows[2] > 0 && rows.at(-2) > rows[2] && rows.at(-1) > 0, "压感与时序必须通过文档往返");
  async function agree() {
    await sync();
    const a = await snapshot(left),
      b = await snapshot(right);
    assert.deepEqual(a[0], legacy);
    assert.deepEqual(b, a);
    return a.slice(1);
  }
  await agree();
  for (const page of pages) await page.locator("[data-ink-id]").waitFor({ timeout: 2000 });
  for (const [i, page] of pages.entries()) {
    const x = 440 + i * 180;
    await click(page, "局部擦除");
    await drag(page, [x, 272], [x, 325]);
    const [, edited] = await snapshot(page);
    assert.equal(cuts(edited).length, 1, "擦除应留下一个独立的切口");
    assert.equal(edited.data.ink, original.data.ink);
  }
  const theirs = cuts((await snapshot(right))[1]);
  const [joined] = await agree();
  assert.equal(cuts(joined).length, 2);
  await click(left, "撤销");
  assert.deepEqual(cuts((await agree())[0]), theirs, "本地撤销不得回滚远端切口");
  await click(left, "重做");
  assert.deepEqual(cuts((await agree())[0]), cuts(joined));
  console.log("通过压感笔往返、并发切口合并与独立撤销重做");
  await click(left, "套索");
  await drag(left, [305, 240], [765, 240], [765, 360], [305, 360], [305, 240]);
  assert.deepEqual(
    await left.evaluate(() => window.lab.getApi().selection.selectedElements.map(el => el.id)),
    [original.id]
  );
  await drag(left, [530, 300], [578, 360]);
  // The other member is still looking at the unmoved stroke.
  await drag(right, [530, 270], [530, 330]);
  const [, recut] = await snapshot(right);
  assert.equal(cuts(recut).length, 3);
  const [moved] = await agree();
  assert.deepEqual(moved.data, recut.data);
  assert.equal(moved.geometry.x - joined.geometry.x, 48);
  assert.equal(moved.geometry.y - joined.geometry.y, 60);
  await click(left, "撤销");
  assert.deepEqual((await snapshot(left))[1], recut);
  await click(left, "重做");
  assert.deepEqual((await snapshot(left))[1], moved);
  console.log("通过套索、并发选移与擦除及历史");
  const location = () =>
    left.evaluate(() => {
      const api = window.lab.getApi();
      return { zoom: api.viewPort.zoom, ...api.screenToCanvas({ x: 785, y: 510 }) };
    });
  const before = await location();
  await click(left, "放大");
  const zoomed = await location();
  assert.ok(zoomed.zoom > before.zoom);
  await left.mouse.move(500, 450);
  await left.mouse.down({ button: "middle" });
  await left.mouse.move(570, 490, { steps: 4 });
  await left.mouse.up({ button: "middle" });
  const after = await location();
  assert.ok(after.x < zoomed.x && after.y < zoomed.y, "平移后屏幕中心对应的画布坐标应改变");
  await click(left, "等宽笔");
  await drag(left, [785, 510]);
  const [, dot] = await agree();
  assert.equal(decode(dot).rows.length, 4);
  assert.equal(decode(dot).tool, "mono");
  assert.ok(
    Math.abs(dot.geometry.x + dot.geometry.width / 2 - after.x) < 0.01 &&
      Math.abs(dot.geometry.y + dot.geometry.height / 2 - after.y) < 0.01,
    "变换后的点按应落在指针处"
  );
  await click(left, "荧光笔");
  await left.mouse.move(720, 540);
  await left.mouse.down();
  await left.mouse.move(825, 540);
  await left.keyboard.press("Escape");
  await left.mouse.up();
  assert.deepEqual((await snapshot(left)).slice(1), [moved, dot], "取消的手势不能写入");
  await click(left, "荧光笔");
  await drag(left, [720, 565], [825, 565]);
  const [, , highlight] = await agree();
  assert.equal(decode(highlight).tool, "high");
  await click(left, "整笔擦除");
  await drag(left, [785, 510]);
  assert.deepEqual(await agree(), [moved, highlight], "擦除应只命中变换后的点");
  await click(left, "撤销");
  const retained = await agree();
  assert.deepEqual(retained, [moved, dot, highlight]);
  const shared = new URL(left.url()).searchParams.get("mode") === "room";
  for (const page of pages) {
    const url = new URL(page.url());
    url.searchParams.delete("manual");
    await page.goto(url.href);
    await page.locator("[data-ready]").waitFor({ timeout: 5000 });
    assert.deepEqual(await snapshot(page), [legacy, ...retained], "重开后笔迹和切口应一致");
  }
  await click(right, "整笔擦除");
  await drag(right, [578, 360]);
  assert.deepEqual((await snapshot(right)).slice(1), retained, "移位后的洞内不应命中整笔");
  await drag(right, [628, 360]);
  if (shared) {
    await left.waitForFunction(id => !window.lab.getApi().getElement(id), original.id, {
      timeout: 8000,
    });
    assert.deepEqual((await snapshot(left)).slice(1), [dot, highlight], "自动同步应传播纯删除");
  } else assert.deepEqual(await agree(), [dot, highlight], "重开后应能继续在对端修改");
  await click(right, "压感笔");
  for (const y of [390, 420, 450]) await right.mouse.click(420, y);
  const burst = await snapshot(right);
  assert.equal(burst.length, 6, "连续点按不能丢笔");
  if (shared)
    await left.waitForFunction(id => Boolean(window.lab.getApi().getElement(id)), burst.at(-1).id, {
      timeout: 8000,
    });
  else await sync();
  assert.deepEqual(await snapshot(left), burst, "重开后的连续写入应完整传递");
  console.log("通过缩放、平移、取消、整笔擦除、重开与反向编辑");
  if (!shared) await verifySelection(left, right, sync);
}

export async function verifyDense([left, right], sync, count, wasm, incomplete) {
  await left.evaluate(async n => {
    window.finish = await window.lab.prepareDense(window.lab, n);
  }, count);
  for (let i = 0; i < 5; i++) await drag(left, [260 + i * 120, 702], [345 + i * 120, 685]);
  const result = await left.evaluate(() => window.finish());
  console.log(
    "DENSE",
    JSON.stringify(result, (_, v) => (typeof v === "number" ? Math.round(v * 100) / 100 : v))
  );
  assert.equal(result.updates.length, 5);
  assert.equal(result.visible, count);
  if (incomplete) {
    await assert.rejects(incomplete(), /待接收|REPLICA_FIELD_PENDING/);
    await right.reload();
    await right.locator("[data-ready]").waitFor();
    assert.equal((await snapshot(right)).length, 1, "缺片时不能安装部分白板");
    console.log("通过大字段缺片中止");
  }
  await sync();
  const board = await snapshot(left);
  assert.equal(board.length, count + 6);
  assert.deepEqual(await snapshot(right), board);
  console.log("通过密集页同步");
  if (count === 240) await verifyDenseSelection(left, board, wasm);
}

// 同一个选区连续增减三次后，属性命令只能覆盖最终选中的笔，且整组只占一步撤销。
async function verifyDenseSelection(page, board, wasm) {
  const selected = () =>
    page.evaluate(() =>
      window.lab
        .getApi()
        .selection.selectedElements.map(s => s.id)
        .sort()
    );
  const expected = predicate =>
    board
      .slice(1, -5)
      .filter((_, index) => predicate(index % 32))
      .map(s => s.id)
      .sort();
  async function circle(tool, right) {
    await click(page, tool);
    const points = await page.evaluate(r => {
      const api = window.lab.getApi();
      return [
        [90, 90],
        [r, 90],
        [r, 260],
        [90, 260],
        [90, 90],
      ].map(([x, y]) => {
        const p = api.canvasToScreen({ x, y });
        return [p.x, p.y];
      });
    }, right);
    await drag(page, ...points);
  }
  await circle("套索", 606);
  assert.deepEqual(
    await selected(),
    expected(col => col < 16)
  );
  await circle("减选", 350);
  assert.deepEqual(
    await selected(),
    expected(col => col >= 8 && col < 16)
  );
  await circle("加选", 222);
  const ids = expected(col => col < 4 || (col >= 8 && col < 16));
  assert.deepEqual(await selected(), ids);
  await page.getByLabel("墨色").selectOption("1");
  await click(page, "应用墨色");
  const edited = await snapshot(page);
  const codec = createExchangeCodec(wasm);
  const targets = new Set(ids);
  for (const [i, before] of board.entries()) {
    if (!targets.has(before.id)) {
      assert.deepEqual(edited[i], before, "选区外的笔迹被修改");
      continue;
    }
    const { tint, ...data } = edited[i].data;
    assert.deepEqual(data, before.data);
    const base = openOriginal(codec, joinOriginal(data));
    assert.equal(tint ?? base.color, 1, "已选笔的实际颜色不符");
  }
  await click(page, "撤销");
  assert.deepEqual(await snapshot(page), board);
  console.log("通过密集圈选、减选、加选、批量改色与一次撤销", ids.length);
}

export async function verifyRecovery([left, right], sync, wasm, rejectAppend) {
  const codec = createExchangeCodec(wasm);
  const rows = [];
  for (let i = 0; i < 16384; i++)
    rows.push(
      i * 0.028 + 0.01 * Math.sin(i * 0.3),
      16 * Math.sin(i * 0.013),
      (Math.sin(i * 0.083) + 1) / 2,
      i * 2.7 + Math.sin(i)
    );
  console.log("通过预览对账", await left.evaluate(rows => window.lab.comparePreview(rows), rows));
  const pending = p => p.evaluate(() => window.lab.writer.getSnapshot()?.message);
  const long = {
    mode: "pen",
    source: "笔",
    color: 3,
    width: 5,
    origin: [230, 320],
    zoom: 1,
    points: [],
    rows,
  };
  await left.evaluate(
    input => window.lab.writer.commit({ ...input, id: crypto.randomUUID() }),
    long
  );
  assert.equal(await pending(left), undefined);
  const [, line] = await snapshot(left);
  const body = joinOriginal(line.data);
  assert.ok(body.length > 64 * 1024);
  const read = data => openOriginal(codec, joinOriginal(data)).rows;
  assert.deepEqual(read(line.data), Float32Array.from(rows));
  const pen = openOriginal(codec, body);
  const legacy = packSheet(codec, new StrokeIds(), [pen], pen.brush, "board", null);
  assert.deepEqual(openOriginal(codec, legacy).rows, pen.rows);
  const broken = { ...line.data };
  delete broken["part-0"];
  assert.throws(() => read(broken));
  assert.throws(() => openOriginal(codec, body.slice(0, -4)));
  await click(left, "撤销");
  assert.equal((await snapshot(left)).length, 1);
  await click(left, "重做");
  await sync();
  assert.deepEqual(read((await snapshot(right))[1].data), Float32Array.from(rows));
  console.log("通过长笔逐点对账", rows.length / 4, body.length, Object.keys(line.data).length);

  // 模型已接纳、本机日志尚未确认。让真实 IndexedDB 待发队列跨页面生命周期恢复。
  rejectAppend(true);
  await left.evaluate(
    input => window.lab.writer.commit({ ...input, id: crypto.randomUUID(), origin: [230, 390] }),
    long
  );
  await assert.rejects(
    left.evaluate(() => window.lab.flush()),
    /M3B_APPEND_STOPPED/
  );
  rejectAppend(false);
  await left.reload();
  await left.locator("[data-ready]").waitFor();
  await sync();
  const reopened = await snapshot(left);
  assert.equal(reopened.length, 3);
  assert.deepEqual(read(reopened[2].data), Float32Array.from(rows));
  assert.deepEqual(await snapshot(right), reopened);
  console.log("通过长笔日志拒写后刷新、待发队列恢复与去重");
  await left.evaluate(() => window.lab.seedTargets(window.lab));
  const before = await snapshot(left);
  await click(left, "局部擦除");
  const sweep = () => drag(left, [190, 572], [810, 572]);
  await sweep();
  assert.equal(await pending(left), undefined);
  const after = await snapshot(left);
  assert.ok(
    after.slice(3).length > 256 && after.slice(3).every(node => cuts(node).length === 1),
    "跨批手势应命中所有目标"
  );
  await click(left, "撤销");
  assert.deepEqual(await snapshot(left), before);
  await click(left, "重做");
  await sync();
  assert.deepEqual(await snapshot(right), after);
  console.log("通过大手势单次撤销、重做与对端对账", after.length - 3);

  // 只有末尾几笔的切口超出单字段预算；前 256 次修改也不能提前生效。
  const old = await left.evaluate(() => window.lab.binding.history.undoStack.length);
  const failed = await left.evaluate(() => {
    const points = [
      [190, 496],
      [776, 496],
    ];
    for (let i = 0; i < 3000; i++) points.push([776 + Math.sin(i), 496 + Math.cos(i)]);
    window.lab.writer.commit({
      mode: "cut",
      id: crypto.randomUUID(),
      source: "笔",
      points,
      rows: [],
      origin: points[0],
      zoom: 1,
      width: 5,
      color: 3,
    });
    const saved = window.lab.writer.getSnapshot();
    return {
      message: saved?.message,
      count: saved?.draft.targets?.length,
      undo: window.lab.binding.history.undoStack.length,
    };
  });
  console.log("大手势拒绝", failed);
  assert.equal(failed.count, 280);
  assert.equal(failed.undo, old);
  assert.deepEqual(await snapshot(left), after);
  await left.reload();
  await left.locator("[data-ready]").waitFor();
  assert.equal(
    await left.evaluate(() => window.lab.writer.getSnapshot()?.draft.gesture.points.length),
    3002
  );
  await click(left, "重试写入");
  assert.ok(await pending(left));
  assert.deepEqual(await snapshot(left), after);
  await sync();
  assert.deepEqual(await snapshot(right), after);
  await click(right, "整笔擦除");
  await drag(right, [778, 554]);
  await sync();
  const changed = await snapshot(right);
  assert.ok(changed.length < after.length);
  await click(left, "重试写入");
  assert.ok(await pending(left));
  assert.deepEqual(await snapshot(left), changed, "对端删除后，重试不得只擦剩余的目标");
  console.log("通过跨批拒绝、刷新后保留原始手势与冲突重试");
}

export async function ready(page) {
  await page.locator("[data-ready]").waitFor({ timeout: 6000 });
}
async function reader(page, value) {
  await page.getByLabel("笔迹读取器").selectOption(value);
  await page.waitForURL(url => url.searchParams.get("reader") === value, { timeout: 6000 });
  await ready(page);
}
async function readOnly(page, expected) {
  await page.locator('[data-readonly="true"]').waitFor({ timeout: 3000 });
  const before = await page.evaluate(() => window.lab.client.getSnapshot().revision);
  await drag(page, [380, 455], [650, 455]);
  await page.keyboard.press("Delete");
  assert.equal(await page.evaluate(() => window.lab.getApi().readonly), true);
  assert.deepEqual(await snapshot(page), expected);
  assert.equal(await page.evaluate(() => window.lab.client.getSnapshot().revision), before);
}
export async function verifyReaders([a, b], sync) {
  await reader(b, "a");
  await pen(b);
  await sync();
  const original = (await snapshot(a))[1];
  assert.ok(original.data.ink.startsWith("tauink1."));
  await click(a, "局部擦除");
  await drag(a, [450, 245], [450, 355]);
  await sync();
  const [, edited] = await snapshot(b);
  assert.equal(edited.data.ink, original.data.ink);
  assert.equal(cuts(edited).length, 1);
  await reader(a, "b");
  await drag(a, [370, 350], [670, 350]);
  await sync();
  const oldBoard = await snapshot(a);
  assert.equal(oldBoard.length, 3);
  await readOnly(b, oldBoard);
  await reader(b, "b");
  assert.deepEqual(await snapshot(b), oldBoard);
  await reader(a, "current");
  await drag(a, [375, 395], [660, 395]);
  await sync();
  const mixed = await snapshot(a);
  assert.equal(mixed.length, 4);
  await readOnly(b, mixed);
  await reader(b, "current");
  await drag(b, [360, 490], [650, 490]);
  await sync();
  const added = await snapshot(a);
  assert.deepEqual(added.slice(0, -1), mixed);
  assert.deepEqual(await snapshot(b), added);
  console.log("通过旧笔原字节保留、旧读取器在线停写与重新编辑");
  // 模拟由其他写入者提交符合通用白板契约、但应用层读不出的损坏载荷。
  await a.evaluate(id => {
    const { client, binding } = window.lab;
    client.model.submit(
      [{ type: "set_data", id, patch: { ink: "ib1:truncated" } }],
      binding.origin
    );
  }, added.at(-1).id);
  await sync();
  const damaged = await snapshot(a);
  assert.equal(damaged.at(-1).data.ink, "ib1:truncated");
  await readOnly(b, damaged);
  await b.reload();
  await ready(b);
  await readOnly(b, damaged);
  console.log("通过损坏原笔同步、重开只读与原字节保全");
}

async function switchBoard(page, id) {
  await page.getByLabel("白板副本").selectOption(id);
  await page.waitForURL(url => (url.searchParams.get("copy") ?? "") === id, { timeout: 5000 });
  await ready(page);
}
export async function verifyHandoff([a, b], sync, [first, second]) {
  await pen(a);
  await sync();
  await click(b, "局部擦除");
  await drag(b, [475, 265], [475, 330]);
  await click(b, "等宽笔");
  await drag(b, [320, 420], [680, 430]);
  // 离线输入超过工作线程阈值，验证重建时原笔与切口同时保留。
  await b.evaluate(() => window.lab.seedTargets(window.lab));
  const old = await snapshot(b);
  const lease = await b.evaluate(() => window.lab.client.leaseId);
  await drag(a, [360, 510], [650, 490]);
  const next = await snapshot(a);
  const rotate = await a.evaluate(() => window.lab.access.sync(true));
  assert.equal(rotate.reason, "epoch");
  const finish = page => page.evaluate(() => window.lab.access.install());
  assert.equal(await finish(a), undefined, "已同步的原稿无需重复另存");
  await a.reload();
  await ready(a);
  assert.deepEqual(await snapshot(a), next);
  const result = await b.evaluate(() => window.lab.access.sync());
  assert.equal(result.reason, "epoch");
  await readOnly(b, old);
  const db = second.local.db;
  db.exec(
    "CREATE TEMP TRIGGER lab_fail_install BEFORE UPDATE OF epoch ON whiteboard_documents BEGIN SELECT RAISE(ABORT,'LAB_CHECKPOINT_ABORT'); END"
  );
  try {
    await assert.rejects(finish(b), /LAB_CHECKPOINT_ABORT/);
    assert.deepEqual(await snapshot(b), old);
    assert.ok(second.boards().every(board => board.primary));
  } finally {
    db.exec("DROP TRIGGER lab_fail_install");
  }
  await b.reload();
  await ready(b);
  await readOnly(b, old);
  const copyId = await finish(b);
  assert.equal(typeof copyId, "string");
  await assert.rejects(second.append(lease, crypto.randomUUID(), new Uint8Array([0, 0])));
  await b.reload();
  await ready(b);
  assert.deepEqual(await snapshot(b), next);
  await switchBoard(b, copyId);
  assert.deepEqual(await snapshot(b), old);
  await drag(b, [300, 540], [630, 570]);
  const copyEdited = await snapshot(b);
  assert.equal(copyEdited.length, old.length + 1);
  await b.reload();
  await ready(b);
  assert.deepEqual(await snapshot(b), copyEdited);
  await switchBoard(b, "");
  assert.deepEqual(await snapshot(b), next);
  await drag(b, [365, 550], [580, 550]);
  await sync();
  const edited = await snapshot(a);
  assert.deepEqual(edited.slice(0, -1), next);
  await click(b, "撤销");
  await sync();
  assert.deepEqual(await snapshot(a), next);
  first.verifyCheckpoint();
  console.log("通过离线副本另存、中断回滚、旧租约失效与新代编辑撤销");
}

// 离线期间两侧都编辑，重开、重复同步后仍各出现一次。整笔删除保留另一端切口供撤销。
export async function verifyOffline([left, right], sync) {
  await drag(left, [350, 300], [670, 300]);
  await sync();
  await drag(left, [350, 390], [670, 390]);
  await drag(right, [350, 470], [670, 470]);
  const a = (await snapshot(left)).at(-1),
    b = (await snapshot(right)).at(-1);
  await right.reload();
  await ready(right);
  await sync();
  const both = await snapshot(left);
  assert.equal(both.filter(item => item.id === a.id || item.id === b.id).length, 2);
  await sync();
  assert.deepEqual(await snapshot(right), both);
  await click(left, "整笔擦除");
  await drag(left, [490, 300]);
  await click(right, "局部擦除");
  await drag(right, [540, 270], [540, 340]);
  const cut = (await snapshot(right))[1];
  assert.equal(cuts(cut).length, 1);
  await sync();
  assert.deepEqual(
    await snapshot(right),
    both.filter(n => n.id !== cut.id)
  );
  await click(left, "撤销");
  await sync();
  assert.deepEqual((await snapshot(right))[1], cut);
  console.log("通过离线双写、重开去重与删除撤销后恢复异端切口");

  const start = await left.evaluate(() => {
    window.observed = window.lab.getApi().getSnapshot();
    return window.observed.children.map(n => n.id);
  });
  await click(right, "等宽笔");
  await drag(right, [340, 540], [650, 540]);
  await sync();
  const arrived = (await snapshot(right)).at(-1);
  assert.ok(!start.includes(arrived.id));
  await left.evaluate(() => {
    const api = window.lab.getApi();
    const points = [350, 580].map(y => {
      const p = api.screenToCanvas({ x: 445, y });
      return [p.x, p.y];
    });
    window.lab.writer.commit(
      {
        id: crypto.randomUUID(),
        mode: "remove",
        width: 5,
        color: 1,
        source: "笔",
        origin: points[0],
        rows: [],
        zoom: 1,
        points,
      },
      window.observed
    );
  });
  const remaining = await snapshot(left);
  assert.equal(remaining.at(-1).id, arrived.id);
  assert.ok(!remaining.some(node => node.id === a.id || node.id === b.id));
  await sync();
  assert.deepEqual(await snapshot(right), remaining);
  console.log("通过跨端迟到笔迹保护");
}

export async function verifyLibraryHandoff([a, b], sync, rotate, [first, second]) {
  await drag(a, [320, 300], [650, 300]);
  await sync();
  await drag(a, [320, 415], [675, 420]);
  await drag(b, [360, 515], [655, 540]);
  const source = await snapshot(a),
    offline = await snapshot(b);
  const stale = await b.evaluate(() => window.lab.client.leaseId);
  // 如果乙端的另存事务失败，甲端不能先发布基线。
  second.local.db.exec(
    "CREATE TEMP TRIGGER lab_fail_copy BEFORE INSERT ON whiteboard_documents BEGIN SELECT RAISE(ABORT,'LAB_PRESERVE_ABORT'); END"
  );
  try {
    await assert.rejects(rotate(), /LAB_PRESERVE_ABORT/);
    assert.deepEqual(await snapshot(a), source);
    assert.deepEqual(await snapshot(b), offline);
    assert.equal(first.primaryEpoch, second.primaryEpoch);
  } finally {
    second.local.db.exec("DROP TRIGGER lab_fail_copy");
  }
  await rotate();
  assert.equal(first.primaryEpoch, 1);
  assert.equal(second.primaryEpoch, first.primaryEpoch);
  assert.deepEqual(await snapshot(b), source);
  const copy = second.boards().find(board => !board.primary);
  assert.ok(copy);
  await assert.rejects(second.append(stale, crypto.randomUUID(), new Uint8Array([0, 0])));
  await switchBoard(b, copy.documentId);
  assert.deepEqual(await snapshot(b), offline);
  await switchBoard(b, "");
  await drag(b, [360, 600], [650, 590]);
  await sync();
  assert.equal((await snapshot(a)).length, source.length + 1);
  assert.deepEqual(await snapshot(a), await snapshot(b));
  const count = second.boards().length;
  await drag(a, [315, 405], [610, 408]);
  const latest = await snapshot(a);
  await rotate();
  assert.deepEqual(await snapshot(b), latest);
  assert.equal(second.boards().length, count, "已包含乙端全部内容，不应重复另存");
  await switchBoard(b, copy.documentId);
  assert.deepEqual(await snapshot(b), offline);
  await switchBoard(b, "");
  console.log("通过个人库连续换代、旧稿独立恢复与新代反向编辑");
}

export async function verifyHistory([current, a, b], sync) {
  await pen(a);
  await sync();
  const v1 = await snapshot(current);
  assert.ok(v1[1].data.ink.startsWith("tauink1."));
  assert.deepEqual(await snapshot(b), v1);
  await click(current, "局部擦除");
  await drag(current, [430, 245], [430, 355]);
  await sync();
  const edited = await snapshot(a);
  assert.equal(cuts(edited[1]).length, 1);
  assert.equal(edited[1].data.ink, v1[1].data.ink);
  await drag(b, [355, 415], [625, 421]);
  await sync();
  const compact = await snapshot(current);
  assert.ok(compact.at(-1).data.ink.startsWith("ib1:"));
  await readOnly(a, compact);
  await click(current, "等宽笔");
  await drag(current, [350, 510], [620, 512]);
  await sync();
  const latest = await snapshot(current);
  assert.deepEqual(latest.slice(0, -1), compact);
  await readOnly(b, latest);
  await reader(a, "current");
  await reader(b, "current");
  assert.deepEqual(await snapshot(a), latest);
  assert.deepEqual(await snapshot(b), latest);
  console.log("通过历史 M3-A/B 构建互编、旧端拦截与升级");
}

async function reopen(page) {
  await page.reload();
  await ready(page);
}
const roomSync = (page, advance = false) =>
  page.evaluate(rotate => window.lab.access.sync(rotate), advance);
async function joinHead(page, advance = false) {
  const status = await roomSync(page, advance);
  assert.equal(status.reason, "epoch");
  const copy = await page.evaluate(() => window.lab.access.install());
  await reopen(page);
  return copy;
}

export async function verifyMultiple(pages, sync, rotate, devices, shared) {
  const [a, b, c] = pages;
  const [first, second, third] = devices;
  await pen(a);
  await sync();
  const original = await snapshot(c);
  const key = third.snapshot().leaseId;
  if (!shared) {
    await click(c, "转为离线");
    await c
      .locator('button[aria-pressed="true"]')
      .filter({ hasText: "重新联网" })
      .waitFor({ timeout: 3000 });
  }
  await click(c, "局部擦除");
  await drag(c, [435, 250], [435, 350]);
  for (const y of [390, 460]) {
    await drag(a, [325, y], [625, y + 4]);
    if (shared) {
      assert.equal(await joinHead(a, true), undefined);
      assert.equal(await joinHead(b), undefined);
    } else await rotate();
    assert.deepEqual(await snapshot(a), await snapshot(b));
    assert.equal(third.primaryEpoch, 0);
    if (y === 390) await click(c, "等宽笔");
    await drag(c, [340, y + 50], [625, y + 60]);
  }
  const offline = await snapshot(c),
    latest = await snapshot(a);
  assert.equal(offline.length, original.length + 2);
  assert.equal(cuts(offline[1]).length, 1);
  assert.equal(first.primaryEpoch, 2);
  assert.equal(second.primaryEpoch, 2);
  if (shared) assert.ok(await joinHead(c));
  else {
    await click(c, "重新联网");
    await c.getByRole("button", { name: "同步在线端" }).waitFor({ timeout: 3000 });
    await sync();
  }
  assert.deepEqual(
    devices.map(d => d.primaryEpoch),
    [2, 2, 2]
  );
  await assert.rejects(third.append(key, crypto.randomUUID(), new Uint8Array([0, 0])));
  assert.deepEqual(await snapshot(c), latest);
  const copy = third.boards().find(item => !item.primary);
  assert.ok(copy);
  await switchBoard(c, copy.documentId);
  assert.deepEqual(await snapshot(c), offline);
  await switchBoard(c, "");
  await drag(c, [355, 580], [560, 581]);
  await sync();
  const edited = await snapshot(c);
  assert.equal(edited.length, latest.length + 1);
  assert.deepEqual(edited.slice(0, -1), latest);
  assert.deepEqual(await snapshot(a), edited);
  assert.deepEqual(await snapshot(b), edited);
  await click(c, "撤销");
  await sync();
  for (const page of pages) assert.deepEqual(await snapshot(page), latest);
  for (const device of devices)
    assert.equal(
      device.boards().filter(row => !row.primary).length,
      shared && device !== third ? 0 : 1
    );
  console.log("通过三端连续两代追平、离线切口与原笔另存、反向编辑及撤销");
}

export async function verifyRemoval([a, b, c], sync, [first, second, third], missing) {
  const before = await snapshot(a);
  const key = second.snapshot().leaseId;
  const original = third.snapshot().state;
  assert.throws(() => third.removeMember(third.snapshot().leaseId, 1));
  await drag(b, [295, 655], [620, 655]);
  const local = await snapshot(b);
  assert.equal(local.length, before.length + 1);
  // 服务已登记提案，排队写入时房主撤销乙的权限。
  assert.equal((await roomSync(b)).revoked, true);
  await readOnly(b, local);
  await sync([0, 2]);
  assert.deepEqual(await snapshot(a), before);
  await drag(c, [300, 540], [612, 542]);
  await sync([0, 2]);
  const later = await snapshot(a);
  assert.deepEqual(later.slice(0, -1), before);
  assert.equal(later.length, before.length + 1);
  const update = missing(original, third.snapshot().state);
  assert.ok(update);
  await assert.rejects(second.append(key, crypto.randomUUID(), update));
  assert.equal((await second.syncRoom(key)).revoked, true);
  await reopen(b);
  await readOnly(b, local);
  const id = await b.evaluate(() => window.lab.access.detach());
  assert.equal(await b.evaluate(() => window.lab.access.detach()), id);
  await reopen(b);
  await switchBoard(b, id);
  assert.deepEqual(await snapshot(b), local);
  await drag(b, [295, 600], [645, 601]);
  const edited = await snapshot(b);
  assert.equal(edited.length, local.length + 1);
  await assert.rejects(second.syncRoom());
  await reopen(b);
  assert.deepEqual(await snapshot(b), edited);
  await switchBoard(b, "");
  await readOnly(b, local);
  await sync([0, 2]);
  assert.deepEqual(await snapshot(a), later);
  assert.ok(!first.boards().some(board => board.documentId === id));
  console.log("通过提交中撤权、重开停写、本机原稿保全及其他成员继续协作");
}

export async function captureEdits(page, device) {
  const seed = device.snapshot().state;
  await pen(page);
  const original = await snapshot(page);
  assert.equal(original[1].type, "lab.ink.stroke");
  const written = device.snapshot().state;
  await click(page, "局部擦除");
  await drag(page, [450, 245], [450, 355]);
  const edited = await snapshot(page);
  assert.equal(cuts(edited[1]).length, 1);
  return { seed, written, edited: device.snapshot().state };
}

async function verifySelection(page, peer, sync) {
  await click(page, "等宽笔");
  await drag(page, [340, 565], [690, 565]);
  await click(page, "局部擦除");
  const eraser = page.getByLabel("橡皮直径");
  await eraser.press("Home");
  await drag(page, [525, 540], [525, 590]);
  const original = (await snapshot(page)).at(-1);
  const [cut] = cuts(original);
  const zoom = await page.evaluate(() => window.lab.getApi().viewPort.zoom);
  assert.ok(
    Math.abs(JSON.parse(original.data[cut]).radius * 2 * zoom - Number(await eraser.inputValue())) <
      0.001
  );
  await click(page, "套索");
  await drag(page, [605, 565]);
  await page.getByLabel("墨色").selectOption("2");
  await click(page, "应用墨色");
  const colored = (await snapshot(page)).at(-1);
  assert.deepEqual(colored.data, { ...original.data, tint: 2 });
  await page.getByLabel("笔宽").press("End");
  await click(page, "应用笔宽");
  const resized = (await snapshot(page)).at(-1);
  assert.ok(resized.geometry.height > colored.geometry.height);
  assert.equal(resized.data.ink, original.data.ink);
  assert.equal(resized.data[cut], original.data[cut]);
  await click(page, "恢复切口");
  assert.deepEqual(cuts((await snapshot(page)).at(-1)), []);
  await click(page, "撤销");
  assert.deepEqual((await snapshot(page)).at(-1), resized);
  await click(page, "撤销");
  assert.deepEqual((await snapshot(page)).at(-1), colored);
  await click(page, "重做");
  await sync();
  await reopen(peer);
  assert.deepEqual((await snapshot(peer)).at(-1), resized);
  await click(peer, "整笔擦除");
  await peer.getByLabel("橡皮直径").press("Home");
  await drag(peer, [525, 565]);
  assert.deepEqual((await snapshot(peer)).at(-1), resized, "改宽不应把切口移离原位");
  console.log("通过可调橡皮、套索点选、改色改宽、恢复切口、单步撤销与重开");
}

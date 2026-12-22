import assert from "node:assert/strict";
import { createFilter } from "../../../../packages/ink/validation/shared.mjs";
import { unpackSheet } from "../../../../packages/ink/validation/transfer.mjs";
import { StrokeIds } from "../../../../packages/ink/validation/document.mjs";

const click = (page, name) =>
  page.getByRole("button", { name, exact: true }).click({ timeout: 3000 });
async function drag(page, ...points) {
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
  const filter = createFilter(wasm);
  const decode = stroke =>
    new StrokeIds().restore(unpackSheet(filter, stroke.data.ink).document).strokes[0];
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
}

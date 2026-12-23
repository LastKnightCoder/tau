import assert from "node:assert/strict";
import { click, drag, ready } from "./verify.mjs";
export async function verifyWorkspace([page, peer], sync, devices) {
  const rows = () =>
    page.evaluate(async () => {
      await window.lab.flush();
      return window.lab.binding.readSnapshot().pages[0].children;
    });
  const selected = () =>
    page.evaluate(() => window.lab.getApi().selection.selectedElements.map(s => s.id));
  const screenPoints = (...points) =>
    page.evaluate(
      input =>
        input.map(([x, y]) => {
          const { x: u, y: v } = window.lab.getApi().canvasToScreen({ x, y });
          return [u, v];
        }),
      points
    );
  const action = async (...points) => drag(page, ...(await screenPoints(...points)));
  const initial = await rows();
  await page.locator("[data-whiteboard-root]").focus();
  await page.keyboard.press("p");
  await page.locator('[data-ink-input="pen"]').waitFor({ timeout: 3000 });
  await action([200, 200], [280, 215], [360, 200]);
  const first = await rows();
  assert.equal(first.length, initial.length + 1);
  // 触摸板事件没有压力，不能在白板到引擎的交接中退回整条等宽。
  const measured = () =>
    page.evaluate(id => {
      const view = window.lab.binding.ink.model.targets.find(t => t.node.id === id).view;
      return { top: view.shape.pathAt(1), raw: Array.from(view.shape.stroke.rows) };
    }, first.at(-1).id);
  const savedMotion = await measured();
  assert.ok(
    savedMotion.raw.every((n, i) => i % 4 !== 2 || n === -1),
    "模拟笔锋不应覆盖原始压力"
  );
  assert.ok(first.at(-1).data.inkStroke.brush.motionScale > 0);

  await click(page, "等宽笔");
  await action([200, 265], [380, 265]);
  await click(page, "荧光笔");
  await action([200, 304], [380, 304]);
  const all = await rows();
  assert.equal(all.length, initial.length + 3);
  await click(page, "手写套索");
  await action([25, 45], [411, 45], [411, 354], [25, 354], [25, 45]);
  assert.deepEqual((await selected()).sort(), all.map(n => n.id).sort());
  console.log("三笔与旧笔混选");
  await page.keyboard.down("Alt");
  await action([210, 265]);
  await page.keyboard.up("Alt");
  assert.deepEqual(
    (await selected()).sort(),
    all
      .filter((_, i) => i !== 2)
      .map(n => n.id)
      .sort()
  );
  await page.keyboard.down("Shift");
  await action([210, 265]);
  await page.keyboard.up("Shift");
  assert.deepEqual((await selected()).sort(), all.map(n => n.id).sort());
  const bar = page.getByRole("toolbar", { name: /改所选/ });
  await bar.getByRole("button", { name: "墨色" }).click({ timeout: 2500 });
  await bar.getByRole("button", { name: "红色" }).click({ timeout: 2500 });
  assert.ok((await rows()).every(n => n.style.themeColorId === "error"));
  await page.keyboard.press("ControlOrMeta+z");
  assert.deepEqual(await rows(), all);
  await bar.getByRole("button", { name: "混合", exact: true }).click({ timeout: 2500 });
  await bar.getByRole("button", { name: "粗 5.2 px", exact: true }).click({ timeout: 2500 });
  const resized = await rows();
  assert.ok(
    resized.every(
      (n, i) =>
        n.data.tipWidth === 5.2 && n.children.every((seg, j) => seg.id === all[i].children[j].id)
    )
  );
  await page.keyboard.press("ControlOrMeta+z");
  assert.deepEqual(await rows(), all);
  await action([247, 227], [286, 266]);
  const moved = await rows();
  assert.ok(moved.every((n, i) => Math.abs(n.geometry.x - all[i].geometry.x - 39) < 1));
  await page.keyboard.press("ControlOrMeta+z");
  assert.deepEqual(await rows(), all);
  const right = Math.max(...all.map(n => n.geometry.x + n.geometry.width));
  const bottom = Math.max(...all.map(n => n.geometry.y + n.geometry.height));
  await action([right, bottom], [right + 75, bottom + 45]);
  const scaled = await rows();
  const scale = scaled[0].geometry.width / all[0].geometry.width;
  assert.ok(
    scale > 1 &&
      scaled.every((n, i) => Math.abs(n.geometry.height / all[i].geometry.height - scale) < 0.0001)
  );
  await page.keyboard.press("ControlOrMeta+z");
  assert.deepEqual(await rows(), all);
  console.log("混选改色、拖动与等比缩放后单步撤销通过");
  const mode = () =>
    page.locator("[data-ink-input]").getAttribute("data-ink-input", { timeout: 2500 });
  await page.keyboard.press("p");
  assert.equal(await mode(), "high");
  await action([450, 240], [550, 240]);
  assert.equal((await rows()).at(-1).style.themeColorId, "warning", "选区改色不能改变下一笔");
  await page.keyboard.press("ControlOrMeta+z");
  await page.keyboard.press("2");
  assert.equal(await mode(), "mono");
  await page.keyboard.press("e");
  assert.equal(await mode(), "eraser");
  await action([288, 165], [288, 340]);
  const cut = await rows();
  assert.equal(cut.filter(n => Object.keys(n.data).some(k => k.startsWith("cut-"))).length, 3);
  // 同一次按压折返两次穿过同一笔，先前的切口和两次经过之间的墨迹都要保留。
  const [entry, ...turn] = await screenPoints([230, 240], [230, 335], [344, 335], [344, 240]);
  await page.mouse.move(...entry);
  await page.mouse.down();
  for (const point of turn) await page.mouse.move(...point, { steps: 4 });
  assert.deepEqual(await rows(), cut, "局部擦除在松手前不能写入文档");
  await page.mouse.up();
  const crossed = await rows();
  assert.notDeepEqual(crossed, cut);
  await click(page, "橡皮 · 整笔");
  await action([230, 240], [230, 335], [344, 335], [344, 240]);
  assert.deepEqual(await rows(), crossed, "折返途中的切口都应擦透");
  await action([258, 265]);
  assert.equal((await rows()).length, crossed.length - 1, "两处切口之间应有可命中的墨迹");
  await page.keyboard.press("ControlOrMeta+z");
  assert.deepEqual(await rows(), crossed, "先撤销整笔删除，局部切口应保留");
  await page.keyboard.press("ControlOrMeta+z");
  assert.deepEqual(await rows(), cut, "一次撤销局部擦除应同时恢复多笔，保留早先的切口");
  console.log("局部擦除跨笔折返和单步撤销通过");
  await action([288, 265]);
  assert.deepEqual(await rows(), cut, "切口处不可误删整笔");
  const [sweepStart, between, sweepEnd] = await screenPoints([227, 240], [227, 285], [227, 335]);
  const [mono, high] = cut.slice(-2).map(n => page.locator(`[data-wb-stroke="${n.id}"]`));
  await page.mouse.move(...sweepStart);
  await page.mouse.down();
  await page.mouse.move(...between);
  await mono.waitFor({ state: "hidden", timeout: 2500 });
  assert.ok(await high.isVisible(), "没扫到的笔迹应继续显示");
  await page.mouse.move(...sweepEnd);
  await high.waitFor({ state: "hidden", timeout: 2500 });
  assert.ok(await mono.isHidden(), "移开橡皮后已擦掉的笔迹不能重现");
  assert.deepEqual(await rows(), cut, "整笔擦除松手前不应改写文档");
  await page.mouse.up();
  assert.deepEqual(await rows(), cut.slice(0, -2), "一次扫过的两笔应一起删除");
  assert.equal(
    await page.evaluate(() => window.lab.binding.readSnapshot().pages[0].recovery.length),
    0,
    "整笔删除不能留下孤立分段"
  );
  await page.keyboard.press("ControlOrMeta+z");
  assert.deepEqual(await rows(), cut, "一次撤销应恢复整次擦除，包括原有切口");
  await mono.waitFor({ state: "visible", timeout: 2500 });
  await high.waitFor({ state: "visible", timeout: 2500 });
  // 按住切回画笔会清空预览，迟到的松手不能再删除已恢复的笔迹。
  await page.mouse.move(...sweepStart);
  await page.mouse.down();
  await page.mouse.move(...between);
  await mono.waitFor({ state: "hidden", timeout: 2500 });
  await page.keyboard.press("e");
  assert.equal(await mode(), "mono");
  await mono.waitFor({ state: "visible", timeout: 2500 });
  await page.mouse.up();
  assert.deepEqual(await rows(), cut, "切回画笔应取消未提交的整笔擦除");
  await page.keyboard.down("Space");
  assert.equal(await page.evaluate(() => window.lab.getApi().activeTool), "tau.hand");
  await page.keyboard.up("Space");
  assert.equal(await mode(), "mono");
  console.log("两种橡皮、洞内命中与临时平移通过");
  await sync();
  await peer.reload();
  await ready(peer);
  assert.deepEqual(
    await peer.evaluate(() => window.lab.binding.readSnapshot().pages[0].children),
    cut
  );
  await peer.locator("[data-wb-stroke]").first().waitFor({ timeout: 3000 });
  const saved = devices[0].snapshot();
  await page.reload();
  await ready(page);
  assert.deepEqual(await rows(), cut);
  assert.equal(devices[0].snapshot().revision, saved.revision);
  assert.deepEqual(await measured(), savedMotion, "重开不得改动无压轨迹和笔形");
  await page.setViewportSize({ width: 680, height: 834 });
  await click(page, "手写");
  await click(page, "其他工具");
  await click(page, "关闭");
  console.log("双端重开与窄分屏工具切换通过");
  await click(page, "橡皮 · 局部");
  assert.equal(await mode(), "eraser", "直接选择局部擦除应立即切换工具");
  await click(page, "橡皮 · 局部");
  await page.getByRole("switch", { name: "擦完一笔自动回笔" }).click({ timeout: 2500 });
  await page.keyboard.press("Escape");
  await action([224, 265]);
  assert.equal(await mode(), "mono");
  await page.keyboard.press("ControlOrMeta+z");
  assert.deepEqual(await rows(), cut);
  await action([235, 500]);
  assert.equal((await rows()).length, cut.length + 1, "单点小数也应保存");
  await page.keyboard.press("ControlOrMeta+z");
  console.log("擦完自动回笔与单点落笔通过");
  await peer.bringToFront();
  await click(peer, "手写");
  await peer.touchscreen.tap(450, 500);
  assert.deepEqual(
    await peer.evaluate(() => window.lab.binding.readSnapshot().pages[0].children),
    cut,
    "手指默认不落墨"
  );
  await click(peer, "压感笔");
  await peer.getByRole("switch", { name: "左手书写" }).click({ timeout: 2500 });
  await peer.getByRole("switch", { name: "允许手指书写" }).click({ timeout: 2500 });
  await click(peer, "关闭");
  await peer.touchscreen.tap(450, 500);
  assert.equal(
    await peer.evaluate(() => window.lab.binding.readSnapshot().pages[0].children.length),
    cut.length + 1
  );
  await click(peer, "撤销");
  assert.deepEqual(
    await peer.evaluate(() => window.lab.binding.readSnapshot().pages[0].children),
    cut
  );
  console.log("平板触控输入和撤销通过");
  await page.bringToFront();
  await page.keyboard.press("1");
  await page.mouse.move(530, 548);
  await page.mouse.down();
  await page.mouse.move(736, 590);
  await page.mouse.move(478, 626);
  await page.mouse.up();
  const clipped = await rows();
  const end = clipped.at(-1).children.at(-1).data.points.at(-1);
  assert.equal(clipped.length, cut.length + 1);
  assert.ok(Math.abs(end.x - 150) < 1, "捕获后返回不能跨区拉线");
  await page.keyboard.press("ControlOrMeta+z");
  console.log("边界收笔和返回隔离通过");
  // 落笔与抬笔之间失去可写权限，草稿必须跨刷新保留且只能恢复一次。
  await page.mouse.move(198, 411);
  await page.mouse.down();
  await page.mouse.move(329, 432, { steps: 5 });
  await page.evaluate(() => {
    window.lab.binding.options.canWrite = () => false;
  });
  await page.mouse.up();
  await click(page, "暂存稍后");
  assert.deepEqual(await rows(), cut);
  await page.reload();
  await ready(page);
  await click(page, "重试写入");
  const retried = await rows();
  assert.equal(retried.length, cut.length + 1);
  await page.reload();
  await ready(page);
  assert.deepEqual(await rows(), retried);
  const readOnly = new URL(page.url());
  readOnly.searchParams.set("readonly", "1");
  await page.goto(readOnly.href);
  await ready(page);
  await page.locator("[data-whiteboard-root]").focus();
  await page.keyboard.press("p");
  await action([200, 400], [410, 490]);
  assert.deepEqual(await rows(), retried);
  console.log("失去权限、重开恢复与只读保护通过");
}

import assert from "node:assert/strict";
import { click, drag, ready } from "./verify.mjs";

async function read(page) {
  return page.evaluate(async () => {
    const { flush, getApi, client, writer, compatibility } = window.lab;
    await flush();
    const failure =
      client.getSnapshot().error || writer.getSnapshot()?.message || compatibility.getSnapshot();
    if (failure) throw Error(String(failure));
    return getApi().getSnapshot().children;
  });
}

async function gesture(page, tool, ...points) {
  await click(page, tool);
  const screen = await page.evaluate(
    points =>
      points.map(([x, y]) => {
        const p = window.lab.getApi().canvasToScreen({ x, y });
        return [p.x, p.y];
      }),
    points
  );
  await drag(page, ...screen);
}

async function reload(page, device) {
  const original = await read(page);
  const stored = device.snapshot();
  await page.reload();
  await ready(page);
  assert.deepEqual(await read(page), original, "重开改变了原始记录");
  const after = device.snapshot();
  assert.equal(after.revision, stored.revision, "仅打开不应追加修订");
  assert.deepEqual(after.state, stored.state, "仅打开不能重写白板");
  assert.equal(await page.evaluate(() => window.lab.binding.canUndo()), false);
}

// 历史文档可同时包含已存轮廓和分段笔。变化只能出现在实际编辑的目标上。
export async function verifyFixed([page, peer], sync, devices) {
  await page.evaluate(() => {
    const { binding } = window.lab;
    const type = binding.options.types.handwrite.contractId;
    const style = { ...window.lab.getApi().getSnapshot().children[0].style, size: 10 };
    const data = {
      outline: [
        [0, 0],
        [0.5, 0],
        [1, 0],
        [1, 1],
        [0.5, 1],
        [0, 1],
      ],
      points: [
        { x: 0, y: 0.5, pressure: 0.25 },
        { x: 1, y: 0.5, pressure: 0.8 },
      ],
    };
    binding.submit(
      [
        {
          type: "create",
          id: "flat",
          contractId: type,
          geometry: { x: 210, y: 185, width: 160, height: 30, rotation: 0 },
          parent: { kind: "page", id: binding.page },
          data,
        },
        { type: "set_node", id: "flat", patch: { style } },
      ],
      crypto.randomUUID()
    );
  });
  await sync();
  const [seg, flat] = await read(page);
  assert.ok(seg.data.segmented && seg.children.length);
  await reload(page, devices[0]);
  await reload(peer, devices[1]);
  const path = id =>
    page
      .locator('[data-fixed-ink-id="' + id + '"] path')
      .first()
      .getAttribute("d", { timeout: 2500 });
  const paths = async () => Promise.all([path(seg.id), path(flat.id)]);
  const original = await paths();
  assert.ok(original.every(d => d?.includes("Q")));
  console.log("两类旧笔打开无写入");

  await gesture(page, "压感笔", [215, 260], [375, 260]);
  const before = await read(page);
  const ids = () =>
    page.evaluate(() =>
      window.lab
        .getApi()
        .selection.selectedElements.map(s => s.id)
        .sort()
    );
  await gesture(page, "套索", [20, 48], [410, 48], [410, 300], [20, 300], [20, 48]);
  assert.deepEqual(await ids(), before.map(s => s.id).sort(), "混选应包含旧笔与新笔");
  const move = await page.evaluate(() =>
    [
      [244, 200],
      [264, 240],
    ].map(([x, y]) => {
      const p = window.lab.getApi().canvasToScreen({ x, y });
      return [p.x, p.y];
    })
  );
  await drag(page, ...move);
  const moved = await read(page);
  assert.ok(
    moved.every(
      (n, i) =>
        Math.abs(n.geometry.x - before[i].geometry.x - 20) < 0.01 &&
        Math.abs(n.geometry.y - before[i].geometry.y - 40) < 0.01
    ),
    "新旧笔应一起移动"
  );
  assert.deepEqual(await paths(), original);
  await click(page, "撤销");
  assert.deepEqual(await read(page), before);
  await gesture(page, "套索", [20, 48], [410, 48], [410, 300], [20, 300], [20, 48]);
  await page.getByLabel("墨色").selectOption("1");
  await click(page, "应用墨色");
  assert.ok((await read(page)).every(s => s.data.tint === 1));
  await click(page, "半透明");
  assert.ok((await read(page)).every(s => s.data.inkOpacity === 0.5));
  assert.deepEqual(await paths(), original, "颜色或透明度不能重算笔形");
  await click(page, "撤销");
  await click(page, "撤销");
  assert.deepEqual(await read(page), before, "撤销两次应完整还原三个目标");

  await gesture(page, "局部擦除", [100, 53], [100, 136]);
  const segmentedCut = (await read(page))[0];
  assert.deepEqual(segmentedCut.children, seg.children, "旧段不能重写");
  assert.ok(Object.keys(segmentedCut.data).some(k => k.startsWith("cut-")));
  await gesture(page, "套索", [26, 57], [169, 57], [169, 140], [26, 140], [26, 57]);
  assert.deepEqual(await ids(), [seg.id]);
  await click(page, "恢复切口");
  assert.deepEqual(await read(page), before);
  await gesture(page, "整笔擦除", [100, 53], [100, 136]);
  assert.deepEqual(await read(page), before.slice(1), "整笔擦除不能留下可见子段");
  await click(page, "撤销");
  assert.deepEqual(await read(page), before);
  console.log("分段笔擦除与混合移动通过");
  await gesture(page, "局部擦除", [290, 166], [290, 286]);
  const cut = await read(page);
  const holes = node => Object.keys(node.data).filter(k => k.startsWith("cut-"));
  assert.equal(holes(cut[1]).length, 1);
  assert.deepEqual(holes(cut[2]), holes(cut[1]));
  assert.deepEqual(cut[1].data.outline, flat.data.outline);
  assert.deepEqual(cut[0], seg);
  await gesture(page, "套索", [255, 189], [265, 189], [265, 195], [255, 195], [255, 189]);
  assert.deepEqual(await ids(), [flat.id], "只圈到粗笔边缘也应选中");
  await gesture(page, "套索", [286, 193], [294, 193], [294, 202], [286, 202], [286, 193]);
  assert.deepEqual(await ids(), [], "套索完全落在切口中应选空");
  await gesture(page, "套索", [290, 200]);
  assert.deepEqual(await ids(), [], "切口内点选应落空");
  await gesture(page, "套索", [244, 200]);
  assert.deepEqual(await ids(), [flat.id]);
  await click(page, "应用笔宽");
  assert.notEqual(await path(flat.id), original[1]);
  await gesture(page, "套索", [290, 200]);
  assert.deepEqual(await ids(), [], "改宽后切口应留在原处");
  await click(page, "撤销");
  assert.deepEqual(await read(page), cut);
  await click(page, "撤销");
  assert.deepEqual(await read(page), before, "一次撤销同时恢复新旧笔切口");
  await click(page, "重做");
  await sync();
  assert.deepEqual(await read(peer), cut);
  await reload(peer, devices[1]);
  await gesture(peer, "整笔擦除", [290, 200]);
  assert.deepEqual(await read(peer), cut, "重开后洞内不命中");
  await gesture(peer, "整笔擦除", [244, 200]);
  assert.deepEqual(await read(peer), [cut[0], cut[2]]);
  await click(peer, "撤销");
  assert.deepEqual(await read(peer), cut);
  await sync();
  console.log("通过混选、保形改色、改宽、透明度、跨笔切口、撤销重做与跨端重开");

  // 同一手势跨过新笔和旧笔。落笔后旧笔被编辑，重开重试也不能只写剩下的新笔。
  await page.evaluate(async () => {
    const { binding, writer, getApi, flush } = window.lab;
    const observed = getApi().getSnapshot();
    binding.submit([{ type: "set_data", id: "flat", patch: { tint: 2 } }], crypto.randomUUID());
    const points = [
      [245, 166],
      [245, 286],
    ];
    writer.commit(
      {
        mode: "cut",
        id: crypto.randomUUID(),
        source: "笔",
        points,
        rows: [],
        origin: points[0],
        zoom: 1,
        width: 5,
        color: 3,
      },
      observed
    );
    await flush();
  });
  const pending = () => page.evaluate(() => window.lab.writer.getSnapshot()?.draft.targets?.length);
  assert.equal(await pending(), 2);
  const changed = devices[0].snapshot();
  await page.reload();
  await ready(page);
  assert.equal(await pending(), 2);
  await click(page, "重试写入");
  assert.equal(await pending(), 2);
  page.once("dialog", dialog => dialog.accept());
  await click(page, "放弃");
  const retained = await read(page);
  assert.deepEqual(retained[2], cut[2]);
  assert.deepEqual(retained[1], { ...cut[1], data: { ...cut[1].data, tint: 2 } });
  assert.deepEqual(devices[0].snapshot().state, changed.state);
  console.log("混合擦除冲突后刷新与重试保持原稿");

  // 缩放后切口中心从 (290,200) 移到 (500,240)，旋转后沿纵向取未擦过的点。
  await page.evaluate(() => {
    window.lab.binding.submit(
      [
        {
          type: "set_node",
          id: "flat",
          patch: { geometry: { x: 380, y: 230, width: 240, height: 20, rotation: 90 } },
        },
        { type: "set_data", id: "flat", patch: { flipX: true } },
      ],
      crypto.randomUUID()
    );
  });
  await gesture(page, "套索", [500, 240]);
  assert.deepEqual(await ids(), []);
  await gesture(page, "套索", [500, 194]);
  assert.deepEqual(await ids(), ["flat"]);
  await click(page, "应用笔宽");
  assert.ok((await read(page))[1].data.tipWidth);
  await gesture(page, "套索", [500, 240]);
  assert.deepEqual(await ids(), [], "改宽不能挪动旋转后的切口");
  await gesture(page, "套索", [500, 194]);
  assert.deepEqual(await ids(), ["flat"]);
  await click(page, "撤销");
  await gesture(page, "局部擦除", [500, 194]);
  assert.equal(holes((await read(page))[1]).length, 2);
  await gesture(page, "套索", [500, 194]);
  assert.deepEqual(await ids(), []);
  await reload(page, devices[0]);
  await gesture(page, "套索", [500, 194]);
  assert.deepEqual(await ids(), []);
  await gesture(page, "套索", [500, 286]);
  assert.deepEqual(await ids(), ["flat"], "翻转后切口不能同时出现在镜像位置");
  console.log("旋转翻转缩放后命中与切口重开通过");

  // 生成的整笔轮廓超过单字段上限，编辑和重开都必须保留原分段。
  await page.evaluate(() => {
    const { binding, getApi } = window.lab;
    const types = binding.options.types;
    const id = "long-old";
    const geometry = { x: 200, y: 390, width: 600, height: 70, rotation: 0 };
    const style = getApi().getSnapshot().children[0].style;
    const commands = [
      {
        type: "create",
        id,
        contractId: types.handwrite.contractId,
        parent: { kind: "page", id: binding.page },
        geometry,
        data: { segmented: true, points: [], outline: [] },
      },
      { type: "set_node", id, patch: { style } },
    ];
    for (let start = 0; start < 2000; start += 250) {
      const points = Array.from({ length: 250 }, (_, offset) => {
        const i = start + offset;
        return { x: i * 2, y: 20 * Math.sin(i * 0.16), pressure: 0.5 + 0.35 * Math.cos(i * 0.135) };
      });
      commands.push({
        type: "create",
        contractId: types["host.whiteboard.stroke-segment"].contractId,
        parent: { kind: "element", id },
        geometry,
        data: { points },
      });
    }
    binding.submit(commands, crypto.randomUUID());
  });
  await reload(page, devices[0]);
  const long = (await read(page)).find(n => n.id === "long-old");
  const length = (await path(long.id)).length;
  assert.ok(length > 65536);
  await gesture(page, "套索", [170, 366], [835, 366], [835, 482], [170, 482], [170, 366]);
  assert.deepEqual(await ids(), [long.id]);
  await gesture(page, "局部擦除", [500, 373], [500, 475]);
  await sync();
  await reload(peer, devices[1]);
  const reopened = (await read(peer)).find(n => n.id === long.id);
  assert.deepEqual(reopened.children, long.children);
  assert.deepEqual(reopened.data.outline, []);
  assert.equal(holes(reopened).length, 1);
  console.log("分段长笔跨端重开保留原始分段", long.children.length, length);

  // 旧父元素引用了尚未到达的分段，不得用空笔覆盖或开放写入。
  await page.evaluate(async () => {
    window.lab.binding.submit(
      [{ type: "set_data", id: "flat", patch: { segmented: true } }],
      crypto.randomUUID()
    );
    await window.lab.flush();
  });
  const damaged = devices[0].snapshot();
  await page.reload();
  await ready(page);
  await page.waitForFunction(
    () => window.lab.getApi().readonly && !!window.lab.compatibility.getSnapshot(),
    null,
    { timeout: 3000 }
  );
  const raw = await page.evaluate(() => window.lab.getApi().getElement("flat"));
  assert.deepEqual(raw.data.outline, flat.data.outline);
  assert.equal(devices[0].snapshot().revision, damaged.revision);
  assert.deepEqual(devices[0].snapshot().state, damaged.state);
  console.log("缺段保护原始数据并停写");
}

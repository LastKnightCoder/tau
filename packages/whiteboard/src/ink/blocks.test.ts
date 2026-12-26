import { webcrypto } from "node:crypto";
import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import { naturalBrush } from "@tau/ink";
import {
  InkDrafts,
  LOCAL_ASSET_PREFIX,
  WhiteboardModel,
  collectWhiteboardDocumentResources,
  exportWhiteboardTransfer,
  prepareWhiteboardTransfer,
  decodeWhiteboardSamples,
  encodeWhiteboardSamples,
  bytesToBase64,
  base64ToBytes,
} from "@tau/collaboration";
import { prepareBuiltinWhiteboardTypes } from "../collaboration/builtins";
import { InkPacks, inkPack, packType, sealInkBlocks } from "./packs";
import { InkBlocks, InkBlockWriter } from "./blocks";

it("低压、分数时间与远端坐标逐位往返，截断、校验和与点数不一致均拒绝", () => {
  const rows = [-0, -13078.2, 1 / 4095, 0, 1 / 3, 2 ** 29 + 0.125, 0.9456712, 1 / 120];
  const encoded = encodeWhiteboardSamples(rows, 4);
  expect(Array.from(decodeWhiteboardSamples(encoded, 2, 4))).toEqual(rows);
  expect(() => decodeWhiteboardSamples(encoded, 1, 4)).toThrow();
  expect(() => decodeWhiteboardSamples(encoded.slice(0, -8), 2, 4)).toThrow();
  const damaged = base64ToBytes(encoded);
  damaged[damaged.length - 1] ^= 1;
  expect(() => decodeWhiteboardSamples(bytesToBase64(damaged), 2, 4)).toThrow();
});

it("同块并发整笔擦除与局部切口合并后，一次撤销只恢复本端删除，保留对端移动和切口", async () => {
  const { types, prepared } = await prepareBuiltinWhiteboardTypes();
  const a = new WhiteboardModel(new Y.Doc({ gc: false })),
    b = new WhiteboardModel(new Y.Doc({ gc: false }));
  const origin = {};
  const history = a.createUndoManager({ trackedOrigins: new Set([origin]) });
  try {
    a.submit([{ type: "create_page", id: "p", title: "" }], null, prepared);
    const writer = new InkBlockWriter(types);
    const geometry = { x: -5, y: -10, width: 25, height: 60, rotation: 0 };
    let tail: string | undefined;
    for (const key of ["a", "b"]) {
      const addition = writer.append("p", tail, {
        key,
        geometry,
        rows: [0, 0, 1, 16, 22, 0.3],
        brush: null,
        style: { opacity: 0.6 },
      });
      a.submit([addition.command], null);
      tail = addition.id;
    }
    await b.receive(Y.encodeStateAsUpdate(a.doc));
    const left = new InkBlocks(types),
      right = new InkBlocks(types);
    const read = () => left.read(a.read().pages[0].children);
    const original = read();
    const ids = original.map(stroke => stroke.id);
    right.read(b.read().pages[0].children);
    const cut = JSON.stringify({ points: [[3, 4]], radius: 5 });
    a.submit(left.commands([{ type: "remove_nodes", ids }]), origin);
    expect(read()).toEqual([]);
    b.submit(
      right.commands([
        { type: "set_data", id: ids[0], patch: { "cut-b": cut } },
        { type: "set_node", id: ids[1], patch: { geometry: { ...geometry, y: 2310 } } },
      ]),
      null
    );
    await a.receive(Y.encodeStateAsUpdate(b.doc, Y.encodeStateVector(a.doc)));
    expect(read()).toEqual([]);
    history.undo();
    const restored = read();
    expect(restored.map(stroke => stroke.id)).toEqual(ids);
    expect(restored[0].data["cut-b"]).toBe(cut);
    expect(restored[1].geometry.y).toBe(2310);
    expect(restored[1].children[0].data.points).toEqual([
      { x: 0, y: 0, pressure: 1 },
      { x: 16, y: 22, pressure: 0.3 },
    ]);
    const selection = [ids[0]];
    const copied = exportWhiteboardTransfer(a, "origin", selection, {
      selectionParts: left.selectionParts(selection),
    });
    expect(copied.pages[0].elements.map(node => node.id)).toEqual(selection);
    const copy = copied.pages[0].elements[0];
    expect(copy.data["cut-b"]).toBe(cut);
    expect(copy.children[0].data.points).toEqual(restored[0].children[0].data.points);

    // 完整快照可能比本地手势多一个远端切口，不能让预览覆盖已合并的结果。
    const first = { "cut-b": cut };
    const other = { "cut-c": JSON.stringify({ points: [[9, 12]], radius: 3 }) };
    expect(left.confirmsCuts(original[0], restored[0], first)).toBe(true);
    expect(left.confirmsCuts(original[1], restored[0], first)).toBe(false);
    b.submit(right.commands([{ type: "set_data", id: ids[0], patch: other }]), null);
    await a.receive(Y.encodeStateAsUpdate(b.doc, Y.encodeStateVector(a.doc)));
    const merged = read()[0];
    expect(merged.data).toMatchObject({ ...first, ...other });
    expect(left.confirmsCuts(original[0], merged, first)).toBe(false);
    expect(left.confirmsCuts(restored[0], merged, other)).toBe(true);
    expect(left.confirmsCuts(restored[0], merged, { "cut-c": cut })).toBe(false);
    history.redo();
    expect(read()).toEqual([]);
  } finally {
    history.destroy();
    for (const model of [a, b]) {
      model.dispose();
      model.doc.destroy();
    }
  }
});

it("同块两笔可单独锁定和翻转，复制整页为手写与图形分配同一个新组", async () => {
  const { types, prepared } = await prepareBuiltinWhiteboardTypes();
  const board = new WhiteboardModel(new Y.Doc({ gc: false }));
  try {
    board.submit([{ type: "create_page", id: "p", title: "" }], null, prepared);
    const geometry = { x: 0, y: 0, width: 25, height: 10, rotation: 0 };
    const writer = new InkBlockWriter(types);
    let tail: string | undefined;
    for (const key of ["member", "neighbor"]) {
      const { id, command } = writer.append("p", tail, {
        key,
        geometry,
        style: {},
        brush: null,
        rows: [0, 0, 0.1, 24, 10, 0.9],
      });
      board.submit([command], null);
      tail = id;
    }
    board.submit(
      [
        {
          type: "create",
          contractId: types.geometry.contractId,
          parent: { kind: "page", id: "p" },
          geometry,
          data: { geometryType: "rectangle", groupId: "original" },
        },
      ],
      null
    );
    const reader = new InkBlocks(types);
    const read = (index: number) => reader.read(board.read().pages[index].children);
    const [member, neighbor] = read(0);
    board.submit(
      reader.commands([
        {
          type: "set_data",
          id: member.id,
          patch: { groupId: "original", locked: true, flipX: true },
          unset: [],
        },
      ]),
      null
    );
    const plan = await prepareWhiteboardTransfer(board, exportWhiteboardTransfer(board, "source"), {
      targetDocumentId: "source",
      knownContractIds: new Set(Object.values(types).map(entry => entry.contractId)),
      copyGroupFields: reader.copyGroupFields,
    });
    board.submitChunks(plan.commands, null, plan.prepared, plan.initialBodies);
    const [copy, next, rect] = read(1);
    expect(rect.data.groupId).not.toBe("original");
    expect(typeof rect.data.groupId).toBe("string");
    expect(copy.data).toMatchObject({ groupId: rect.data.groupId, locked: true, flipX: true });
    expect(next.data).toEqual(neighbor.data);
    board.submit(
      reader.commands([
        { type: "set_data", id: copy.id, patch: {}, unset: ["groupId", "locked", "flipX"] },
      ]),
      null
    );
    expect(read(1)[0].data).toEqual(member.data);
    expect(read(0)[0].data).toMatchObject({ groupId: "original", locked: true, flipX: true });
    expect(read(0)[1]).toEqual(neighbor);
  } finally {
    board.dispose();
    board.doc.destroy();
  }
});

it("跨页移动保留原笔和离线切口，不能拆开同块的邻笔", async () => {
  const { types, prepared } = await prepareBuiltinWhiteboardTypes();
  const board = new WhiteboardModel(new Y.Doc({ gc: false }));
  const peer = new WhiteboardModel(new Y.Doc({ gc: false }));
  const origin = {};
  const history = board.createUndoManager({ trackedOrigins: new Set([origin]) });
  try {
    board.submit(
      ["a", "b"].map(id => ({ type: "create_page", id, title: "" })),
      null,
      prepared
    );
    const writer = new InkBlockWriter(types);
    let tail: string | undefined;
    for (const key of ["one", "two"]) {
      const { id, command } = writer.append("a", tail, {
        key,
        geometry: { x: 0, y: 0, width: 20, height: 5, rotation: 0 },
        rows: [0, 0, 0.1, 20, 5, 0.9],
        style: {},
        brush: null,
      });
      board.submit([command], null);
      tail = id;
    }
    await peer.receive(Y.encodeStateAsUpdate(board.doc));
    const local = new InkBlocks(types),
      remote = new InkBlocks(types);
    const original = local.read(board.read().pages[0].children);
    const ids = original.map(node => node.id);
    expect(() => local.pageMoveTargets(new Set([ids[0]]), [original[0]])).toThrow();
    const targets = local.pageMoveTargets(new Set(ids), original);
    if (!targets) throw Error("缺少跨页目标");
    board.submit(
      targets.map(id => ({ type: "move_node", id, parent: { kind: "page", id: "b" } })),
      origin
    );
    remote.read(peer.read().pages[0].children);
    const cut = JSON.stringify({
      points: [[5, 1]],
      radius: 2,
      frame: { x: 0, y: 0, width: 20, height: 5 },
    });
    peer.submit(
      remote.commands([{ type: "set_data", id: ids[0], patch: { "cut-peer": cut } }]),
      null
    );
    await board.receive(Y.encodeStateAsUpdate(peer.doc, Y.encodeStateVector(board.doc)));
    const moved = local.read(board.read().pages[1].children);
    expect(moved.map(node => node.id)).toEqual(ids);
    expect(moved[0].data["cut-peer"]).toBe(cut);
    expect(moved[1]).toEqual(original[1]);
    history.undo();
    expect(local.read(board.read().pages[0].children)).toEqual(moved);
    board.submit(local.commands([{ type: "remove_nodes", ids: [ids[1]] }]), origin);
    history.stopCapturing();
    const visible = local.read(board.read().pages[0].children);
    const blocks = local.pageMoveTargets(new Set([ids[0]]), visible);
    if (!blocks) throw Error("剩余笔迹无法跨页");
    board.submit(
      blocks.map(id => ({ type: "move_node", id, parent: { kind: "page", id: "b" } })),
      origin
    );
    expect(local.read(board.read().pages[1].children)).toEqual([moved[0]]);
    history.undo();
    expect(local.read(board.read().pages[0].children)).toEqual([moved[0]]);
    history.undo();
    expect(local.read(board.read().pages[0].children)).toEqual(moved);
  } finally {
    history.destroy();
    for (const model of [board, peer]) {
      model.dispose();
      model.doc.destroy();
    }
  }
});

it("前块擦空后跨块再擦，后续切口仍落在原笔，撤销和重做保持笔序", async () => {
  const { types, prepared } = await prepareBuiltinWhiteboardTypes();
  const board = new WhiteboardModel(new Y.Doc({ gc: false }));
  const origin = {};
  const history = board.createUndoManager({ trackedOrigins: new Set([origin]) });
  try {
    board.submit([{ type: "create_page", id: "p", title: "" }], null, prepared);
    const writer = new InkBlockWriter(types);
    const reader = new InkBlocks(types);
    let tail: string | undefined;
    for (const [i, y] of [0, 10, 3000, 3010, 6000, 6010, 9000].entries()) {
      const entry = writer.append("p", tail, {
        key: "line" + i,
        geometry: { x: 0, y, width: 8, height: 4, rotation: 0 },
        rows: [0, y, 0.5, 8, y + 4, 0.5],
        style: {},
        brush: null,
      });
      board.submit([entry.command], null);
      tail = entry.id;
    }
    board.prepareLocalTranslations();
    const roots = () => board.read().pages[0].children;
    const initial = reader.read(roots());
    const ids = initial.map(n => n.id);
    const apply = (edits: Parameters<InkBlocks["commands"]>[0]) => {
      const before = roots();
      const translated = reader.commands(edits);
      board.tryLocalStructure(translated, origin);
      const patch = reader.patchErase(before, roots(), translated);
      if (!patch) throw Error("本次擦除未能应用到原笔序");
      return patch.apply(
        patch.before.map(n => n.geometry.y),
        (_, change) => change.node.geometry.y
      );
    };
    expect(apply([{ type: "remove_nodes", ids: [ids[4], ids[1], ids[0]] }])).toEqual([
      3000, 3010, 6010, 9000,
    ]);
    history.stopCapturing();
    const cut = JSON.stringify({ points: [[2, 1]], radius: 2 });
    expect(
      apply([
        { type: "set_data", id: ids[6], patch: { "cut-local": cut } },
        { type: "remove_nodes", ids: [ids[5], ids[2]] },
      ])
    ).toEqual([3010, 9000]);
    const visible = () => reader.read(roots()).map(n => [n.geometry.y, n.data["cut-local"]]);
    expect(visible()).toEqual([
      [3010, undefined],
      [9000, cut],
    ]);
    history.undo();
    expect(visible()).toEqual([
      [3000, undefined],
      [3010, undefined],
      [6010, undefined],
      [9000, undefined],
    ]);
    history.redo();
    expect(visible()).toEqual([
      [3010, undefined],
      [9000, cut],
    ]);
  } finally {
    history.destroy();
    board.dispose();
    board.doc.destroy();
  }
});

it("相邻压感笔的点数、力度和笔刷各自保留，改色与撤销只影响选中的笔", async () => {
  const { types, prepared } = await prepareBuiltinWhiteboardTypes();
  const board = new WhiteboardModel(new Y.Doc({ gc: false })),
    origin = {};
  const history = board.createUndoManager({ trackedOrigins: new Set([origin]) });
  try {
    board.submit([{ type: "create_page", id: "p", title: "" }], null, prepared);
    const writer = new InkBlockWriter(types);
    const records = [
      { pressures: [0.2], response: 0.9 },
      { pressures: [0.1, 0.8], response: 0.9 },
      // 点数和笔刷完全相同也不能串用另一笔的采样或编辑。
      { pressures: [0.7, 0.2], response: 0.9 },
      { pressures: [0.4, 0.5], response: 0.6 },
    ];
    let tail: string | undefined;
    for (const [i, { pressures, response }] of records.entries()) {
      const entry = writer.append("p", tail, {
        key: "sample" + i,
        geometry: { x: i * 10, y: 0, width: 9, height: 9, rotation: 0 },
        style: { themeColorId: "blue", size: 5 },
        brush: {
          version: 1,
          tool: "pen",
          pen: true,
          count: pressures.length,
          brush: { ...naturalBrush(5, response) },
        },
        rows: pressures.flatMap((force, j) => [j, j, force, j / 3]),
      });
      board.submit([entry.command], null);
      tail = entry.id;
    }
    const reader = new InkBlocks(types);
    const read = () => reader.read(board.read().pages[0].children);
    // 结构完整的压缩包也可能含有无法显示的笔，必须在写入目标之前拒绝。
    const bundle = exportWhiteboardTransfer(board, "source");
    const block = bundle.pages[0].elements[0];
    expect(() => reader.prepareTransfer(bundle)).not.toThrow();
    const reject = (patch: Record<string, string>) => {
      bundle.pages[0].elements[0] = { ...block, data: { ...block.data, ...patch } };
      expect.soft(() => reader.prepareTransfer(bundle)).toThrow();
    };
    reject({ "s/sample1": "[]" });
    reject({ "e/sample1/cut-1": JSON.stringify({ points: [], radius: 2 }) });
    const tuple = JSON.parse(String(block.data["s/sample1"]));
    for (const [pressure, time] of [
      [1.01, 2],
      [0.8, 0.5],
    ]) {
      tuple[8] = encodeWhiteboardSamples([0, 0, 0.1, 1, 1, 1, pressure, time], 4);
      reject({ "s/sample1": JSON.stringify(tuple) });
    }
    const readBefore = read();
    const middle = readBefore[1];
    const selected = [middle.id];
    const clipboard = exportWhiteboardTransfer(board, "source", selected, {
      selectionParts: reader.selectionParts(selected),
    });
    expect(() => reader.prepareTransfer(clipboard)).not.toThrow();
    const stroke = clipboard.pages[0].elements[0];
    stroke.children.length = 0;
    expect(() => reader.prepareTransfer(clipboard)).toThrow();
    board.submit(
      reader.commands([
        {
          type: "set_node",
          id: middle.id,
          patch: { style: { ...middle.style, themeColorId: "red" } },
        },
      ]),
      origin
    );
    expect(read().map(n => n.style.themeColorId)).toEqual(["blue", "red", "blue", "blue"]);
    history.undo();
    read();
    const beforeMixed = board.read();
    // 同一批内改色后恢复原值，跨过普通白板命令也要按最后一次写入生效。
    board.submit(
      reader.commands([
        { type: "set_node", id: middle.id, patch: { style: { themeColorId: "red" } } },
        { type: "edit_title", edit: { offset: 0, remove: 0, text: "混排" } },
        {
          type: "set_node",
          id: middle.id,
          patch: { style: { themeColorId: "blue", opacity: 0.6 } },
        },
      ]),
      origin
    );
    expect(read()[1].style).toMatchObject({ themeColorId: "blue", opacity: 0.6 });
    expect(board.title.toString()).toBe("混排");
    history.undo();
    // 画面相同仍可能残留覆盖字段，必须核对文档才能保证后续远端编辑可见。
    expect(board.read()).toEqual(beforeMixed);
    const restored = read();
    expect(restored.map(n => n.id)).toEqual(readBefore.map(n => n.id));
    for (const [i, { pressures, response }] of records.entries()) {
      const node = restored[i];
      expect(node.style.themeColorId).toBe("blue");
      expect(node.data.inkStroke).toMatchObject({ count: pressures.length, brush: { response } });
      expect(node.children[0].data.points).toEqual(
        pressures.map((pressure, j) => ({ x: j, y: j, time: j / 3, pressure }))
      );
    }
  } finally {
    history.destroy();
    board.dispose();
    board.doc.destroy();
  }
});

it("跨代原笔合并与倒序草稿恢复后，删除首笔不改变相邻笔的笔刷或点列", async () => {
  const { types, prepared } = await prepareBuiltinWhiteboardTypes();
  const previous = types[packType].previousContractIds?.[0];
  if (!previous) throw Error("无法识别旧托管笔迹");
  const source = new WhiteboardModel(new Y.Doc({ gc: false }));
  const peer = new WhiteboardModel(new Y.Doc({ gc: false }));
  const drafts = new InkDrafts(),
    restored = new InkDrafts();
  const packs = new InkPacks(undefined, restored);
  const origin = {};
  const history = peer.createUndoManager({ trackedOrigins: new Set([origin]) });
  try {
    const geometry = { x: 0, y: 0, width: 80, height: 20, rotation: 0 };
    const style = { themeColorId: "neutral", size: 3.2 };
    const pen = { version: 1, tool: "pen", pen: true, brush: { ...naturalBrush(3.2) } };
    const id = crypto.randomUUID();
    const old = {
      source: LOCAL_ASSET_PREFIX + id,
      index: 0,
      row: ["old", encodeWhiteboardSamples([5, 2, 0.6, 0], 4)] as [string, string],
    };
    const raw = JSON.stringify([0, 0, 0, 80, 20, 1, style, { ...pen, count: 1 }, 0]);
    source.submit(
      [
        { type: "create_page", id: "p", title: "" },
        {
          type: "create",
          id,
          parent: { kind: "page", id: "p" },
          geometry,
          contractId: previous,
          data: { source: old.source, byFile: true, "s/old": raw },
        },
      ],
      null,
      prepared
    );
    const writer = new InkBlockWriter(types);
    const saved = [old];
    let tail: string | undefined;
    const mouse = { ...pen, pen: false, brush: { ...pen.brush, motionScale: 1.25 } };
    for (const [i, params] of [pen, pen, mouse, { ...pen, extra: "preserve" }].entries()) {
      const rows = i === 1 ? [0, 0, 0.1, 0, 4, 3, 0.96, 1 / 3] : [1, 0, 0.5, 0];
      const entry = writer.append(
        "p",
        tail,
        {
          key: "n" + i,
          geometry,
          style,
          brush: { ...params, count: rows.length / 4 },
          rows,
        },
        drafts
      );
      if (!entry.draft) throw Error("未保留托管输入");
      drafts.submit(entry.draft, () => {
        source.submit([entry.command], null);
        const draft = drafts.take();
        if (!draft) throw Error("未获得笔迹草稿");
        saved.push(draft);
      });
      tail = entry.id;
    }
    await peer.receive(Y.encodeStateAsUpdate(source.doc));
    restored.restore(saved.reverse(), peer);
    const reader = new InkBlocks(types, packs);
    const read = () => reader.read(peer.read().pages[0].children);
    const [original, first, second] = read();
    expect(original.children[0].data.points).toEqual([{ x: 5, y: 2, pressure: 0.6, time: 0 }]);
    peer.submit(reader.commands([{ type: "remove_nodes", ids: [original.id, first.id] }]), origin);
    const [kept, motion, extra] = read();
    expect(kept.id).toBe(second.id);
    expect(kept.data.inkStroke).toEqual({ ...pen, count: 2 });
    expect(kept.children[0].data.points).toEqual([
      { x: 0, y: 0, pressure: 0.1, time: 0 },
      { x: 4, y: 3, pressure: 0.96, time: 1 / 3 },
    ]);
    expect(motion.data.inkStroke).toEqual({ ...mouse, count: 1 });
    expect(extra.data.inkStroke).toMatchObject({ extra: "preserve" });
    history.undo();
    expect(
      read()
        .slice(0, 2)
        .map(n => n.id)
    ).toEqual([original.id, first.id]);
    expect(peer.readElementData(id)?.data["s/old"]).toBe(raw);
  } finally {
    history.destroy();
    packs.close();
    for (const model of [source, peer]) {
      model.dispose();
      model.doc.destroy();
    }
  }
});

it("原件登记途中切库不会返回可提交的半块，原笔可重新封装", async () => {
  vi.stubGlobal("crypto", webcrypto);
  try {
    const { types } = await prepareBuiltinWhiteboardTypes();
    const controller = new AbortController();
    const { command } = new InkBlockWriter(types).append("p", undefined, {
      key: "mark",
      geometry: { x: 0, y: 0, width: 10, height: 20, rotation: 0 },
      style: {},
      brush: null,
      rows: [2, 3, 0.6],
    });
    if (command.type !== "create") throw Error("未建块");
    const ref = "tau-collab-local:" + crypto.randomUUID();
    await expect(
      sealInkBlocks(
        types,
        [command],
        async () => {
          controller.abort();
          return ref;
        },
        controller.signal
      )
    ).rejects.toMatchObject({ name: "AbortError" });
    const [retry] = await sealInkBlocks(types, [command], async () => ref);
    expect(inkPack(retry.data).reference).toBe(ref);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("重开后只加载当前区域，缺件时拒绝跨区删除与复制，原件补齐后撤销仍可找回原笔", async () => {
  vi.stubGlobal("crypto", webcrypto);
  const a = new WhiteboardModel(new Y.Doc({ gc: false })),
    b = new WhiteboardModel(new Y.Doc({ gc: false }));
  const origin = {};
  const undo = b.createUndoManager({ trackedOrigins: new Set([origin]) });
  const files = new Map<string, Uint8Array>();
  const packs = new InkPacks(async ref => {
    const bytes = files.get(ref);
    if (!bytes) throw Error("未到齐");
    return {
      name: "test.ink",
      mime: "application/octet-stream",
      size: bytes.length,
      read: async () => bytes,
    };
  });
  try {
    const { types, prepared } = await prepareBuiltinWhiteboardTypes();
    a.submit([{ type: "create_page", id: "p", title: "" }], null, prepared);
    const writer = new InkBlockWriter(types);
    const blocks = [0, 4096].map(y => {
      const { command } = writer.append("p", undefined, {
        key: "note" + y,
        geometry: { x: 0, y, width: 1050, height: 20, rotation: 0 },
        style: {},
        brush: null,
        rows: [0, y, 0.1, 1050, y + 10, 0.9],
      });
      if (command.type !== "create") throw Error("未建块");
      return command;
    });
    const sealed = await sealInkBlocks(types, blocks, async bytes => {
      const ref = "tau-collab-local:" + crypto.randomUUID();
      files.set(ref, bytes);
      return ref;
    });
    a.submit(sealed, null);
    await b.receive(Y.encodeStateAsUpdate(a.doc));
    const reader = new InkBlocks(types, packs);
    const read = () => reader.read(b.read().pages[0].children);
    const ids = read().map(node => node.id);
    const remove = () => reader.commands([{ type: "remove_nodes", ids }]);
    const refs = new Set(files.keys());
    expect(new Set(collectWhiteboardDocumentResources(b.doc))).toEqual(refs);
    reader.visible(new Set([ids[0]]));
    await vi.waitFor(() => expect(packs.status).toBe("ready"));
    expect(read()[0].children[0].data.points).toEqual([
      { x: 0, y: 0, pressure: 0.1 },
      { x: 1050, y: 10, pressure: 0.9 },
    ]);
    expect(() => reader.selectionParts(ids)).toThrow();
    const transfer = exportWhiteboardTransfer(b, "source");
    const verify = reader.prepareTransfer(transfer);
    if (!verify) throw Error("未找到待核对原件");
    const remote = inkPack(sealed[1].data);
    const good = files.get(remote.reference);
    if (!good) throw Error("缺少已登记的原笔");
    const broken = good.slice();
    broken[0] ^= 1;
    files.set(remote.reference, broken);
    const check = () => undefined;
    // 屏外原件缺失时不能导出占位。补齐后并发导出互不驱逐，最后一次释放时回到当前视口。
    const capture = () => packs.retainForExport(reader.exportSources(read()), check);
    await expect(capture()).rejects.toThrow();
    expect(packs.status).toBe("ready");
    reader.visible(new Set(ids));
    await vi.waitFor(() => expect(packs.status).toBe("failed"));
    files.set(remote.reference, good);
    const restored = await capture();
    expect(packs.status).toBe("ready");
    restored();
    reader.visible(new Set());
    reader.visible(new Set([ids[0]]));
    await vi.waitFor(() => expect(packs.status).toBe("ready"));
    const release = await capture();
    const other = await capture();
    release();
    expect(reader.waiting(ids[1])).toBe(false);
    other();
    expect(reader.waiting(ids[1])).toBe(true);
    expect(reader.waiting(ids[0])).toBe(false);
    files.set(remote.reference, broken);
    await expect(verify(new Map(), check)).rejects.toThrow();
    const mapped = "tau-collab-local:" + crypto.randomUUID();
    files.set(mapped, good);
    const resources = new Map([[remote.reference, mapped]]);
    await verify(resources, check);
    const root = transfer.pages[0].elements[1];
    const tuple = JSON.parse(String(root.data["s/note4096"]));
    tuple[8] = 999;
    transfer.pages[0].elements[1] = {
      ...root,
      data: { ...root.data, "s/note4096": JSON.stringify(tuple) },
    };
    const mismatch = reader.prepareTransfer(transfer);
    if (!mismatch) throw Error("未找到待核对索引");
    await expect(mismatch(resources, check)).rejects.toThrow();
    reader.visible(new Set(ids));
    await vi.waitFor(() => expect(packs.status).toBe("failed"));
    expect(remove).toThrow();
    // 平移时仍挂载在屏外的损坏原件不阻塞本地续写，但跨区编辑必须整次拒绝。
    reader.visible(new Set(ids), undefined, node => node.id === ids[0]);
    expect(packs.status).toBe("ready");
    expect(() => reader.commands([{ type: "remove_nodes", ids: [ids[0]] }])).not.toThrow();
    expect(remove).toThrow();
    expect(() => reader.selectionParts(ids)).toThrow();
    reader.visible(new Set(ids));
    expect(packs.status).toBe("failed");
    files.set(remote.reference, good);
    packs.retry();
    await vi.waitFor(() => expect(packs.status).toBe("ready"));
    b.submit(remove(), origin);
    expect(read()).toEqual([]);
    expect(new Set(collectWhiteboardDocumentResources(b.doc))).toEqual(refs);
    undo.undo();
    const copy = exportWhiteboardTransfer(b, "source", [read()[1].id], {
      selectionParts: reader.selectionParts([ids[1]]),
    });
    expect(copy.pages[0].elements.map(node => node.id)).toEqual([ids[1]]);
    expect(copy.pages[0].elements[0].children[0].data.points).toEqual([
      { x: 0, y: 4096, pressure: 0.1 },
      { x: 1050, y: 4106, pressure: 0.9 },
    ]);
  } finally {
    packs.close();
    undo.destroy();
    for (const model of [a, b]) {
      model.dispose();
      model.doc.destroy();
    }
    vi.unstubAllGlobals();
  }
});

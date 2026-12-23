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
    const ids = read().map(stroke => stroke.id);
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
    const readBefore = read();
    const middle = readBefore[1];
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
    expect(read().map(n => n.style.themeColorId)).toEqual(["blue", "red", "blue"]);
    history.undo();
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
    const remote = inkPack(sealed[1].data);
    const good = files.get(remote.reference);
    if (!good) throw Error("缺少已登记的原笔");
    const broken = good.slice();
    broken[0] ^= 1;
    files.set(remote.reference, broken);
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

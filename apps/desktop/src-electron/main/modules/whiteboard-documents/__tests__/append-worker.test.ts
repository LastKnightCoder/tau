// @vitest-environment node
import * as Y from "yjs";
import { createHash } from "node:crypto";
import {
  prepareWhiteboardContract,
  prepareContentContract,
} from "@tau/db-schema/content-contracts";
import { WhiteboardModel } from "@tau/collaboration";
import { afterAll, beforeAll, expect, it } from "vitest";
import { candidateWorkerFixture } from "../../__tests__/insight-candidate-worker-fixture";
import { WhiteboardAppendWorker } from "../append-worker";
import type { AppendInput } from "../prepare-append";

let fixture: Awaited<ReturnType<typeof candidateWorkerFixture>>;
beforeAll(async () => {
  fixture = await candidateWorkerFixture("src-electron/main/workers/whiteboard-append.worker.ts");
}, 30000);
afterAll(async () => {
  await fixture.dispose();
});

function input() {
  const doc = new Y.Doc({ gc: false });
  const model = new WhiteboardModel(doc);
  model.submit([{ type: "create_page", id: "page", title: "页面" }], null);
  const state = Y.encodeStateAsUpdate(doc),
    vector = Y.encodeStateVector(doc);
  model.submit([{ type: "edit_title", edit: { offset: 0, remove: 0, text: "甲" } }], null);
  const request: AppendInput = {
    identity: {
      databaseName: "data.db",
      documentId: "document",
      sourceId: "source",
      baselineId: "baseline",
      epoch: 1,
    },
    revision: 2,
    state,
    update: Y.encodeStateAsUpdate(doc, vector),
  };
  model.dispose();
  doc.destroy();
  return request;
}

it("复用线程的多次校验保留本次状态并拒绝并行提交", async () => {
  const worker = new WhiteboardAppendWorker(fixture.workerPath);
  const request = input();
  try {
    const first = worker.prepare(request);
    await expect(worker.prepare(request)).rejects.toThrow("串行");
    const accepted = await first;
    const doc = new Y.Doc({ gc: false });
    const model = new WhiteboardModel(doc);
    try {
      Y.applyUpdate(doc, accepted.projection.state);
      expect(model.readSummary().title).toBe("甲");
      const vector = Y.encodeStateVector(doc);
      model.submit([{ type: "edit_title", edit: { offset: 1, remove: 0, text: "乙" } }], null);
      const next = await worker.prepare({
        ...request,
        state: accepted.projection.state,
        revision: 3,
        update: Y.encodeStateAsUpdate(doc, vector),
      });
      const verifiedDoc = new Y.Doc({ gc: false });
      const verified = new WhiteboardModel(verifiedDoc);
      try {
        Y.applyUpdate(verifiedDoc, next.projection.state);
        expect(verified.readSummary().title).toBe("甲乙");
      } finally {
        verified.dispose();
        verifiedDoc.destroy();
      }
    } finally {
      model.dispose();
      doc.destroy();
    }
  } finally {
    await worker.dispose();
  }
});

it("一次校验失败不污染下一次候选，关闭后不再接受提交", async () => {
  const worker = new WhiteboardAppendWorker(fixture.workerPath);
  try {
    const invalid = { ...input(), unexpected: () => {} };
    await expect(worker.prepare(invalid)).rejects.toThrow();
    await expect(worker.prepare({ ...input(), state: Uint8Array.from([255]) })).rejects.toThrow();
    const accepted = await worker.prepare(input());
    expect(accepted.projection.title).toBe("甲");
  } finally {
    await worker.dispose();
  }
  await expect(worker.prepare(input())).rejects.toThrow("关闭");
});

it("拒绝以相同标题重建页面文字根，后续合法增量仍能基于原检查点保存", async () => {
  const worker = new WhiteboardAppendWorker(fixture.workerPath);
  const request = input();
  const doc = new Y.Doc({ gc: false });
  const model = new WhiteboardModel(doc);
  try {
    Y.applyUpdate(doc, request.state);
    const vector = Y.encodeStateVector(doc);
    const page = model.pages.get("page");
    if (!page) throw new Error("缺少原页面");
    page.set("title", new Y.Text("页面"));
    await expect(
      worker.prepare({
        ...request,
        update: Y.encodeStateAsUpdate(doc, vector),
      })
    ).rejects.toThrow("重建稳定记录");
    const accepted = await worker.prepare(request);
    expect(accepted.projection.title).toBe("甲");
  } finally {
    doc.destroy();
    await worker.dispose();
  }
});

it("追加子元素时刷新父级几何，拒绝同批重建旧记录，原增量可重试", async () => {
  const worker = new WhiteboardAppendWorker(fixture.workerPath);
  const request = input();
  const doc = new Y.Doc({ gc: false });
  const model = new WhiteboardModel(doc);
  try {
    Y.applyUpdate(doc, request.state);
    const shape = await prepareWhiteboardContract("example", {
      type: "shape",
      dataVersion: 1,
      structure: { container: "free", canBeContained: true },
    });
    const geometry = { x: 1, y: 2, width: 10, height: 8, rotation: 0 };
    const root = {
      type: "create" as const,
      id: "root",
      contractId: shape.id,
      parent: { kind: "page" as const, id: "page" },
      geometry,
      data: {},
    };
    model.submit([root], null, [shape]);
    let state = Y.encodeStateAsUpdate(doc);
    for (const id of ["first", "second", "third"]) {
      const vector = Y.encodeStateVector(doc);
      model.submit(
        [
          { type: "set_node", id: "root", patch: { geometry: { ...geometry, width: id.length } } },
          { ...root, id, parent: { kind: "element", id: "root" }, data: { points: [id] } },
        ],
        null
      );
      const update = Y.encodeStateAsUpdate(doc, vector);
      const validatedHash = createHash("sha256").update(state).digest("hex");
      if (id === "second") {
        const conflict = new Y.Doc({ gc: false });
        try {
          Y.applyUpdate(conflict, Y.encodeStateAsUpdate(doc));
          const old = conflict.getMap<Y.Map<unknown>>("whiteboard:elements").get("root");
          if (!old) throw new Error("父级缺失");
          old.set("style", new Y.Map());
          await expect(
            worker.prepare({
              ...request,
              state,
              validatedHash,
              update: Y.encodeStateAsUpdate(conflict, vector),
            })
          ).rejects.toThrow("重建稳定记录");
        } finally {
          conflict.destroy();
        }
      }
      const { projection } = await worker.prepare({ ...request, state, validatedHash, update });
      expect(projection.state).toEqual(Y.encodeStateAsUpdate(doc));
      expect(JSON.parse(new TextDecoder().decode(projection.snapshot))).toEqual(model.read());
      expect(JSON.parse(new TextDecoder().decode(projection.pages[0].data)).children[0].width).toBe(
        id.length
      );
      state = projection.state;
    }
  } finally {
    doc.destroy();
    await worker.dispose();
  }
});

it("正文连续追加和未落盘候选回退后，检查点、恢复快照及页面正文始终一致", async () => {
  const worker = new WhiteboardAppendWorker(fixture.workerPath);
  const request = input();
  const doc = new Y.Doc({ gc: false });
  const model = new WhiteboardModel(doc);
  try {
    Y.applyUpdate(doc, request.state);
    const contract = await prepareWhiteboardContract("host.whiteboard", {
      type: "richtext",
      dataVersion: 1,
      structure: { text: "richtext" },
    });
    const paragraph = await prepareContentContract("tau.paragraph", {
      type: "paragraph",
      dataVersion: 1,
      kind: "block",
    });
    const vector = Y.encodeStateVector(doc);
    model.submit(
      [
        {
          type: "create",
          id: "text",
          parent: { kind: "page", id: "page" },
          contractId: contract.id,
          geometry: { x: 0, y: 0, width: 120, height: 32, rotation: 0 },
          data: {},
          body: [{ type: "paragraph", tauContract: paragraph.id, children: [{ text: "甲" }] }],
        },
      ],
      null,
      [contract, paragraph]
    );
    const accepted = await worker.prepare({
      ...request,
      update: Y.encodeStateAsUpdate(doc, vector),
    });
    const append = async (state: Uint8Array, text: string) => {
      const local = new WhiteboardModel(new Y.Doc({ gc: false }));
      try {
        Y.applyUpdate(local.doc, state);
        const before = Y.encodeStateVector(local.doc);
        const tree = local.richText("text");
        const pid = tree.read()[0].collabId;
        if (typeof pid !== "string") throw new Error("缺少段落身份");
        tree.insertText(pid, tree.content(pid).length, text, null);
        const { projection } = await worker.prepare({
          ...request,
          state,
          validatedHash: createHash("sha256").update(state).digest("hex"),
          update: Y.encodeStateAsUpdate(local.doc, before),
        });
        const expected = local.read();
        expect(JSON.parse(new TextDecoder().decode(projection.snapshot))).toEqual(expected);
        expect(
          JSON.parse(new TextDecoder().decode(projection.pages[0].data)).children[0].body
        ).toEqual(expected.pages[0].children[0].body);
        expect(projection.state).toEqual(Y.encodeStateAsUpdate(local.doc));
        return projection.state;
      } finally {
        local.doc.destroy();
      }
    };
    const confirmed = await append(accepted.projection.state, "乙");
    await append(confirmed, "未落盘");
    const retry = await append(confirmed, "丙");
    let state = await append(retry, "丁");
    Y.applyUpdate(doc, state);
    const tree = model.richText("text");
    const pid = tree.read()[0].collabId;
    if (typeof pid !== "string") throw new Error("缺少段落身份");
    // 同一作者连续输入会合并尾项，随后在中间输入会切分已编码的旧项。
    for (const [position, text] of [
      [4, "戊己庚"],
      [7, "辛"],
      [5, "壬"],
      [1, "癸"],
    ] as const) {
      const before = Y.encodeStateVector(doc);
      tree.insertText(pid, position, text, null);
      const { projection } = await worker.prepare({
        ...request,
        state,
        validatedHash: createHash("sha256").update(state).digest("hex"),
        update: Y.encodeStateAsUpdate(doc, before),
      });
      expect(projection.state).toEqual(Y.encodeStateAsUpdate(doc));
      expect(JSON.parse(new TextDecoder().decode(projection.snapshot))).toEqual(model.read());
      state = projection.state;
    }
    // 上屏替换和移动可以合进同一批。检查点和页面必须同时反映删除、插字及新位置。
    const previous = Y.encodeStateVector(doc);
    tree.deleteText(pid, 1, 2, null);
    tree.insertText(pid, 1, "替换", null);
    model.submit(
      [
        {
          type: "set_node",
          id: "text",
          patch: { geometry: { x: 71, y: 8, width: 120, height: 32, rotation: 0 } },
        },
      ],
      null
    );
    const { projection } = await worker.prepare({
      ...request,
      state,
      validatedHash: createHash("sha256").update(state).digest("hex"),
      update: Y.encodeStateAsUpdate(doc, previous),
    });
    expect(projection.state).toEqual(Y.encodeStateAsUpdate(doc));
    expect(JSON.parse(new TextDecoder().decode(projection.snapshot))).toEqual(model.read());
    expect(JSON.parse(new TextDecoder().decode(projection.pages[0].data)).children[0].body).toEqual(
      tree.read()
    );
    state = projection.state;
    const before = Y.encodeStateVector(doc);
    tree.insertText(pid, 0, "失败候选", null);
    const page = model.pages.get("page");
    if (!page) throw new Error("缺少原页面");
    page.set("title", new Y.Text("页面"));
    await expect(
      worker.prepare({
        ...request,
        state,
        validatedHash: createHash("sha256").update(state).digest("hex"),
        update: Y.encodeStateAsUpdate(doc, before),
      })
    ).rejects.toThrow("重建稳定记录");
    await append(state, "恢复");
  } finally {
    doc.destroy();
    await worker.dispose();
  }
});

it("多段粘贴拒绝重建段落身份，跨正文批次保留另一根的删除和原格式", async () => {
  const worker = new WhiteboardAppendWorker(fixture.workerPath);
  const request = input();
  const doc = new Y.Doc({ gc: false });
  const model = new WhiteboardModel(doc);
  try {
    Y.applyUpdate(doc, request.state);
    const rich = await prepareWhiteboardContract("host.whiteboard", {
      type: "richtext",
      dataVersion: 1,
      structure: { text: "richtext" },
    });
    const paragraph = await prepareContentContract("tau.paragraph", {
      type: "paragraph",
      dataVersion: 1,
      kind: "block",
    });
    const block = (text: string) => ({
      type: "paragraph",
      tauContract: paragraph.id,
      children: [{ text, bold: true }],
    });
    model.submit(
      ["left", "right"].map(id => ({
        type: "create" as const,
        id,
        contractId: rich.id,
        parent: { kind: "page" as const, id: "page" },
        geometry: { x: 0, y: 0, width: 120, height: 32, rotation: 0 },
        data: {},
        body: [block("原文")],
      })),
      null,
      [rich, paragraph]
    );
    let state = Y.encodeStateAsUpdate(doc);
    const send = (update: Uint8Array) =>
      worker.prepare({
        ...request,
        state,
        validatedHash: createHash("sha256").update(state).digest("hex"),
        update,
      });
    const left = model.richText("left"),
      right = model.richText("right");
    const invalid = new Y.Doc({ gc: false });
    try {
      Y.applyUpdate(invalid, state);
      const other = new WhiteboardModel(invalid).richText("left");
      const prior = Y.encodeStateVector(invalid);
      other.insertNode(block("坏批次"), null, 1, null);
      other.record(String(other.read()[0].collabId)).set("content", new Y.XmlText());
      await expect(send(Y.encodeStateAsUpdate(invalid, prior))).rejects.toThrow();
    } finally {
      invalid.destroy();
    }
    for (const text of ["甲", "乙"]) {
      const before = Y.encodeStateVector(doc);
      left.insertNode(block(text), null, left.read().length, null);
      if (text === "乙") right.deleteText(String(right.read()[0].collabId), 0, 1, null);
      const { projection } = await send(Y.encodeStateAsUpdate(doc, before));
      expect(projection.state).toEqual(Y.encodeStateAsUpdate(doc));
      expect(JSON.parse(new TextDecoder().decode(projection.snapshot))).toEqual(model.read());
      state = projection.state;
    }
    expect(right.read()[0].children).toMatchObject([{ text: "文", bold: true }]);
  } finally {
    doc.destroy();
    await worker.dispose();
  }
});

import * as Y from "yjs";
import { afterEach, expect, it } from "vitest";
import {
  createWhiteboardBaseline,
  exportWhiteboardTransfer,
  whiteboardPublicationScope,
  WhiteboardModel,
} from "@tau/collaboration";
import {
  fixture,
  documents,
  create,
  pageParent,
  elementParent,
  model,
} from "@tau/collaboration/src/whiteboard-test-utils";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import {
  reconcileWhiteboardProjection,
  mergeWhiteboardProjection,
} from "../reconcileWhiteboardProjection";

afterEach(() => documents.splice(0).forEach(doc => doc.destroy()));

it("共享选页调整组合、正文和顺序，结束时保留未选页和原稿同时写入的不同字段", async () => {
  const { board, page, secondPage, shape, container, rich } = await fixture();
  const paragraph = await prepareContentContract("host.paragraph", {
    type: "paragraph",
    dataVersion: 1,
    kind: "block",
  });
  await board.installContracts({ [paragraph.id]: paragraph.contract });
  const group = create(board, container, pageParent(page));
  const moved = create(board, shape, pageParent(page), null, "手写");
  const erased = create(board, shape, pageParent(page));
  const privateId = create(board, shape, pageParent(secondPage), null, "未公开");
  const text = create(board, rich, pageParent(page), null, [
    {
      type: "paragraph",
      tauContract: paragraph.id,
      collabId: "paragraph-id",
      children: [{ text: "正文" }],
    },
  ]);
  const sequence = {
    id: "demo",
    name: "演示",
    createTime: 1,
    updateTime: 1,
    frames: [
      { id: "private", elements: [privateId] },
      { id: "mixed", elements: [privateId, moved] },
    ],
  };
  board.submit([{ type: "set_presentation", before: [], after: [sequence] }], null);
  const base = Y.encodeStateAsUpdate(board.doc);
  const shared = await createWhiteboardBaseline(
    whiteboardPublicationScope(board, "personal", [page]),
    { documentId: "shared", baselineId: "initial", epoch: 0 }
  );
  documents.push(shared);
  const room = new WhiteboardModel(shared);
  expect(room.elements.has(privateId)).toBe(false);
  expect(room.read().presentations?.[0].frames).toEqual([{ id: "mixed", elements: [moved] }]);
  const id = room.richText(text).snapshot()[0].collabId as string;
  room.richText(text).insertText(id, 2, "更新", null);
  room.submit(
    [
      { type: "move_node", id: moved, parent: elementParent(group) },
      { type: "set_data", id: moved, patch: { color: "blue" } },
      { type: "remove_nodes", ids: [erased] },
      { type: "create_page", title: "新增" },
    ],
    null
  );
  const inserted = create(room, shape, pageParent(page), null, "新增文字");
  room.submit(
    [{ type: "move_node", id: inserted, parent: pageParent(page), beforeId: group }],
    null
  );
  board.submit(
    [
      { type: "edit_text", field: null, id: moved, edit: { offset: 2, remove: 0, text: "离线" } },
      { type: "set_data", id: moved, patch: { size: 2 } },
    ],
    null
  );
  const returned = await reconcileWhiteboardProjection(
    base,
    exportWhiteboardTransfer(room, "shared"),
    [page]
  );
  const saved = await mergeWhiteboardProjection(base, Y.encodeStateAsUpdate(board.doc), returned);
  const restored = model(await mergeWhiteboardProjection(base, saved, returned));
  expect(restored.read().pages.map(p => p.title)).toEqual(["一", "二", "新增"]);
  expect(restored.read().pages[0].children.map(n => n.id)).toEqual([inserted, group, text]);
  expect(restored.read().pages[0].children[1].children[0]).toMatchObject({
    id: moved,
    data: { color: "blue", size: 2 },
    body: "手写离线",
  });
  expect(restored.text(privateId).toString()).toBe("未公开");
  expect(restored.read().presentations).toEqual([sequence]);
  expect(restored.richText(text).snapshot()).toEqual(room.richText(text).snapshot());
  expect(restored.doc.share.has("meta")).toBe(false);
  room.dispose();
});

it("同名页重新建根后拒绝回写，不把不同代次强行混合", async () => {
  const { board, page, secondPage } = await fixture();
  const base = Y.encodeStateAsUpdate(board.doc);
  const replacement = await createWhiteboardBaseline(
    whiteboardPublicationScope(board, "same", [page, secondPage])
  );
  documents.push(replacement);
  await expect(
    mergeWhiteboardProjection(base, Y.encodeStateAsUpdate(replacement), base)
  ).rejects.toThrow("基线");
  expect(board.read().pages.map(p => p.id)).toEqual([page, secondPage]);
});

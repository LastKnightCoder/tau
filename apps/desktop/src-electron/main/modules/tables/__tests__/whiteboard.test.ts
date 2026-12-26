import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import schema from "@tau/db-schema/schema/main.sql?raw";
import type { WhiteboardSnapshot } from "@tau/whiteboard";

vi.mock("../../database", () => ({ default: {} }));
vi.mock("electron");
vi.mock("../../video-note-index-queue");

import * as Y from "yjs";
import { WhiteboardModel } from "@tau/collaboration";
import { WhiteboardJournal } from "../../whiteboard-documents/journal";
import { WhiteboardDocumentSessions } from "../../whiteboard-documents/sessions";
import WhiteboardTable from "../whiteboard";
import WhiteboardContentTable from "../white-board-content";
import { must } from "../../../test-support";

const pageData = (children: WhiteboardSnapshot["children"]): WhiteboardSnapshot => ({
  children,
  viewPort: { zoom: 1, minX: 0, minY: 0, width: 0, height: 0 },
  selection: {
    selectArea: null,
    selectedElements: [{ id: "el-1", type: "geometry", x: 0, y: 0, width: 10, height: 10 }],
  },
  presentationSequences: [{ id: "seq-1", name: "序列", frames: [], createTime: 0, updateTime: 0 }],
  version: 2,
});

describe("白板列表数据投影", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(schema);
  });
  afterEach(() => db.close());

  it("旧版白板保存的 JSON null 不影响侧栏读取目录和其他白板的标签", () => {
    const insert = db.prepare(
      "INSERT INTO white_boards(create_time,update_time,tags) VALUES(1,1,?)"
    );
    const legacy = Number(insert.run("null").lastInsertRowid);
    const tagged = Number(insert.run('["阅读","学习"]').lastInsertRowid);

    const directory = WhiteboardTable.getDirectory(db);
    expect(directory.find(board => board.id === legacy)?.tags).toEqual([]);
    expect(directory.find(board => board.id === tagged)?.tags).toEqual(["阅读", "学习"]);
    expect(WhiteboardTable.getWhiteboard(db, legacy).tags).toEqual([]);
  });

  it("全新资料库的首块白板可编辑，删除首页后重开仍能读到新增页", async () => {
    const board = WhiteboardTable.createWhiteboard(db, {
      title: "测试",
      description: "",
      whiteboardContentList: [
        { name: "测试", data: { ...pageData([]), presentationSequences: [] } },
      ],
    });
    const journal = new WhiteboardJournal(":memory:");
    const sessions = new WhiteboardDocumentSessions(journal, () => db);
    const doc = new Y.Doc();
    try {
      const first = await sessions.open("A", board.whiteboardContentIds[0], 1, "first");
      expect(board.documentId).toBe(first.identity.documentId);
      Y.applyUpdate(doc, first.state);
      const model = new WhiteboardModel(doc);
      try {
        expect(model.read().pages.map(page => page.title)).toEqual(["测试"]);
        const vector = Y.encodeStateVector(doc);
        model.submit(
          [
            { type: "create_page", title: "第二页" },
            { type: "remove_page", id: first.pageId, observedElementIds: [] },
          ],
          null
        );
        await sessions.append(first.leaseId, 1, "edit", Y.encodeStateAsUpdate(doc, vector));
      } finally {
        model.dispose();
      }
      await sessions.release(first.leaseId, 1);
      const saved = WhiteboardTable.getWhiteboard(db, board.id);
      expect(saved.whiteboardContentList.map(page => page.name)).toEqual(["第二页"]);
      const reopened = await sessions.open("A", saved.whiteboardContentIds[0], 1, "second");
      expect(reopened.identity.documentId).toBe(first.identity.documentId);
      expect(reopened.pageId).not.toBe(first.pageId);
      // 旧页签的迟到写入不能把已删除页重新记为当前页。
      expect(() =>
        WhiteboardTable.rememberPage(db, board.id, board.whiteboardContentIds[0])
      ).toThrow();
      const [entry] = WhiteboardTable.getDirectory(db, board.id);
      expect(entry.activeWhiteboardContentId).toBe(saved.whiteboardContentIds[0]);
      expect(entry.whiteboardContentList).toEqual([
        {
          id: saved.whiteboardContentIds[0],
          name: "第二页",
          data: {
            documentKind: "whiteboard",
            documentId: first.identity.documentId,
            pageId: reopened.pageId,
          },
        },
      ]);
    } finally {
      doc.destroy();
      sessions.dispose();
      journal.close();
    }
  });

  it("旧白板中新增的可编辑页不接管整块白板，删除旧页后保留新页", () => {
    const legacy = WhiteboardTable.createWhiteboard(db, {
      title: "测试",
      description: "",
      whiteboardContentList: [{ name: "旧页", data: pageData([]) }],
    });
    const added = WhiteboardTable.addSubWhiteboard(db, legacy.id, "新页", {
      ...pageData([]),
      presentationSequences: [],
    });
    expect(added.data).toMatchObject({ documentKind: "whiteboard" });
    expect(WhiteboardTable.getWhiteboard(db, legacy.id).documentId).toBeUndefined();
    WhiteboardTable.deleteSubWhiteboard(db, legacy.id, legacy.whiteboardContentIds[0]);
    expect(WhiteboardTable.getWhiteboard(db, legacy.id).whiteboardContentIds).toEqual([added.id]);
  });

  it("旧窗口重发删页前的整板快照时，保留页不会被覆盖或增加副本", () => {
    const before = WhiteboardTable.createWhiteboard(db, {
      title: "测试",
      description: "",
      whiteboardContentList: ["测试", "11"].map(name => ({ name, data: pageData([]) })),
    });
    const [deleted, kept] = before.whiteboardContentIds;
    WhiteboardTable.deleteSubWhiteboard(db, before.id, deleted);
    expect(() =>
      WhiteboardContentTable.updateWhiteboard(db, {
        ...before.whiteboardContentList[0],
        name: "迟到",
      })
    ).toThrow("没有有效引用");
    expect(WhiteboardContentTable.getWhiteboardContent(db, deleted).name).toBe("测试");
    expect(() => WhiteboardTable.updateWhiteboard(db, before)).toThrow("页列表已变化");
    const after = WhiteboardTable.getWhiteboard(db, before.id);
    expect(after.whiteboardContentList.map(page => [page.id, page.name])).toEqual([[kept, "11"]]);
  });

  it("手写块的两次并发删除只扣掉一笔，预览不带原笔或切口，完整读取仍保留历史", () => {
    const data = {
      "s/a": JSON.stringify([0, -8000, 0, 90, 3, 1, {}, null, "removed"]),
      "s/b": JSON.stringify([1, 0, 0, 20, 10, 1, {}, null, "original"]),
      "s/c": "c",
      "e/b/geometry": JSON.stringify({ x: 90, y: 40, width: 20, height: 10, rotation: 90 }),
      "e/a/remove-one": "1",
      "e/a/remove-two": "1",
      "e/b/cut-mask": "cut",
    };
    const board = WhiteboardTable.createWhiteboard(db, {
      title: "手写",
      description: "",
      whiteboardContentList: [
        {
          name: "笔记",
          data: pageData([{ type: "host.whiteboard.ink-block", id: "block", data }]),
        },
      ],
    });
    const [listing] = WhiteboardTable.getAllWhiteboards(db);
    for (const preview of [listing, WhiteboardTable.getWhiteboard(db, board.id, "preview")]) {
      expect(preview.whiteboardContentList[0].data.children[0].data).toEqual({
        strokeCount: 2,
        inkBounds: [95, 35, 105, 55],
      });
    }
    expect(
      WhiteboardTable.getWhiteboard(db, board.id).whiteboardContentList[0].data.children[0].data
    ).toEqual(data);
  });

  it("列表剔除媒体地址与选区，保留示意图所需结构；单块查询保持全量", () => {
    const board = WhiteboardTable.createWhiteboard(db, {
      title: "投影",
      description: "",
      whiteboardContentList: [
        {
          name: "页一",
          data: pageData([
            {
              id: "img-1",
              type: "image",
              x: 10,
              y: 20,
              width: 100,
              height: 80,
              src: "data:image/png;base64,AAAA",
            },
            {
              id: "frame-1",
              type: "frame",
              x: 0,
              y: 0,
              width: 300,
              height: 200,
              children: [
                {
                  id: "web-1",
                  type: "webview",
                  x: 5,
                  y: 5,
                  width: 50,
                  height: 40,
                  url: "https://a",
                },
              ],
            },
          ]),
        },
      ],
    });

    const [listed] = WhiteboardTable.getAllWhiteboards(db);
    const listedChildren = must(
      must(listed.whiteboardContentList[0], "listed.whiteboardContentList[0]").data.children,
      "listed.whiteboardContentList[0]!.data.children"
    );
    const listedFrame = must(listedChildren[1], "listedChildren[1]");
    expect(listedChildren[0]).not.toHaveProperty("src");
    // 嵌套容器内的媒体地址同样剔除，几何与结构保留
    expect(must(listedFrame.children, "listedFrame.children")[0]).not.toHaveProperty("url");
    expect(must(listedFrame.children, "listedFrame.children")[0]).toMatchObject({
      x: 5,
      width: 50,
      type: "webview",
    });
    // 选区置空；演示序列计数保留
    expect(
      must(listed.whiteboardContentList[0], "listed.whiteboardContentList[0]").data.selection
    ).toEqual({
      selectArea: null,
      selectedElements: [],
    });
    expect(
      must(listed.whiteboardContentList[0], "listed.whiteboardContentList[0]").data
        .presentationSequences
    ).toHaveLength(1);

    // 打开画布的单块/单页通道不走投影，数据原样
    const full = WhiteboardTable.getWhiteboard(db, board.id);
    expect(full.whiteboardContentList[0].data.children[0]).toHaveProperty("src");
    expect(full.whiteboardContentList[0].data.selection.selectedElements).toHaveLength(1);
  });
});

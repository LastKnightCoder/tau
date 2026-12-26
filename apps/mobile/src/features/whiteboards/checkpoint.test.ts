// @vitest-environment node
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import * as Y from "yjs";
import {
  base64ToBytes,
  bytesToBase64,
  createWhiteboardDocument,
  readDocumentIdentity,
  WhiteboardModel,
} from "@tau/collaboration";
import { candidate } from "./checkpoint";

function checkpoint(doc: Y.Doc) {
  const bytes = Y.encodeStateAsUpdate(doc);
  return {
    state: bytesToBase64(bytes),
    standalone: false,
    version: {
      sourceId: "library",
      documentId: "personal",
      baselineId: "library-baseline",
      epoch: 2,
      revision: 1,
      hash: createHash("sha256").update(bytes).digest("hex"),
    },
  };
}

const room = { documentId: "room", baselineId: "room-baseline", epoch: 0 };

async function fixture() {
  const source = new WhiteboardModel(new Y.Doc({ gc: false }));
  try {
    source.submit([{ type: "create_page", title: "笔记" }], null);
    const personal = checkpoint(source.doc);
    const doc = await createWhiteboardDocument(room, base64ToBytes(personal.state));
    return { personal, doc };
  } finally {
    source.dispose();
    source.doc.destroy();
  }
}

// 历史个人库里仍有带协作身份的稿件，原来能在桌面修改，移动端却连保存都拒绝。
it("个人白板编辑后按个人库版本保存，重开仍保留原协作身份和页面", async () => {
  const { doc } = await fixture();
  const initial = checkpoint(doc);
  const model = new WhiteboardModel(doc);
  try {
    const before = model.read();
    const vector = Y.encodeStateVector(doc);
    model.submit([{ type: "edit_title", edit: { offset: 0, remove: 0, text: "改名" } }], null);
    const update = Y.encodeStateAsUpdate(doc, vector);
    const saved = await candidate(initial, update);
    expect(saved.previous).toEqual(initial.version);
    const restored = await WhiteboardModel.openCheckpoint(base64ToBytes(saved.state));
    try {
      expect(restored.read()).toEqual({ ...before, title: "改名" });
      expect(readDocumentIdentity(restored.doc)).toMatchObject(room);
    } finally {
      restored.dispose();
      restored.doc.destroy();
    }
    await expect(candidate({ ...initial, standalone: true }, update)).rejects.toThrow(/独立白板/);
  } finally {
    model.dispose();
    doc.destroy();
  }
});

it("普通增量不能把个人稿变成房间或借同值重写已有协作身份", async () => {
  const { doc, personal } = await fixture();
  try {
    await expect(candidate(personal, Y.encodeStateAsUpdate(doc))).rejects.toThrow(/共享基线/);
    const initial = checkpoint(doc);
    const vector = Y.encodeStateVector(doc);
    doc.getMap("meta").set("epoch", room.epoch);
    await expect(candidate(initial, Y.encodeStateAsUpdate(doc, vector))).rejects.toThrow(/身份/);
    doc.getMap("meta").set("epoch", room.epoch + 1);
    await expect(candidate(initial, Y.encodeStateAsUpdate(doc, vector))).rejects.toThrow(
      /共享基线/
    );
    doc.getMap("meta").delete("baselineId");
    await expect(candidate(initial, Y.encodeStateAsUpdate(doc, vector))).rejects.toThrow(/身份/);
  } finally {
    doc.destroy();
  }
});

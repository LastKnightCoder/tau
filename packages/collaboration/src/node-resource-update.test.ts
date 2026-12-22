import * as Y from "yjs";
import { expect, it } from "vitest";
import { createNodeDocument, readNodeDocument, validateNodeDocument } from "./node-document";
import { readDocumentIdentity } from "./document-version";
import { NodeTree } from "./node-tree";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { prepareNodeResourceUpdate, prepareNodeMetadataUpdate } from "./node-resource-update";
import {
  nodeDocumentResourceReplicaCodec,
  verifyUnreferencedDocumentState,
} from "./replica-codecs";
import { sqlValue } from "@tau/db-schema/replication";

it("资源改写保留原节点和基线、普通属性及删除节点，失败不会改变输入文档", async () => {
  const image = await prepareContentContract("test.image", {
    type: "image",
    dataVersion: 1,
    kind: "block",
    isVoid: true,
    resources: [{ path: "url", kind: "image", preview: "previewUrl" }],
  });
  const doc = await createNodeDocument(
    { documentId: "document", baselineId: "baseline", epoch: 0 },
    {
      title: "原题",
      bannerBg: "",
      bannerPosition: "center",
      content: [
        {
          type: "image",
          collabId: "first",
          tauContract: image.id,
          url: "~/.editor/resources/a.png",
          previewUrl: "~/.editor/resources/b.png",
          untyped: "~/.editor/resources/a.png",
          children: [{ text: "" }],
        },
        {
          type: "image",
          collabId: "deleted",
          tauContract: image.id,
          url: "~/.editor/resources/deleted.png",
          children: [{ text: "" }],
        },
      ],
    },
    { [image.id]: image.contract },
    { allowLocalResources: true }
  );
  const tree = new NodeTree(doc);
  try {
    tree.removeNode("deleted", "user");
    const before = Y.encodeStateAsUpdate(doc),
      identity = readDocumentIdentity(doc);
    const values = new Map([
      ["~/.editor/resources/a.png", `tau-resource:${"a".repeat(64)}`],
      ["~/.editor/resources/b.png", `tau-resource:${"b".repeat(64)}`],
      ["~/.editor/resources/deleted.png", `tau-resource:${"c".repeat(64)}`],
    ]);
    await expect(
      prepareNodeResourceUpdate(
        before,
        async () => {
          throw new Error("missing resource");
        },
        () => undefined
      )
    ).rejects.toThrow("missing resource");
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
    const update = await prepareNodeResourceUpdate(
      before,
      async reference => values.get(reference) ?? reference,
      () => undefined
    );
    if (!update) throw new Error("missing resource delta");
    Y.applyUpdate(doc, update);
    expect(readDocumentIdentity(doc)).toEqual(identity);
    expect(readNodeDocument(doc).content[0]).toMatchObject({
      collabId: "first",
      url: values.get("~/.editor/resources/a.png"),
      previewUrl: values.get("~/.editor/resources/b.png"),
      untyped: "~/.editor/resources/a.png",
    });
    expect(tree.isDeleted("deleted")).toBe(true);
    expect(tree.properties("deleted").get("url")).toBe(
      values.get("~/.editor/resources/deleted.png")
    );
    const encoded = Y.encodeStateAsUpdate(doc);
    // 回放不能把可恢复节点中的资源误判成无引用正文。
    expect(verifyUnreferencedDocumentState(encoded)).toBe(false);
    const state = { kind: "values" as const, values: [sqlValue(encoded)] };
    const refs = nodeDocumentResourceReplicaCodec.references?.(state);
    expect(refs?.filter(ref => ref.target.table === "resource_blobs")).toHaveLength(3);
    // 安装与单独提取必须保留相同的删除节点资源，供后续撤销与回收核验。
    expect(nodeDocumentResourceReplicaCodec.toSqlWithReferences?.(state)).toEqual({
      values: nodeDocumentResourceReplicaCodec.toSql(state),
      references: refs,
    });
    await expect(validateNodeDocument(doc)).rejects.toThrow("共享资源");
    await validateNodeDocument(doc, undefined, undefined, { allowLocalResources: true });
    expect(
      await prepareNodeResourceUpdate(
        Y.encodeStateAsUpdate(doc),
        async reference => reference,
        () => undefined
      )
    ).toBeNull();
  } finally {
    tree.dispose();
    doc.destroy();
  }
});

it("元数据候选作为增量合并，准备期间的本机输入和原文档身份仍保留", async () => {
  const contract = await prepareContentContract("test.paragraph", {
    type: "paragraph",
    dataVersion: 1,
    kind: "block",
  });
  const doc = await createNodeDocument(
    { documentId: "body", baselineId: "base", epoch: 0 },
    {
      title: "原题",
      bannerBg: "",
      bannerPosition: "center",
      content: [
        {
          type: "paragraph",
          collabId: "node",
          tauContract: contract.id,
          children: [{ type: "formatted", text: "原正文" }],
        },
      ],
    },
    { [contract.id]: contract.contract }
  );
  let finish: (value: Record<string, unknown>) => void = () => {
    throw new Error("准备尚未开始");
  };
  let started: () => void = () => {};
  const ready = new Promise<void>(resolve => {
    started = resolve;
  });
  const candidate = prepareNodeMetadataUpdate(
    Y.encodeStateAsUpdate(doc),
    async () => {
      started();
      return new Promise<Record<string, unknown>>(resolve => {
        finish = resolve;
      });
    },
    () => {}
  );
  try {
    await ready;
    doc.getText("title").insert(2, "本机输入");
    finish({
      taskGroup: { reference: { sourceId: "library", kind: "todo-group", entityId: "group" } },
    });
    const update = await candidate;
    expect(update).not.toBeNull();
    Y.applyUpdate(doc, update!);
    expect(readNodeDocument(doc).title).toBe("原题本机输入");
    expect(readNodeDocument(doc).content[0].children).toEqual([
      { type: "formatted", text: "原正文" },
    ]);
    expect(readDocumentIdentity(doc).documentId).toBe("body");
    expect(readNodeDocument(doc).content[0].taskGroup).toEqual({
      reference: { sourceId: "library", kind: "todo-group", entityId: "group" },
    });
  } finally {
    doc.destroy();
  }
});

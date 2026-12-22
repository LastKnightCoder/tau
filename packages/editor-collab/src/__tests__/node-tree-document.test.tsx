import { act } from "react";
import { webcrypto } from "node:crypto";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { DndProvider } from "react-dnd";
import { HTML5Backend } from "react-dnd-html5-backend";
import { Editor as SlateEditor, Node, Transforms, createEditor } from "slate";
import { Editor, createEditorKit } from "@tau/editor";
import { video, openLocalMediaPicker } from "@tau/editor/extensions/media";
import { IResourceService } from "../../../shared/host-services";
import { defineElement, defineExtension } from "@tau/editor/api";
import underline, { unwrapUnderline, wrapUnderline } from "@tau/editor/extensions/underline";
import styledText, { unwrapStyledText, wrapStyledText } from "@tau/editor/extensions/styled-text";
import { textFormattingExtension } from "@tau/editor/extensions/text-formatting";
import divideLine from "@tau/editor/extensions/divide-line";
import {
  NodeTree,
  validateNodeTree,
  type ContentNode,
  applyRemoteDocumentUpdate,
  holdRemoteDocumentUpdates,
  waitForDocumentInput,
} from "@tau/collaboration";
import { ElementContractCatalog } from "../../../plugins/src/editor-contracts";
import { applyNodeTreeContent, createNodeTreeDocument } from "../nodeTreeDocument";
import type { NodeTreeEditor } from "../withNodeTree";

describe("稳定节点文档与真实编辑器", () => {
  it("本地视频无需附加元数据即可上传并在稳定正文中回放", async () => {
    // 真机文件选择后的空 metaInfo 曾阻断稳定正文插入，视频没有进入上传与捕获。
    const tree = new NodeTree(new Y.Doc({ gc: false }));
    const kit = createEditorKit({
      extensions: [
        {
          ...video,
          elements: video.elements?.map(element => ({ ...element, render: () => null })),
        },
      ],
      services: [
        register =>
          register(IResourceService, { upload: async () => "tau-resource:" + "a".repeat(64) }),
      ],
    });
    const catalog = await ElementContractCatalog.prepare([
      { owner: "host", elements: kit.extensions.flatMap(extension => extension.elements ?? []) },
    ]);
    await tree.installContracts(catalog.dictionary, null);
    tree.insertNode(
      {
        type: "paragraph",
        tauContract: catalog.current("paragraph")!.id,
        children: [{ type: "formatted", text: "保留正文" }],
      },
      null,
      0,
      null
    );
    const source = createNodeTreeDocument(tree, { versions: catalog });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const picker = vi
      .spyOn(HTMLInputElement.prototype, "click")
      .mockImplementation(() => undefined);
    let editor: NodeTreeEditor | undefined;
    try {
      await act(async () =>
        root.render(
          <Editor
            kit={kit}
            document={source}
            readonly={false}
            onInit={value => (editor = value as NodeTreeEditor)}
          />
        )
      );
      if (!editor) throw new Error("稳定正文未初始化");
      const current = editor;
      await act(async () => {
        Transforms.select(current, SlateEditor.end(current, []));
        openLocalMediaPicker(current, "video");
      });
      const input = document.querySelector<HTMLInputElement>(
        'input[type="file"][accept="video/*"]'
      );
      if (!input?.onchange) throw new Error("未建立视频文件选择回调");
      Object.defineProperty(input, "files", {
        configurable: true,
        value: [new File(["native-boundary"], "clip.mp4", { type: "video/mp4" })],
      });
      await act(async () => {
        await input.onchange!.call(input, new Event("change"));
      });
      expect(Node.string(current)).toBe("保留正文");
      const replay = new NodeTree(new Y.Doc({ gc: false }));
      try {
        Y.applyUpdate(replay.doc, Y.encodeStateAsUpdate(tree.doc));
        expect(replay.read().find(node => node.type === "video")?.src).toBe(
          "tau-resource:" + "a".repeat(64)
        );
      } finally {
        replay.dispose();
        replay.doc.destroy();
      }
    } finally {
      picker.mockRestore();
      await act(async () => root.unmount());
      container.remove();
      tree.dispose();
      tree.doc.destroy();
    }
  });

  it("宿主冲刷覆盖同文档全部字段视图，释放后的旧视图不能再交付输入", async () => {
    const tree = new NodeTree(new Y.Doc({ gc: false }));
    const catalog = await ElementContractCatalog.prepare([
      {
        owner: "example",
        elements: [
          defineElement({
            type: "example.code",
            dataVersion: 1,
            kind: "block",
            isVoid: true,
            collaboration: { textFields: ["code"] },
            render: () => null,
          }),
        ],
      },
    ]);
    await tree.installContracts(catalog.dictionary, null);
    tree.insertNode(
      {
        type: "example.code",
        code: "A",
        tauContract: catalog.current("example.code")!.id,
        children: [],
      },
      null,
      0,
      null
    );
    const source = createNodeTreeDocument(tree, { versions: catalog, normalizeOnConnect: false });
    const first = source.binding!.install(createEditor()) as NodeTreeEditor;
    const second = source.binding!.install(createEditor()) as NodeTreeEditor;
    source.binding!.connect(first);
    source.binding!.connect(second);
    let left = "甲",
      right = "乙";
    const attach = (editor: NodeTreeEditor, take: () => string) => {
      const field = editor.openNodeTextField(editor.children[0] as import("slate").Element, "code");
      field.registerInput!(() => {
        const value = take();
        if (!value) return;
        const head = field.getSnapshot();
        field.edit({ offset: head.value.length, remove: 0, text: value, revision: head.revision });
      });
    };
    attach(first, () => {
      const value = left;
      left = "";
      return value;
    });
    attach(second, () => {
      const value = right;
      right = "";
      return value;
    });
    try {
      source.flushInputs();
      expect(tree.read()[0].code).toBe("A甲乙");
      source.binding!.disconnect(first);
      left = "不能再交付";
      right = "丙";
      source.flushInputs();
      expect(tree.read()[0].code).toBe("A甲乙丙");
      const replay = new NodeTree(new Y.Doc({ gc: false }));
      try {
        Y.applyUpdate(replay.doc, Y.encodeStateAsUpdate(tree.doc));
        expect(replay.read()[0].code).toBe("A甲乙丙");
      } finally {
        replay.dispose();
        replay.doc.destroy();
      }
    } finally {
      source.binding!.disconnect(second);
      first.disposeNodeTree();
      second.disposeNodeTree();
      tree.dispose();
      tree.doc.destroy();
    }
  });

  it("多个视图组词期间先保留原输入结构，最后一个视图结束后合入远端且不重复应用", async () => {
    const local = new Y.Doc({ gc: false }),
      remote = new Y.Doc({ gc: false });
    local.getText("body").insert(0, "原文");
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(local));
    const first = holdRemoteDocumentUpdates(local),
      second = holdRemoteDocumentUpdates(local);
    const receipts: string[] = [];
    const received = waitForDocumentInput(local)?.then(() =>
      receipts.push(local.getText("body").toString())
    );
    const vector = Y.encodeStateVector(remote);
    remote.getText("body").insert(0, "远端-");
    const update = Y.encodeStateAsUpdate(remote, vector);
    applyRemoteDocumentUpdate(local, update, "ipc");
    applyRemoteDocumentUpdate(local, update, "ipc");
    expect(local.getText("body").toString()).toBe("原文");
    local.getText("body").insert(2, "中文");
    first();
    first();
    await Promise.resolve();
    expect(receipts).toEqual([]);
    expect(local.getText("body").toString()).toBe("原文中文");
    second();
    second();
    await received;
    expect(receipts).toEqual(["远端-原文中文"]);
    expect(local.getText("body").toString()).toBe("远端-原文中文");
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(local));
    expect(remote.getText("body").toString()).toBe("远端-原文中文");
    local.destroy();
    remote.destroy();
  });

  it("正文输入 --- 回车生成分割线，支持继续输入、撤销和同步", async () => {
    // 项目文档的段落与分割线共享结构不同，不能用原地修改 type 完成转换。
    const kit = createEditorKit({ extensions: [divideLine] });
    const tree = new NodeTree(new Y.Doc());
    const peer = new NodeTree(new Y.Doc());
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    let editor: NodeTreeEditor | undefined;
    vi.stubGlobal("crypto", webcrypto);
    try {
      const catalog = await ElementContractCatalog.prepare(
        kit.extensions.map(({ id, elements }) => ({ owner: id, elements: elements ?? [] }))
      );
      await tree.installContracts(catalog.dictionary, null);
      const initial = await catalog.createDocument([
        { type: "paragraph", children: [{ type: "formatted", text: "" }] },
        { type: "paragraph", children: [{ type: "formatted", text: "后文" }] },
      ]);
      initial.content.forEach((node, index) =>
        tree.insertNode(node as ContentNode, null, index, null, true)
      );
      const source = createNodeTreeDocument(tree, { versions: catalog });
      await act(async () =>
        root.render(
          <DndProvider backend={HTML5Backend}>
            <Editor
              kit={kit}
              document={source}
              readonly={false}
              onInit={value => (editor = value as NodeTreeEditor)}
            />
          </DndProvider>
        )
      );
      if (!editor) throw new Error("正文编辑器未初始化");
      const bound = editor;
      await act(async () => Transforms.select(bound, SlateEditor.end(bound, [0])));
      for (const char of "---") await act(async () => bound.insertText(char));
      const before = tree.read();
      await act(async () => bound.insertBreak());
      expect(tree.read().map(node => node.type)).toEqual(["divide-line", "paragraph", "paragraph"]);
      expect(tree.read().map(node => Node.string(node as Node))).toEqual(["", "", "后文"]);
      expect(bound.children).toEqual(tree.read());
      await act(async () => bound.undo());
      expect(tree.read()).toEqual(before);
      await act(async () => bound.redo());
      await act(async () => bound.insertText("继续写"));
      expect(tree.read().map(node => Node.string(node as Node))).toEqual(["", "继续写", "后文"]);
      Y.applyUpdate(peer.doc, Y.encodeStateAsUpdate(tree.doc));
      expect(peer.read()).toEqual(tree.read());
      await validateNodeTree(tree.doc, "content");
    } finally {
      await act(async () => root.unmount());
      editor?.disposeNodeTree();
      tree.dispose();
      peer.dispose();
      tree.doc.destroy();
      peer.doc.destroy();
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("检查点恢复复用已删除的父子节点，支持同步和撤销重做", () => {
    const tree = new NodeTree(new Y.Doc({ gc: false }));
    const peer = new NodeTree(new Y.Doc({ gc: false }));
    tree.insertNode(
      {
        type: "blockquote",
        collabId: "quote",
        children: [
          {
            type: "paragraph",
            collabId: "body",
            children: [{ type: "formatted", text: "原文", bold: true }],
          },
        ],
      },
      null,
      0,
      null,
      true
    );
    const checkpoint = tree.read();
    const sharedText = tree.content("body");
    const origin = {};
    const history = tree.createUndoManager({ trackedOrigins: new Set([origin]) });
    try {
      applyNodeTreeContent(
        tree,
        [{ type: "paragraph", children: [{ type: "formatted", text: "AI 改写" }] }],
        {}
      );
      const rewritten = tree.read();
      expect(tree.isDeleted("quote")).toBe(true);
      expect(tree.isDeleted("body")).toBe(true);
      Y.applyUpdate(peer.doc, Y.encodeStateAsUpdate(tree.doc));

      // 改写删除的节点仍留在历史中，恢复不能以相同身份重新插入。
      tree.doc.transact(() => applyNodeTreeContent(tree, checkpoint, origin), origin);
      expect(tree.read()).toEqual(checkpoint);
      expect(tree.content("body")).toBe(sharedText);
      history.undo();
      expect(tree.read()).toEqual(rewritten);
      history.redo();
      expect(tree.read()).toEqual(checkpoint);
      Y.applyUpdate(peer.doc, Y.encodeStateAsUpdate(tree.doc));
      expect(peer.read()).toEqual(checkpoint);
    } finally {
      history.destroy();
      tree.dispose();
      peer.dispose();
      tree.doc.destroy();
      peer.doc.destroy();
    }
  });

  it.each([
    { readonly: true, normalizeOnConnect: false },
    { readonly: true, normalizeOnConnect: true },
    { readonly: false, normalizeOnConnect: false },
  ])(
    "不可写时补齐行内落点，不写正文或撤销历史 (readonly=$readonly, normalizeOnConnect=$normalizeOnConnect)",
    async ({ readonly, normalizeOnConnect }) => {
      const tree = new NodeTree(new Y.Doc());
      const paragraphId = tree.insertNode(
        {
          type: "paragraph",
          children: [{ type: "example.link", children: [{ type: "formatted", text: "引用卡片" }] }],
        },
        null,
        0,
        null
      );
      const kit = createEditorKit({
        extensions: [
          defineExtension({
            id: "example.link",
            elements: [
              defineElement({
                type: "example.link",
                dataVersion: 1,
                kind: "inline",
                render: ({ attributes, children }) => <span {...attributes}>{children}</span>,
              }),
            ],
          }),
        ],
      });
      // 返回白板时，编辑器可能先于画布恢复写权限。
      let writable = false;
      const source = createNodeTreeDocument(tree, {
        readonly,
        normalizeOnConnect,
        canWrite: readonly ? undefined : () => writable,
      });
      const before = Y.encodeStateAsUpdate(tree.doc);
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      let editor: NodeTreeEditor | undefined;
      try {
        await act(async () =>
          root.render(
            <DndProvider backend={HTML5Backend}>
              <Editor
                kit={kit}
                document={source}
                readonly
                onInit={value => (editor = value as NodeTreeEditor)}
              />
            </DndProvider>
          )
        );
        if (!editor) throw new Error("只读编辑器未初始化");
        const preview = editor;
        expect(container.textContent).toContain("引用卡片");
        expect(preview.children[0]).toMatchObject({
          children: [{ text: "" }, { type: "example.link" }, { text: "" }],
        });
        expect(Y.encodeStateAsUpdate(tree.doc)).toEqual(before);
        await act(async () => tree.insertText(paragraphId, 1, "后续正文", "remote"));
        const updated = Y.encodeStateAsUpdate(tree.doc);
        await act(async () => SlateEditor.normalize(preview, { force: true }));
        expect(container.textContent).toContain("引用卡片后续正文");
        expect(() =>
          Transforms.insertText(preview, "不能写入", { at: { path: [0, 0], offset: 0 } })
        ).toThrow("只读");
        expect(preview.undoManager.undoStack).toHaveLength(0);
        expect(Y.encodeStateAsUpdate(tree.doc)).toEqual(updated);
        if (!readonly) {
          writable = true;
          await act(async () =>
            Transforms.insertText(preview, "前文", { at: { path: [0, 0], offset: 0 } })
          );
          expect(Node.string(tree.read()[0] as Node)).toBe("前文引用卡片后续正文");
        }
      } finally {
        await act(async () => root.unmount());
        editor?.disposeNodeTree();
        tree.doc.destroy();
        container.remove();
      }
    }
  );

  it.each([
    ["underline", wrapUnderline, unwrapUnderline],
    ["styled-text", wrapStyledText, unwrapStyledText],
  ] as const)("%s 包裹和取消选区格式时保留文字、标记和撤销历史", async (type, wrap, unwrap) => {
    const kit = createEditorKit({ extensions: [underline, styledText, textFormattingExtension] });
    const tree = new NodeTree(new Y.Doc());
    const remote = new NodeTree(new Y.Doc());
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    let editor: NodeTreeEditor;
    vi.stubGlobal("crypto", webcrypto);
    Object.defineProperties(Range.prototype, {
      getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
      getClientRects: { configurable: true, value: () => [] },
    });
    try {
      const catalog = await ElementContractCatalog.prepare(
        kit.extensions.map(extension => ({
          owner: extension.id,
          elements: extension.elements ?? [],
        }))
      );
      await tree.installContracts(catalog.dictionary, null);
      const paragraph = catalog.current("paragraph");
      if (!paragraph) throw new Error("缺少段落契约");
      tree.insertNode(
        {
          type: "paragraph",
          collabId: "paragraph",
          tauContract: paragraph.id,
          children: [{ type: "formatted", text: "甲乙丙丁", bold: true }],
        },
        null,
        0,
        null,
        true
      );
      Y.applyUpdate(remote.doc, Y.encodeStateAsUpdate(tree.doc));
      const source = createNodeTreeDocument(tree, { versions: catalog });
      await act(async () =>
        root.render(
          <DndProvider backend={HTML5Backend}>
            <Editor
              kit={kit}
              document={source}
              readonly={false}
              onInit={value => (editor = value as NodeTreeEditor)}
            />
          </DndProvider>
        )
      );
      await act(async () => {
        Transforms.select(editor, {
          anchor: { path: [0, 0], offset: 1 },
          focus: { path: [0, 0], offset: 3 },
        });
        wrap(editor);
      });
      const wrapped = tree.read();
      expect(wrapped[0].children).toMatchObject([
        { text: "甲", bold: true },
        { type, children: [{ text: "乙丙", bold: true }] },
        { text: "丁", bold: true },
      ]);
      expect(editor.children).toEqual(wrapped);
      await validateNodeTree(tree.doc, "content", remote.doc);
      remote.insertText("paragraph", 2, "新", null, { type: "formatted", bold: true });
      await act(async () => Y.applyUpdate(tree.doc, Y.encodeStateAsUpdate(remote.doc)));
      Y.applyUpdate(remote.doc, Y.encodeStateAsUpdate(tree.doc));
      expect(remote.read()).toEqual(tree.read());
      expect(tree.read()[0].children?.[1].children?.[0].text).toBe("乙新丙");
      const wrappedWithRemoteEdit = tree.read();
      await act(async () => editor.undo());
      expect(tree.read()[0].children).toMatchObject([{ text: "甲乙新丙丁", bold: true }]);
      await act(async () => editor.redo());
      expect(tree.read()).toEqual(wrappedWithRemoteEdit);

      editor.undoManager.stopCapturing();
      await act(async () => {
        Transforms.select(editor, SlateEditor.range(editor, [0, 1]));
        expect(editor.commands?.execute("tau.mark.code", { source: "toolbar" })).toBe(true);
      });
      expect(tree.read()[0].children?.[1]).toMatchObject({
        type,
        children: [{ text: "乙新丙", bold: true, code: true }],
      });
      await act(async () => editor.undo());
      expect(tree.read()).toEqual(wrappedWithRemoteEdit);

      editor.undoManager.stopCapturing();
      await act(async () => {
        Transforms.select(editor, SlateEditor.range(editor, [0, 1]));
        unwrap(editor);
      });
      const unwrapped = tree.read();
      expect(unwrapped[0].children).toMatchObject([{ text: "甲乙新丙丁", bold: true }]);
      expect(editor.children).toEqual(unwrapped);
      await act(async () => editor.undo());
      expect(tree.read()).toEqual(wrappedWithRemoteEdit);
      await act(async () => editor.redo());
      expect(tree.read()).toEqual(unwrapped);

      await act(async () => {
        Transforms.select(editor, {
          anchor: { path: [0, 0], offset: 1 },
          focus: { path: [0, 0], offset: 4 },
        });
        expect(editor.commands?.execute("tau.mark.code", { source: "toolbar" })).toBe(true);
      });
      expect(tree.read()[0].children).toMatchObject([
        { text: "甲", bold: true },
        { text: "乙新丙", bold: true, code: true },
        { text: "丁", bold: true },
      ]);
      expect(Node.string(editor)).toBe("甲乙新丙丁");
    } finally {
      await act(async () => root.unmount());
      tree.doc.destroy();
      remote.doc.destroy();
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("两个视图共享内容，移动和输入同步，撤销只属于本地视图", async () => {
    const tree = new NodeTree(new Y.Doc());
    ["甲", "乙"].forEach((text, index) =>
      tree.insertNode(
        {
          type: "paragraph",
          children: [{ type: "formatted", text }],
        },
        null,
        index,
        null
      )
    );
    const kit = createEditorKit();
    const first = createNodeTreeDocument(tree);
    const second = createNodeTreeDocument(tree);
    const editors: NodeTreeEditor[] = [];
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <DndProvider backend={HTML5Backend}>
            <Editor
              kit={kit}
              document={first}
              readonly={false}
              onInit={editor => (editors[0] = editor as NodeTreeEditor)}
            />
            <Editor
              kit={kit}
              document={second}
              readonly={false}
              onInit={editor => (editors[1] = editor as NodeTreeEditor)}
            />
          </DndProvider>
        )
      );
      expect(editors).toHaveLength(2);
      await act(async () => {
        Transforms.moveNodes(editors[0], { at: [0], to: [1] });
        Transforms.insertText(editors[1], "修改", { at: { path: [1, 0], offset: 1 } });
      });
      expect(editors[0].children).toEqual(editors[1].children);
      expect(container.textContent).toContain("甲修改");
      await act(async () => editors[0].undo());
      expect(tree.read()[0].children?.[0].text).toBe("甲修改");
      expect(editors[0].children).toEqual(editors[1].children);
    } finally {
      await act(async () => root.unmount());
      for (const editor of editors) editor.undoManager.destroy();
      tree.doc.destroy();
      container.remove();
    }
  });
});

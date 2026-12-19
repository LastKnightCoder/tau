import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { DndProvider } from "react-dnd";
import { HTML5Backend } from "react-dnd-html5-backend";
import { I18nRuntimeProvider } from "@tau/i18n/react";
import {
  Editor as SlateEditor,
  Element as SlateElement,
  Node,
  Range,
  Transforms,
  type Descendant,
} from "slate";
import { ReactEditor } from "slate-react";
import { desktopI18n, desktopLocaleSource } from "@/app/i18n/runtime";
import { Composer } from "../components/Composer";
import { diaryMessages } from "../i18n";

const editorCapture = vi.hoisted(() => ({ current: null as SlateEditor | null }));
const openLocalMediaPickerMock = vi.hoisted(() => vi.fn());
const uploadAndInsertFileAttachmentsMock = vi.hoisted(() => vi.fn());
const uploadMediaMock = vi.hoisted(() => vi.fn(async () => "local://uploaded.png"));
const realMediaPicker = vi.hoisted(() => ({
  current: null as typeof import("@tau/editor/extensions/media").openLocalMediaPicker | null,
}));

vi.mock("@tau/editor/extensions/media", async importOriginal => {
  const actual = await importOriginal<typeof import("@tau/editor/extensions/media")>();
  realMediaPicker.current = actual.openLocalMediaPicker;
  return {
    ...actual,
    openLocalMediaPicker: (...args: Parameters<typeof actual.openLocalMediaPicker>) =>
      openLocalMediaPickerMock(...args),
  };
});

vi.mock("@/editor-extensions/file-attachment/utils", async importOriginal => {
  const actual = await importOriginal<typeof import("@/editor-extensions/file-attachment/utils")>();
  return {
    ...actual,
    uploadAndInsertFileAttachments: (...args: unknown[]) =>
      uploadAndInsertFileAttachmentsMock(...args),
  };
});

vi.mock("@/services/editorKit", async () => {
  const { createEditorKit } = await import("@tau/editor");
  const { standardExtensions } = await import("@tau/editor/presets/standard");
  const { IEditorSlots } = await import("@tau/editor/extensions/media/services");
  const { IResourceService } = await import("@tau/shared/host-services");
  const StubSlot = () => null;
  const kit = createEditorKit({
    extensions: [...standardExtensions],
    services: [
      register => {
        register(IEditorSlots, {
          Image: StubSlot,
          Video: StubSlot,
          Audio: StubSlot,
        });
        register(IResourceService, {
          upload: () => uploadMediaMock(),
          remoteResourceToLocal: async url => url,
        });
      },
    ],
  });
  return { getContentKit: () => kit };
});

vi.mock("@tau/editor", async importOriginal => {
  const actual = await importOriginal<typeof import("@tau/editor")>();
  const { forwardRef } = await import("react");
  const WrappedEditor = forwardRef<
    import("@tau/editor").EditorRef,
    import("@tau/editor").EditorProps
  >((props, ref) => (
    <actual.Editor
      {...props}
      ref={ref}
      onInit={(editor, content) => {
        editorCapture.current = editor;
        props.onInit?.(editor, content);
      }}
    />
  ));
  return { ...actual, Editor: WrappedEditor };
});

function capturedEditor(): SlateEditor {
  if (!editorCapture.current) throw new Error("输入条未挂载");
  return editorCapture.current;
}

function keydown(
  target: HTMLElement,
  key: string,
  init: KeyboardEventInit & { which?: number; keyCode?: number } = {}
) {
  // jsdom 未实现 isContentEditable，slate-react 的 hasEditableTarget 依赖该属性放行 onKeyDown
  if (target.getAttribute("contenteditable") === "true" && target.isContentEditable !== true) {
    Object.defineProperty(target, "isContentEditable", { value: true, configurable: true });
  }
  const code = key === "Enter" ? 13 : key === "Escape" ? 27 : undefined;
  target.dispatchEvent(
    new KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
      ...(code ? { which: code, keyCode: code } : {}),
      ...init,
    })
  );
}

function renderComposer(
  host: HTMLDivElement,
  props: Partial<React.ComponentProps<typeof Composer>> = {}
) {
  const root = createRoot(host);
  const onSubmit = vi.fn().mockResolvedValue(undefined);
  const ui = (
    <I18nRuntimeProvider runtime={desktopI18n}>
      <DndProvider backend={HTML5Backend}>
        <Composer
          now={new Date(2026, 10, 26, 12).getTime()}
          tags={[{ name: "读书/原始标签", color: "blue", sort: 0 }]}
          counts={new Map()}
          scopeTag="读书/原始标签"
          onSubmit={onSubmit}
          onRenameTag={vi.fn().mockResolvedValue(undefined)}
          onRecolor={vi.fn()}
          onClearTag={vi.fn()}
          {...props}
        />
      </DndProvider>
    </I18nRuntimeProvider>
  );
  return { root, ui, onSubmit };
}

describe("diary Composer", () => {
  it("切换语言保留输入条正文、标签、焦点和选区，不发布草稿", async () => {
    const initialLocale = desktopLocaleSource.getSnapshot();
    desktopLocaleSource.setLocale("zh-CN");
    const host = document.createElement("div");
    document.body.append(host);
    editorCapture.current = null;
    const { root, ui, onSubmit } = renderComposer(host);
    try {
      await act(async () => root.render(ui));
      const editable = host.querySelector<HTMLElement>('[data-slate-editor="true"]');
      const editor = capturedEditor();
      if (!editable) throw new Error("输入条未挂载");

      await act(async () => {
        Transforms.select(editor, { path: [0, 0], offset: 0 });
        editor.insertText("尚未发布的繁體 diary draft");
        Transforms.select(editor, {
          anchor: { path: [0, 0], offset: 2 },
          focus: { path: [0, 0], offset: 6 },
        });
        ReactEditor.focus(editor);
      });

      for (const locale of ["zh-TW", "en-US"]) {
        await act(async () => desktopLocaleSource.setLocale(locale));
        expect(host.querySelector('[data-slate-editor="true"]')).toBe(editable);
        expect(Node.string(editor)).toBe("尚未发布的繁體 diary draft");
        expect(editor.selection).toEqual({
          anchor: { path: [0, 0], offset: 2 },
          focus: { path: [0, 0], offset: 6 },
        });
        expect(editable.getAttribute("aria-label")).toBe(
          desktopI18n.get(diaryMessages).t("composer.input")
        );
        expect(host.textContent).toContain("读书/原始标签");
        expect(onSubmit).not.toHaveBeenCalled();
      }
    } finally {
      await act(async () => root.unmount());
      host.remove();
      desktopLocaleSource.setLocale(initialLocale);
    }
  });

  it("隐藏块拖拽手柄，Shift+Enter 硬换行，Enter 发送富文本并抽取行内标签", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    editorCapture.current = null;
    const { root, ui, onSubmit } = renderComposer(host, {
      scopeTag: null,
      tags: [{ name: "生活", color: "green", sort: 0 }],
    });
    try {
      await act(async () => root.render(ui));
      const editable = host.querySelector<HTMLElement>('[data-slate-editor="true"]');
      const editor = capturedEditor();
      if (!editable) throw new Error("输入条未挂载");

      // showDragHandle={false}：即使装配 standardExtensions 也不渲染块拖拽手柄
      expect(host.querySelector("[data-block-reveal]")).toBeNull();

      await act(async () => {
        Transforms.select(editor, { path: [0, 0], offset: 0 });
        editor.insertText("第一段");
      });

      // Shift+Enter -> 硬换行（拆出新段落，不发送）
      await act(async () => {
        keydown(editable, "Enter", { shiftKey: true });
      });
      expect(onSubmit).not.toHaveBeenCalled();
      expect(editor.children).toHaveLength(2);

      await act(async () => {
        editor.insertText("第二段 #散步");
      });

      // 关闭 # 联想浮层后按 Enter 发送
      await act(async () => {
        keydown(editable, "Escape");
      });
      await act(async () => {
        keydown(editable, "Enter");
      });

      expect(onSubmit).toHaveBeenCalledTimes(1);
      const payload = onSubmit.mock.calls[0][0] as { content: Descendant[]; tags: string[] };
      expect(payload.tags).toEqual(["散步"]);
      expect(payload.content).toHaveLength(2);
      expect(Node.string(payload.content[0])).toBe("第一段");
      expect(Node.string(payload.content[1])).toBe("第二段");

      // 发送后编辑器重建并清空
      const nextEditor = capturedEditor();
      expect(nextEditor).not.toBe(editor);
      expect(Node.string(nextEditor)).toBe("");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("# 标签联想打开时 Enter 选中标签且不触发发送", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    editorCapture.current = null;
    const { root, ui, onSubmit } = renderComposer(host, {
      scopeTag: null,
      tags: [{ name: "读书", color: "blue", sort: 0 }],
    });
    try {
      await act(async () => root.render(ui));
      const editable = host.querySelector<HTMLElement>('[data-slate-editor="true"]');
      const editor = capturedEditor();
      if (!editable) throw new Error("输入条未挂载");

      await act(async () => {
        Transforms.select(editor, { path: [0, 0], offset: 0 });
        editor.insertText("看完了 #读");
      });

      expect(host.querySelector('[role="listbox"]')).not.toBeNull();

      await act(async () => {
        keydown(editable, "Enter");
      });

      expect(onSubmit).not.toHaveBeenCalled();
      expect(Node.string(editor)).toBe("看完了 ");
      expect(host.textContent).toContain("读书");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("未聚焦时点击图片按钮先补齐段落插入点再拉起本地选图", async () => {
    openLocalMediaPickerMock.mockReset();
    const captured: { selection: SlateEditor["selection"] } = { selection: null };
    openLocalMediaPickerMock.mockImplementation((editor: SlateEditor) => {
      captured.selection = editor.selection;
    });

    const host = document.createElement("div");
    document.body.append(host);
    editorCapture.current = null;
    const { root, ui } = renderComposer(host, { scopeTag: null });
    try {
      await act(async () => root.render(ui));
      const editor = capturedEditor();
      expect(editor.selection).toBeNull();

      const label = desktopI18n.get(diaryMessages).t("composer.insertImage");
      const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
      if (!button) throw new Error("图片按钮未渲染");

      await act(async () => {
        button.click();
      });

      expect(openLocalMediaPickerMock).toHaveBeenCalledTimes(1);
      expect(openLocalMediaPickerMock).toHaveBeenCalledWith(
        editor,
        "image",
        undefined,
        expect.objectContaining({ onComplete: expect.any(Function) })
      );
      if (!captured.selection) throw new Error("未建立插入选区");
      expect(Range.isCollapsed(captured.selection)).toBe(true);
      const block = editor.children[captured.selection.anchor.path[0]];
      expect(SlateElement.isElement(block) && block.type === "paragraph").toBe(true);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("附件上传中拦截 Enter 提前发送并禁用附件按钮，上传结束后恢复可发送", async () => {
    uploadAndInsertFileAttachmentsMock.mockReset();
    let finishUpload: ((ok: boolean) => void) | undefined;
    let selectionAtUpload: SlateEditor["selection"] = null;
    uploadAndInsertFileAttachmentsMock.mockImplementation((editor: SlateEditor) => {
      selectionAtUpload = editor.selection;
      return new Promise<boolean>(resolve => {
        finishUpload = resolve;
      });
    });

    const host = document.createElement("div");
    document.body.append(host);
    editorCapture.current = null;
    const { root, ui, onSubmit } = renderComposer(host, { scopeTag: null });
    try {
      await act(async () => root.render(ui));
      const editable = host.querySelector<HTMLElement>('[data-slate-editor="true"]');
      const editor = capturedEditor();
      const input = host.querySelector<HTMLInputElement>('input[type="file"]');
      const label = desktopI18n.get(diaryMessages).t("composer.insertAttachment");
      const attachButton = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
      if (!editable || !input || !attachButton) throw new Error("附件控件未挂载");

      await act(async () => {
        Transforms.select(editor, { path: [0, 0], offset: 0 });
        editor.insertText("附上文件");
      });

      const file = new File(["hello"], "report.pdf", { type: "application/pdf" });
      Object.defineProperty(input, "files", { value: [file], configurable: true });
      await act(async () => {
        input.dispatchEvent(new Event("change", { bubbles: true }));
      });

      expect(uploadAndInsertFileAttachmentsMock).toHaveBeenCalledWith(editor, [file]);
      expect(selectionAtUpload).not.toBeNull();
      expect(attachButton.disabled).toBe(true);

      // 上传期间按 Enter 不应丢下尚未入库的附件直接发送
      await act(async () => {
        keydown(editable, "Enter");
      });
      expect(onSubmit).not.toHaveBeenCalled();

      if (!finishUpload) throw new Error("上传 Promise 未创建");
      const resolveUpload = finishUpload;
      await act(async () => {
        resolveUpload(true);
        await Promise.resolve();
      });

      expect(attachButton.disabled).toBe(false);
      await act(async () => {
        keydown(editable, "Enter");
      });
      expect(onSubmit).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("空输入框插图后自动补齐可输入尾段，直接发送时不带多余空尾段", async () => {
    openLocalMediaPickerMock.mockReset();
    openLocalMediaPickerMock.mockImplementation(
      (
        editor: SlateEditor,
        _type: string,
        _target: unknown,
        options?: { onComplete?: () => void }
      ) => {
        SlateEditor.withoutNormalizing(editor, () => {
          Transforms.insertNodes(
            editor,
            {
              type: "image",
              uuid: "img-1",
              url: "local://photo.png",
              children: [{ type: "formatted", text: "" }],
            } as unknown as Descendant,
            { at: [0] }
          );
          Transforms.removeNodes(editor, { at: [1] });
        });
        options?.onComplete?.();
      }
    );

    const host = document.createElement("div");
    document.body.append(host);
    editorCapture.current = null;
    const { root, ui, onSubmit } = renderComposer(host, { scopeTag: null });
    try {
      await act(async () => root.render(ui));
      const editable = host.querySelector<HTMLElement>('[data-slate-editor="true"]');
      const editor = capturedEditor();
      const label = desktopI18n.get(diaryMessages).t("composer.insertImage");
      const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
      if (!editable || !button) throw new Error("输入条未挂载");

      await act(async () => {
        button.click();
      });

      // 插图后补齐可输入尾段，光标落在尾段内
      expect(editor.children).toHaveLength(2);
      const tail = editor.children[1];
      expect(SlateElement.isElement(tail) && tail.type === "paragraph").toBe(true);
      expect(editor.selection?.anchor.path[0]).toBe(1);

      // 不配文直接发送，裁剪辅助空尾段，只保留图片块
      await act(async () => {
        keydown(editable, "Enter");
      });
      expect(onSubmit).toHaveBeenCalledTimes(1);
      const payload = onSubmit.mock.calls[0][0] as { content: Descendant[]; tags: string[] };
      expect(payload.content).toHaveLength(1);
      expect(SlateElement.isElement(payload.content[0]) && payload.content[0].type).toBe("image");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("图片上传中禁用发送并拦截 Enter，上传结束后才允许提交", async () => {
    openLocalMediaPickerMock.mockReset();
    openLocalMediaPickerMock.mockImplementation((...args) => {
      const picker = realMediaPicker.current;
      if (!picker) throw new Error("openLocalMediaPicker 未加载");
      return picker(...(args as Parameters<typeof picker>));
    });
    let resolveUpload: ((url: string) => void) | undefined;
    uploadMediaMock.mockImplementationOnce(
      () =>
        new Promise<string>(resolve => {
          resolveUpload = resolve;
        })
    );

    const host = document.createElement("div");
    document.body.append(host);
    editorCapture.current = null;
    const { root, ui, onSubmit } = renderComposer(host, { scopeTag: null });
    try {
      await act(async () => root.render(ui));
      const editable = host.querySelector<HTMLElement>('[data-slate-editor="true"]');
      const editor = capturedEditor();
      const imageLabel = desktopI18n.get(diaryMessages).t("composer.insertImage");
      const imageButton = host.querySelector<HTMLButtonElement>(
        `button[aria-label="${imageLabel}"]`
      );
      const sendTitle = desktopI18n.get(diaryMessages).t("composer.send");
      const sendButton = host.querySelector<HTMLButtonElement>(`button[title="${sendTitle}"]`);
      if (!editable || !imageButton || !sendButton) throw new Error("输入条未挂载");

      await act(async () => {
        imageButton.click();
      });
      const pickerInput = document.body.querySelector<HTMLInputElement>(
        'input[type="file"][accept="image/*"]'
      );
      if (!pickerInput) throw new Error("本地图片选择器未创建");

      const imageFile = new File(["png"], "photo.png", { type: "image/png" });
      Object.defineProperty(pickerInput, "files", { value: [imageFile], configurable: true });
      await act(async () => {
        pickerInput.dispatchEvent(new Event("change", { bubbles: true }));
      });

      // 上传进行中：占位图片已插入，但发送按钮禁用且 Enter 不提交
      expect(sendButton.disabled).toBe(true);
      await act(async () => {
        keydown(editable, "Enter");
      });
      expect(onSubmit).not.toHaveBeenCalled();

      if (!resolveUpload) throw new Error("图片上传 Promise 未创建");
      const finish = resolveUpload;
      await act(async () => {
        finish("local://done.png");
        await Promise.resolve();
        await Promise.resolve();
      });

      // 上传完成后：自动补齐尾段、恢复可发送，回车提交不包含空尾段且携带最终 url
      expect(sendButton.disabled).toBe(false);
      expect(editor.children).toHaveLength(2);
      await act(async () => {
        keydown(editable, "Enter");
      });
      expect(onSubmit).toHaveBeenCalledTimes(1);
      const payload = onSubmit.mock.calls[0][0] as { content: Descendant[]; tags: string[] };
      expect(payload.content).toHaveLength(1);
      expect(payload.content[0]).toMatchObject({ type: "image", url: "local://done.png" });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

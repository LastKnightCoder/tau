/** @vitest-environment jsdom */

import { act } from "react";
import * as Y from "yjs";
import { createNodeDocument, NodeTree } from "@tau/collaboration";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { setCommandBridge } from "@tau/rpc";
import useCollaborationDocument, {
  type LocalContentListener,
} from "@/hooks/useCollaborationDocument";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Descendant } from "slate";
import type { PluginContext } from "@tau/plugins";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PinnedCardsHost } from "../PinnedCardsHost";
import { DesktopTextDecorations } from "@/app/plugins/text-decorations";
import { TextDecorationLayer } from "@/components/ContentEditor/TextDecorationLayer";
import { TextDecorationView } from "@/components/ContentEditor/text-decoration-view";
import { DOCK_CONTENT_DRIVERS } from "@/features/editor-window/documentDrivers";
import { useEditorDocument } from "@/features/editor-window/useEditorDocument";
import {
  invokingCommandScope,
  rememberDatabaseConnection,
  suspendWindowReads,
  type CommandScope,
} from "@/services/command-context";
import { usePinnedCardsStore } from "@/services/pinned-cards";
import useSettingStore from "@/stores/useSettingStore";

const ipcCalls = vi.hoisted(() => ({
  invocations: [] as Array<{ channel: string; payload: unknown; scope: CommandScope | undefined }>,
  rejectSave: false,
  session: false,
  doc: undefined as Y.Doc | undefined,
  listeners: new Map<string, (event: unknown, payload: unknown) => void>(),
  createdAt: 123,
  diaryMoment: {
    id: 77,
    diaryId: 9,
    contentId: 505,
    wordCount: 4,
    createTime: 1000,
    updateTime: 1000,
    content: [{ type: "paragraph", children: [{ text: "旧日记" }] }],
    entryDate: "2026-12-19",
    entryDateMs: 1000,
    weather: null,
    mood: null,
    tags: "[]",
  },
}));

vi.mock("@/components/ContentEditor", () => ({
  default: function TestEditor({ onLocalContent }: { onLocalContent?: LocalContentListener }) {
    const session = useCollaborationDocument(
      ipcCalls.session ? "diary" : undefined,
      "local",
      505,
      onLocalContent
    );
    ipcCalls.doc = session.binding?.doc;
    return (
      <input
        data-editor=""
        onChange={e =>
          onLocalContent?.(
            [{ type: "paragraph", children: [{ type: "formatted", text: e.target.value }] }],
            false
          )
        }
      />
    );
  },
}));

vi.mock("@/electron", async importOriginal => {
  const actual = await importOriginal<typeof import("@/electron")>();
  return {
    ...actual,
    invoke: vi.fn(async (channel: string, payload?: unknown) => {
      const scope = invokingCommandScope();
      ipcCalls.invocations.push({ channel, payload, scope });
      if (channel === "get-diary-moment") return { ...ipcCalls.diaryMoment };
      if (channel === "content:get-by-id") {
        // 有界应答，避免查询循环让测试自身无法结束。
        if (ipcCalls.invocations.filter(call => call.channel === channel).length > 2)
          return new Promise(() => undefined);
        return { id: payload, createTime: ipcCalls.createdAt };
      }
      if (channel === "update-diary-segment") {
        if (ipcCalls.rejectSave) return null;
        return {
          ...ipcCalls.diaryMoment,
          updateTime: 2000,
          wordCount: 6,
        };
      }
      return null;
    }),
    on: (channel: string, listener: (event: unknown, payload: unknown) => void) =>
      ipcCalls.listeners.set(channel, listener),
    off: (channel: string) => ipcCalls.listeners.delete(channel),
  };
});

function activateDatabaseConnection(databaseName: string, connectionId: string) {
  const reads = suspendWindowReads();
  rememberDatabaseConnection({ databaseName, connectionId });
  reads.resume(databaseName);
}

describe("全局浮卡跨模块关键契约", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.electron = { windowRole: "main" } as typeof window.electron;
    ipcCalls.invocations = [];
    ipcCalls.rejectSave = false;
    ipcCalls.diaryMoment.contentId = 505;
    usePinnedCardsStore.getState().clearAll();
    useSettingStore.setState(state => ({
      ...state,
      setting: { ...state.setting, database: { ...state.setting.database, active: "work.db" } },
    }));
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    ipcCalls.session = false;
    ipcCalls.listeners.clear();
    setCommandBridge(null);
    usePinnedCardsStore.getState().clearAll();
    delete (window as { electron?: unknown }).electron;
    vi.useRealTimers();
  });

  it("同名资料库连接换代后，卸载已编辑的旧日记文档不得向新连接发送保存", async () => {
    activateDatabaseConnection("work.db", "conn-old");
    let triggerEdit: ((text: string) => void) | undefined;

    function DiaryDocHarness() {
      const { document, status, updateFields } = useEditorDocument(
        DOCK_CONTENT_DRIVERS["diary-moment"],
        77,
        { scope: { databaseName: "work.db", connectionId: "conn-old" } }
      );
      triggerEdit = text =>
        updateFields({ content: [{ type: "paragraph", children: [{ type: "formatted", text }] }] });
      return <div data-status={status}>{document?.id ?? ""}</div>;
    }

    await act(async () => {
      root.render(<DiaryDocHarness />);
    });
    await vi.waitFor(() => {
      expect(host.querySelector("[data-status]")?.getAttribute("data-status")).toBe("ready");
    });

    // 编辑正文但尚未落库
    act(() => {
      triggerEdit?.("旧库未保存正文");
    });

    // 同名库被覆盖，连接代次切换为 conn-new，随后卸载旧组件
    activateDatabaseConnection("work.db", "conn-new");
    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });

    const updateCalls = ipcCalls.invocations.filter(
      call => call.channel === "update-diary-segment"
    );
    expect(updateCalls).toHaveLength(0);
  });

  it("同一连接有效时，日记卸载保存携带原连接作用域与预期正文 ID", async () => {
    activateDatabaseConnection("work.db", "conn-stay");
    let triggerEdit: ((text: string) => void) | undefined;

    function DiaryDocHarness() {
      const { status, updateFields } = useEditorDocument(DOCK_CONTENT_DRIVERS["diary-moment"], 77, {
        scope: { databaseName: "work.db", connectionId: "conn-stay" },
      });
      triggerEdit = text =>
        updateFields({ content: [{ type: "paragraph", children: [{ type: "formatted", text }] }] });
      return <div data-status={status} />;
    }

    await act(async () => {
      root.render(<DiaryDocHarness />);
    });
    await vi.waitFor(() => {
      expect(host.querySelector("[data-status]")?.getAttribute("data-status")).toBe("ready");
    });

    act(() => {
      triggerEdit?.("正常保存正文");
    });

    await act(async () => {
      root.unmount();
    });
    await vi.waitFor(() => {
      const updateCalls = ipcCalls.invocations.filter(
        call => call.channel === "update-diary-segment"
      );
      expect(updateCalls).toHaveLength(1);
    });

    const updateCalls = ipcCalls.invocations.filter(
      call => call.channel === "update-diary-segment"
    );
    expect(updateCalls[0]?.scope?.connectionId).toBe("conn-stay");
    expect(updateCalls[0]?.payload).toMatchObject({ segmentId: 77, expectedContentId: 505 });
  });

  const mountDiary = async () => {
    activateDatabaseConnection("work.db", "diary-test");
    usePinnedCardsStore.getState().pin({
      kind: "diary-moment",
      contentId: 505,
      refId: 77,
      expectedContentCreatedAt: 123,
    });
    await act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <PinnedCardsHost />
        </QueryClientProvider>
      )
    );
    const editor = host.querySelector<HTMLInputElement>("[data-editor]");
    if (!editor) throw new Error("日记未通过身份校验");
    return editor;
  };

  it("从预览钉出后本地编辑保持同一编辑器，宿主换绑正文后撤销旧编辑器", async () => {
    const editor = await mountDiary();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        editor,
        "新日记"
      );
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.querySelector("[data-editor]")).toBe(editor);
    expect(ipcCalls.invocations.filter(call => call.channel === "content:get-by-id")).toHaveLength(
      1
    );
    ipcCalls.diaryMoment.contentId = 506;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(editor.isConnected).toBe(false);
    expect(usePinnedCardsStore.getState().cards[0].missing).toBe(true);
  });

  it("保存被拒绝后撤销编辑资格，重试前不将同一份修改再次提交", async () => {
    vi.useFakeTimers();
    ipcCalls.rejectSave = true;
    const editor = await mountDiary();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        editor,
        "冲突"
      );
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(1200));
    expect(editor.isConnected).toBe(false);
    expect(usePinnedCardsStore.getState().cards[0].missing).toBe(true);
    expect(
      ipcCalls.invocations.filter(call => call.channel === "update-diary-segment")
    ).toHaveLength(1);
  });

  it.each(["collapse", "close"])(
    "日记远端投影不回写，本地输入后立即 %s 仍提交最后一次变更",
    async action => {
      const documentIdentity = { documentId: "diary", baselineId: "diary", epoch: 0 };
      const paragraph = await prepareContentContract("tau.paragraph", {
        type: "paragraph",
        dataVersion: 1,
        kind: "block",
      });
      const source = await createNodeDocument(
        documentIdentity,
        {
          title: "",
          bannerBg: "",
          bannerPosition: "center",
          content: [{ type: "paragraph", tauContract: paragraph.id, children: [{ text: "原" }] }],
        },
        { [paragraph.id]: paragraph.contract }
      );
      ipcCalls.session = true;
      setCommandBridge({
        call: async (channel, args) => {
          if (channel === "local-content:subscribe")
            return {
              documentIdentity,
              state: Y.encodeStateAsUpdate(source),
              session: { mode: "local", role: "owner", frozen: false },
              user: {},
            };
          if (channel === "local-content:update") Y.applyUpdate(source, args[1] as Uint8Array);
        },
      });
      try {
        // 挂载时即安装保存用的动画帧计时器，必须与协作快照使用同一时钟。
        vi.useFakeTimers();
        await mountDiary();
        await vi.waitFor(async () => {
          await act(async () => Promise.resolve());
          expect(ipcCalls.doc?.guid).toBe("diary");
        });
        const doc = ipcCalls.doc;
        if (!doc) throw new Error("协作正文尚未连接");
        const remote = new NodeTree(source);
        const block = remote.read()[0].collabId;
        if (typeof block !== "string") throw new Error("缺少段落身份");
        remote.insertText(block, 1, "外", null);
        await act(async () => {
          ipcCalls.listeners.get("collaboration:update")?.(null, {
            documentId: "diary",
            update: Y.encodeStateAsUpdate(source),
          });
          await vi.advanceTimersByTimeAsync(600);
        });
        const saves = () =>
          ipcCalls.invocations.filter(call => call.channel === "update-diary-segment");
        expect(saves()).toEqual([]);
        const local = new NodeTree(doc);
        expect(local.read()[0].children?.[0].text).toBe("原外");
        await act(async () => {
          local.insertText(block, 2, "本", null);
          const store = usePinnedCardsStore.getState();
          if (action === "collapse") store.toggleCollapse(505);
          else store.unpin(505);
        });
        await act(async () => vi.advanceTimersByTimeAsync(1200));
        expect(remote.read()[0].children?.[0].text).toBe("原外本");
        expect(saves().map(call => call.payload)).toEqual([
          { segmentId: 77, expectedContentId: 505, refreshContentMetadata: true },
        ]);
        local.dispose();
        remote.dispose();
      } finally {
        source.destroy();
      }
    }
  );

  it("驱动返回空保存结果时，独立调用方收到失败且旧编辑请求不再生效", async () => {
    vi.useFakeTimers();
    activateDatabaseConnection("work.db", "conflict");
    ipcCalls.rejectSave = true;
    let state: ReturnType<typeof useEditorDocument> | undefined;
    function Document() {
      state = useEditorDocument(DOCK_CONTENT_DRIVERS["diary-moment"], 77);
      return null;
    }
    await act(async () => root.render(<Document />));
    const edit = state?.updateFields;
    act(() =>
      edit?.({ content: [{ type: "paragraph", children: [{ type: "formatted", text: "修改" }] }] })
    );
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(state).toMatchObject({ status: "error", saveState: "error", document: null });
    act(() => edit?.({ content: [] }));
    expect(state?.document).toBeNull();
  });

  it("读取暂停期间挂载的文档在原连接恢复后自动加载", async () => {
    activateDatabaseConnection("work.db", "paused");
    const reads = suspendWindowReads();
    function Document() {
      const { status, document } = useEditorDocument(DOCK_CONTENT_DRIVERS["diary-moment"], 77);
      return <div data-status={status}>{document?.contentId}</div>;
    }
    await act(async () => root.render(<Document />));
    expect(host.querySelector('[data-status="loading"]')).not.toBeNull();
    await act(async () => {
      reads.resume("work.db");
    });
    expect(host.querySelector('[data-status="ready"]')?.textContent).toBe("505");
  });

  it("文字装饰悬停预览点击图钉时，校验不被预览关闭自行中止并成功创建浮卡", async () => {
    // 预热懒加载预览组件，避免 fake timers 干扰模块动态导入
    await import("@/editor-extensions/content-link/components/Content");
    vi.useFakeTimers();
    activateDatabaseConnection("work.db", "conn-deco");
    const previewNodes: Descendant[] = [
      { type: "paragraph", children: [{ type: "formatted", text: "正文预览内容" }] },
    ];
    const registry = new DesktopTextDecorations(
      { rowState: () => "always", subscribe: () => () => undefined },
      {
        get: vi.fn(async () => ({
          id: "42",
          title: "概念卡片",
          contentRef: "888:1700000000",
        })),
        readContent: vi.fn(async () => ({
          owners: ["card" as const],
          own: false,
          snapshot: {
            ref: "888:1700000000",
            revision: "rev-1",
            updatedAt: 1700000000,
            wordCount: 5,
            nodes: previewNodes,
          },
        })),
      }
    );

    const pluginController = new AbortController();
    const resolveController = new AbortController();
    const context = {
      pluginId: "fakelink",
      signal: pluginController.signal,
      permissions: { query: vi.fn(async () => "granted" as const) },
      app: { open: vi.fn(async () => undefined) },
    } as unknown as PluginContext;

    registry.register(
      context,
      {
        sources: ["article"],
        getDecorations: () => [{ start: 0, end: 4, appearance: "reference", key: "k1" }],
        onActivate: () => undefined,
        getPreview: () => ({ ref: { kind: "card", id: "42" }, at: { block: 0 } }),
      },
      { name: "伪链接" }
    );

    const hits = await registry.resolve(
      { source: { kind: "article", id: "1" }, blockType: "paragraph", text: "概念卡片" },
      resolveController.signal
    );
    expect(hits).toHaveLength(1);

    const view = new TextDecorationView(registry, { kind: "article", id: "1" });
    const anchor = document.createElement("span");
    anchor.dataset.pinnedCard = "";
    document.body.appendChild(anchor);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <TextDecorationLayer view={view} allowPreview />
          </QueryClientProvider>
        );
      });

      // 折叠不会移除锚点，尚未开始的预览也必须随宿主撤销。
      await act(async () => {
        view.layer?.hover(hits[0], anchor);
        anchor.dispatchEvent(new CustomEvent("tau:dismiss-portals"));
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(document.body.querySelector('button[aria-pressed="false"]')).toBeNull();
      await act(async () => {
        view.layer?.hover(hits[0], anchor);
        await vi.advanceTimersByTimeAsync(500);
        await Promise.resolve();
      });

      // 等待懒加载 PreviewContent 挂载完成
      await act(async () => {
        await vi.runAllTimersAsync();
        await Promise.resolve();
      });

      const pinButton = document.body.querySelector<HTMLButtonElement>(
        'button[aria-pressed="false"]'
      );
      expect(pinButton).not.toBeNull();

      await act(async () => {
        pinButton?.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      const cards = usePinnedCardsStore.getState().cards;
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({
        contentId: 888,
        kind: "card",
        refId: 42,
        expectedContentCreatedAt: 1700000000,
      });
    } finally {
      anchor.remove();
      resolveController.abort();
      pluginController.abort();
    }
  });
});

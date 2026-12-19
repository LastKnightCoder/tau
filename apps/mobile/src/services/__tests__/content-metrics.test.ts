import { afterEach, expect, it, vi } from "vitest";
// 编辑器冷加载在收集阶段完成，计数用例只承担准备与提交。
import "../editorKit";
import { definePlugin, defineEditorExtension } from "@tau/plugins";
import { mobileContentPlugins } from "../../app/plugins/content";
import { NodeTree, createNodeDocument, readNodeDocument, base64ToBytes } from "@tau/collaboration";
import * as Y from "yjs";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { ContentSaveSnapshot, type PreparedContentSnapshot } from "../content-document-state";
import { setActiveDatabase } from "../database-runtime";
import {
  articleCreate,
  collabProjectContent,
  createContent,
  createQuickCard,
  diaryUpsertEntry,
  todoCreateItem,
  todoCreateItemRelative,
  projectItemCreate,
  calendarEventCreate,
  updateContent,
} from "../tauri";

const invoke = vi.hoisted(() =>
  vi.fn(async (_command?: string, _args?: unknown): Promise<unknown> => ({
    id: 1,
    type: "daily",
    date: "2026-10-24",
    segments: [],
    activeDatabase: "a.db",
  }))
);
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../../utils/perf", () => ({ logPerf: vi.fn() }));
afterEach(() => {
  setActiveDatabase("");
  mobileContentPlugins.install([]);
  vi.restoreAllMocks();
  invoke.mockReset();
  invoke.mockResolvedValue({
    id: 1,
    type: "daily",
    date: "2026-10-24",
    segments: [],
    activeDatabase: "a.db",
  });
});

it("追加日记段保留当天已存在的天气图片，不接受新换入的临时地址", async () => {
  const old = { type: "image" as const, value: "https://cdn.example.org/weather?Signature=old" };
  const payload = {
    type: "daily" as const,
    date: "2026-10-24",
    content: [],
    weather: old,
    newSegment: true,
  };
  invoke.mockImplementation(async (command, args) => {
    if (command === "diary_get_entry") return payload;
    if (command === "diary_upsert_entry") return (args as { payload: unknown }).payload;
    throw new Error(`unexpected command ${command}`);
  });
  expect((await diaryUpsertEntry(payload)).weather).toEqual(old);
  await expect(
    diaryUpsertEntry({
      ...payload,
      weather: { ...old, value: old.value + "2" },
    })
  ).rejects.toThrow("本地附件");
});

it("共享投影沿用同一绑定的原图，插件只能用自己的读端核对，换绑后拒绝", async () => {
  const image = await prepareContentContract("tau.image", {
    type: "image",
    dataVersion: 1,
    kind: "block",
    isVoid: true,
    resources: [{ path: "url", kind: "image" }],
  });
  const content = [
    {
      type: "image",
      tauContract: image.id,
      url: "https://cdn.example.org/image?Signature=old",
      children: [{ type: "formatted", text: "" }],
    },
  ];
  const contracts = { [image.id]: image.contract };
  const params = {
    content,
    contracts,
    documentId: "room",
    contentId: 7,
    count: 0,
    expectedRevision: "prior",
    expectedDocumentId: "doc",
    expectedSourceId: "source",
    expectedCreatedAt: 9,
  };
  const document = {
    content,
    contracts,
    documentId: "doc",
    contentId: 7,
    createTime: 9,
    revision: "prior",
    librarySourceId: "source",
  };
  let binding = "room";
  const plugin = { token: "test", database: "test.db", pluginId: "example.data" };
  invoke.mockImplementation(async (command, args) => {
    if (command === "plugin_data_read") {
      expect(args).toEqual({ ...plugin, request: { method: "content", ref: "7:9" } });
      return { document, binding, own: true };
    }
    if (command === "collab_project_content") return { projected: true };
    throw new Error(`unexpected command ${command}`);
  });
  await expect(collabProjectContent({ ...params, plugin })).resolves.toMatchObject({
    projected: true,
  });
  binding = "other";
  await expect(collabProjectContent({ ...params, plugin })).rejects.toThrow(
    "CONTENT_SOURCE_CONFLICT"
  );
});

it("正文新建在资源保全后传递原库作用域，保全过程换库时不提交正文", async () => {
  setActiveDatabase("input.db");
  const image = await prepareContentContract("tau.test-image", {
      type: "image",
      dataVersion: 1,
      kind: "block",
      isVoid: true,
      resources: [{ path: "url", kind: "image" }],
    }),
    content = [
      {
        type: "image",
        tauContract: image.id,
        url: "~/.editor/resources/source.png",
        children: [{ type: "formatted", text: "" }],
      },
    ],
    contracts = { [image.id]: image.contract };
  let switchLibrary = false;
  invoke.mockImplementation(async command => {
    if (command === "database_generation") return "generation";
    if (command === "library_resource") {
      if (switchLibrary) setActiveDatabase("other.db");
      return `tau-resource:${"a".repeat(64)}`;
    }
    if (command === "create_content") return 7;
    throw new Error(`unexpected input command ${command}`);
  });
  expect(await createContent({ content, contracts })).toBe(7);
  expect(invoke).toHaveBeenLastCalledWith("create_content", {
    payload: expect.objectContaining({
      resourceScope: { expectedDatabaseName: "input.db", expectedGeneration: "generation" },
      content: [expect.objectContaining({ url: `tau-resource:${"a".repeat(64)}` })],
    }),
  });
  expect(content[0].url).toBe("~/.editor/resources/source.png");
  invoke.mockClear();
  switchLibrary = true;
  await expect(createContent({ content, contracts })).rejects.toThrow("DATABASE_REPLACED");
  expect(invoke.mock.calls.some(call => call[0] === "create_content")).toBe(false);
});

it("关闭正文的普通保存使用已保全资源与准确原修订，原输入不被改写", async () => {
  setActiveDatabase("input.db");
  const image = await prepareContentContract("tau.test-image", {
      type: "image",
      dataVersion: 1,
      kind: "block",
      isVoid: true,
      resources: [{ path: "url", kind: "image" }],
    }),
    content = [
      {
        type: "image",
        tauContract: image.id,
        url: "~/.editor/resources/source.png",
        children: [{ type: "formatted", text: "" }],
      },
    ],
    contracts = { [image.id]: image.contract };
  invoke.mockImplementation(async command => {
    if (command === "database_generation") return "generation";
    if (command === "library_resource") return `tau-resource:${"b".repeat(64)}`;
    if (command === "update_content") return {};
    throw new Error(`unexpected content input ${command}`);
  });
  await updateContent({
    contentId: 7,
    content,
    contracts,
    count: 0,
    expectedRevision: "original-revision",
    expectedDocumentId: "document",
    expectedSourceId: "source",
  });
  expect(invoke).toHaveBeenLastCalledWith("update_content", {
    payload: expect.objectContaining({
      expectedRevision: "original-revision",
      expectedDocumentId: "document",
      expectedSourceId: "source",
      expectedGeneration: "generation",
      expectedDatabaseName: "input.db",
      content: [expect.objectContaining({ url: `tau-resource:${"b".repeat(64)}` })],
    }),
  });
  expect(content[0].url).toBe("~/.editor/resources/source.png");
});

it("主库命令使用同一捕获候选的正文、契约和状态，不混入调用方较晚的数据", async () => {
  const paragraph = await prepareContentContract("tau.paragraph", {
    type: "paragraph",
    kind: "block",
    dataVersion: 1,
  });
  const doc = await createNodeDocument(
    { documentId: "body", baselineId: "baseline", epoch: 0 },
    {
      title: "",
      bannerBg: "",
      bannerPosition: "center",
      content: [
        {
          type: "paragraph",
          collabId: "p",
          tauContract: paragraph.id,
          children: [{ type: "formatted", text: "原文" }],
        },
      ],
    },
    { [paragraph.id]: paragraph.contract }
  );
  const source = {
    contentId: 7,
    librarySourceId: "source",
    documentId: "body",
    revision: "observed",
  };
  const snapshot = ContentSaveSnapshot.capture(doc, source, {
      database: "",
      generation: "",
      version: 0,
    }),
    tree = new NodeTree(doc);
  let delivered:
    | (PreparedContentSnapshot & {
        documentState: { cacheReceipt?: { cacheId: string; cacheRevision: string } };
      })
    | undefined;
  invoke.mockImplementation(async (command, args) => {
    if (command !== "update_content") throw new Error("非预期命令");
    delivered = (args as { payload: NonNullable<typeof delivered> }).payload;
    return {
      ...source,
      content: delivered.content,
      contracts: delivered.contracts,
      stateHash: delivered.documentState.hash,
      revision: "committed",
      createTime: 1,
      updateTime: 2,
      count: 2,
      card: null,
    };
  });
  try {
    tree.insertText("p", 0, "后来输入", {});
    const cacheReceipt = {
      cacheId: "local:source:body:generation",
      cacheRevision: "observed-prefix",
    };
    const saving = updateContent({
      contentId: 7,
      content: [{ type: "paragraph", children: [{ text: "不应混入" }] }],
      count: 999,
      contracts: {},
      expectedRevision: "unobserved",
      snapshot,
      cacheReceipt,
    });
    cacheReceipt.cacheRevision = "later-prefix";
    await saving;
    if (!delivered) throw new Error("未收到保存载荷");
    expect(delivered.content[0].children?.[0].text).toBe("原文");
    expect(delivered.expectedRevision).toBe("observed");
    expect(delivered.documentState.cacheReceipt?.cacheRevision).toBe("observed-prefix");
    expect(delivered).not.toHaveProperty("cacheReceipt");
    const recovered = new Y.Doc({ gc: false });
    try {
      Y.applyUpdate(recovered, base64ToBytes(delivered.documentState.state));
      expect(readNodeDocument(recovered).content).toEqual(delivered.content);
    } finally {
      recovered.destroy();
    }
    await expect(updateContent({ contentId: 9, content: [], count: 0, snapshot })).rejects.toThrow(
      "CONTENT_SOURCE_CONFLICT"
    );
    await expect(
      updateContent({
        contentId: 7,
        content: [],
        count: 0,
        snapshot,
        writeContext: { database: "", generation: "different-generation", version: 0 },
      })
    ).rejects.toThrow("DATABASE_REPLACED");
    await expect(
      updateContent({ contentId: 7, content: [], count: 0, cacheReceipt })
    ).rejects.toThrow("CONTENT_STATE_CONFLICT");
  } finally {
    tree.dispose();
    doc.destroy();
  }
});

it("卡片、正文、文章、协作和日记提交使用当前插件规则，忽略调用方旧计数", async () => {
  mobileContentPlugins.install([
    definePlugin({
      id: "example.source",
      name: "源码",
      version: "1.0.0",
      editorExtensions: [
        defineEditorExtension({
          id: "example.source",
          elements: [{ type: "example.source", dataVersion: 1, kind: "block", render: () => null }],
        }),
      ],
      editorMetrics: [{ type: "example.source", textFields: ["source"] }],
    }),
  ]);
  const content = [
    { type: "example.source", source: "你好世界", children: [{ type: "formatted", text: "" }] },
  ];
  await createContent({ content, count: 999 });
  await createQuickCard({ content, count: 999 });
  await updateContent({ contentId: 1, content, count: 999 });
  await articleCreate({ title: "文章", content, count: 999 });
  await collabProjectContent({ documentId: "room", contentId: 1, content, count: 999 });
  for (const [, args] of vi.mocked(invoke).mock.calls as unknown as [
    string,
    { payload: { count: number } },
  ][]) {
    expect(args.payload.count).toBe(4);
  }
  await diaryUpsertEntry({ type: "daily", date: "2026-10-24", content: content as never });
  expect(invoke).toHaveBeenLastCalledWith("diary_upsert_entry", {
    payload: expect.objectContaining({ wordCount: 4 }),
  });
  await projectItemCreate({ projectId: 1, title: "正文", content });
  await calendarEventCreate({
    calendarId: 1,
    title: "备注",
    startDate: 1,
    allDay: true,
    detailContent: content,
  });
  for (const [command, args] of invoke.mock.calls as unknown as [
    string,
    {
      payload: {
        content?: Record<string, unknown>[];
        detailContent?: Record<string, unknown>[];
        contracts?: Record<string, unknown>;
      };
    },
  ][]) {
    if (
      ![
        "create_content",
        "create_quick_card",
        "article_create",
        "diary_upsert_entry",
        "project_item_create",
        "calendar_event_create",
      ].includes(command)
    )
      continue;
    const node = (args.payload.content ?? args.payload.detailContent)![0];
    expect(args.payload.contracts?.[String(node.tauContract)]).toMatchObject({
      type: "example.source",
      dataVersion: 1,
    });
    expect(node.source).toBe("你好世界");
  }
});

it("两种待办创建入口从编辑器准备备注契约，保留单次创建请求与单词计数", async () => {
  await todoCreateItem({ groupId: 1, title: "待办", description: "hello world" });
  await todoCreateItemRelative({
    refId: 1,
    position: "child",
    title: "待办",
    description: "hello world",
  });
  for (const [command, args] of vi.mocked(invoke).mock.calls as unknown as [
    string,
    {
      databaseName: string;
      payload: {
        descriptionCount: number;
        descriptionContent: Record<string, unknown>[];
        contracts: Record<string, unknown>;
      };
    },
  ][]) {
    if (command === "list_databases") continue;
    expect(args.databaseName).toBe("a.db");
    expect(args.payload.descriptionCount).toBe(2);
    const node = args.payload.descriptionContent[0];
    expect(node.children).toEqual([{ type: "formatted", text: "hello world" }]);
    expect(args.payload.contracts[String(node.tauContract)]).toMatchObject({
      type: "paragraph",
      dataVersion: 1,
    });
    expect(args.payload).not.toHaveProperty("description");
  }
  expect(invoke.mock.calls.filter(([command]) => command?.startsWith("todo_create_"))).toHaveLength(
    2
  );
});

it.each([false, true])(
  "待办准备正文期间切库仍提交发起库，并保留原生拒绝结果（相对创建=%s）",
  async relative => {
    const { getMobileContentKit } = await import("../editorKit");
    const catalog = await mobileContentPlugins.prepareEditorContracts(
      getMobileContentKit().extensions
    );
    let resume!: () => void;
    const waiting = new Promise<void>(resolve => {
      resume = resolve;
    });
    let entered!: () => void;
    const preparing = new Promise<void>(resolve => {
      entered = resolve;
    });
    vi.spyOn(mobileContentPlugins, "prepareEditorContracts").mockImplementationOnce(async () => {
      entered();
      await waiting;
      return catalog;
    });
    let active = "a.db";
    invoke.mockImplementation(async (command, args) => {
      if (command === "list_databases") return { activeDatabase: active };
      if ((args as { databaseName: string }).databaseName !== active)
        throw new Error("CONTENT_SOURCE_CONFLICT");
      throw new Error("不应写入新资料库");
    });
    const request = relative
      ? todoCreateItemRelative({ refId: 1, position: "child", title: "待办", description: "正文" })
      : todoCreateItem({ groupId: 1, title: "待办", description: "正文" });
    const rejected = expect(request).rejects.toThrow("CONTENT_SOURCE_CONFLICT");
    await preparing;
    active = "b.db";
    resume();
    await rejected;
    expect(invoke).toHaveBeenLastCalledWith(
      relative ? "todo_create_item_relative" : "todo_create_item",
      expect.objectContaining({ databaseName: "a.db" })
    );
  }
);

it("空待办备注不创建正文", async () => {
  await todoCreateItem({ groupId: 1, title: "待办", description: "  " });
  expect(invoke).toHaveBeenCalledWith(
    "todo_create_item",
    expect.objectContaining({
      payload: expect.objectContaining({ descriptionContent: undefined, contracts: undefined }),
    })
  );
});

it("日程新建与修改的备注也在提交边界重算", async () => {
  const { calendarEventCreate, calendarEventUpdate, calendarUpdateRecurringEvent } =
    await import("../tauri");
  setActiveDatabase("calendar.db");
  invoke.mockImplementation(async command =>
    command === "database_generation" ? "calendar-generation" : { id: 1 }
  );
  const payload = {
    calendarId: 1,
    title: "日程",
    startDate: 1,
    allDay: true,
    detailContent: [{ type: "paragraph", children: [{ text: "hello world" }] }],
    detailContentCount: 999,
  };
  await calendarEventCreate(payload);
  await calendarEventUpdate({ ...payload, id: 1 });
  await calendarUpdateRecurringEvent({
    masterId: 1,
    occurrenceDate: 1,
    scope: "this",
    event: { ...payload, id: 1 },
  });

  const writes = vi
    .mocked(invoke)
    .mock.calls.filter(([command]) => command !== "database_generation");
  for (const [, args] of writes as unknown as [
    string,
    {
      payload: {
        detailContentCount?: number;
        event?: { detailContentCount?: number; resourceScope?: unknown };
      };
    },
  ][]) {
    const event = args.payload.event ?? args.payload;
    expect(event.detailContentCount).toBe(2);
    if (args.payload.event)
      expect(args.payload.event.resourceScope).toEqual({
        expectedDatabaseName: "calendar.db",
        expectedGeneration: "calendar-generation",
      });
  }
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiToolExecutionContext } from "@tau/ai/contracts";
import { setActiveDatabase } from "../../database-runtime";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  getContentDetail: vi.fn(),
  updateContent: vi.fn(),
  collabGetBinding: vi.fn(),
  readImageResource: vi.fn(),
  docTasksList: vi.fn(),
  aiSqlQuery: vi.fn(),
  aiHttpFetch: vi.fn(),
  todoAssistantGroups: vi.fn(),
  todoAssistantGroupPreview: vi.fn(),
  todoAssistantChange: vi.fn(),
  todoDeleteGroup: vi.fn(),
  todoGetItemById: vi.fn(),
  todoUpdateOccurrenceOverride: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

vi.mock("../../tauri", () => ({
  getContentDetail: mocks.getContentDetail,
  updateContent: mocks.updateContent,
  collabGetBinding: mocks.collabGetBinding,
  readImageResource: mocks.readImageResource,
  docTasksList: mocks.docTasksList,
  aiSqlQuery: mocks.aiSqlQuery,
  aiHttpFetch: mocks.aiHttpFetch,
  todoAssistantGroups: mocks.todoAssistantGroups,
  todoAssistantGroupPreview: mocks.todoAssistantGroupPreview,
  todoAssistantChange: mocks.todoAssistantChange,
  todoDeleteGroup: mocks.todoDeleteGroup,
  todoGetItemById: mocks.todoGetItemById,
  todoUpdateOccurrenceOverride: mocks.todoUpdateOccurrenceOverride,
}));

vi.mock("../../../features/calendar/cache", () => ({ invalidateCalendarQueries: vi.fn() }));
vi.mock("../../../router/query/PageQueryProvider", () => ({
  getQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

import {
  clearContentEditCaches,
  findContentRangesInSnapshot,
  loadContentSnapshot,
  undoContentEdit,
} from "../contentEditEngine";
import { AiToolRegistry, type AiToolApprovalChoice } from "@tau/ai/tools";
import { decodeTauMarkdown, encodeTauMarkdown } from "@tau/markdown";
import { mobileMarkdown } from "../../editorMarkdown";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { mobileContentPlugins } from "../../../app/plugins/content";
import { getMobileContentKit } from "../../editorKit";
import { getContentMarkdownTool } from "../readTools";
import { applyContentEditOperationsTool, getContentApprovalPlan } from "../contentEditTools";
import {
  clearReadImagePreviewCache,
  getReadImagePreview,
  httpFetchTool,
  inspectHttpTarget,
  maskHttpHeaderValue,
  readImageTool,
} from "../networkTools";
import {
  manageTaskDirectoryTool,
  manageTaskRelationTool,
  undoTaskOperationTool,
} from "../taskCompletionTools";
import { describeRecurrenceRule, formatReminderOffsets } from "../taskLabels";
import { setTodoCompletedTool } from "../taskTools";
import {
  clearTaskOperationLog,
  recordTaskOperation,
  releaseTaskOperationCache,
  listTaskOperations,
} from "../taskOperationLog";

const makeCtx = (model?: AiToolExecutionContext["model"]): AiToolExecutionContext => ({
  session: { databaseName: "batch2.db", sessionId: "s-1" },
  runId: "r-1",
  executionId: "e-1",
  toolCallId: "tc-1",
  signal: new AbortController().signal,
  operationId: "op-1",
  ...(model ? { model } : {}),
});

beforeEach(() => {
  vi.clearAllMocks();
  setActiveDatabase("batch2.db");
  clearContentEditCaches();
  clearTaskOperationLog();
  clearReadImagePreviewCache();
  mocks.invoke.mockResolvedValue("gen-1");
  mocks.collabGetBinding.mockResolvedValue(null);
  mocks.aiSqlQuery.mockResolvedValue({ columns: [], rows: [], rowCount: 0, truncated: false });
});

describe("contentEditEngine & apply_content_edit_operations 契约", () => {
  const para = (text: string) => ({ type: "paragraph", children: [{ type: "formatted", text }] });

  const tool = applyContentEditOperationsTool;
  const version = { librarySourceId: "lib", documentId: "doc", revision: "r1", contracts: {} };
  const full = { kind: "full-document" };
  const insert = { op: "insert", locator: full, position: "start", text: "前言" };

  function runEdit(
    input: Record<string, unknown>,
    approve: () => AiToolApprovalChoice = () => "allow"
  ) {
    const registry = new AiToolRegistry();
    const { execute, ...spec } = tool;
    registry.register(
      { ...spec, id: tool.name, executionIdentity: "mobile", sourceId: "host" },
      (args, ctx) => execute(args as Record<string, unknown>, ctx)
    );
    return registry.capture([tool.name]).execute(tool.name, input, makeCtx(), {
      interactionMode: "host",
      approve: async () => approve(),
    });
  }

  it("审批表格样式修改时保留单元格和其他列，撤销恢复原标题与列样式", async () => {
    const catalog = await mobileContentPlugins.prepareEditorContracts(
      getMobileContentKit().extensions
    );
    const original = await catalog.repairDocument([
      {
        type: "table",
        collabId: "table-a",
        colColors: ["blue", null],
        children: [
          {
            type: "table-row",
            children: ["名称", "数量"].map(text => ({
              type: "table-cell",
              children: [{ type: "formatted", text }],
            })),
          },
        ],
      },
    ]);
    let stored = { ...version, ...original, contentId: 42 };
    mocks.getContentDetail.mockImplementation(async () => stored);
    mocks.updateContent.mockImplementation(async payload => {
      stored = {
        ...stored,
        content: payload.content,
        contracts: payload.contracts,
        revision: "r2",
      };
      return stored;
    });
    const snapshot = JSON.parse(
      (await getContentMarkdownTool.execute({ contentId: 42 }, makeCtx())).content
    );
    const [table] = decodeTauMarkdown(snapshot.markdown, { processor: mobileMarkdown }).content;
    const style = {
      headerRow: false,
      headerCol: true,
      colColors: ["blue", "green"],
      align: [null, "right"],
    };
    const result = await runEdit({
      snapshotId: snapshot.snapshotId,
      operations: [
        {
          op: "replace",
          locator: { kind: "block-id", blockId: "table-a" },
          text: encodeTauMarkdown([{ ...table, ...style }], {
            processor: mobileMarkdown,
            fragment: true,
          }),
        },
      ],
    });
    const applied = JSON.parse(result.content);
    expect(applied, result.content).toMatchObject({ success: true });
    expect(stored.content).toEqual([{ ...original.content[0], ...style }]);
    expect(await undoContentEdit(applied.undoToken, false)).toMatchObject({ ok: true });
    expect(stored.content).toEqual(original.content);
  });

  it("续读绑定原文快照，重读期间正文变化也不会把两个版本拼在一起", async () => {
    const catalog = await mobileContentPlugins.prepareEditorContracts(
      getMobileContentKit().extensions
    );
    const original = await catalog.repairDocument([para("分段🙂".repeat(5_000) + "末段原文")]);
    mocks.getContentDetail.mockResolvedValue({ ...version, ...original, contentId: 42 });
    const read = async (args: Record<string, unknown>) =>
      JSON.parse(
        (await getContentMarkdownTool.execute({ contentId: 42, ...args }, makeCtx())).content
      );
    const first = await read({});
    expect(first.truncated).toBe(true);
    const snapshotId = first.snapshotId;
    mocks.getContentDetail.mockResolvedValue({
      ...version,
      contentId: 42,
      content: [para("新版本")],
    });
    expect(await read({ contentId: 43, snapshotId })).toMatchObject({
      errorCode: "SNAPSHOT_EXPIRED",
    });
    let page = first;
    let content = page.markdown;
    while (page.nextRange) {
      page = await read({ snapshotId, range: page.nextRange });
      expect(page.snapshotId).toBe(snapshotId);
      expect(page.range[0]).toBe(content.length);
      expect(page.markdown.length).toBeGreaterThan(0);
      content += page.markdown;
    }
    expect(content.length).toBe(first.totalLength);
    expect(content).toContain("末段原文");
    expect(content).not.toContain("新版本");
  });

  it("支持快照查找（exact/normalized/fuzzy + 上下文消歧）、dryRun 预演、提交与冲突校验撤销", async () => {
    const catalog = await mobileContentPlugins.prepareEditorContracts(
      getMobileContentKit().extensions
    );
    const original = await catalog.repairDocument([
      para("第一段：同步策略采用全量覆盖。"),
      para("第二段：同步策略需要支持块级合并，避免丢改动。"),
      para("第三段：离线缓存保留本地草稿。"),
    ]);
    let stored: unknown[] = original.content;
    let revision = "r1";
    mocks.getContentDetail.mockImplementation(async (id: number) => ({
      ...version,
      contracts: original.contracts,
      revision,
      contentId: id,
      content: stored,
    }));
    mocks.updateContent.mockImplementation(async payload => {
      stored = payload.content;
      revision = "r2";
      return { ...version, ...payload, revision };
    });

    const snap = await loadContentSnapshot("batch2.db", 42);
    const exact = findContentRangesInSnapshot(snap, {
      queryText: "同步策略",
      beforeHint: "第二段",
    });
    expect(exact).toHaveLength(2);
    expect(exact[0].before).toContain("第二段");

    const normalized = findContentRangesInSnapshot(snap, {
      queryText: "同步策略采用全量覆盖",
      matchMode: "normalized",
    });
    expect(normalized.length).toBeGreaterThanOrEqual(1);

    const dry = JSON.parse(
      (
        await applyContentEditOperationsTool.execute(
          {
            snapshotId: snap.id,
            dryRun: true,
            operations: [
              {
                op: "replace",
                locator: { kind: "match-id", matchId: exact[0].matchId },
                text: "增量合并策略",
              },
            ],
          },
          makeCtx()
        )
      ).content
    );
    expect(dry).toMatchObject({ success: true, dryRun: true });
    expect(dry.hunks).toHaveLength(1);
    expect(mocks.updateContent).not.toHaveBeenCalled();

    const applied = JSON.parse(
      (
        await runEdit({
          snapshotId: snap.id,
          operations: [
            {
              op: "replace",
              locator: { kind: "match-id", matchId: exact[0].matchId },
              text: "增量合并策略",
              reason: "改写第二段策略词",
            },
          ],
        })
      ).content
    );
    expect(applied).toMatchObject({ success: true, hunkCount: 1 });
    expect(mocks.getContentDetail).toHaveBeenCalledWith(
      42,
      expect.objectContaining({ database: "batch2.db", generation: "gen-1" })
    );
    expect(mocks.updateContent.mock.calls[0][0]).toMatchObject({
      expectedRevision: "r1",
      expectedDocumentId: "doc",
      expectedSourceId: "lib",
      writeContext: { database: "batch2.db", generation: "gen-1" },
    });
    expect(JSON.stringify(stored)).toContain("增量合并策略");

    // 模拟用户在 AI 改写之后再次手动编辑正文
    const userEdited = [
      para("第一段：用户已手动修改此处。"),
      para("第二段：增量合并策略需要支持块级合并，避免丢改动。"),
      para("第三段：离线缓存保留本地草稿。"),
    ];
    stored = userEdited;
    revision = "r3";

    const blockedUndo = await undoContentEdit(applied.undoToken, false);
    expect(blockedUndo.ok).toBe(false);
    if (!blockedUndo.ok) expect(blockedUndo.conflict).toBe(true);
    expect(stored).toBe(userEdited);

    stored = [para("用户又编辑了一次")];
    revision = "r4";
    expect(await undoContentEdit(applied.undoToken, true)).toMatchObject({
      ok: false,
      conflict: true,
    });
    const forcedUndo = await undoContentEdit(applied.undoToken, true);
    expect(forcedUndo.ok).toBe(true);
    expect(mocks.updateContent.mock.calls.at(-1)?.[0]).toMatchObject({
      expectedRevision: "r4",
      expectedDocumentId: "doc",
      expectedSourceId: "lib",
      contracts: original.contracts,
    });
    expect(stored).toEqual(original.content);
    expect(JSON.stringify(stored)).toContain("第二段：同步策略需要支持块级合并");
  });

  it("baseHash 漂移或改写比例超 50% 时强制审批并禁止会话免询问", async () => {
    let stored: unknown[] = [para("短文第一段。"), para("短文第二段。")];
    mocks.getContentDetail.mockImplementation(async (id: number) => ({
      ...version,
      contentId: id,
      content: stored,
    }));
    const snap = await loadContentSnapshot("batch2.db", 99);

    const largeDecision = await applyContentEditOperationsTool.approvalPolicy?.(
      {
        snapshotId: snap.id,
        operations: [
          {
            op: "replace",
            locator: { kind: "full-document" },
            text: "<!-- tau-markdown:1 -->\n```tau-md\n全新整篇内容重写。\n```",
          },
        ],
      },
      makeCtx()
    );
    expect(largeDecision).toMatchObject({ forceAsk: true, allowSession: false });

    // 改底层内容触发 baseHash 漂移
    stored = [para("别人刚刚改过这篇内容。"), para("短文第一段。")];
    const match = findContentRangesInSnapshot(snap, { queryText: "短文第一段" })[0];
    const ctx = { ...makeCtx(), executionId: "second" };
    const input = {
      snapshotId: snap.id,
      operations: [
        { op: "replace", locator: { kind: "match-id", matchId: match.matchId }, text: "微调" },
      ],
    };
    const latest = await loadContentSnapshot("batch2.db", 99);
    const forged = await tool.approvalPolicy?.({ ...input, baseHash: latest.hash }, ctx);
    expect(JSON.parse(forged?.blockedResult?.content ?? "{}")).toMatchObject({
      errorCode: "BASE_HASH_CONFLICT",
    });
    const driftDecision = await tool.approvalPolicy?.(input, ctx);
    expect(driftDecision).toMatchObject({ forceAsk: true, allowSession: false });
    const baseline = structuredClone(stored);
    mocks.updateContent.mockImplementation(async payload => {
      stored = payload.content;
      return { ...version, contentId: 99, content: stored };
    });
    const applied = JSON.parse((await tool.execute(input, ctx)).content);
    expect(applied.beforeHash).toBe(latest.hash);
    expect(JSON.stringify(stored)).toContain("别人刚刚改过这篇内容。");
    expect(await undoContentEdit(applied.undoToken)).toEqual({ ok: true });
    expect(stored).toEqual(baseline);

    const dryDecision = await applyContentEditOperationsTool.approvalPolicy?.(
      {
        snapshotId: snap.id,
        dryRun: true,
        operations: [{ op: "replace", locator: { kind: "full-document" }, text: "仅预演" }],
      },
      makeCtx()
    );
    expect(dryDecision).toMatchObject({ skipApproval: true });
  });

  it("协作共享正文拒绝 AI 改写；审批停留期间新发生的并发漂移会中止写入", async () => {
    let stored: unknown[] = [para("原始正文一段。"), para("原始正文二段。")];
    mocks.getContentDetail.mockImplementation(async (id: number) => ({
      ...version,
      contentId: id,
      content: stored,
    }));
    const snap = await loadContentSnapshot("batch2.db", 77);
    const match = findContentRangesInSnapshot(snap, { queryText: "原始正文一段" })[0];

    // 1. 协作共享正文拦截
    mocks.collabGetBinding.mockResolvedValueOnce({ documentId: "doc-shared", contentId: 77 });
    const collabRes = JSON.parse(
      (
        await runEdit({
          snapshotId: snap.id,
          operations: [
            { op: "replace", locator: { kind: "match-id", matchId: match.matchId }, text: "改写" },
          ],
        })
      ).content
    );
    expect(collabRes).toMatchObject({ success: false, errorCode: "COLLAB_DOCUMENT_READ_ONLY" });
    expect(mocks.updateContent).not.toHaveBeenCalled();

    // 2. 审批预演时未漂移，审批等待期间后台同步改了正文 -> 执行期拒绝覆盖
    const ctx = makeCtx();
    const policy = await applyContentEditOperationsTool.approvalPolicy?.(
      {
        snapshotId: snap.id,
        operations: [
          { op: "replace", locator: { kind: "match-id", matchId: match.matchId }, text: "改写" },
        ],
      },
      ctx
    );
    expect(policy).toEqual({ allowSession: true });

    stored = [para("审批等待期间外部同步改写了这段内容。"), para("原始正文二段。")];
    const raceRes = JSON.parse(
      (
        await applyContentEditOperationsTool.execute(
          {
            snapshotId: snap.id,
            operations: [
              {
                op: "replace",
                locator: { kind: "match-id", matchId: match.matchId },
                text: "改写",
              },
            ],
          },
          ctx
        )
      ).content
    );
    expect(raceRes).toMatchObject({ success: false, errorCode: "BASE_HASH_CONFLICT" });
    expect(mocks.updateContent).not.toHaveBeenCalled();
  });
  it("预演失败、拒绝与取消不留下执行凭据，只有 target 时也能识别审批期间修订冲突", async () => {
    const ctx = makeCtx();
    const input = { target: { contentId: 42 }, operations: [insert] };
    const detail = { ...version, contentId: 42, content: [para("原始段落")] };
    mocks.getContentDetail.mockResolvedValue(detail).mockRejectedValueOnce(new Error("读取失败"));
    expect(JSON.parse((await runEdit(input)).content)).toMatchObject({
      errorCode: "EDIT_PREVIEW_FAILED",
    });
    expect(JSON.parse((await tool.execute(input, ctx)).content)).toMatchObject({
      errorCode: "APPROVAL_EXPIRED",
    });
    await expect(runEdit(input, () => "deny")).rejects.toMatchObject({ code: "AI_TOOL_DENIED" });
    expect(getContentApprovalPlan(ctx.executionId, ctx.session.databaseName)).toBeUndefined();
    const controller = new AbortController();
    await tool.approvalPolicy?.(input, { ...ctx, signal: controller.signal });
    controller.abort();
    expect(getContentApprovalPlan(ctx.executionId, ctx.session.databaseName)).toBeUndefined();
    const race = await runEdit(input, () => {
      mocks.getContentDetail.mockResolvedValue({ ...detail, revision: "r2" });
      return "allow";
    });
    expect(JSON.parse(race.content)).toMatchObject({ errorCode: "BASE_HASH_CONFLICT" });
    expect(mocks.updateContent).not.toHaveBeenCalled();
  });

  it("开头插入保留特殊块身份与契约，新增段落绑定有效契约，卡片标题取真实正文", async () => {
    const old = await prepareContentContract("missing.plugin", {
      type: "missing.source",
      dataVersion: 1,
      kind: "block",
      isVoid: true,
    });
    const block = {
      type: "missing.source",
      tauContract: old.id,
      collabId: "unavailable",
      source: "重要数据",
      children: [{ type: "formatted", text: "" }],
    };
    const detail = {
      ...version,
      contentId: 42,
      content: [block, para("真实标题")],
      contracts: { [old.id]: old.contract },
    };
    mocks.getContentDetail.mockResolvedValue(detail);
    mocks.aiSqlQuery.mockResolvedValue({ rows: [{ type: "card", id: 1, title: "" }] });
    mocks.updateContent.mockImplementation(async payload => ({
      ...detail,
      ...payload,
      revision: "r2",
    }));
    const read = JSON.parse(
      (await getContentMarkdownTool.execute({ contentId: 42 }, makeCtx())).content
    );
    expect(read.entity.title).toBe("真实标题");
    const result = await runEdit({ snapshotId: read.snapshotId, operations: [insert] });
    expect(JSON.parse(result.content)).toMatchObject({ success: true });
    const { content, contracts } = mocks.updateContent.mock.calls[0][0];
    expect(content[1]).toEqual(block);
    expect(contracts[old.id]).toEqual(old.contract);
    expect(contracts[content[0].tauContract]).toMatchObject({ type: "paragraph" });
    expect(content[0].children).toMatchObject([{ text: "前言" }]);
    expect(content[0].collabId).toEqual(expect.any(String));
  });

  it("拒绝越界坐标、错误位置与已有正文降级，空文档可从普通 Markdown 写入", async () => {
    const target = { contentId: 42 };
    const replace = { op: "replace", locator: full, text: "## 标题" };
    mocks.getContentDetail.mockResolvedValue({ ...version, ...target, content: [para("原文")] });
    for (const [op, code] of [
      [replace, "FORMAT_REQUIRED"],
      [{ ...insert, position: "before" }, "INVALID_POSITION"],
      [
        {
          ...replace,
          locator: {
            kind: "markdown-range",
            start: { line: 140, ch: 0 },
            end: { line: 140, ch: 2 },
          },
        },
        "INVALID_LOCATOR",
      ],
    ] as const) {
      const res = await runEdit({ target, operations: [op] });
      expect(JSON.parse(res.content)).toMatchObject({ errorCode: code });
    }
    expect(mocks.updateContent).not.toHaveBeenCalled();
    mocks.getContentDetail.mockResolvedValue({ ...version, ...target, content: [para("")] });
    mocks.updateContent.mockImplementation(async payload => ({
      ...version,
      ...payload,
      revision: "r2",
    }));
    const res = await runEdit({ target, operations: [replace] });
    expect(JSON.parse(res.content)).toMatchObject({ success: true });
    expect(mocks.updateContent.mock.calls[0][0].content[0]).toMatchObject({ type: "header" });
  });
});

describe("taskCompletionTools & taskOperationLog 契约", () => {
  it("禁止修改或删除系统清单，删除自定义清单返回受影响数量", async () => {
    mocks.todoAssistantGroups.mockResolvedValue([
      { id: 1, title: "收集箱", isSystem: true, isArchived: false },
      { id: 2, title: "临时清单", isSystem: false, isArchived: false },
    ]);
    mocks.todoDeleteGroup.mockResolvedValue(3);

    const sysErr = JSON.parse(
      (
        await manageTaskDirectoryTool.execute(
          { kind: "todo-list", action: "delete", id: "1" },
          makeCtx()
        )
      ).content
    );
    expect(sysErr).toMatchObject({ success: false, errorCode: "DIRECTORY_READ_ONLY" });
    expect(mocks.todoDeleteGroup).not.toHaveBeenCalled();

    mocks.todoAssistantGroupPreview.mockResolvedValue({
      title: "临时清单",
      count: 3,
      revision: "preview-v1",
    });
    const ctx = makeCtx();
    await manageTaskDirectoryTool.approvalPolicy?.(
      { kind: "todo-list", action: "delete", id: "2" },
      ctx
    );
    const deleted = JSON.parse(
      (await manageTaskDirectoryTool.execute({ kind: "todo-list", action: "delete", id: "2" }, ctx))
        .content
    );
    expect(deleted).toMatchObject({ success: true, removedItems: 3 });
  });

  it("只给关联 ID 也能还原待办和笔记两端，错配的待办不能解除关联", async () => {
    const rows = [{ todo_id: 5, content_id: 18, todo_title: "待办", title: "关联笔记" }];
    mocks.aiSqlQuery
      .mockResolvedValueOnce({ rows })
      .mockResolvedValueOnce({ rows })
      .mockResolvedValueOnce({ rows: [{ id: 31, type: "article", title: "文章" }] });
    const input = { action: "detach_note", linkId: 9 };
    const wrong = await manageTaskRelationTool.execute({ ...input, todoId: 6 }, makeCtx());
    expect(JSON.parse(wrong.content)).toMatchObject({ errorCode: "RELATION_NOT_FOUND" });
    expect(mocks.todoAssistantChange).not.toHaveBeenCalled();
    const result = await manageTaskRelationTool.execute(input, makeCtx());
    expect(JSON.parse(result.content)).toMatchObject({
      success: true,
      todo: { id: 5 },
      note: { contentId: 18, id: 31, type: "article" },
    });
  });

  it("undo_task_operation 校验修订防覆盖手工改动，且不可重复撤销", async () => {
    const rec = recordTaskOperation({
      databaseName: "batch2.db",
      generation: "gen-1",
      toolName: "update_todo",
      kind: "todo",
      entityId: 10,
      title: "新标题",
      summary: "修改待办标题",
      undo: {
        entityId: 10,
        expectedRevision: "a".repeat(64),
        before: { type: "restore_todo", reminders: [] },
      },
    });
    const undo = async () =>
      JSON.parse(
        (await undoTaskOperationTool.execute({ operationId: rec.operationId }, makeCtx())).content
      );
    mocks.invoke.mockResolvedValueOnce("replaced");
    expect(await undo()).toMatchObject({ success: false, errorCode: "OPERATION_NOT_FOUND" });
    expect(mocks.todoAssistantChange).not.toHaveBeenCalled();
    mocks.todoAssistantChange.mockRejectedValueOnce("UNDO_CONFLICT: 已改变");
    expect(await undo()).toMatchObject({ success: false, errorCode: "UNDO_CONFLICT" });
    expect(rec.undone).toBe(false);
    mocks.todoAssistantChange.mockResolvedValueOnce(null);
    const [first, second] = await Promise.all([undo(), undo()]);
    expect(first).toMatchObject({ success: true, operationId: rec.operationId });
    expect(second).toMatchObject({ success: false, errorCode: "UNDO_CONFLICT" });
    expect(await undo()).toMatchObject({ success: false, errorCode: "ALREADY_UNDONE" });
  });

  it("重开资料库后仅恢复同代次的有效实例回执，忽略损坏记录", () => {
    const scope = { database: "batch2.db", generation: "gen-1", version: 0 };
    const record = recordTaskOperation({
      databaseName: scope.database,
      generation: scope.generation,
      toolName: "update_todo_occurrence",
      kind: "recurrence",
      entityId: 4,
      title: "晨练",
      summary: "改期",
      undo: {
        type: "restore_occurrence",
        entityId: 4,
        expectedRevision: "901",
        before: {
          seriesId: "weekly",
          occurrenceDate: "2026-12-10",
          beforeState: { completedAt: 123456, skipped: false },
        },
      },
    });
    const key = Object.keys(localStorage).find(key =>
      localStorage.getItem(key)?.includes(record.operationId)
    );
    const raw = key ? localStorage.getItem(key) : null;
    if (!key || !raw) throw new Error("未持久化实例回执");
    const saved = JSON.parse(raw)[0];
    const corrupt = structuredClone(saved);
    corrupt.undo.before.beforeState.completedAt = "坏数据";
    localStorage.setItem(
      key,
      JSON.stringify([null, { ...saved, generation: "old" }, corrupt, saved])
    );
    releaseTaskOperationCache(scope.database);
    expect(listTaskOperations(scope)).toEqual([record]);
    expect(listTaskOperations({ ...scope, generation: "gen-2" })).toEqual([]);
  });

  it("提醒偏移保留非整小时的分钟数", () => {
    expect(formatReminderOffsets([90 * 60_000])).toContain("90");
  });

  it("describeRecurrenceRule 稳定翻译常见重复规律", () => {
    expect(describeRecurrenceRule({ type: "daily", interval: 1 })).toBe("每天");
    expect(describeRecurrenceRule({ type: "weekly", interval: 1, weekdays: [1, 4] })).toBe(
      "每周（周一、周四）"
    );
    expect(describeRecurrenceRule({ type: "weekdays", excludeHolidays: true })).toBe(
      "每个工作日 · 跳过节假日"
    );
  });

  it("正文待办完成记录来源与回执，并可通过 undo_task_operation 还原勾选状态", async () => {
    mocks.docTasksList.mockResolvedValue([
      {
        contentId: 88,
        taskId: "t-1",
        title: "核对移动端协作守卫",
        checked: false,
        sourceKind: "article",
        sourceId: "12",
        sourceTitle: "发布清单",
      },
    ]);
    const snapshot = {
      entityId: 88,
      expectedRevision: "f".repeat(64),
      before: { type: "restore_doc_task", task_id: "t-1", fields: { checked: false } },
    };
    mocks.todoAssistantChange
      .mockResolvedValueOnce({ value: true, undo: snapshot })
      .mockResolvedValueOnce(null);

    const completed = JSON.parse(
      (await setTodoCompletedTool.execute({ taskRef: "doc:88:t-1", completed: true }, makeCtx()))
        .content
    );
    expect(completed).toMatchObject({
      success: true,
      item: {
        title: "核对移动端协作守卫",
        source: "document",
        sourceKind: "article",
        sourceId: "12",
        sourceTitle: "发布清单",
        completed: true,
      },
    });

    const undone = JSON.parse(
      (await undoTaskOperationTool.execute({ operationId: completed.operationId }, makeCtx()))
        .content
    );
    expect(undone).toMatchObject({ success: true, restoredKind: "doc-task" });
    expect(mocks.todoAssistantChange).toHaveBeenLastCalledWith(
      "undo",
      { undo: snapshot, checkOnly: false },
      expect.objectContaining({ database: "batch2.db", generation: "gen-1" })
    );
  });
});

describe("http_fetch & read_image 安全边界与视觉输入契约", () => {
  it("http_fetch 按方法与域名区分审批范围，拦截本机与内网地址且不触发原生请求", async () => {
    expect(inspectHttpTarget("http://127.0.0.1:8080/health")).toMatchObject({
      ok: false,
      code: "BLOCKED_HOST",
    });
    expect(inspectHttpTarget("http://192.168.1.10/api")).toMatchObject({
      ok: false,
      code: "BLOCKED_HOST",
    });
    expect(inspectHttpTarget("http://localhost:3000")).toMatchObject({
      ok: false,
      code: "BLOCKED_HOST",
    });
    expect(inspectHttpTarget("file:///etc/passwd")).toMatchObject({
      ok: false,
      code: "INVALID_URL",
    });

    const getPolicy = await httpFetchTool.approvalPolicy?.(
      { url: "https://api.github.com/repos/tau/editor", method: "GET" },
      makeCtx()
    );
    expect(getPolicy).toEqual({ scopeKey: "GET:https://api.github.com", allowSession: true });

    const postPolicy = await httpFetchTool.approvalPolicy?.(
      { url: "https://api.github.com/repos/tau/editor", method: "POST", body: "{}" },
      makeCtx()
    );
    expect(postPolicy).toEqual({ allowSession: false, forceAsk: true });

    const blockedPolicy = await httpFetchTool.approvalPolicy?.(
      { url: "http://127.0.0.1:9000/secret" },
      makeCtx()
    );
    expect(blockedPolicy).toEqual({ skipApproval: true });

    const blockedRes = JSON.parse(
      (await httpFetchTool.execute({ url: "http://127.0.0.1:9000/secret" }, makeCtx())).content
    );
    expect(blockedRes).toMatchObject({ success: false, errorCode: "BLOCKED_HOST" });
    expect(mocks.aiHttpFetch).not.toHaveBeenCalled();

    const maskedAuth = maskHttpHeaderValue("Authorization", "Bearer sk-1234567890");
    expect(maskedAuth).toContain("••••");
    expect(maskedAuth).not.toContain("sk-1234567890");
    expect(maskHttpHeaderValue("Accept", "application/json")).toBe("application/json");
  });

  it("远程读图授权隔离协议与端口，fc/fd 开头的域名不会被当成 IPv6 内网地址", async () => {
    const registry = new AiToolRegistry();
    const { execute, ...spec } = readImageTool;
    registry.register(
      { ...spec, id: spec.name, executionIdentity: "mobile", sourceId: "host" },
      (args, ctx) => execute(args as Record<string, unknown>, ctx)
    );
    const tools = registry.capture([spec.name]);
    const run = (path: string, choice: AiToolApprovalChoice) =>
      tools.execute(spec.name, { path }, makeCtx(), {
        interactionMode: "host",
        approve: async () => choice,
      });
    mocks.aiHttpFetch.mockResolvedValueOnce({ status: 404 }).mockResolvedValueOnce({ status: 404 });
    await run("https://fc.example/a.png", "allow-session");
    await run("https://fc.example/b.png", "deny");
    for (const origin of ["http://fc.example", "https://fc.example:8443", "https://fd.example"]) {
      await expect(run(origin + "/a.png", "deny")).rejects.toMatchObject({
        code: "AI_TOOL_DENIED",
      });
    }
    expect(mocks.aiHttpFetch.mock.calls.map(([request]) => request.url)).toEqual([
      "https://fc.example/a.png",
      "https://fc.example/b.png",
    ]);
    for (const path of ["~/.editor/resources/a.png", "data:image/png;base64,iVBORw0KGgo="]) {
      expect(await readImageTool.approvalPolicy?.({ path }, makeCtx())).toEqual({
        skipApproval: true,
      });
    }
    expect(inspectHttpTarget("https://[fc00::1]/")).toMatchObject({
      ok: false,
      code: "BLOCKED_HOST",
    });
  });

  it("内联和远程图片声明与真实字节不符时都拒绝送入模型", async () => {
    const bodyBase64 = btoa("<svg/>");
    mocks.aiHttpFetch.mockResolvedValueOnce({
      status: 200,
      headers: [["Content-Type", "image/png"]],
      bodyBase64,
      byteLength: 6,
    });
    for (const path of [
      "https://example.com/a.png",
      "data:image/png;base64," + bodyBase64,
      "data:image/gif;base64,iVBORw0KGgo=",
    ]) {
      const result = await readImageTool.execute({ path }, makeCtx());
      expect(JSON.parse(result.content)).toMatchObject({
        success: false,
        errorCode: "UNSUPPORTED_FORMAT",
      });
      expect(result.modelContent).toBeUndefined();
    }
  });

  it("read_image 非视觉模型直接拦截不发请求；视觉模型返回多模态图片块；拒绝 SVG", async () => {
    const textOnly = makeCtx({ id: "deepseek-chat", name: "DeepSeek V3", input: ["text"] });
    const registry = new AiToolRegistry();
    const { execute, ...spec } = readImageTool;
    registry.register(
      { ...spec, id: spec.name, executionIdentity: "mobile", sourceId: "host" },
      (raw, ctx) => execute(raw as Record<string, unknown>, ctx)
    );
    const noVision = JSON.parse(
      (
        await registry
          .capture([spec.name])
          .execute(spec.name, { path: "https://example.com/a.png" }, textOnly, {
            interactionMode: "none",
          })
      ).content
    );
    expect(noVision).toMatchObject({ success: false, errorCode: "MODEL_NO_VISION" });
    expect(mocks.aiHttpFetch).not.toHaveBeenCalled();

    const tinyPng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
    const visionRes = await readImageTool.execute(
      { path: tinyPng },
      makeCtx({ id: "claude-sonnet-4", name: "Claude Sonnet 4", input: ["text", "image"] })
    );
    expect(JSON.parse(visionRes.content)).toMatchObject({
      success: true,
      mimeType: "image/png",
      source: "data-url",
      byteLength: 68,
    });
    expect(Array.isArray(visionRes.modelContent)).toBe(true);
    expect(visionRes.modelContent).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "image", mimeType: "image/png" })])
    );
    expect(visionRes.metadata).toMatchObject({
      imagePreview: expect.objectContaining({ mimeType: "image/png" }),
    });

    mocks.aiHttpFetch.mockResolvedValueOnce({
      status: 200,
      statusText: "OK",
      finalUrl: "https://cdn.example.com/logo.svg",
      headers: [["content-type", "image/svg+xml"]],
      body: "",
      bodyBase64: "PHN2Zz48L3N2Zz4=",
      byteLength: 11,
      truncated: false,
      elapsedMs: 42,
    });
    const svgRes = JSON.parse(
      (
        await readImageTool.execute(
          { path: "https://cdn.example.com/logo.svg" },
          makeCtx({ id: "claude-sonnet-4", name: "Claude Sonnet 4", input: ["text", "image"] })
        )
      ).content
    );
    expect(svgRes).toMatchObject({
      success: false,
      errorCode: "UNSUPPORTED_FORMAT",
      contentType: "image/svg+xml",
    });

    // 本机应用资源（如 generate_image 产物）通过 readImageResource 读取，metadata 不落原始 dataUrl
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
    for (const reference of [
      "~/.editor/resources/ai-image-1.png",
      "tau-resource:" + "a".repeat(64),
    ]) {
      mocks.readImageResource.mockResolvedValueOnce(pngBase64);
      const localRes = await readImageTool.execute(
        { path: reference },
        makeCtx({ id: "claude-sonnet-4", name: "Claude Sonnet 4", input: ["text", "image"] })
      );
      expect(mocks.readImageResource).toHaveBeenCalledWith(
        "batch2.db",
        reference,
        10 * 1024 * 1024
      );
      expect(JSON.parse(localRes.content)).toMatchObject({
        success: true,
        source: "local-resource",
        mimeType: "image/png",
      });
      const previewMeta = (localRes.metadata?.imagePreview ?? {}) as Record<string, unknown>;
      expect(previewMeta.resourceUrl).toBe(reference);
      expect(previewMeta.dataUrl).toBeUndefined();
      expect(getReadImagePreview(String(previewMeta.previewId))).toMatch(
        /^data:image\/png;base64,/
      );
    }
  });
});

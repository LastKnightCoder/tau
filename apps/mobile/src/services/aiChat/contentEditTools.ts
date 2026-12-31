// 正文定位与 Diff 审批改写宿主工具：
// resolve_entity_content_id、find_content_ranges、apply_content_edit_operations。

import { FIND_CONTENT_HELP, EDIT_CONTENT_HELP } from "@tau/ai/content-edit-help";
import { toolExcerpt } from "@tau/ai/tool-output";
import { captureContentWriteContext, assertContentWriteContext } from "../content-write-context";
import { rememberContentApproval, takeContentApproval } from "./contentApproval";
import * as tauri from "../tauri";
import { resolveContentOwner } from "./readTools";
import {
  commitContentEdits,
  findContentRangesInSnapshot,
  getContentSnapshot,
  loadContentSnapshot,
  planContentEdits,
  type ContentEditOperation,
  type ContentMatchMode,
} from "./contentEditEngine";
import { failure, integer, objectSchema, ok, text, type HostTool } from "./tool";

export { getContentApprovalPlan } from "./contentApproval";

const ENTITY_TYPES = ["card", "article", "project-item", "diary-moment", "diary-daily"] as const;
type ResolvableEntityType = (typeof ENTITY_TYPES)[number];

const contentTargetSchema = {
  type: "object",
  description:
    "可选编辑目标。仅接受 contents 表的 contentId（不是 cardId/articleId/projectItemId）。",
  properties: {
    contentId: {
      type: "integer",
      minimum: 1,
      description: "contents 表主键 contentId。若只有实体 ID 请先调用 resolve_entity_content_id。",
    },
  },
  additionalProperties: false,
};

function parseToolError(error: unknown, fallbackCode: string) {
  const raw = error instanceof Error ? error.message : String(error);
  const match = /^([A-Z_]+):\s*([\s\S]+)$/.exec(raw);
  return match ? failure(match[1], match[2].trim()) : failure(fallbackCode, raw);
}

export const resolveEntityContentIdTool: HostTool = {
  name: "resolve_entity_content_id",
  risk: "read",
  description:
    "在实体 ID 与正文 contentId 之间互相解析。传入 entityType + entityId 时返回该实体对应的 contentId；只传 contentId 时反查所属实体类型、ID 与标题。",
  inputSchema: objectSchema({
    entityType: {
      type: "string",
      enum: [...ENTITY_TYPES],
      description:
        "正向解析时的实体类型（card / article / project-item / diary-moment / diary-daily）。",
    },
    entityId: {
      type: "integer",
      minimum: 1,
      description: "正向解析时的实体 ID。",
    },
    contentId: {
      type: "integer",
      minimum: 1,
      description: "反向解析时的正文 contentId。",
    },
  }),
  execute: async (input, context) => {
    const entityType = text(input, "entityType") as ResolvableEntityType | undefined;
    const entityId = integer(input, "entityId");
    const contentId = integer(input, "contentId");

    try {
      if (entityType && entityId && entityId > 0) {
        const scope = await captureContentWriteContext(context.session.databaseName);
        if (entityType === "card") {
          const card = await tauri.getCardDetail(entityId, scope);
          assertContentWriteContext(scope);
          if (!card?.contentId) {
            return failure("ENTITY_NOT_FOUND", `卡片 ${entityId} 不存在或没有关联正文`);
          }
          const owner = await resolveContentOwner(context.session.databaseName, card.contentId);
          return ok({
            success: true,
            entityType,
            entityId,
            contentId: card.contentId,
            title: owner?.title ?? "",
          });
        }
        if (entityType === "article") {
          const article = await tauri.articleGet(entityId, scope);
          assertContentWriteContext(scope);
          if (!article?.contentId) {
            return failure("ENTITY_NOT_FOUND", `文章 ${entityId} 不存在或没有关联正文`);
          }
          return ok({
            success: true,
            entityType,
            entityId,
            contentId: article.contentId,
            title: article.title,
          });
        }
        if (entityType === "project-item") {
          const allItems = await tauri.projectItemList(scope);
          assertContentWriteContext(scope);
          const item = allItems.find(it => it.id === entityId);
          if (!item?.contentId) {
            return failure("ENTITY_NOT_FOUND", `项目文档 ${entityId} 不存在或没有关联正文`);
          }
          return ok({
            success: true,
            entityType,
            entityId,
            contentId: item.contentId,
            title: item.title,
          });
        }
        if (entityType === "diary-moment") {
          const { rows } = await tauri.aiSqlQuery(context.session.databaseName, {
            sql: "SELECT s.content_id AS contentId, s.diary_id AS diaryId, d.date AS date FROM diary_segments s JOIN diary_entries d ON d.id = s.diary_id WHERE s.id = :id LIMIT 1",
            params: { id: entityId },
          });
          assertContentWriteContext(scope);
          const row = rows[0] as
            | { contentId?: number; diaryId?: number; date?: string }
            | undefined;
          if (!row?.contentId) {
            return failure("ENTITY_NOT_FOUND", `日记片段 ${entityId} 不存在或没有关联正文`);
          }
          return ok({
            success: true,
            entityType,
            entityId,
            contentId: row.contentId,
            diaryId: row.diaryId,
            date: row.date,
            title: row.date ? `日记 · ${row.date}` : "",
          });
        }
        if (entityType === "diary-daily") {
          const { rows } = await tauri.aiSqlQuery(context.session.databaseName, {
            sql: "SELECT content_id AS contentId, date FROM diary_entries WHERE id = :id LIMIT 1",
            params: { id: entityId },
          });
          assertContentWriteContext(scope);
          const row = rows[0] as { contentId?: number; date?: string } | undefined;
          if (!row?.contentId) {
            return failure("ENTITY_NOT_FOUND", `日记 ${entityId} 不存在或没有关联正文`);
          }
          return ok({
            success: true,
            entityType,
            entityId,
            contentId: row.contentId,
            date: row.date,
            title: row.date ? `日记 · ${row.date}` : "",
          });
        }
        return failure("INVALID_ARGUMENTS", `不支持的实体类型：${String(entityType)}`);
      }

      if (contentId && contentId > 0) {
        const owner = await resolveContentOwner(context.session.databaseName, contentId);
        if (!owner) {
          return failure("ENTITY_NOT_FOUND", `正文 ${contentId} 未找到归属实体`);
        }
        return ok({
          success: true,
          contentId,
          entityType: owner.type,
          entityId: owner.id,
          title: owner.title,
        });
      }

      return failure(
        "INVALID_ARGUMENTS",
        "请提供 entityType + entityId（正向解析）或 contentId（反向定位）。"
      );
    } catch (error) {
      return parseToolError(error, "RESOLVE_FAILED");
    }
  },
};

export const findContentRangesTool: HostTool = {
  name: "find_content_ranges",
  risk: "read",
  description: FIND_CONTENT_HELP,
  inputSchema: objectSchema(
    {
      target: contentTargetSchema,
      snapshotId: {
        type: "string",
        description: "优先传读取正文返回的 snapshotId，在同一快照内查找",
      },
      queryText: { type: "string", description: "要定位的文本片段" },
      matchMode: {
        type: "string",
        enum: ["exact", "normalized", "fuzzy"],
        description: "匹配模式，默认 exact",
      },
      occurrence: { type: "integer", minimum: 1, description: "可选，第 N 次出现（从 1 开始）" },
      beforeHint: { type: "string", description: "可选，前文提示，用于消歧" },
      afterHint: { type: "string", description: "可选，后文提示，用于消歧" },
      maxCandidates: { type: "integer", minimum: 1, maximum: 30, description: "最大返回候选数" },
    },
    ["queryText"]
  ),
  execute: async (input, context) => {
    const queryText = text(input, "queryText") ?? "";
    if (!queryText.trim()) return failure("INVALID_ARGUMENTS", "queryText 不能为空");
    const snapshotId = text(input, "snapshotId");
    const targetObj =
      input.target && typeof input.target === "object"
        ? (input.target as { contentId?: number })
        : undefined;
    try {
      let snapshot = snapshotId
        ? getContentSnapshot(snapshotId, context.session.databaseName)
        : undefined;
      if (snapshotId && !snapshot) {
        return failure("SNAPSHOT_EXPIRED", "快照已失效或不属于当前资料库，请重读正文");
      }
      const targetContentId = targetObj?.contentId ?? snapshot?.contentId;
      if (!targetContentId || !Number.isSafeInteger(targetContentId) || targetContentId <= 0) {
        return failure("INVALID_ARGUMENTS", "请提供 snapshotId 或 target.contentId");
      }
      if (snapshot && snapshot.contentId !== targetContentId) {
        return failure("SNAPSHOT_EXPIRED", "快照与 target.contentId 不一致，请重读正文");
      }
      if (!snapshot) {
        snapshot = await loadContentSnapshot(context.session.databaseName, targetContentId);
      }
      const candidates = findContentRangesInSnapshot(snapshot, {
        queryText,
        matchMode: text(input, "matchMode") as ContentMatchMode | undefined,
        occurrence: integer(input, "occurrence"),
        beforeHint: text(input, "beforeHint"),
        afterHint: text(input, "afterHint"),
        maxCandidates: integer(input, "maxCandidates"),
      });
      const entity = await resolveContentOwner(
        context.session.databaseName,
        snapshot.contentId,
        snapshot.content
      );
      assertContentWriteContext(snapshot.writeContext);
      return ok({
        success: true,
        contentId: snapshot.contentId,
        ...(entity ? { entity } : {}),
        snapshotId: snapshot.id,
        documentHash: snapshot.hash,
        queryText: toolExcerpt(queryText),
        matchMode: text(input, "matchMode") ?? "exact",
        count: candidates.length,
        candidates: candidates.map(match => ({ ...match, excerpt: toolExcerpt(match.excerpt) })),
      });
    } catch (error) {
      return parseToolError(error, "FIND_FAILED");
    }
  },
};

function previewContentEdits(input: Record<string, unknown>, databaseName: string) {
  return planContentEdits({
    databaseName,
    target: input.target as { contentId?: number } | undefined,
    snapshotId: text(input, "snapshotId"),
    baseHash: text(input, "baseHash"),
    operations: (input.operations as ContentEditOperation[]) ?? [],
  });
}

export const applyContentEditOperationsTool: HostTool = {
  name: "apply_content_edit_operations",
  risk: "write",
  description:
    EDIT_CONTENT_HELP +
    "全文插入用 start/end，局部插入用 before/after。提交前向用户展示 Diff 审批卡。",
  inputSchema: objectSchema(
    {
      target: contentTargetSchema,
      snapshotId: { type: "string", description: "读取正文或查找范围时返回的 snapshotId" },
      baseHash: { type: "string", description: "可选，快照哈希；用于并发冲突校验" },
      dryRun: { type: "boolean", description: "可选，true 时仅返回预演 Diff 不写入" },
      operations: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            op: { type: "string", enum: ["insert", "delete", "replace"] },
            locator: {
              type: "object",
              properties: {
                kind: {
                  type: "string",
                  enum: ["block-id", "full-document", "markdown-range", "match-id"],
                },
                start: {
                  type: "object",
                  properties: { line: { type: "integer" }, ch: { type: "integer" } },
                },
                end: {
                  type: "object",
                  properties: { line: { type: "integer" }, ch: { type: "integer" } },
                },
                matchId: { type: "string" },
                blockId: { type: "string" },
              },
              required: ["kind"],
              additionalProperties: false,
            },
            text: { type: "string" },
            position: { type: "string", enum: ["start", "end", "before", "after"] },
            expectedText: { type: "string" },
            reason: { type: "string", description: "一句话说明修改理由，会展示在 Diff 卡片中" },
          },
          required: ["op", "locator"],
          additionalProperties: false,
        },
      },
    },
    ["operations"]
  ),
  approvalPolicy: async (raw, context) => {
    const input = (raw ?? {}) as Record<string, unknown>;
    if (input.dryRun === true) return { skipApproval: true };
    try {
      context.signal.throwIfAborted();
      const plan = await previewContentEdits(input, context.session.databaseName);
      context.signal.throwIfAborted();
      rememberContentApproval(context, input, plan);
      if (plan.baseHashDrifted || plan.changeRatio > 0.5)
        return { allowSession: false, forceAsk: true };
      return { allowSession: true };
    } catch (error) {
      return { blockedResult: parseToolError(error, "EDIT_PREVIEW_FAILED") };
    }
  },
  execute: async (input, context) => {
    try {
      context.signal.throwIfAborted();
      if (input.dryRun === true) {
        const plan = await previewContentEdits(input, context.session.databaseName);
        return ok({
          success: true,
          dryRun: true,
          contentId: plan.contentId,
          ...(plan.entity ? { entity: plan.entity } : {}),
          beforeHash: plan.snapshot.hash,
          currentHash: plan.currentHash,
          baseHashDrifted: plan.baseHashDrifted,
          hunks: plan.hunks,
          addedChars: plan.addedChars,
          removedChars: plan.removedChars,
          changeRatio: Number(plan.changeRatio.toFixed(2)),
        });
      }
      const plan = takeContentApproval(context, input);
      if (!plan)
        return failure("APPROVAL_EXPIRED", "缺少本次执行的有效预演，请重读正文后重新申请修改");
      const { afterHash, checkpoint } = await commitContentEdits(plan, context.signal);
      return ok(
        {
          success: true,
          contentId: plan.contentId,
          ...(plan.entity ? { entity: plan.entity } : {}),
          beforeHash: plan.snapshot.hash,
          afterHash,
          undoToken: checkpoint.token,
          hunkCount: plan.hunks.length,
          hunks: plan.hunks,
          addedChars: plan.addedChars,
          removedChars: plan.removedChars,
          summary: plan.hunks
            .map(h => h.reason)
            .filter(Boolean)
            .slice(0, 2)
            .join("；"),
        },
        {
          contentEdit: {
            undoToken: checkpoint.token,
            contentId: plan.contentId,
            entity: plan.entity,
            hunks: plan.hunks,
            fullSegments: plan.fullSegments,
            addedChars: plan.addedChars,
            removedChars: plan.removedChars,
          },
        }
      );
    } catch (error) {
      return parseToolError(error, "EDIT_FAILED");
    }
  },
};

export const CONTENT_EDIT_TOOLS: readonly HostTool[] = [
  resolveEntityContentIdTool,
  findContentRangesTool,
  applyContentEditOperationsTool,
];

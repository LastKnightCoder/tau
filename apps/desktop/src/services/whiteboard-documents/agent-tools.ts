import type { WhiteboardElementSnapshot } from "@tau/collaboration";
import type { createWhiteboardBinding } from "@tau/whiteboard/collaboration";
import type { WhiteboardCapture } from "@tau/whiteboard/extensions";
import { tiltedBounds } from "@tau/whiteboard/contracts";
import { diagramCheck } from "./diagram-check";
import { measureAgentLabels } from "./agent-drawing";
import type { WhiteboardDocumentClient } from "./client";
import type { WhiteboardRemoteSync } from "./remote";
import { agentIdentity } from "../agent-identity";
import type { ToolDefinition, ToolExecutionContext } from "@/types/tool";
import { MINDMAP_TOOL_SPECS, mindmapAgentTools } from "./mindmap-tools";
import { mindCapabilities, mindError, mindIndex } from "../../../shared/whiteboard-mindmap";
import {
  applyWhiteboardAgentOperations,
  resolveWhiteboardEntity,
} from "@/commands/whiteboard-document";
import { MindThemeUtil, resolveMindLayoutId, getPaletteById } from "@tau/whiteboard/mindmap";
import {
  drawingOperations,
  endpointId,
  pageElements,
  readGeometry,
  simpleLabel,
  readLabelFormat,
  readDrawingColor,
  textLevels,
  textScale,
} from "../../../shared/whiteboard-agent";

import { captureSpec, CORE_WHITEBOARD_TOOL_SPECS } from "./agent-schema";

function captureRegion(
  nodes: readonly WhiteboardElementSnapshot[],
  board: NonNullable<ReturnType<typeof createWhiteboardBinding>["board"]>
) {
  if (!nodes.length) return;
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  const arrows = new Map(
    board.children.filter(node => node.type === "arrow").map(node => [node.id, node])
  );
  for (const { geometry, id } of nodes) {
    const arrow = arrows.get(id);
    const { minX, minY, maxX, maxY } =
      (arrow && board.getBounds(arrow)) ?? tiltedBounds(geometry, geometry.rotation);
    left = Math.min(left, minX);
    top = Math.min(top, minY);
    right = Math.max(right, maxX);
    bottom = Math.max(bottom, maxY);
  }
  const x = Math.floor(left) - 32,
    y = Math.floor(top) - 32;
  return { x, y, width: Math.ceil(right) - x + 32, height: Math.ceil(bottom) - y + 32 };
}

function captureTarget(args: Record<string, unknown>): Parameters<WhiteboardCapture>[0] {
  const { ids, region } = args;
  if ((ids === undefined) === (region === undefined)) throw new Error("ids 和 region 必须二选一");
  if (ids !== undefined) {
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 64 ||
      !ids.every(id => typeof id === "string" && id.trim())
    )
      throw new Error("请指定 1 至 64 个有效元素 ID");
    return { ids: [...new Set(ids)] };
  }
  if (
    !region ||
    typeof region !== "object" ||
    Array.isArray(region) ||
    Object.keys(region).some(key => !["x", "y", "width", "height"].includes(key))
  )
    throw new Error("region 必须指定画布坐标 x、y、width 和 height");
  const { x, y, width, height } = readGeometry({ ...region, rotation: 0 });
  if (!width || !height) throw new Error("截图宽高必须大于 0");
  return { region: { x, y, width, height } };
}

function imageDataUrl(blob: Blob): Promise<string> {
  if (!blob.size || blob.size > 8 * 1024 * 1024)
    throw new Error("截图为空或超过 8 MiB，请缩小范围");
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export const WHITEBOARD_AGENT_TOOL_SPECS = [
  ...CORE_WHITEBOARD_TOOL_SPECS,
  captureSpec,
  ...MINDMAP_TOOL_SPECS,
] as const;

export function whiteboardAgentTools(
  scope: string,
  binding: ReturnType<typeof createWhiteboardBinding>,
  client: WhiteboardDocumentClient,
  remote: WhiteboardRemoteSync | undefined,
  lifetime: AbortSignal,
  apply = applyWhiteboardAgentOperations,
  captureRef?: { readonly current: WhiteboardCapture | null },
  background = false
): ToolDefinition[] {
  const pageId = binding.pageId;
  const targets = new Map<string, string>();
  const check = (ctx?: ToolExecutionContext) => {
    lifetime.throwIfAborted();
    ctx?.signal?.throwIfAborted();
    if (
      !ctx?.conversationKey ||
      !ctx.databaseName ||
      ctx.databaseName.replace(/\.db$/, "") !== client.target.databaseName.replace(/\.db$/, "") ||
      !binding.board ||
      binding.closed ||
      binding.pageId !== pageId ||
      client.needsReopen ||
      client.isDisposed
    )
      throw new Error("当前白板页已失效，请重新发起指令");
    return binding.board;
  };
  const page = () => {
    const p = client.model.read().pages.find(p => p.id === pageId);
    if (!p) throw new Error("目标白板页已移除");
    return p;
  };
  const writable = () =>
    Boolean(binding.board?.captureSubmission()()) &&
    !["forbidden", "closed", "incompatible", "rebind", "rejected", "error"].includes(
      remote?.getSnapshot().phase ?? ""
    );
  const target = (args: Record<string, unknown>, ctx?: ToolExecutionContext) => {
    if (
      !ctx?.conversationKey ||
      typeof args.target !== "string" ||
      args.target !== targets.get(ctx.conversationKey)
    )
      throw new Error("目标句柄已失效，请重新读取当前白板");
  };
  const show = (ctx: ToolExecutionContext | undefined, ids: string[]) => {
    const board = binding.board;
    if (background || !board || lifetime.aborted) return;
    const selection = ids.slice(0, 64).map(id => ({ id, minX: 0, minY: 0, maxX: 0, maxY: 0 }));
    if (!selection.length) return;
    remote?.reportAgent({
      owner: ctx?.conversationKey ?? scope,
      name: agentIdentity(ctx?.toolContext?.agentTitle).name,
      presence: {
        pageId,
        selection,
        moving: false,
        cursor: null,
      },
    });
  };
  const tools: ToolDefinition[] = [
    {
      ...CORE_WHITEBOARD_TOOL_SPECS[0],
      async executor(_args, ctx) {
        const board = check(ctx),
          selected = board.selection?.selectedElements.map(e => e.id).slice(0, 64) ?? [];
        const owner = ctx?.conversationKey;
        if (!owner) throw new Error("白板工具缺少对话身份");
        const handle = targets.get(owner) ?? crypto.randomUUID();
        targets.set(owner, handle);
        return {
          content: JSON.stringify({
            target: handle,
            revision: client.getSnapshot().revision,
            title: page().title,
            pageId,
            viewport: board.viewPort,
            selected,
            writable: writable(),
            capabilities: {
              captureTool: captureSpec.name,
              mindmap: mindCapabilities,
              mindmapReadTool: "read_whiteboard_mindmap",
              mindmapWriteTool: "apply_whiteboard_mindmap_operations",
            },
          }),
        };
      },
    },
    {
      ...CORE_WHITEBOARD_TOOL_SPECS[1],
      async executor(args, ctx) {
        check(ctx);
        target(args, ctx);
        await client.observeRevision(client.getSnapshot().revision);
        check(ctx);
        if (args.measure !== undefined) {
          if (!Array.isArray(args.measure) || !args.measure.length || args.measure.length > 64)
            throw new Error("每次可测量 1 至 64 段文字");
          const items = args.measure.map(item => {
            if (
              !item ||
              !["shape", "text"].includes(item.kind) ||
              typeof item.text !== "string" ||
              !item.text ||
              !Number.isFinite(item.width) ||
              item.width < 1 ||
              item.width > 10000
            )
              throw new Error("请指定 kind、text 和 width");
            return { ...item, geometry: { x: 0, y: 0, width: item.width, height: 0 } };
          });
          const sizes = await measureAgentLabels(
            check(ctx),
            items,
            page,
            ctx?.signal ? AbortSignal.any([ctx.signal, lifetime]) : lifetime
          );
          return { content: JSON.stringify({ sizes: items.map((_, i) => sizes?.[i]) }) };
        }
        const ids = args.ids;
        if (
          ids !== undefined &&
          (!Array.isArray(ids) || ids.length > 64 || !ids.every(id => typeof id === "string"))
        )
          throw new Error("元素 ID 列表无效");
        const region = args.region === undefined ? undefined : readGeometry(args.region);
        const offset = args.offset ?? 0;
        if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)
          throw new Error("分页位置无效");
        const nodes = pageElements(page().children).filter(
          n =>
            (!Array.isArray(ids) || ids.includes(n.id)) &&
            (!region ||
              (n.geometry.x + n.geometry.width >= region.x &&
                n.geometry.x <= region.x + region.width &&
                n.geometry.y + n.geometry.height >= region.y &&
                n.geometry.y <= region.y + region.height))
        );
        const index = mindIndex(page());
        const elements = nodes.slice(offset, offset + 32).map(n => ({
          id: n.id,
          type: n.type,
          geometry: n.geometry,
          text: simpleLabel(n)?.slice(0, 1024),
          locked: n.data.locked === true || undefined,
          fontFamily: n.data.fontFamily,
          ...readLabelFormat(n),
          ...readDrawingColor(n),
          strokeWidth: n.data.strokeWidth ?? n.data.lineWidth ?? n.data.borderWidth,
          ...(n.type === "frame"
            ? {
                cornerRadius: n.data.borderRadius,
              }
            : {}),
          ...(n.type === "geometry" || n.type === "richtext" || n.type === "arrow"
            ? {
                textLevel: textLevels.find(level => textScale(level) === (n.data.fontScale ?? 1)),
                fontScale: n.data.fontScale ?? 1,
              }
            : {}),
          from: endpointId(n.data.source),
          to: endpointId(n.data.target),
          ...(n.type === "geometry"
            ? {
                shape: n.data.geometryType,
                align:
                  n.data.text && typeof n.data.text === "object" && "align" in n.data.text
                    ? n.data.text.align
                    : undefined,
                extraInfo: n.data.extraInfo,
              }
            : {}),
          ...(n.type === "arrow"
            ? {
                fromSide:
                  n.data.source && typeof n.data.source === "object" && "connectId" in n.data.source
                    ? n.data.source.connectId
                    : undefined,
                toSide:
                  n.data.target && typeof n.data.target === "object" && "connectId" in n.data.target
                    ? n.data.target.connectId
                    : undefined,
                lineType: n.data.lineType,
                labelPosition: n.data.labelPosition,
                labelOrientation:
                  n.data.labelOrientation ?? (n.data.diagramRoute ? "horizontal" : "along"),
                labelOffset: n.data.labelOffset,
                points: n.data.points,
                waypoints: n.data.waypoints,
                source: n.data.source,
                target: n.data.target,
                dashed: n.data.dashed,
              }
            : {}),
          children: n.children.length,
          parentId: index.parents.get(n.id)?.id ?? null,
          ...(n.type === "mind-node"
            ? {
                rootId: index.roots.get(n.id),
                side: index.sides.get(n.id),
                editTool: "apply_whiteboard_mindmap_operations",
              }
            : {}),
        }));
        return {
          content: JSON.stringify({
            revision: client.getSnapshot().revision,
            elements,
            region: captureRegion(nodes, check(ctx)),
            next: offset + elements.length < nodes.length ? offset + elements.length : null,
          }),
        };
      },
    },
    {
      ...captureSpec,
      async executor(args, ctx) {
        check(ctx);
        target(args, ctx);
        const framing = captureTarget(args);
        await client.observeRevision(client.getSnapshot().revision);
        const board = check(ctx);
        const capture = captureRef?.current;
        if (!capture) throw new Error("当前页尚未准备好截图，请稍后重试");
        if (binding.gesture) throw new Error("画布正在交互，请结束手势后重试");
        const revision = client.getSnapshot().revision;
        const children = board.children;
        const signal = ctx?.signal ? AbortSignal.any([ctx.signal, lifetime]) : lifetime;
        const { blob, ...frame } = await capture(framing, signal);
        const image = await imageDataUrl(blob);
        if (
          check(ctx) !== board ||
          binding.gesture ||
          board.children !== children ||
          client.getSnapshot().revision !== revision
        )
          throw new Error("截图期间画布发生变化，请重新截图");
        const content = JSON.stringify({ pageId, revision, ...frame });
        return {
          content,
          modelContent: [
            { type: "text", text: content },
            { type: "image", image },
          ],
        };
      },
    },
    {
      ...CORE_WHITEBOARD_TOOL_SPECS[2],
      async executor(args, ctx) {
        const board = check(ctx);
        target(args, ctx);
        const valid = board.captureSubmission();
        const checkWrite = () => {
          check(ctx);
          if (
            args.domain !== "mindmap" &&
            board.isEditingElements.length &&
            Array.isArray(args.operations)
          ) {
            const touched = new Set(args.operations.flatMap(o => (o ? [o.id, o.from, o.to] : [])));
            for (const root of page().children) {
              if (root.type !== "frame") continue;
              const branch = pageElements([root]);
              if (
                branch.some(n => touched.has(n.id)) &&
                branch.some(n => board.isEditingElements.includes(n.id))
              )
                throw new Error("结构图内有元素正在编辑，请结束编辑后重试");
            }
          }
          if (args.domain === "mindmap" && Array.isArray(args.operations)) {
            const nodes = mindIndex(page()).nodes;
            const busy = new Set(board.isEditingElements);
            const touched = args.operations.flatMap(op =>
              op && typeof op === "object"
                ? [
                    op.id,
                    op.parentId,
                    op.sourceId,
                    op.from,
                    op.to,
                    ...(Array.isArray(op.nodeIds) ? op.nodeIds : []),
                  ].filter((id): id is string => typeof id === "string")
                : []
            );
            const editing = touched.flatMap(id => {
              const node = nodes.get(id);
              return node
                ? pageElements([node])
                    .filter(child => busy.has(child.id))
                    .map(child => child.id)
                : [];
            });
            if (editing.length)
              mindError("CANVAS_BUSY", "受影响分支中有节点正在编辑", {
                elementIds: [...new Set(editing)],
                retry: "after_interaction",
                suggestion: "等待用户结束这些节点的编辑，再重新读取并提交。",
              });
          }
          if (
            !valid() ||
            !writable() ||
            binding.gesture ||
            (args.operations instanceof Array &&
              args.operations.some(
                op =>
                  op &&
                  [op.id, op.from, op.to, op.parentId].some(id =>
                    board.isEditingElements.includes(id)
                  )
              ))
          )
            throw new Error("画布当前只读或正在编辑，请结束手势后重试");
        };
        checkWrite();
        if (
          !ctx?.conversationKey ||
          typeof args.requestId !== "string" ||
          (args.beforeRevision !== undefined &&
            (typeof args.beforeRevision !== "number" ||
              !Number.isSafeInteger(args.beforeRevision) ||
              args.beforeRevision < 0)) ||
          !Array.isArray(args.operations) ||
          !args.operations.length ||
          args.operations.length > 256 ||
          args.operations.some(item => !item || typeof item !== "object" || Array.isArray(item))
        )
          throw new Error("白板批次参数无效");
        const lease = client.leaseId;
        if (!lease) throw new Error("白板会话已关闭");
        await client.flush();
        checkWrite();
        const signal = ctx.signal ? AbortSignal.any([ctx.signal, lifetime]) : lifetime;
        const operations =
          args.domain === "mindmap"
            ? args.operations
            : drawingOperations(args.operations, args.beforeRevision);
        const labelSizes =
          args.domain === "mindmap"
            ? undefined
            : await measureAgentLabels(board, operations, page, signal);
        checkWrite();
        const result = await apply(
          lease,
          {
            owner: ctx.conversationKey,
            requestId: args.requestId,
            pageId,
            operations: args.operations,
            ...(args.domain !== "mindmap" && args.beforeRevision !== undefined
              ? { beforeRevision: args.beforeRevision }
              : {}),
            ...(labelSizes ? { labelSizes } : {}),
            ...(args.domain === "mindmap"
              ? {
                  domain: "mindmap" as const,
                  preconditions: args.preconditions as
                    | import("../../../shared/whiteboard-mindmap").MindPrecondition[]
                    | undefined,
                }
              : {}),
          },
          signal
        );
        if (
          args.domain === "mindmap" &&
          (result.error || result.projectedRevision < result.operationRevision)
        )
          mindError("PROJECTION_PENDING", "白板操作已记入耐久日志，投影尚未完成", {
            commitStatus: "saved",
            retry: "same_request",
            actual: {
              ids: result.ids,
              revision: result.operationRevision,
              projectedRevision: result.projectedRevision,
              error: result.error,
            },
            suggestion: "保留原 requestId、前提和操作原样重试，让投影恢复；不要重新创建节点。",
          });
        if (result.error || result.projectedRevision < result.operationRevision)
          throw new Error("白板已记录，投影待恢复；请用原请求 ID 重试：" + (result.error ?? ""));
        if (!lifetime.aborted) {
          try {
            await client.observeRevision(result.operationRevision);
          } catch (error) {
            if (args.domain === "mindmap")
              mindError("PRESENTATION_PENDING", "导图已保存，但画布尚未确认显示该修订", {
                commitStatus: "saved",
                retry: "same_request",
                actual: {
                  ids: result.ids,
                  revision: result.operationRevision,
                  cause: error instanceof Error ? error.message : String(error),
                },
                suggestion: "使用原 requestId 和原参数重试确认显示，不要另建相同节点。",
              });
            throw new Error("白板已保存，但画布尚未确认显示；可按原请求 ID 重试：" + String(error));
          }
        }
        if (args.domain === "mindmap" && lifetime.aborted)
          mindError("TARGET_RELEASED_AFTER_SAVE", "导图已保存，原画布视图已释放", {
            commitStatus: "saved",
            retry: "refresh_context",
            actual: { ids: result.ids, revision: result.operationRevision },
            suggestion: "不要重复创建。重新打开白板并读取这些 ID，确认已保存结果。",
          });
        const touched = args.operations
          .map(o => result.ids[o.id] ?? o.id)
          .filter(id => typeof id === "string");
        show(ctx, touched);
        const checkResult =
          args.domain !== "mindmap" && !lifetime.aborted
            ? diagramCheck(page().children, new Set(touched))
            : undefined;
        const region = checkResult?.bounds.length
          ? captureRegion(checkResult.bounds, board)
          : undefined;
        const measured =
          labelSizes && !lifetime.aborted
            ? new Map(pageElements(page().children).map(n => [n.id, n.geometry]))
            : undefined;
        const resized =
          labelSizes && !lifetime.aborted
            ? operations.flatMap((op, i) => {
                if (!labelSizes[i]) return [];
                const id = result.ids[op.id] ?? op.id;
                const node = measured?.get(id);
                if (
                  !node ||
                  (op.geometry?.width === node.width && op.geometry?.height === node.height)
                )
                  return [];
                return [
                  {
                    id,
                    geometry: {
                      x: node.x,
                      y: node.y,
                      width: node.width,
                      height: node.height,
                      rotation: node.rotation ?? 0,
                    },
                  },
                ];
              })
            : [];
        return {
          content: JSON.stringify({
            ids: result.ids,
            region,
            warnings: checkResult?.warnings,
            ...(resized.length ? { resized } : {}),
            revision: result.operationRevision,
            localSaved: true,
            shared: remote?.confirmationFor(result.operationRevision) ?? "local",
          }),
        };
      },
    },
  ];
  const write = tools.find(tool => tool.name === "apply_whiteboard_operations");
  if (!write) throw new Error("缺少白板写入工具");
  return [
    ...tools,
    ...mindmapAgentTools({
      check,
      target,
      page,
      model: client.model,
      selected: () => binding.board?.selection?.selectedElements.map(node => node.id) ?? [],
      revision: () => client.getSnapshot().revision,
      defaults: () => ({
        themeId: getPaletteById(MindThemeUtil.getDefaultThemeId()).id,
        themeStyle: MindThemeUtil.getDefaultThemeStyle(),
        layout: MindThemeUtil.getDefaultLayout(),
      }),
      mapDefaults: id => {
        const index = mindIndex(page()),
          rootId = index.roots.get(id),
          root = rootId && index.nodes.get(rootId);
        if (!root)
          mindError("MINDMAP_NOT_FOUND", "找不到要保存默认值的导图", {
            elementIds: [id],
            retry: "reread",
            suggestion: "读取目标导图后重试。",
          });
        const theme = MindThemeUtil.getThemeOf({
          themeId: typeof root.data.themeId === "string" ? root.data.themeId : undefined,
          themeStyle: typeof root.data.themeStyle === "string" ? root.data.themeStyle : undefined,
        });
        return {
          themeId: getPaletteById(theme.themeId).id,
          themeStyle: MindThemeUtil.resolveStyle(theme.themeStyle),
          layout: resolveMindLayoutId(root.data.layout),
        };
      },
      saveDefaults: value =>
        MindThemeUtil.saveDefault(value.themeId, value.themeStyle, value.layout),
      openImageExport: ids => {
        const board = binding.board;
        if (!board || lifetime.aborted)
          mindError("TARGET_EXPIRED", "原画布视图已释放", {
            retry: "refresh_context",
            suggestion: "重新打开目标白板。",
          });
        board.emit("tau.modal.open", {
          type: "export-image",
          action: "selection",
          selectedElementIds: ids,
        });
      },
      openNote: async (id, ctx) => {
        const node = mindIndex(page()).nodes.get(id);
        if (!node?.entity || node.entity.kind !== "content")
          mindError("NO_LINKED_NOTE", "该节点没有可打开的原生笔记关联", {
            elementIds: [id],
            suggestion: "先通过 note 操作关联已有笔记，或使用笔记工具创建后关联。",
          });
        const contentId = await resolveWhiteboardEntity(client.target.databaseName, node.entity);
        const board = check(ctx);
        if (contentId === null)
          mindError("NOTE_NOT_FOUND", "当前资料库找不到关联笔记", {
            elementIds: [id],
            retry: "reread",
            suggestion: "检查笔记是否已删除或属于其他资料库；保留原导图内容。",
          });
        board.emit(
          "tau.note.open",
          contentId,
          typeof node.data.contentTitle === "string" ? node.data.contentTitle : ""
        );
      },
      geometry: id => {
        const nodes = [...(binding.board?.children ?? [])];
        while (nodes.length) {
          const node = nodes.pop();
          if (!node) continue;
          if (node.id === id)
            return {
              x: node.x,
              y: node.y,
              width: node.width,
              height: node.height,
              rotation: node.rotation ?? 0,
            };
          if (node.children) nodes.push(...node.children);
        }
      },
      flush: () => client.flush(),
      write: async (args, ctx) => {
        const result = await write.executor({ ...args, domain: "mindmap" }, ctx);
        if (!result || typeof result === "string") throw new Error("白板写入没有返回结构化回执");
        return result;
      },
    }),
  ];
}

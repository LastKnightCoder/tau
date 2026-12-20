import { createHash } from "node:crypto";
import { canonicalContractJson, prepareContentContract } from "@tau/db-schema/content-contracts";
import {
  formatBoardText,
  readBoardFormat,
  formattedLabel,
  type BoardTextFormat,
  DEFAULT_ARROW_COLOR_ID,
  geometryItems,
  prepareBuiltinWhiteboardTypes,
} from "@tau/whiteboard/contracts";
import {
  WHITEBOARD_LIMITS,
  type WhiteboardModel,
  type WhiteboardElementSnapshot,
  type WhiteboardGeometry,
  type WhiteboardModelCommand,
} from "@tau/collaboration";
import {
  agentElementPrefix,
  bounded,
  coordKeys,
  endpointId,
  pageElements,
  readGeometry,
  updatedGeometry,
  simpleLabel,
  type AgentBoardRequest,
} from "../../../../shared/whiteboard-agent";
import { mindError } from "../../../../shared/whiteboard-mindmap";
import { MindmapAgentCandidate } from "./mindmap-agent";
import {
  drawingStyle,
  fitLabel,
  connection,
  arrowBounds,
  updateConnectedArrows,
} from "./agent-drawing";

const digest = (value: unknown) =>
  createHash("sha256").update(canonicalContractJson(value)).digest("base64url");
const keyPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
function key(value: unknown): string {
  if (typeof value !== "string" || !keyPattern.test(value)) throw new Error("元素或请求标识无效");
  return value;
}
function textValue(value: unknown) {
  if (typeof value !== "string" || value.length > 8192) throw new Error("文字超过限制或无效");
  return value;
}

export function identifyAgentBatch(req: AgentBoardRequest) {
  if (
    !req ||
    !req.owner ||
    typeof req.owner !== "string" ||
    req.owner.length > 512 ||
    typeof req.pageId !== "string" ||
    !Array.isArray(req.operations) ||
    !req.operations.length ||
    req.operations.length > WHITEBOARD_LIMITS.commandsPerBatch
  )
    throw new Error("白板操作批次无效");
  const bytes = Buffer.byteLength(JSON.stringify(req));
  if (bytes > WHITEBOARD_LIMITS.batchBytes) throw new Error("白板操作批次超限");
  const prefix =
    "agent:" +
    digest(
      req.domain === "mindmap"
        ? ["mindmap", req.pageId, req.owner, key(req.requestId)]
        : [req.pageId, req.owner, key(req.requestId)]
    ) +
    ":";
  const ids = new Map<string, string>();
  for (const op of req.operations) {
    if (!op || typeof op !== "object") throw new Error("白板操作无效");
    const create =
      req.domain === "mindmap"
        ? ["insert", "copy"].includes(String(op.kind)) ||
          (["summary", "boundary", "relation"].includes(String(op.kind)) &&
            (op.action === undefined || op.action === "create"))
        : ["shape", "text", "connect", "frame"].includes(String(op.kind));
    if (create) {
      const alias = key(op.id);
      if (ids.has(alias)) {
        if (req.domain === "mindmap")
          mindError("DUPLICATE_ID", "批次内创建操作的临时名称重复", {
            path: "operations.id",
            actual: alias,
            suggestion: "为每个创建操作使用不同的临时 id；已有对象的修改仍使用原始 ID。",
          });
        throw new Error("批次内的临时名称重复");
      }
      ids.set(alias, agentElementPrefix + digest([prefix, alias]));
    }
  }
  return {
    prefix,
    batchId:
      prefix +
      digest(
        req.domain === "mindmap"
          ? { operations: req.operations, preconditions: req.preconditions ?? [] }
          : req.beforeRevision === undefined
            ? req.operations
            : { operations: req.operations, beforeRevision: req.beforeRevision }
      ),
    ids,
    bytes,
  };
}

const prepare = async () => ({
  builtins: await prepareBuiltinWhiteboardTypes(),
  paragraph: await prepareContentContract("tau.paragraph", {
    type: "paragraph",
    kind: "block",
    dataVersion: 1,
  }),
  link: await prepareContentContract("tau.link", { type: "link", kind: "inline", dataVersion: 1 }),
});
let contracts: ReturnType<typeof prepare> | undefined;
export const agentContracts = () =>
  (contracts ??= prepare().catch(error => {
    contracts = undefined;
    throw error;
  }));

export async function editAgentCandidate(
  model: WhiteboardModel,
  req: AgentBoardRequest,
  ids: Map<string, string>,
  contracts: Awaited<ReturnType<typeof prepare>>,
  notes?: {
    reference: (
      contentId: number
    ) => import("@tau/db-schema/content-identities").ContentEntityReference;
    resolve: (
      entity: import("@tau/db-schema/content-identities").ContentEntityReference
    ) => number | null;
  }
) {
  if (req.domain === "mindmap")
    return new MindmapAgentCandidate(
      model,
      req,
      ids,
      contracts,
      notes?.reference,
      notes?.resolve
    ).execute();
  const { builtins, paragraph } = contracts;
  const page = model.read().pages.find(p => p.id === req.pageId);
  if (!page) throw new Error("目标页面已失效");
  const existing = new Map(pageElements(page.children).map(node => [node.id, node]));
  const locations = new Map<string, WhiteboardGeometry>();
  const commands: WhiteboardModelCommand[] = [];
  const connections: (() => void)[] = [];
  const reconnected = new Set<string>();
  const types = new Set<string>();
  const formats = new Map<string, BoardTextFormat>();
  const edits: { node: WhiteboardElementSnapshot; old: string; text: string }[] = [];
  const removed = new Set<string>();
  const routeFields = [
    "from",
    "to",
    "fromPoint",
    "toPoint",
    "fromSide",
    "toSide",
    "fromOffset",
    "toOffset",
    "fromMarker",
    "toMarker",
    "waypoints",
    "lineType",
  ];
  for (const op of req.operations) {
    if (op.kind === "delete") removed.add(key(op.id));
    if (op.kind === "update" && routeFields.some(field => op[field] !== undefined))
      reconnected.add(key(op.id));
  }
  const lookup = (value: unknown) => {
    const id = key(value);
    return ids.get(id) ?? id;
  };
  const target = (value: unknown) => {
    const node = existing.get(lookup(value));
    if (!node || builtins.types[node.type]?.contractId !== node.contractId)
      throw new Error("目标已变化或元素类型不支持编辑");
    return node;
  };
  const pos = (value: unknown) => {
    const id = lookup(value);
    if (removed.has(id)) throw new Error("连线不能绑定本批删除的元素");
    return locations.get(id) ?? target(value).geometry;
  };
  const commitPosition = (node: WhiteboardElementSnapshot, geometry: WhiteboardGeometry) => {
    if (coordKeys.every(k => geometry[k] === node.geometry[k])) return;
    commands.push({ type: "set_node", id: node.id, patch: { geometry } });
    // 固定尺寸文本的内层编辑器按 maxWidth/maxHeight 排版，不能只移动外框。
    if (
      node.type === "richtext" &&
      node.data.resized === true &&
      (node.data.maxWidth !== geometry.width || node.data.maxHeight !== geometry.height)
    )
      commands.push({
        type: "set_data",
        id: node.id,
        patch: { maxWidth: geometry.width, maxHeight: geometry.height },
      });
  };

  const frames = new Set<string>();
  const pairKey = (source: unknown, target: unknown) => canonicalContractJson([source, target]);
  const retained = [...existing.values()].filter(n => !removed.has(n.id) && !reconnected.has(n.id));
  const pairs = new Set(
    retained
      .filter(n => n.type === "arrow" && endpointId(n.data.source) && endpointId(n.data.target))
      .map(n => pairKey(n.data.source, n.data.target))
  );
  const registerPair = (data: ReturnType<typeof connection>) => {
    if (!endpointId(data.source) || !endpointId(data.target)) return;
    const pair = pairKey(data.source, data.target);
    if (pairs.has(pair)) throw new Error("已存在相同方向和端点的连线，请用 update 修改已有连线");
    pairs.add(pair);
  };
  for (const [index, op] of req.operations.entries()) {
    const size = req.labelSizes?.[index];
    if (op.kind === "frame" || op.kind === "shape" || op.kind === "text" || op.kind === "connect") {
      const id = lookup(op.id);
      if (existing.has(key(op.id))) throw new Error("临时名称与已有元素身份重复");
      const type =
        op.kind === "frame"
          ? "frame"
          : op.kind === "shape"
            ? "geometry"
            : op.kind === "text"
              ? "richtext"
              : "arrow";
      const parent = op.parentId === undefined ? undefined : lookup(op.parentId);
      if (
        parent &&
        (removed.has(parent) ||
          (!frames.has(parent) && existing.get(parent)?.type !== "frame") ||
          type === "arrow")
      )
        throw new Error("无效的结构图父容器");
      types.add(type);
      const create = {
        type: "create" as const,
        id,
        contractId: builtins.types[type].contractId,
        parent: parent
          ? { kind: "element" as const, id: parent }
          : { kind: "page" as const, id: page.id },
      };
      if (op.kind === "frame") {
        const title = textValue(op.text ?? "");
        if (title.length > 128 || /[\r\n]/.test(title)) throw new Error("画框标题需为单行短标题");
        const geometry = fitLabel(readGeometry(op.geometry), size);
        locations.set(id, geometry);
        frames.add(id);
        commands.push({
          ...create,
          geometry,
          data: {
            title,
            titlePosition: "inline",
            padding: 12,
            minWidth: size ? bounded(size.width, 0, 10000, "标题宽度") : 40,
            minHeight: 40,
            autoResize: false,
            containmentPolicy: "full",
            removalPolicy: "partial",
            borderStyle: "solid",
            borderRadius: 10,
            borderWidth: 1,
            ...drawingStyle(type, op),
          },
        });
      } else if (op.kind === "connect") {
        const label = textValue(op.text ?? "");
        if (label.length > 64 || label.includes("\n"))
          throw new Error("箭头标签需为不超过 64 字的单行文字");
        connections.push(() => {
          const data = connection(op, lookup, pos);
          registerPair(data);
          commands.push({
            ...create,
            geometry: arrowBounds([...data.points, ...(data.waypoints ?? [])]),
            data: {
              ...data,
              lineWidth: 1.5,
              themeColorId: DEFAULT_ARROW_COLOR_ID,
              ...drawingStyle(type, op),
            },
            body: [
              {
                type: "paragraph",
                tauContract: paragraph.id,
                children: formattedLabel(label, readBoardFormat(op.format)),
              },
            ],
          });
        });
      } else {
        const geometry = fitLabel(readGeometry(op.geometry), size),
          label = textValue(op.text ?? "");
        const shape = geometryItems.find(item => item.geometryType === (op.shape ?? "rectangle"));
        if (!shape) throw new Error("形状类型无效");
        const style = drawingStyle(type, op);
        locations.set(id, geometry);
        commands.push({
          ...create,
          geometry,
          data:
            type === "geometry"
              ? {
                  geometryType: shape.geometryType,
                  paths: shape.paths,
                  text: { align: "center" },
                  strokeWidth: 1.5,
                  ...style,
                }
              : { ...style, maxWidth: geometry.width, maxHeight: geometry.height, resized: true },
          body: [
            {
              type: "paragraph",
              tauContract: paragraph.id,
              children: formattedLabel(label, readBoardFormat(op.format)),
            },
          ],
        });
      }
      continue;
    }
    const node = target(op.id);
    if (op.kind === "delete") {
      if (
        node.children.length ||
        node.entity ||
        retained.some(
          item =>
            item.type === "arrow" &&
            [endpointId(item.data.source), endpointId(item.data.target)].includes(node.id)
        )
      )
        throw new Error("请同时删除或改接关联连线，含子元素的容器和引用不能直接删除");
      continue;
    }
    if (op.kind !== "update") throw new Error("未知白板操作");
    if (op.before !== undefined) {
      const expected = readGeometry(op.before);
      if (!coordKeys.every(k => node.geometry[k] === expected[k]))
        throw new Error("位置冲突，请重读 " + node.id);
    }
    if (op.layer !== undefined) {
      if (
        !["frame", "richtext", "geometry", "arrow"].includes(node.type) ||
        !["front", "back"].includes(String(op.layer))
      )
        throw new Error("图层参数无效");
      const parent = [...existing.values()].find(n => n.children.some(c => c.id === node.id));
      if (parent && parent.type !== "frame") throw new Error("仅支持同级自由元素");
      const siblings = (parent ?? page).children.filter(
        n => n.id !== node.id && !removed.has(n.id)
      );
      const anchor = op.layer === "back" ? siblings[0] : siblings.at(-1);
      if (anchor)
        commands.push({
          type: "move_node",
          id: node.id,
          parent: parent ? { kind: "element", id: parent.id } : { kind: "page", id: page.id },
          ...(op.layer === "back" ? { beforeId: anchor.id } : { afterId: anchor.id }),
        });
    }
    if (
      op.geometry !== undefined &&
      (node.type === "arrow" || (node.children.length && node.type !== "frame"))
    )
      throw new Error("请移动独立图形或连线端点所属元素");
    let next = updatedGeometry(node, op.geometry);
    if (node.type === "geometry" || node.type === "richtext") next = fitLabel(next, size, node);
    const reroute = reconnected.has(node.id);
    if (reroute && node.type !== "arrow") throw new Error("连线字段只能用于箭头");
    if (["geometry", "arrow", "richtext", "frame"].includes(node.type)) {
      const patch = drawingStyle(node.type, op, node);
      const format = readBoardFormat(op.format);
      if (format) {
        if (
          node.entity ||
          node.data.readonly ||
          !Array.isArray(node.body) ||
          (!node.body.length && !(node.type === "arrow" && op.text !== undefined))
        )
          throw new Error("请指定包含白板内文字的元素，关联正文须在原文编辑");
        formats.set(node.id, format);
      }
      if (
        !Object.keys(patch).length &&
        !format &&
        !reroute &&
        op.geometry === undefined &&
        op.layer === undefined &&
        op.text === undefined
      )
        throw new Error("没有适用于该元素的修改");

      const unset: string[] = [];
      if (node.type === "geometry" && patch.fill !== undefined && !patch.theme) unset.push("theme");
      if (node.type === "arrow" && patch.themeColorId !== undefined && node.data.stroke)
        unset.push("stroke");
      if (Object.keys(patch).length)
        commands.push({ type: "set_data", id: node.id, patch, ...(unset.length ? { unset } : {}) });
    } else if (op.text === undefined && op.geometry === undefined)
      throw new Error("不支持修改该元素");
    if (reroute) {
      connections.push(() => {
        const patch = connection(op, lookup, pos, node);
        registerPair(patch);
        commands.push(
          {
            type: "set_node",
            id: node.id,
            patch: { geometry: arrowBounds([...patch.points, ...(patch.waypoints ?? [])]) },
          },
          {
            type: "set_data",
            id: node.id,
            patch,
            unset: patch.waypoints ? ["midPoint"] : ["waypoints", "midPoint"],
          }
        );
      });
    }
    if (op.text !== undefined) {
      if (!["geometry", "richtext", "arrow", "frame", "column"].includes(node.type))
        throw new Error("该元素不支持修改文字");
      const old =
        node.type === "arrow" && Array.isArray(node.body) && node.body.length === 0
          ? ""
          : simpleLabel(node);
      if (old === undefined || node.entity || node.data.readonly)
        throw new Error("仅支持修改白板自身的单段同格式文字，请保留复杂格式或编辑原文");
      if (op.beforeText !== undefined && old !== op.beforeText)
        throw new Error("文字冲突，请重读 " + node.id);
      const text = textValue(op.text);
      if (node.type === "arrow" && (text.length > 64 || text.includes("\n")))
        throw new Error("箭头标签需为不超过 64 字的单行文字");
      if (node.type === "frame" && (text.length > 128 || /[\r\n]/.test(text)))
        throw new Error("画框标题需为单行短标题");
      if (node.type === "frame" && size && node.id.startsWith(agentElementPrefix)) {
        if (size.width > next.width) next = { ...next, width: size.width };
        commands.push({
          type: "set_data",
          id: node.id,
          patch: { minWidth: bounded(size.width, 0, 10000, "画框标题宽度") },
        });
      }
      if (node.type === "frame" || node.type === "column")
        commands.push({
          type: "edit_text",
          id: node.id,
          field: "title",
          edit: { offset: 0, remove: old.length, text },
        });
      else {
        edits.push({ node, old, text });
      }
    }
    if (op.geometry !== undefined || next !== node.geometry) locations.set(node.id, next);
  }
  // 先合并显式更新，再传播画框位移。子元素指定的坐标已经是最终绝对坐标。
  const changes = new Map(req.operations.map(op => [op.id, op]));
  function applyPositions(nodes: readonly WhiteboardElementSnapshot[], dx = 0, dy = 0) {
    for (const node of nodes) {
      if (removed.has(node.id)) continue;
      const base = node.geometry;
      let next = locations.get(node.id) ?? base;
      if (dx || dy) {
        const patch = changes.get(node.id)?.geometry;
        next = readGeometry({
          ...next,
          x: next.x + (patch && typeof patch === "object" && "x" in patch ? 0 : dx),
          y: next.y + (patch && typeof patch === "object" && "y" in patch ? 0 : dy),
        });
        locations.set(node.id, next);
      }
      if (next !== base) commitPosition(node, next);
      if (node.children.length) applyPositions(node.children, next.x - base.x, next.y - base.y);
    }
  }
  applyPositions(page.children);
  updateConnectedArrows(existing, locations, commands, new Set([...reconnected, ...removed]));
  for (const connect of connections) connect();
  if (removed.size) commands.push({ type: "remove_nodes", ids: [...removed] });
  if (commands.length)
    model.submit(commands, "agent", [
      ...builtins.prepared.filter(c => types.has(c.contract.type)),
      ...(types.has("geometry") ||
      types.has("richtext") ||
      types.has("arrow") ||
      edits.some(e => e.node.type === "arrow")
        ? [paragraph]
        : []),
    ]);
  for (const { node, old, text } of edits) {
    const tree = model.richText(node.id),
      block = tree.read()[0];
    if (!block && node.type === "arrow") {
      tree.insertNode(
        { type: "paragraph", tauContract: paragraph.id, children: [{ text }] },
        null,
        0,
        "agent"
      );
      continue;
    }
    if (typeof block.collabId !== "string") throw new Error("缺少文字块身份");
    if (old.length) tree.deleteText(block.collabId, 0, old.length, "agent");
    const leaf = block.children?.[0];
    const marks = Object.fromEntries(
      Object.entries(leaf ?? {}).filter(([key]) => key !== "text" && key !== "type")
    );
    if (text.length) tree.insertText(block.collabId, 0, text, "agent", marks);
    else if (Object.keys(marks).length) tree.formatText(block.collabId, 0, 0, marks, "agent");
  }
  for (const [id, format] of formats) formatBoardText(model.richText(id), format, "agent");
}

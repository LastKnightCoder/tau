import {
  canonicalContractJson,
  prepareContentContract,
  type DataContract,
  prepareWhiteboardContract,
  type WhiteboardContractDefinition,
  type PreparedWhiteboardContract,
} from "@tau/db-schema/content-contracts";
import { canUpgradeColumnContract } from "@tau/collaboration";
import { matchesCanvasContract, type WhiteboardCanvasType } from "./types";

interface BuiltinSpec extends Omit<WhiteboardContractDefinition, "type" | "dataVersion"> {
  data: readonly string[];
  transient?: readonly string[];
  body?: string;
}
const common = [
  "groupId",
  "resizable",
  "autoHeight",
  "sketch",
  "flipX",
  "flipY",
  "locked",
  "hidden",
];
/** 仅分类宿主已知字段；未知插件仍由其精确契约处理。 */
const specs: Readonly<Record<string, BuiltinSpec>> = {
  richtext: {
    // background/topColor 是旧版外观字段，只读投影给 resolveTextStyle 换算
    data: [
      "maxWidth",
      "maxHeight",
      "resized",
      "variant",
      "tone",
      "fontScale",
      "fontFamily",
      "readonly",
      "background",
      "topColor",
    ],
    transient: ["autoFocus"],
    body: "content",
    structure: { text: "richtext", joins: ["layout"], reference: "entity" },
  },
  geometry: {
    data: [
      "geometryType",
      "theme",
      "color",
      "fill",
      "fillOpacity",
      "stroke",
      "strokeWidth",
      "strokeOpacity",
      "fillStyle",
      "paths",
      "extraInfo",
      "fontScale",
      "fontFamily",
      "text",
    ],
    body: "text.content",
    structure: { text: "richtext" },
  },
  arrow: {
    data: [
      "lineType",
      "source",
      "target",
      "points",
      "lineWidth",
      "dashed",
      "dashArray",
      "animated",
      "animationSpeed",
      "midPoint",
      "waypoints",
      "diagramRoute",
      "labelPosition",
      "labelOrientation",
      "labelOffset",
      "fontScale",
      "fontFamily",
      "themeColorId",
      "stroke",
    ],
    body: "description",
    structure: { text: "richtext", canBeContained: false },
  },
  "mind-node": {
    data: [
      "direction",
      "isLeftFold",
      "isRightFold",
      "themeId",
      "themeStyle",
      "layout",
      "theme",
      "background",
      "border",
      "textColor",
      "contentTitle",
      "summaryRange",
      "boundaries",
    ],
    transient: [
      "defaultFocus",
      "actualHeight",
      "level",
      "childrenHeight",
      "leftChildrenHeight",
      "rightChildrenHeight",
      "contentId",
    ],
    body: "text",
    structure: { text: "richtext", container: "free", reference: "entity" },
  },
  column: {
    data: ["title", "color", "collapsed", "padding", "gap", "minWidth", "maxWidth"],
    transient: [
      "isChildDraggingOver",
      "dropIndex",
      "draggingChildId",
      "draggingPosition",
      "dropPlaceholderHeight",
    ],
    collaboration: { textFields: ["title"] },
    structure: { container: "layout", canBeContained: true },
  },
  frame: {
    data: [
      "title",
      "titlePosition",
      "diagramLayout",
      "backgroundColor",
      "borderColor",
      "borderWidth",
      "borderRadius",
      "borderStyle",
      "padding",
      "containmentPolicy",
      "removalPolicy",
      "autoResize",
      "minWidth",
      "minHeight",
    ],
    transient: ["isChildMoveIn"],
    collaboration: { textFields: ["title"] },
    structure: { container: "free" },
  },
  handwrite: { data: ["points", "outline", "segmented"], structure: { container: "free" } },
  "host.whiteboard.ink-block": { data: [] },
  "host.whiteboard.ink-pack": { data: [], resources: [{ path: "source", kind: "file" }] },
  "host.whiteboard.stroke-segment": { data: ["points"] },
  image: {
    data: [
      "src",
      "naturalWidth",
      "naturalHeight",
      "showDescription",
      "description",
      "descriptionPosition",
      "descriptionAlignment",
      "descriptionStyle",
      "shadowSize",
    ],
    collaboration: { textFields: ["description"] },
    resources: [{ path: "src", kind: "image" }],
    structure: { joins: ["layout"] },
  },
  audio: {
    data: ["src", "duration", "title", "isFromTTS", "ttsText"],
    collaboration: { textFields: ["title", "ttsText"] },
    resources: [{ path: "src", kind: "audio" }],
    structure: { joins: ["layout"] },
  },
  video: {
    data: ["src", "naturalWidth", "naturalHeight", "metaInfo"],
    transient: ["videoNoteId"],
    resources: [{ path: "src", kind: "video" }],
    structure: { joins: ["layout"], reference: "entity" },
  },
  webview: {
    data: ["url", "sourceType"],
    resources: [{ path: "url", kind: "file" }],
    structure: { joins: ["layout"] },
  },
  document: {
    data: ["title"],
    transient: ["entityRef"],
    collaboration: { textFields: ["title"] },
    structure: { reference: "entity", joins: ["layout"] },
  },
  excerpt: {
    data: ["source", "quote", "note", "color", "sourceTitle", "imageUrl"],
    resources: [{ path: "imageUrl", kind: "image" }],
    structure: { joins: ["layout"] },
  },
  whiteboard: {
    data: [
      "description",
      "snapshot",
      "maxWidth",
      "maxHeight",
      "resized",
      "fill",
      "fillOpacity",
      "theme",
    ],
    resources: [{ path: "snapshot", kind: "image" }],
    structure: { reference: "entity", joins: ["layout"] },
  },
};

// 兼容读取只允许内置契约明确声明的代次差异，不能扩大资源或正文权限。
export function canReadPreviousBuiltin(from?: DataContract, to?: DataContract): boolean {
  if (canUpgradeColumnContract(from, to)) return true;
  if (
    from?.domain !== "whiteboard-element" ||
    to?.domain !== "whiteboard-element" ||
    from.owner !== "host.whiteboard" ||
    to.owner !== from.owner ||
    from.type !== to.type ||
    from.dataVersion !== 1 ||
    to.dataVersion !== 2 ||
    to.resources.length !== 1
  )
    return false;
  const slot = to.resources[0];
  if (from.type === "excerpt") {
    // 旧摘录没有图片槽，保留原契约读写。
    if (from.resources.length || slot.path !== "imageUrl" || slot.kind !== "image") return false;
    return (
      canonicalContractJson({ ...from, dataVersion: 2, resources: to.resources }) ===
      canonicalContractJson(to)
    );
  }
  return (
    from.type === "host.whiteboard.ink-pack" &&
    slot.kind === "file" &&
    slot.path === "source" &&
    canonicalContractJson({ ...from, dataVersion: 2 }) === canonicalContractJson(to)
  );
}

export function prepareWhiteboardTextContracts(dictionary: Readonly<Record<string, DataContract>>) {
  return Promise.all(
    Object.values(dictionary).map(contract => {
      if (contract.domain !== "editor-node") throw new Error("正文契约领域不符");
      return prepareContentContract(contract.owner, {
        type: contract.type,
        dataVersion: contract.dataVersion,
        kind: contract.kind,
        isVoid: contract.isVoid,
        collaboration: { textFields: contract.textFields },
        resources: contract.resources,
      });
    })
  );
}

export async function prepareBuiltinWhiteboardTypes(): Promise<{
  types: Record<string, WhiteboardCanvasType>;
  prepared: readonly PreparedWhiteboardContract[];
}> {
  const types: Record<string, WhiteboardCanvasType> = {};
  const prepared = await Promise.all(
    Object.entries(specs).map(async ([type, spec]) => {
      const versioned =
        type === "column" || type === "excerpt" || type === "host.whiteboard.ink-pack";
      const entry = await prepareWhiteboardContract("host.whiteboard", {
        type,
        dataVersion: versioned ? 2 : 1,
        collaboration: spec.collaboration,
        resources: spec.resources,
        structure: spec.structure,
      });
      const previous = versioned
        ? await prepareWhiteboardContract("host.whiteboard", {
            type,
            dataVersion: 1,
            collaboration: spec.collaboration,
            resources: type === "excerpt" ? undefined : spec.resources,
            structure:
              type === "column" ? { ...spec.structure, canBeContained: false } : spec.structure,
          })
        : undefined;
      types[type] = {
        contractId: entry.id,
        ...(previous ? { previousContractIds: [previous.id] } : {}),
        dataProperties: [...common, ...spec.data],
        ...(type === "mind-node" ? { recordProperties: ["boundaries"] } : {}),
        transientProperties: spec.transient,
        bodyProperty: spec.body,
      };
      return previous ? [previous, entry] : [entry];
    })
  );
  return { types, prepared: prepared.flat() };
}
/** 同一字段映射供活动画布与只读示意图使用，不推断未知契约。 */
export function canvasFields(
  node: {
    contractId: string;
    data: Readonly<Record<string, unknown>>;
    body?: unknown;
    entity?: { kind: string };
  },
  codec?: WhiteboardCanvasType
): Record<string, unknown> {
  if (!codec || !matchesCanvasContract(codec, node.contractId)) return {};
  const result = Object.fromEntries(
    (codec.dataProperties ?? [])
      .filter(key => Object.hasOwn(node.data, key))
      .map(key => [key, node.data[key]])
  );
  // 引用正文由宿主加载，板内空槽不能作为其内容快照。
  if (codec.bodyProperty && node.body !== undefined && node.entity?.kind !== "content") {
    const path = codec.bodyProperty.split(".");
    let current = result;
    for (const key of path.slice(0, -1)) {
      current[key] = { ...((current[key] as Record<string, unknown>) ?? {}) };
      current = current[key] as Record<string, unknown>;
    }
    current[path[path.length - 1]] = node.body;
  }
  return result;
}

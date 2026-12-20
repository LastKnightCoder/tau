import {
  boardFonts,
  textColors,
  textFlags,
  geometryItems,
  geometryHues,
  geometryFillModes,
} from "@tau/whiteboard/contracts";
import type { ToolParameterSchema } from "@/types/tool";
import {
  arrowMarkers,
  arrowColors,
  textAlignments,
  coordKeys,
  connectionLines,
  connectionSides,
  textLevels,
} from "../../../shared/whiteboard-agent";
const string = { type: "string" };
const number = { type: "number" };
const point = {
  type: "object",
  properties: { x: number, y: number },
  required: ["x", "y"],
  additionalProperties: false,
};
const ratio = { type: "number", minimum: 0, maximum: 1 };
const pin = {
  type: "object",
  properties: { u: ratio, v: ratio },
  required: ["u", "v"],
  additionalProperties: false,
};
const marker = { type: "string", enum: [...arrowMarkers] };
const fontFamily = {
  type: "string",
  enum: [...boardFonts],
  description: "整个元素的字体，内部富文本继承。default 跟随白板。",
};
const fontScale = {
  type: "number",
  minimum: 0.6,
  maximum: 4,
  description: "相对正文字号的倍率，1 为标准。与 textLevel 二选一。",
};
const ink = { type: "string", enum: [...textColors] };
const format = {
  type: "object",
  description:
    "直接修改富文本，省略 match 则处理全部文字。false 取消对应格式，default 清除字色或高亮。",
  properties: {
    ...Object.fromEntries(textFlags.map(key => [key, { type: "boolean" }])),
    color: ink,
    highlight: ink,
    match: {
      type: "string",
      minLength: 1,
      maxLength: 8192,
      description: "段内唯一的连续文字，可用于局部格式。",
    },
  },
  additionalProperties: false,
};
const shape = { type: "string", enum: geometryItems.map(item => item.geometryType) };
const level = { type: "string", enum: [...textLevels] };

const geometry: ToolParameterSchema = {
  type: "object",
  properties: Object.fromEntries(coordKeys.map(k => [k, { type: "number" }])),
  required: ["x", "y", "width", "height"],
  additionalProperties: false,
};
const op = {
  type: "object",
  properties: {
    kind: {
      type: "string",
      enum: [
        "frame",
        "shape",
        "text",
        "connect",
        "update",
        "move",
        "label",
        "style",
        "reconnect",
        "layer",
        "delete",
      ],
    },
    id: { type: "string", description: "创建填本批临时名称，其余填读到的元素 ID" },
    shape,
    fontFamily,
    fontScale,
    format,
    textLevel: level,
    parentId: {
      type: "string",
      description: "所属自由画框 ID，子元素仍用画布绝对坐标。连线留在页级。",
    },
    align: { type: "string", enum: [...textAlignments], description: "图形内文字对齐方式" },
    strokeWidth: { type: "number", minimum: 0, maximum: 32 },
    cornerRadius: { type: "number", minimum: 0, maximum: 2048 },
    dashed: { type: "boolean" },
    labelPosition: {
      ...ratio,
      description:
        "线标沿实际路径的比例，0 起点、0.5 中点、1 终点。省略时横排折线标签优先放在可容纳文字的水平段。",
    },
    labelOrientation: {
      type: "string",
      enum: ["horizontal", "along"],
      description: "线标横排（新线默认）或随线旋转。",
    },
    labelOffset: {
      ...point,
      description: "线标在默认位置上再偏移的画布距离，x 向右、y 向下，各为 -512 到 512。",
    },
    fromMarker: marker,
    toMarker: marker,
    fromOffset: pin,
    toOffset: pin,
    fromPoint: point,
    toPoint: point,
    waypoints: {
      type: "array",
      items: point,
      maxItems: 64,
      description: "正交折线内部拐点，按路径顺序给画布坐标。传 [] 清除。",
    },
    layer: { type: "string", enum: ["front", "back"] },
    color: {
      type: "string",
      enum: [...new Set([...geometryHues, ...arrowColors])],
      description:
        "形状用 red/orange/yellow/green/blue/purple/pink/gray，画框不含 pink，连线还可用 neutral/cyan/indigo/lime。字色用 format.color。",
    },
    fillMode: {
      type: "string",
      enum: [...geometryFillModes],
      description: "浅底描边 soft（默认）、纯色 solid 或仅描边 outline。",
    },
    fromSide: {
      type: "string",
      enum: [...connectionSides],
      description: "起点绑定边，创建时省略将选朝向另一端的边。",
    },
    toSide: {
      type: "string",
      enum: [...connectionSides],
      description: "终点绑定边，创建时省略将选朝向另一端的边。",
    },
    lineType: {
      type: "string",
      enum: [...connectionLines],
      description: "直线、曲线或正交折线，转弯优先使用 orthogonal。",
    },
    geometry: {
      type: "object",
      properties: geometry.properties,
      additionalProperties: false,
      description: "新建指定 x、y、width、height。update 只填要改的绝对位置或尺寸，如 {x:120}。",
    },
    before: geometry,
    text: string,
    beforeText: string,
    beforeRevision: { type: "integer", description: "可在批次统一指定。" },
    from: string,
    to: string,
  },
  required: ["kind", "id"],
  additionalProperties: false,
} satisfies ToolParameterSchema;
const parameters = (properties: Record<string, ToolParameterSchema>, required: string[] = []) => ({
  type: "object" as const,
  properties,
  required,
  additionalProperties: false,
});

export const captureSpec = {
  name: "capture_whiteboard",
  displayName: "截取白板画面",
  risk: "read" as const,
  description:
    "获取当前页的一张真实图片以检查布局。ids 和 region 必须二选一。ids 对一个或多个元素一起取景，包含框内其他元素、遮挡和连线；region 按画布坐标精确裁切，可超出当前视口。布局完成后用截图检查重叠、文字和连线，必要时读取元素后调整并复查。需要支持图片的模型。视频与嵌入网页不含实时画面。",
  parameters: parameters(
    {
      target: string,
      ids: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 64 },
      region: parameters(
        {
          x: { type: "number" },
          y: { type: "number" },
          width: { type: "number", exclusiveMinimum: 0 },
          height: { type: "number", exclusiveMinimum: 0 },
        },
        ["x", "y", "width", "height"]
      ),
    },
    ["target"]
  ),
};

export const CORE_WHITEBOARD_TOOL_SPECS = [
  {
    name: "get_whiteboard_context",
    displayName: "定位白板页",
    risk: "read" as const,
    description:
      "操作前获取 target。省略参数使用当前白板。指定目标时先 list_whiteboards 查询，再传 whiteboardId 和 pages[].id 作为 contentId，可直接后台绘制与截图，无需打开。多页须选定一页，同名先向用户确认。",
    parameters: parameters({
      whiteboardId: { type: "integer", minimum: 1 },
      contentId: { type: "integer", minimum: 1 },
    }),
  },
  {
    name: "read_whiteboard_elements",
    displayName: "读取白板元素",
    risk: "read" as const,
    description:
      "分页读取当前页的元素 ID、位置、简单标签和连线。可指定元素或画布范围。返回的 region 覆盖所有匹配元素，不受分页限制，可直接用于截图。导图节点的完整结构与编辑前提使用 read_whiteboard_mindmap 读取。删除前读取 revision。",
    parameters: parameters(
      {
        target: string,
        ids: { type: "array", items: string, maxItems: 64 },
        region: geometry,
        measure: {
          type: "array",
          maxItems: 64,
          minItems: 1,
          description: "仅测量文字。返回指定宽度下的最小框尺寸，含内边距，按输入顺序。",
          items: parameters(
            {
              kind: { type: "string", enum: ["shape", "text"] },
              shape,
              text: { type: "string", minLength: 1, maxLength: 8192 },
              width: { type: "number", minimum: 1, maximum: 10000 },
              fontFamily,
              fontScale,
              format,
              textLevel: level,
            },
            ["kind", "text", "width"]
          ),
        },
        offset: { type: "integer", minimum: 0 },
      },
      ["target"]
    ),
  },
  {
    name: "apply_whiteboard_operations",
    displayName: "修改白板元素",
    risk: "write" as const,
    description:
      "批量绘图，整批成功或整批不写。创建 frame 画框、shape 形状、text 文字用绝对 geometry，connect 用 from/to 元素 ID（可引用本批临时名称）或 fromPoint/toPoint 自由坐标。绑定端可指定 Side 或 Offset，自由端只传点。线标用 text，手动折点用 waypoints。修改已有元素首选 update，删除用 delete，整批只需在 operations 外传一次最新 beforeRevision，取上次返回的 revision。一个 update 可同时改位置、尺寸、文字、format、样式、layer、线标及连线端点，省略字段保持原值。移动画框会带动成员。删除需同时删除或改接关联线。图形按实测文字扩框，预估用 read_whiteboard_elements.measure。先完成整图再截图自查，按需合并修改后复查。只在原样重试时复用 requestId。导图用 apply_whiteboard_mindmap_operations。",
    parameters: parameters(
      {
        target: string,
        requestId: string,
        beforeRevision: {
          type: "integer",
          minimum: 0,
          description: "修改或删除用白板页的最新 revision，整批共享。",
        },
        operations: { type: "array", items: op, minItems: 1, maxItems: 256 },
      },
      ["target", "requestId", "operations"]
    ),
  },
] as const;

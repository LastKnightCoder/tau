import type { WhiteboardElementSnapshot } from "@tau/collaboration";
import type { createWhiteboardBinding } from "@tau/whiteboard/collaboration";
import { formattedLabel, readBoardFormat } from "@tau/whiteboard/contracts";
import type { BoardLabel } from "@tau/whiteboard/extensions";
import {
  agentElementPrefix,
  cylinderCapRadius,
  pageElements,
  readGeometry,
  updatedGeometry,
  measuredText,
  labelLeaves,
  boardScale,
  boardFamily,
  type AgentLabelSize,
} from "../../../shared/whiteboard-agent";

function measureTitle(title: string) {
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) throw new Error("无法测量画框标题");
  ctx.font = "600 15px system-ui";
  return { width: Math.ceil(ctx.measureText(title).width) + 24, height: 32 };
}

export async function measureAgentLabels(
  board: NonNullable<ReturnType<typeof createWhiteboardBinding>["board"]>,
  operations: Record<string, unknown>[],
  page: () => { children: readonly WhiteboardElementSnapshot[] },
  signal: AbortSignal
) {
  let nodes: Map<string, WhiteboardElementSnapshot> | undefined;
  const labels: BoardLabel[] = [];
  const indices: number[] = [];
  const capInsets = new Map<number, number>();
  const frameSizes: Record<number, AgentLabelSize> = {};
  const previous = new Map<number, Partial<AgentLabelSize>>();
  for (const [index, op] of operations.entries()) {
    if (typeof op.text === "string" && op.text.length > 8192) throw new Error("文字超过限制");
    if (op.kind === "frame") {
      frameSizes[index] = measureTitle(String(op.text ?? ""));
      continue;
    }
    if (op.kind === "shape" || op.kind === "text") {
      if (typeof op.text !== "string" || !op.text) continue;
      const { width } = readGeometry(op.geometry);
      // 文字垂直居中，顶盖占两倍半径，底部留出等高空间。
      if (op.kind === "shape" && op.shape === "cylinder")
        capInsets.set(index, 4 * cylinderCapRadius);
      labels.push({
        type: op.kind === "shape" ? "geometry" : "richtext",
        text: op.text,
        width,
        fontScale: boardScale(op),
        fontFamily: boardFamily(op.fontFamily),
        leaves: formattedLabel(op.text, readBoardFormat(op.format)),
      });
    } else if (
      op.kind === "update" &&
      typeof op.id === "string" &&
      (op.text !== undefined ||
        op.geometry !== undefined ||
        op.fontScale !== undefined ||
        op.textLevel !== undefined ||
        op.fontFamily !== undefined ||
        op.format !== undefined)
    ) {
      nodes ??= new Map(pageElements(page().children).map(node => [node.id, node]));
      const node = nodes.get(op.id);
      if (node?.type === "frame" && typeof op.text === "string") {
        frameSizes[index] = measureTitle(op.text);
        continue;
      }
      if (!node || (node.type !== "geometry" && node.type !== "richtext")) continue;
      const info = node.data.extraInfo;
      if (
        !node.id.startsWith(agentElementPrefix) &&
        !(info && typeof info === "object" && "diagramTheme" in info)
      )
        continue;
      if (
        node.data.geometryType === "cylinder" &&
        info &&
        typeof info === "object" &&
        "capRadius" in info &&
        typeof info.capRadius === "number"
      )
        capInsets.set(index, 4 * info.capRadius);
      const geometry = updatedGeometry(node, op.geometry);
      if (
        op.text === undefined &&
        op.fontScale === undefined &&
        op.textLevel === undefined &&
        op.fontFamily === undefined &&
        op.format === undefined &&
        geometry.width === node.geometry.width &&
        geometry.height >= node.geometry.height
      )
        continue;
      const previousText = measuredText(node);
      const text = op.text !== undefined ? op.text : previousText;
      if (typeof text !== "string" || !text) continue;
      const fontScale = typeof node.data.fontScale === "number" ? node.data.fontScale : undefined;
      const fontFamily = boardFamily(node.data.fontFamily);
      previous.set(index, {
        previousWidth: node.geometry.width,
        previousText,
        fontScale,
        fontFamily,
      });
      const leaves = labelLeaves(node);
      if (op.text !== undefined && leaves?.length !== 1) continue;
      labels.push({
        type: node.type,
        text,
        width: geometry.width,
        fontScale: boardScale(op) ?? fontScale,
        fontFamily: boardFamily(op.fontFamily) ?? fontFamily,
        leaves: formattedLabel(text, readBoardFormat(op.format), leaves),
      });
    } else continue;
    indices.push(index);
  }
  if (!labels.length) return Object.keys(frameSizes).length ? frameSizes : undefined;
  const { measureBoardLabels } = await import("@tau/whiteboard/extensions");
  const sizes = await measureBoardLabels(board, labels, signal);
  return {
    ...frameSizes,
    ...Object.fromEntries(
      sizes.map((size, i) => [
        indices[i],
        {
          ...size,
          height: size.height + (capInsets.get(indices[i]) ?? 0),
          ...previous.get(indices[i]),
        },
      ])
    ),
  };
}

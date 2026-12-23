import { whiteboardEditingFields, type WhiteboardModelCommand } from "@tau/collaboration";
import type { WhiteboardAPI } from "@tau/whiteboard/author";
import type { createWhiteboardBinding } from "@tau/whiteboard/collaboration";
import { fixedType, resizeFixed } from "./fixed.mjs";
import { appearance, geometryFor, palette, type as strokeType } from "./geometry.mjs";

export type InkEdit = { color: number } | { width: number } | { opacity: number } | "restore";
type Binding = ReturnType<typeof createWhiteboardBinding>;
type Node = ReturnType<WhiteboardAPI["getSnapshot"]>["children"][number];

export function editableInk(binding: Binding, node: Node) {
  if (whiteboardEditingFields(node.style ?? {}).locked) return false;
  const identity = binding.model.readElementIdentity(node.id);
  if (!identity || identity.type !== node.type) return false;
  if (node.type === fixedType) {
    return (
      !!binding.options.readHandwrite &&
      binding.board?.extensions?.isHostElement(fixedType) === true &&
      identity.contractId === binding.options.types[fixedType]?.contractId
    );
  }
  const catalog = binding.options.catalog;
  const entry = catalog?.get(identity.contractId);
  return (
    node.type === strokeType &&
    !!entry &&
    !!catalog?.owns("lab.ink", entry) &&
    entry.access === "edit" &&
    binding.options.canEditContract?.(entry) !== false
  );
}

// 调整外观只改标量。原始笔压和切口坐标始终相对落笔原点。
export function applySelection(
  binding: ReturnType<typeof createWhiteboardBinding>,
  api: WhiteboardAPI,
  edit: InkEdit
) {
  const ids = new Set(api.selection.selectedElements.map(element => element.id));
  const { children, pageId } = api.getSnapshot();
  const catalog = binding.options.catalog;
  if (
    !ids.size ||
    !catalog ||
    api.readonly ||
    binding.page !== pageId ||
    !api.captureSubmission()()
  )
    throw Error("请重新选择可编辑的笔迹");
  const commands: WhiteboardModelCommand[] = [];
  const nodes = children.filter(node => ids.has(node.id));
  if (nodes.length !== ids.size) throw Error("暂不支持组合内的笔迹");
  for (const node of nodes) {
    if (!editableInk(binding, node)) throw Error("请只选择未锁定的手写笔迹");
    const { id, type, data, style, geometry } = node;
    const fixed = type === fixedType;
    if (edit === "restore") {
      const unset = Object.keys(data).filter(k => k.startsWith("cut-"));
      if (unset.length) commands.push({ type: "set_data", id, patch: {}, unset });
      continue;
    }
    const contract = binding.model.readElementIdentity(id);
    if (!fixed && (!contract || catalog.get(contract.contractId)?.contract.dataVersion !== 2))
      throw Error("旧版原笔暂不支持外观修改");
    if ("opacity" in edit) {
      if (!Number.isFinite(edit.opacity) || edit.opacity <= 0 || edit.opacity > 1)
        throw Error("透明度无效");
      if (edit.opacity !== (data.inkOpacity ?? style?.opacity))
        commands.push({ type: "set_data", id, patch: { inkOpacity: edit.opacity } });
      continue;
    }
    const current = fixed
      ? { color: data.tint, width: data.tipWidth ?? style?.size }
      : appearance(data);
    if ("color" in edit) {
      if (!Number.isInteger(edit.color) || !palette[edit.color]) throw Error("墨色无效");
      if (edit.color !== current.color)
        commands.push({ type: "set_data", id, patch: { tint: edit.color } });
      continue;
    }
    if (!Number.isFinite(edit.width) || edit.width < 1 || edit.width > 22) throw Error("笔宽无效");
    if (edit.width === current.width) continue;
    const patch = { tipWidth: edit.width };
    if (fixed) {
      const resized = resizeFixed(node, edit.width);
      commands.push(
        { type: "set_data", id, patch },
        { type: "set_node", id, patch: { geometry: resized } }
      );
      continue;
    }
    if (geometry.rotation) throw Error("旋转笔迹暂不支持改宽");
    const before = geometryFor(data);
    const next = geometryFor({ ...data, ...patch });
    commands.push(
      { type: "set_data", id, patch },
      {
        type: "set_node",
        id,
        patch: {
          geometry: {
            ...geometry,
            x: geometry.x + next.left - before.left,
            y: geometry.y + next.top - before.top,
            width: next.width,
            height: next.height,
          },
        },
      }
    );
  }
  if (commands.length) binding.submit(commands, crypto.randomUUID());
}

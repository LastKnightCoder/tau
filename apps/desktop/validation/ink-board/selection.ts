import { whiteboardEditingFields, type WhiteboardModelCommand } from "@tau/collaboration";
import type { WhiteboardAPI } from "@tau/whiteboard/author";
import type { createWhiteboardBinding } from "@tau/whiteboard/collaboration";
import { appearance, geometryFor, type as strokeType } from "./geometry.mjs";

export type InkEdit = { color: number } | { width: number } | "restore";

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
  for (const { id, type, data, style, geometry } of nodes) {
    const identity = binding.model.readElementIdentity(id);
    const entry = identity && catalog.get(identity.contractId);
    if (
      type !== strokeType ||
      !entry ||
      !catalog.owns("lab.ink", entry) ||
      entry.access !== "edit" ||
      binding.options.canEditContract?.(entry) === false ||
      whiteboardEditingFields(style ?? {}).locked
    )
      throw Error("请只选择未锁定的手写笔迹");
    if (edit === "restore") {
      const unset = Object.keys(data).filter(k => k.startsWith("cut-"));
      if (unset.length) commands.push({ type: "set_data", id, patch: {}, unset });
      continue;
    }
    if (entry.contract.dataVersion !== 2) throw Error("旧版原笔暂不支持外观修改");
    const current = appearance(data);
    if ("color" in edit) {
      if (edit.color !== current.color)
        commands.push({ type: "set_data", id, patch: { tint: edit.color } });
      continue;
    }
    if (edit.width === current.width) continue;
    if (geometry.rotation) throw Error("旋转笔迹暂不支持改宽");
    const patch = { tipWidth: edit.width };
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

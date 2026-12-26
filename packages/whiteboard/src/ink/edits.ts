import type { WhiteboardElementSnapshot, WhiteboardModelCommand } from "@tau/collaboration";
import type { CanvasBinding } from "../collaboration/binding";
import { matchesCanvasContract } from "../collaboration/types";
import type { BoardElement } from "../types/element";
import type { InkModel } from "./model";
import { blockType, packType, inkPack } from "./packs";

type Node = WhiteboardElementSnapshot;
export interface InkEdit {
  commands: readonly WhiteboardModelCommand[];
  roots?: readonly Node[];
}

// 只识别内置笔迹的独立标量。插件、资源槽及混合命令仍由画布在完整候选上校验。
export function prepareInkEdit(
  binding: CanvasBinding,
  commands: readonly WhiteboardModelCommand[],
  lookup: (id: string) => Node | undefined
): InkEdit | undefined {
  if (!binding.ink || commands[0]?.type !== "set_data") return;
  const { model, options } = binding;
  let basis = model.readIncrementalSnapshot();
  // 撤销后若还未等到空闲帧，本批命令和投影仍共用提交时核验的结构索引。
  if (!basis && binding.ink.model.plainLayer && options.coalesceLocalGesture) {
    model.prepareLocalTranslations();
    basis = model.readIncrementalSnapshot();
  }

  const types = options.types;
  let segmented: boolean | undefined;
  for (const command of commands) {
    if (command.type !== "set_data" || Object.hasOwn(command, "unset")) return;
    const identity = model.readElementIdentity(command.id);
    if (!identity) return;
    const { contractId, type } = identity;
    const contract = model.contracts.get(contractId);
    if (!contract || contract.owner !== "host.whiteboard" || options.catalog?.get(contractId))
      return;
    // 新旧笔混合编辑不走块的局部重绘路径。
    const legacy = type === "handwrite";
    if (segmented !== undefined && segmented !== legacy) return;
    segmented = legacy;
    const fields = Object.entries(command.patch);
    if (legacy) {
      if (
        contractId !== types.handwrite?.contractId ||
        contract.resources.length ||
        !fields.every(([key, value]) => key.startsWith("cut-") && typeof value === "string")
      )
        return;
      continue;
    }
    let append = false;
    if (type === blockType) {
      if (contractId !== types[blockType]?.contractId || contract.resources.length) return;
      append = true;
    } else if (type === packType) {
      const codec = types[packType];
      if (
        !matchesCanvasContract(codec, contractId) ||
        contract.resources.length !== 1 ||
        contract.resources[0].kind !== "file" ||
        contract.resources[0].path !== "source"
      )
        return;
      // 同一快照下跨块擦除不必逐块复制原件索引。已封存原件只允许写编辑字段。
      const known =
        basis && commands.length > 1 && binding.readSnapshot() === basis
          ? lookup(command.id)
          : undefined;
      const node = known?.contractId === contractId ? known : model.readElementData(command.id);
      if (!node) return;
      const pack = inkPack(node.data);
      append =
        contractId === codec.contractId &&
        !pack.hash &&
        !!options.inkDrafts?.appending(pack.reference);
    } else return;
    if (
      !fields.every(
        ([key, value]) =>
          typeof value === "string" && (key.startsWith("e/") || (append && key.startsWith("s/")))
      )
    )
      return;
  }
  return { commands, roots: basis?.pages.find(page => page.id === binding.page)?.children };
}

// 调用方确认当前是同一纯手写层且无恢复项。块读取器仍须核对根身份和每个变化字段。
export function projectInkChanges(
  ink: InkModel,
  children: BoardElement[],
  roots: readonly Node[],
  edit: InkEdit | undefined,
  project: (node: Node) => BoardElement
): BoardElement[] | undefined {
  if (edit?.roots) {
    const patch = ink.blocks.patchErase(edit.roots, roots, edit.commands);
    if (patch && patch.before.length === children.length) {
      let verified = true;
      const rendered = patch.apply(children, (index, change) => {
        ink.reuseCuts(patch.before[index], change.node);
        const element = project(change.node);
        if (!ink.matches(element, change.node)) verified = false;
        return element;
      });
      for (const [id, change] of patch.changes)
        if (change.removed) ink.binding.projections.delete(id);
      ink.space.erase(patch.before, patch.roots, patch.changes);
      ink.publishLayer(verified ? rendered : undefined, true);
      return rendered;
    }
  }
  const append = ink.blocks.append(roots, id => ink.binding.model.elements.has(id));
  if (!append || append.prior.length !== children.length) return;
  const element = project(append.node);
  const rendered = [...children, element];
  ink.space.append(append.prior, append.roots, append.node);
  ink.publishLayer(ink.matches(element, append.node) ? rendered : undefined);
  return rendered;
}

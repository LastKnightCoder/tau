import * as Y from "yjs";
import {
  WhiteboardModel,
  exportWhiteboardTransfer,
  prepareWhiteboardTransfer,
  whiteboardTransferResources,
  sharedValueEquals as equal,
  replaceText,
  type TransferElement,
  type WhiteboardTransfer,
  type WhiteboardModelCommand,
  type WhiteboardParent,
  type WhiteboardData,
} from "@tau/collaboration";
import { applyNodeTreeContent } from "./nodeTreeDocument";

function elements(board: WhiteboardTransfer) {
  const entries = new Map<string, TransferElement>();
  function visit(node: TransferElement) {
    entries.set(node.id, node);
    node.children.forEach(visit);
  }
  board.pages.forEach(page => page.elements.forEach(visit));
  return entries;
}

function edits(
  model: WhiteboardModel,
  before: TransferElement,
  node: TransferElement,
  commands: WhiteboardModelCommand[]
) {
  const id = node.id;
  if (before.contractId !== node.contractId)
    commands.push({ type: "upgrade_column", id, contractId: node.contractId });
  if (!equal(before.entity, node.entity))
    commands.push({ type: "set_entity", id, entity: node.entity ?? null });
  if (!equal(before.geometry, node.geometry))
    commands.push({ type: "set_node", id, patch: { geometry: node.geometry } });
  const record = model.elements.get(id);
  if (!record) throw new Error("白板元素原始记录缺失");
  if (before.name !== node.name) {
    if (node.name === undefined) record.delete("name");
    else commands.push({ type: "set_node", id, patch: { name: node.name } });
  }
  for (const key of Object.keys(before.style)) {
    if (!Object.hasOwn(node.style, key)) (record.get("style") as Y.Map<unknown>).delete(key);
  }
  for (const [key, value] of Object.entries(node.style)) {
    if (!equal(before.style[key], value))
      commands.push({ type: "set_node", id, patch: { style: { [key]: value } } });
  }
  const contract = model.contracts.get(node.contractId);
  if (!contract || contract.domain !== "whiteboard-element") throw new Error("共享元素契约缺失");
  for (const key of new Set([...Object.keys(before.data), ...Object.keys(node.data)])) {
    const value = node.data[key];
    if (equal(before.data[key], value)) continue;
    if (contract.textFields.includes(key)) {
      if (typeof value !== "string") throw new Error("共享白板文字字段无效");
      replaceText(model.text(id, key), value);
    } else if (node.type === "mind-node" && key === "boundaries" && Array.isArray(value)) {
      commands.push({
        type: "patch_records",
        id,
        field: key,
        before: (before.data[key] ?? []) as WhiteboardData[],
        after: value as WhiteboardData[],
      });
    } else if (value === undefined)
      commands.push({ type: "set_data", id, patch: {}, unset: [key] });
    else commands.push({ type: "set_data", id, patch: { [key]: value } });
  }
  if (!equal(before.body, node.body)) {
    if (Array.isArray(node.body))
      applyNodeTreeContent(model.richText(id), structuredClone(node.body), {});
    else if (typeof node.body === "string") replaceText(model.text(id), node.body);
    else throw new Error("共享白板正文类型不匹配");
  }
}

export async function fitsStandalonePage(
  base: Uint8Array,
  pageIds: readonly string[],
  target: WhiteboardTransfer
) {
  const original = await WhiteboardModel.openCheckpoint(base);
  try {
    const scope = new Set(pageIds);
    const pages = original.readPageHeaders().filter(page => scope.has(page.id));
    return (
      original.title.toString() === target.title &&
      pages.length === target.pages.length &&
      pages.every(
        (page, i) => page.id === target.pages[i].id && page.title === target.pages[i].title
      )
    );
  } finally {
    original.dispose();
    original.doc.destroy();
  }
}

// 部分页共享时，房间看不到的页面及其演示引用仍归原稿，不能把缺席解释为删除。
function restorePrivatePages(
  before: WhiteboardTransfer,
  room: WhiteboardTransfer,
  selected: readonly string[]
) {
  const scope = new Set(selected);
  if (
    scope.size !== selected.length ||
    !scope.size ||
    before.pages.filter(page => scope.has(page.id)).length !== scope.size
  )
    throw new Error("共享页面与原稿不符");
  if (scope.size === before.pages.length) return room;
  const keep = before.pages.filter(page => !scope.has(page.id));
  const privateNodes = elements({ ...before, pages: keep });
  if (
    room.pages.some(page => keep.some(other => page.id === other.id)) ||
    [...elements(room).keys()].some(id => privateNodes.has(id))
  )
    throw new Error("共享页面与个人页面身份冲突");
  let index = 0;
  const pages: WhiteboardTransfer["pages"] = [];
  for (const page of before.pages) {
    if (!scope.has(page.id)) pages.push(page);
    else if (index < room.pages.length) pages.push(room.pages[index++]);
  }
  pages.push(...room.pages.slice(index));
  const presentations = structuredClone(room.presentations);
  for (const [position, sequence] of before.presentations.entries()) {
    const shared = presentations.find(item => item.id === sequence.id);
    const frames = shared?.frames ?? [];
    for (const [frameIndex, frame] of sequence.frames.entries()) {
      const hidden = frame.elements.filter(id => privateNodes.has(id));
      if (!hidden.length) continue;
      const current = frames.find(item => item.id === frame.id);
      if (!current) frames.splice(frameIndex, 0, { ...frame, elements: hidden });
      else
        for (const [elementIndex, id] of frame.elements.entries()) {
          if (privateNodes.has(id)) current.elements.splice(elementIndex, 0, id);
        }
    }
    if (!shared && frames.length) presentations.splice(position, 0, { ...sequence, frames });
  }
  const target = {
    ...room,
    pages,
    presentations,
    contracts: { ...before.contracts, ...room.contracts },
  };
  target.resources = whiteboardTransferResources(target);
  return target;
}

// 只更新在发布快照里实际改变的字段。新建对象复用转移计划，保留旧对象已有的 Yjs 身份。
export async function reconcileWhiteboardProjection(
  base: Uint8Array,
  room: WhiteboardTransfer,
  pageIds: readonly string[]
) {
  const model = await WhiteboardModel.openCheckpoint(base);
  const empty = new WhiteboardModel(new Y.Doc({ gc: false }));
  try {
    if (model.doc.share.has("meta")) throw new Error("个人白板基线不能带有共享身份");
    const before = exportWhiteboardTransfer(model, room.sourceDocumentId);
    const target = restorePrivatePages(before, room, pageIds);
    const old = elements(before),
      next = elements(target);
    const oldPages = new Map(before.pages.map(page => [page.id, page]));
    const plan = await prepareWhiteboardTransfer(empty, target, {
      targetDocumentId: target.sourceDocumentId,
      baseline: true,
    });
    await model.installContracts(target.contracts);
    const commands = plan.commands.filter(command => {
      if (command.type === "edit_title" || command.type === "set_presentation") return false;
      return "id" in command && command.id && !old.has(command.id) && !oldPages.has(command.id);
    });
    const children = new Map<string, TransferElement[]>();
    for (const page of before.pages) children.set(page.id, page.elements);
    for (const node of old.values()) children.set(node.id, node.children);
    const ids = (nodes: readonly { id: string }[]) => nodes.map(node => node.id);
    const order = (parent: WhiteboardParent, nodes: TransferElement[]) => {
      const was = (children.get(parent.id) ?? []).filter(node => next.has(node.id));
      const appended = nodes.filter(node => !old.has(node.id));
      if (equal(ids([...was, ...appended]), ids(nodes))) return;
      // 倒序插到下一项前，最后一个元素移到末尾。跨父级移动也必须重新绑定。
      for (let i = nodes.length - 1; i >= 0; i--)
        commands.push(
          nodes[i + 1]
            ? { type: "move_node", id: nodes[i].id, parent, beforeId: nodes[i + 1].id }
            : { type: "move_node", id: nodes[i].id, parent }
        );
    };
    replaceText(model.title, target.title);
    for (const page of target.pages) {
      const previous = oldPages.get(page.id);
      if (previous) {
        const record = model.pages.get(page.id);
        if (!record) throw new Error("白板页面原始记录缺失");
        replaceText(record.get("title") as Y.Text, page.title);
        if (!equal(previous.sketch, page.sketch)) {
          if (page.sketch)
            commands.push({ type: "set_page_sketch", id: page.id, sketch: page.sketch });
          else record.delete("sketch");
        }
      }
      order({ kind: "page", id: page.id }, page.elements);
    }
    for (const node of next.values()) {
      const previous = old.get(node.id);
      if (previous) edits(model, previous, node, commands);
      order({ kind: "element", id: node.id }, node.children);
    }
    const removed = [...old.keys()].filter(id => !next.has(id));
    for (let i = 0; i < removed.length; i += 256)
      commands.push({ type: "remove_nodes", ids: removed.slice(i, i + 256) });
    const live = new Set(ids(target.pages));
    for (const id of oldPages.keys())
      if (!live.has(id)) commands.push({ type: "remove_page", id, observedElementIds: [] });
    if (
      !equal(
        [...oldPages.keys()]
          .filter(id => live.has(id))
          .concat(ids(target.pages).filter(id => !oldPages.has(id))),
        ids(target.pages)
      )
    )
      for (const page of target.pages) commands.push({ type: "move_page", id: page.id });
    if (!equal(before.presentations, target.presentations))
      commands.push({
        type: "set_presentation",
        before: before.presentations,
        after: target.presentations,
      });
    if (commands.length)
      model.submitChunks(
        commands,
        null,
        plan.prepared,
        plan.initialBodies.filter(body => !old.has(body.id))
      );
    const bytes = await model.validateAndEncode();
    const actual = exportWhiteboardTransfer(model, target.sourceDocumentId);
    if (
      !equal(actual.pages, target.pages) ||
      actual.title !== target.title ||
      !equal(actual.presentations, target.presentations)
    )
      throw new Error("共享白板回写对账失败，原稿和房间已保留");
    return bytes;
  } finally {
    empty.dispose();
    empty.doc.destroy();
    model.dispose();
    model.doc.destroy();
  }
}

// 只允许同一份个人原稿的后继，避免数据库被替换后把两个无关根拼接。
export async function mergeWhiteboardProjection(
  base: Uint8Array,
  current: Uint8Array,
  candidate: Uint8Array
) {
  const original = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(base));
  for (const bytes of [current, candidate]) {
    const head = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(bytes));
    for (const [client, clock] of original)
      if ((head.get(client) ?? 0) < clock) throw new Error("个人白板基线已替换，保留共享结果");
  }
  const model = await WhiteboardModel.openCheckpoint(current);
  try {
    if (
      model.doc.share.has("meta") ||
      (await model.receive(candidate)).status !== "applied" ||
      model.doc.share.has("meta")
    )
      throw new Error("共享结果无法合入当前原稿，已保留修改");
    return await model.validateAndEncode();
  } finally {
    model.dispose();
    model.doc.destroy();
  }
}

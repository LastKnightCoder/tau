import * as Y from "yjs";
import { currentHandwrite, createFixedReader, fixedType, segmentType } from "./fixed.mjs";
import { WhiteboardModel, type WhiteboardElementSnapshot } from "@tau/collaboration";
import type { WhiteboardContractCatalog } from "@tau/whiteboard/collaboration";
import type { WhiteboardData } from "@tau/whiteboard/author";
import { type as strokeType, validateInk } from "./geometry.mjs";

export const readers = { current: "当前版", a: "M3-A 兼容", b: "M3-B 兼容" };
export type Reader = keyof typeof readers;

export function inspectInk(data: WhiteboardData, reader: Reader, version: number) {
  if (reader !== "current" && version !== 1) throw Error("旧端不支持该笔迹版本");
  if (
    version === 1 &&
    (data.tint !== undefined || data.tipWidth !== undefined || data.inkOpacity !== undefined)
  )
    throw Error("旧笔迹不支持外观字段");
  const packet = data.ink;
  if (typeof packet !== "string") throw Error("原笔缺失");
  // A/B 曾共用 v1 契约，单凭契约号无法判断旧读取器是否看得懂。
  if (packet.startsWith("ib1:")) {
    if (reader === "a") throw Error("当前读取器不支持紧凑笔迹");
  } else if (version !== 1 || !packet.startsWith("tauink1.")) throw Error("未知笔迹编码");
  validateInk(data);
}

export function watchCompatibility(
  model: WhiteboardModel,
  catalog: WhiteboardContractCatalog,
  reader: Reader,
  types: Record<string, { contractId: string }>,
  handwrite = currentHandwrite
) {
  const unsupported = new Map<string, string>();
  const listeners = new Set<() => void>();
  let message = "";
  function inspect(id: string) {
    unsupported.delete(id);
    try {
      const identity = model.readElementIdentity(id);
      if (!identity || identity.type !== strokeType) return;
      const entry = catalog.get(identity.contractId);
      if (!entry || entry.access !== "edit" || !catalog.owns("lab.ink", entry))
        throw Error("笔迹契约版本不受支持");
      const node = model.readElementData(id);
      if (!node) throw Error("原笔缺失");
      inspectInk(node.data, reader, entry.contract.dataVersion);
    } catch (error) {
      unsupported.set(id, error instanceof Error ? error.message : "笔迹不可读");
    }
  }
  function publish() {
    const next = unsupported.size
      ? `${unsupported.size} 笔无法安全编辑 · ${unsupported.values().next().value}`
      : "";
    if (next === message) return;
    message = next;
    for (const listener of listeners) listener();
  }
  // 子段变化只触发旧笔检查。普通新笔追加不必反复还原全板。
  let legacyIds = new Set<string>();
  let segments = new Map<string, string>();
  function readLegacy(changed?: Set<string>) {
    const nextSegments = new Map<string, string>();
    const next = new Set<string>();
    function visit(node: WhiteboardElementSnapshot) {
      if (node.type === fixedType) {
        next.add(node.id);
        for (const child of node.children) nextSegments.set(child.id, node.id);
        if (
          changed &&
          legacyIds.has(node.id) &&
          !changed.has(node.id) &&
          !node.children.some(child => changed.has(child.id))
        )
          return;
        unsupported.delete(node.id);
        try {
          if (
            node.contractId !== types[fixedType]?.contractId ||
            node.children.some(
              child =>
                child.type !== segmentType || child.contractId !== types[segmentType]?.contractId
            )
          )
            throw Error("无法确认旧手写契约");
          if (
            reader !== "current" &&
            Object.keys(node.data).some(
              key => key.startsWith("cut-") || ["tint", "tipWidth", "inkOpacity"].includes(key)
            )
          )
            throw Error("旧读取器不支持此笔的编辑");
          handwrite.fixedInk(node);
        } catch (error) {
          unsupported.set(node.id, error instanceof Error ? error.message : "旧手写不可读");
        }
      }
      for (const child of node.children) visit(child);
    }
    const snapshot = model.read();
    for (const page of snapshot.pages) {
      page.children.forEach(visit);
      page.recovery.forEach(visit);
    }
    snapshot.recovery.forEach(visit);
    for (const id of legacyIds)
      if (!next.has(id)) {
        unsupported.delete(id);
        handwrite.forget(id);
      }
    legacyIds = next;
    segments = nextSegments;
  }
  function scan() {
    unsupported.clear();
    for (const id of model.elements.keys()) inspect(id);
    readLegacy();
    publish();
  }
  scan();
  model.elements.observeDeep(events => {
    const ids = new Set<string>();
    for (const event of events) {
      if (event.target === model.elements) for (const key of event.keys.keys()) ids.add(key);
      else if (typeof event.path[0] === "string") ids.add(event.path[0]);
      else return scan();
    }
    const changed = new Set<string>();
    for (const id of ids) {
      inspect(id);
      const parent = segments.get(id);
      if (parent) changed.add(parent);
      const type = model.readElementIdentity(id, { includeRemoved: true })?.type;
      if (legacyIds.has(id) || type === fixedType || type === segmentType) changed.add(id);
    }
    if (changed.size) readLegacy(changed);
    publish();
  });
  // 撤销/重做创建可能只切换可见性，原笔本身没有产生事件。
  model.creations.observe(event => {
    if (
      unsupported.size ||
      !Array.from(event.transaction.changed.keys()).some(key => Object.is(key, model.elements))
    )
      return scan();
    for (const change of event.changes.keys.values()) if (change.action !== "add") return scan();
  });
  return {
    getSnapshot: () => message,
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    unavailable: (id: string) => unsupported.has(id),
  };
}

// 先在当代读取器检查完整副本，避免把未知载荷交给没有只读保护的旧视图。
export function acceptsHistory(
  catalog: WhiteboardContractCatalog,
  reader: Reader,
  state: number[],
  types: Record<string, { contractId: string }>
) {
  const model = new WhiteboardModel(new Y.Doc({ gc: false }));
  try {
    Y.applyUpdate(model.doc, Uint8Array.from(state));
    return !watchCompatibility(model, catalog, reader, types, createFixedReader()).getSnapshot();
  } finally {
    model.dispose();
    model.doc.destroy();
  }
}

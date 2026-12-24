import * as Y from "yjs";
import { NodeTree } from "./node-tree";
import {
  contractResourceSpecs,
  contentResourceSlots,
  contentResourceValues,
  mapNodeResources,
} from "@tau/db-schema/content-resources";
import { canonicalJson } from "@tau/db-schema/replication";

/** 只改契约声明的资源属性，删除但可恢复的节点保留同样的引用语义。 */
export async function prepareNodeResourceUpdate(
  state: Uint8Array,
  prepare: (reference: string, field: string) => Promise<string>,
  check: () => void,
  replayClientId?: number
): Promise<Uint8Array | null> {
  const doc = new Y.Doc({ gc: false });
  let tree: NodeTree | undefined;
  try {
    Y.applyUpdate(doc, state);
    if (replayClientId !== undefined) {
      if (doc.store.clients.has(replayClientId)) throw new Error("资源迁移写入身份已被占用");
      doc.clientID = replayClientId;
    }
    tree = new NodeTree(doc);
    const vector = Y.encodeStateVector(doc),
      replacements = new Map<string, string>();
    const transform = async (reference: string, field = "") => {
      const key = canonicalJson([reference, field]);
      if (!replacements.has(key)) {
        check();
        replacements.set(key, await prepare(reference, field));
        check();
      }
      return replacements.get(key) ?? reference;
    };
    let changed = false;
    for (const id of tree.nodes.keys()) {
      const contract = tree.contract(id);
      if (!contract) throw new Error("资源准备缺少节点契约");
      const properties = tree.properties(id).toJSON(),
        next = new Map<string, string>();
      for (const slot of contentResourceSlots(properties, contractResourceSpecs(contract)))
        for (const reference of contentResourceValues(slot))
          next.set(reference, await transform(reference));
      const mapped = mapNodeResources(properties, contractResourceSpecs(contract), reference =>
        next.get(reference)
      );
      if (canonicalJson(properties) !== canonicalJson(mapped)) {
        const patch = Object.fromEntries(
          Object.entries(mapped).filter(
            ([key, value]) => canonicalJson(value) !== canonicalJson(properties[key])
          )
        );
        tree.setProperties(id, patch, "resource-preparation");
        changed = true;
      }
    }
    const meta = doc.getMap("meta"),
      banner = meta.get("bannerBg");
    if (typeof banner === "string" && banner) {
      const next = await transform(banner, "bannerBg");
      if (next !== banner) {
        meta.set("bannerBg", next);
        changed = true;
      }
    }
    check();
    return changed ? Y.encodeStateAsUpdate(doc, vector) : null;
  } finally {
    tree?.dispose();
    doc.destroy();
  }
}

/** 宿主只补元数据中的可证明身份，保留正文及全部既有Yjs结构。 */
export async function prepareNodeMetadataUpdate(
  state: Uint8Array,
  prepare: (
    properties: Record<string, unknown>,
    owner: string,
    type: string
  ) => Promise<Record<string, unknown> | null>,
  check: () => void
): Promise<Uint8Array | null> {
  const doc = new Y.Doc({ gc: false });
  let tree: NodeTree | undefined;
  try {
    Y.applyUpdate(doc, state);
    tree = new NodeTree(doc);
    const vector = Y.encodeStateVector(doc);
    let changed = false;
    for (const id of tree.nodes.keys()) {
      const contract = tree.contract(id);
      if (!contract) throw new Error("元数据准备缺少节点契约");
      check();
      const patch = await prepare(tree.properties(id).toJSON(), contract.owner, contract.type);
      check();
      if (patch) {
        tree.setProperties(id, patch, "metadata-preparation");
        changed = true;
      }
    }
    return changed ? Y.encodeStateAsUpdate(doc, vector) : null;
  } finally {
    tree?.dispose();
    doc.destroy();
  }
}

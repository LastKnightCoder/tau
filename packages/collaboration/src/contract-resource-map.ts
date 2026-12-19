import type { SharedContent } from "./protocol";
import * as Y from "yjs";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { collectNodeDocumentResources, readNodeDocument } from "./node-document";
import { contentProjectionsEqual } from "./content-projection";
import { NODE_DOCUMENT_VERSION, readDocumentIdentity } from "./document-version";
import {
  NODE_CONTRACT_PROPERTY,
  type ContentContractDictionary,
} from "@tau/db-schema/content-contracts";
import {
  contractResourceSpecs,
  contentResourceSlots,
  contentResourceValues,
  mapNodeResources,
} from "@tau/db-schema/content-resources";

interface ResourceDocument {
  content: readonly unknown[];
  contracts?: ContentContractDictionary | null;
  documentId?: string | null;
  revision?: string | null;
  librarySourceId?: string | null;
  stateHash?: string | null;
  checkpoint?(): { state: Uint8Array; hash: string; projectionRevision: string } | undefined;
}

export function visitStoredContentResources(
  document: ResourceDocument,
  visit: (reference: string) => void
) {
  const { contracts } = document;
  if (
    !contracts ||
    !Object.values(contracts).some(contract => contractResourceSpecs(contract).length)
  )
    return;
  const walk = (nodes: readonly unknown[]) => {
    for (const raw of nodes) {
      if (!raw || typeof raw !== "object") continue;
      const node = raw as Record<string, unknown>;
      if (!Array.isArray(node.children)) continue;
      const id = node[NODE_CONTRACT_PROPERTY];
      const contract = typeof id === "string" ? contracts[id] : undefined;
      if (contract?.domain === "editor-node" && contract.type === node.type) {
        for (const slot of contentResourceSlots(node, contractResourceSpecs(contract)))
          for (const value of contentResourceValues(slot)) visit(value);
      }
      walk(node.children);
    }
  };
  walk(document.content);
}

/** 只核对同一正文已声明的原引用。网页导航和普通文本不提供附件持有依据。 */
export function storedContentResourceLookup(read: () => ResourceDocument | null) {
  let references: Set<string> | undefined;
  return (reference: string) => {
    if (!references) {
      const previous = read();
      const values = new Set<string>();
      if (previous) visitStoredContentResources(previous, value => values.add(value));
      // 撤销可恢复的节点及封面只存在于检查点，候选自身不能证明这些地址已经保存。
      const checkpoint = previous?.checkpoint?.();
      if (
        checkpoint &&
        previous?.documentId &&
        previous.revision === checkpoint.projectionRevision
      ) {
        if (bytesToHex(sha256(checkpoint.state)) !== checkpoint.hash)
          throw new Error("正文检查点摘要不一致，原正文保留");
        const doc = new Y.Doc({ gc: false });
        try {
          Y.applyUpdate(doc, checkpoint.state);
          const identity = readDocumentIdentity(doc);
          if (
            identity.version === NODE_DOCUMENT_VERSION &&
            !doc.store.pendingStructs &&
            !doc.store.pendingDs
          ) {
            // 旧会话使用本机别名，须由同库正文头的原件摘要和同一修订的可见内容共同证明。
            const bound =
              identity.documentId === previous.documentId ||
              (/^local:[a-f0-9]{64}$/.test(identity.documentId) &&
                previous.librarySourceId &&
                previous.stateHash === checkpoint.hash &&
                contentProjectionsEqual(previous.content, readNodeDocument(doc).content));
            if (bound) for (const value of collectNodeDocumentResources(doc)) values.add(value);
          }
        } finally {
          doc.destroy();
        }
      }
      references = values;
    }
    return references.has(reference);
  };
}

export async function mapContractDocumentResources(
  value: SharedContent,
  contracts: ContentContractDictionary,
  map: (reference: string, field: string) => Promise<string>
): Promise<SharedContent> {
  const mapped = new Map<string, Promise<string>>();
  const transform = (reference: string, field = "") => {
    const key = JSON.stringify([reference, field]);
    let result = mapped.get(key);
    if (!result) {
      result = map(reference, field);
      mapped.set(key, result);
    }
    return result;
  };
  const visit = async (
    node: SharedContent["content"][number]
  ): Promise<SharedContent["content"][number]> => {
    if (!Array.isArray(node.children)) return node;
    const id = node[NODE_CONTRACT_PROPERTY];
    const contract = typeof id === "string" ? contracts[id] : undefined;
    if (!contract || contract.domain !== "editor-node" || contract.type !== node.type)
      throw new Error("资源投影缺少匹配的节点契约");
    const replacements = new Map<string, string>();
    for (const slot of contentResourceSlots(node, contractResourceSpecs(contract)))
      for (const reference of contentResourceValues(slot))
        replacements.set(reference, await transform(reference));
    return {
      ...mapNodeResources(node, contractResourceSpecs(contract), reference =>
        replacements.get(reference)
      ),
      children: await Promise.all(node.children.map(visit)),
    };
  };
  return {
    ...value,
    bannerBg: value.bannerBg ? await transform(value.bannerBg, "bannerBg") : value.bannerBg,
    content: await Promise.all(value.content.map(visit)),
  };
}

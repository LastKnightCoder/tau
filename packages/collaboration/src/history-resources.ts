import * as Y from "yjs";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { isLocalResourceHost } from "@tau/db-schema/content-resources";
import {
  canonicalJson,
  RESOURCE_REFERENCE_PREFIX,
  resourceReferenceId,
} from "@tau/db-schema/replication";
import { collectNodeDocumentResources } from "./node-document";
import { readDocumentIdentity } from "./document-version";
import { isSafeResource } from "./resource-policy";

export interface HistoryResourceVersion {
  id: string;
  document_id: string;
  version_key: string;
  previous_id: string | null;
  target_id: string | null;
  checkpoint: number;
  metadata: string;
  state: Uint8Array | null;
  retired: number;
}

export function historyResourcePayloadHash<T>(
  version: HistoryResourceVersion,
  digest: (bytes: Uint8Array) => T
): T {
  const header = new TextEncoder().encode(
    canonicalJson([
      version.id,
      version.document_id,
      version.version_key,
      version.previous_id,
      version.target_id,
      Number(version.checkpoint),
      version.metadata,
      Number(version.retired),
    ])
  );
  const payload = new Uint8Array(header.length + (version.state?.length ?? 0));
  payload.set(header);
  if (version.state) payload.set(version.state, header.length);
  return digest(payload);
}

const isExternal = (reference: string, banner: unknown) =>
  !reference.startsWith("tau-collab") &&
  (isSafeResource(reference) ||
    (reference === banner &&
      /^(?:#|[a-z-]+$|(?:rgb|hsl)a?\(|(?:repeating-)?(?:linear|radial|conic)-gradient\(|var\(|url\()/i.test(
        reference
      ) &&
      isSafeResource(reference, "bannerBg")));

/** 本机 HTTP 预览仍依赖原件。只在回收时加严检查，避免改变已发布的历史清单。 */
export function hasLocalResourcePreview(value: string): boolean {
  if (/^https?:/i.test(value)) return isLocalResourceHost(new URL(value).hostname);
  for (const match of value.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/gi)) {
    if (isLocalResourceHost(new URL(match[1]).hostname)) return true;
  }
  return false;
}

export function inspectNodeDocumentResources<T>(
  doc: Y.Doc,
  digest: (bytes: Uint8Array) => T,
  purpose: "history" | "retention" = "history"
) {
  const resources = new Set<string>(),
    unresolved = new Set<string>(),
    banner = doc.getMap("meta").get("bannerBg");
  for (const reference of collectNodeDocumentResources(doc)) {
    if (reference.startsWith(RESOURCE_REFERENCE_PREFIX))
      resources.add(resourceReferenceId(reference));
    else if (
      !isExternal(reference, banner) ||
      (purpose === "retention" && hasLocalResourcePreview(reference))
    )
      unresolved.add(reference);
  }
  return {
    resources: [...resources].sort(),
    unresolved: [...unresolved].map(reference => digest(new TextEncoder().encode(reference))),
  };
}

/** 摘要端口可同步或异步；回放原件只在计算期间持有，不访问本机文件。 */
export function historyResourceValue<T>(
  version: HistoryResourceVersion,
  replay: () => Y.Doc,
  digest: (bytes: Uint8Array) => T
) {
  if (Number(version.retired) === 1 && !version.state)
    return {
      payloadHash: historyResourcePayloadHash(version, digest),
      stateHash: null,
      resources: [] as string[],
      unresolved: [digest(new TextEncoder().encode("retired-history-payload"))],
    };
  const doc = replay();
  try {
    const resources = inspectNodeDocumentResources(doc, digest);
    return {
      payloadHash: historyResourcePayloadHash(version, digest),
      stateHash: digest(Y.encodeStateAsUpdate(doc)),
      ...resources,
    };
  } finally {
    doc.destroy();
  }
}

const localIdentity = /^local:[a-f0-9]{64}$/;

export class HistoryBaselineRequired extends Error {
  constructor() {
    super("历史准入回放无效，旧会话快照缺少原始基线，原材料保留");
  }
}

// 中途快照能独立恢复内容，但旧会话与稳定正文的绑定只记录在原始基线中。
function needsLocalBaseline(part: HistoryResourceVersion): boolean {
  const doc = new Y.Doc({ gc: false });
  try {
    Y.applyUpdate(doc, part.state as Uint8Array);
    const { documentId } = readDocumentIdentity(doc);
    return documentId !== part.document_id && localIdentity.test(documentId);
  } catch (error) {
    throw new Error("历史准入回放无效，无法读取快照身份，原材料保留", { cause: error });
  } finally {
    doc.destroy();
  }
}

export const isMobileHistoryBaseline = (key: string) =>
  key.startsWith("observed-mobile-base:") || key.startsWith("mobile-base:");

function mobileBaselineMismatch(
  part: HistoryResourceVersion,
  proof: HistoryResourceVersion,
  baseline: string
) {
  if (
    !part.state ||
    part.previous_id !== null ||
    part.target_id !== null ||
    part.retired ||
    part.id !== canonicalJson([part.document_id, part.version_key]) ||
    proof.document_id !== part.document_id ||
    proof.previous_id !== null ||
    proof.target_id !== null ||
    proof.retired ||
    !proof.checkpoint ||
    JSON.parse(proof.metadata).kind !== "baseline" ||
    proof.version_key !== "base:" + bytesToHex(sha256(part.state)) ||
    proof.id !== canonicalJson([part.document_id, proof.version_key]) ||
    proof.state?.length !== part.state.length ||
    part.state.some((byte, i) => byte !== proof.state?.[i])
  )
    return "baseline-digest";
  const metadata = JSON.parse(part.metadata);
  if (metadata.stateHash !== undefined && metadata.stateHash !== proof.version_key.slice(5))
    return "baseline-digest";
  if (part.version_key.startsWith("mobile-base:"))
    return part.version_key === "mobile-base:" + baseline && part.metadata === proof.metadata
      ? undefined
      : "baseline-source";
  const prefix = "observed-mobile-base:";
  try {
    const key = JSON.parse(part.version_key.slice(prefix.length));
    if (!Array.isArray(key) || typeof key[0] !== "string") return "baseline-format";
    const source = JSON.parse(key[0]);
    if (
      !Array.isArray(source) ||
      typeof source[0] !== "string" ||
      !source[0] ||
      key[0] !== canonicalJson([source[0], part.document_id])
    )
      return "baseline-source";
    if (key[2] !== part.metadata) return "baseline-metadata";
    return part.version_key === prefix + canonicalJson([key[0], baseline, part.metadata])
      ? undefined
      : "baseline-format";
  } catch {
    return "baseline-format";
  }
}

export function checkHistoryResourceBudget(count: number, bytes: number) {
  if (count > 8192 || bytes > 64 * 1024 * 1024)
    throw new Error("历史准入回放超过接纳预算，原材料保留");
}

export function historyResourceChain(
  target: HistoryResourceVersion,
  read: (id: string) => HistoryResourceVersion | undefined
): HistoryResourceVersion[] {
  const chain: HistoryResourceVersion[] = [],
    seen = new Set<string>();
  let current = target,
    tracingBaseline = false,
    total = 0;
  for (;;) {
    if (seen.has(current.id) || current.document_id !== target.document_id || !current.state)
      throw new Error("历史准入身份链不完整或存在循环");
    seen.add(current.id);
    chain.push(current);
    total += current.state.byteLength;
    checkHistoryResourceBudget(chain.length, total);
    if (current.checkpoint) {
      if (JSON.parse(current.metadata).kind === "baseline") {
        // 旧移动键没有原件摘要。旁证只从已有的同文档原始基线读取，不能从待验证的正文生成。
        if (isMobileHistoryBaseline(current.version_key) && needsLocalBaseline(current)) {
          const id = canonicalJson([
            current.document_id,
            "base:" + bytesToHex(sha256(current.state)),
          ]);
          const proof = read(id);
          if (!proof?.state || proof.retired) throw new HistoryBaselineRequired();
          checkHistoryResourceBudget(chain.length + 1, total + proof.state.byteLength);
          chain.push(proof);
        }
        break;
      }
      if (!tracingBaseline && !needsLocalBaseline(current)) break;
      tracingBaseline = true;
    }
    if (tracingBaseline && !current.previous_id) throw new HistoryBaselineRequired();
    if (!current.previous_id) throw new Error("历史准入缺少检查点");
    const prior = read(current.previous_id);
    if (!prior && tracingBaseline) throw new HistoryBaselineRequired();
    if (!prior) throw new Error("历史准入缺少前一版本");
    current = prior;
  }
  return chain.reverse();
}

function localBaselineMismatch(part: HistoryResourceVersion) {
  if (Number(part.checkpoint) !== 1 || !part.state || JSON.parse(part.metadata).kind !== "baseline")
    return "baseline-kind";
  const revision = bytesToHex(sha256(part.state));
  if (part.version_key.startsWith("base:"))
    return part.version_key === `base:${revision}` ? undefined : "baseline-digest";

  // 主库归档以正文 ID 为来源，桌面缓存则以 [资料库来源, 正文 ID] 为来源。
  const prefix = "observed-base:";
  if (!part.version_key.startsWith(prefix)) return "baseline-format";
  const key: unknown = JSON.parse(part.version_key.slice(prefix.length));
  if (!Array.isArray(key) || typeof key[0] !== "string") return "baseline-format";
  const source = key[0];
  if (source !== part.document_id) {
    const cache: unknown = JSON.parse(source);
    if (!Array.isArray(cache) || typeof cache[0] !== "string" || !cache[0])
      return "baseline-source";
    if (source !== canonicalJson([cache[0], part.document_id])) return "baseline-source";
  }
  if (key[1] !== revision) return "baseline-digest";
  if (key[2] !== part.metadata) return "baseline-metadata";
  return part.version_key === prefix + canonicalJson([source, revision, part.metadata])
    ? undefined
    : "baseline-format";
}

function historyKeyKind(key: string) {
  for (const prefix of [
    "observed-mobile-base",
    "mobile-base",
    "observed-base",
    "base",
    "op",
    "revision",
  ])
    if (key.startsWith(prefix + ":")) return prefix;
  return "other";
}

export function replayHistoryResourceChain(
  target: HistoryResourceVersion,
  chain: readonly HistoryResourceVersion[]
): Y.Doc {
  let doc = new Y.Doc({ gc: false });
  let stage = "读取历史快照";
  let index = -1;
  let mismatch: string | undefined;
  try {
    let identity: ReturnType<typeof readDocumentIdentity> | undefined;
    for (const part of chain) {
      index++;
      if (identity && part.checkpoint) {
        // 独立读取完整快照，避免合并旧状态掩盖身份变化或改变目标原件的摘要。
        doc.destroy();
        doc = new Y.Doc({ gc: false });
      }
      stage = "解码历史版本";
      Y.applyUpdate(doc, part.state as Uint8Array);
      stage = "检查先行结构";
      if (doc.store.pendingStructs || doc.store.pendingDs) throw new Error("历史准入缺少先行结构");
      stage = "读取文档身份";
      const current = readDocumentIdentity(doc);
      if (!identity) {
        stage = "核对原始基线与正文归属";
        if (current.documentId !== target.document_id) {
          mismatch = "foreign-document";
          if (localIdentity.test(current.documentId)) {
            mismatch = "baseline-format";
            mismatch = localBaselineMismatch(part);
          }
          if (mismatch) throw new Error("历史准入的正文身份不匹配");
        }
        identity = current;
      } else {
        if (
          part.checkpoint &&
          JSON.parse(part.metadata).kind === "baseline" &&
          current.documentId !== target.document_id
        ) {
          mismatch =
            index === 1 && isMobileHistoryBaseline(part.version_key)
              ? mobileBaselineMismatch(part, chain[0], current.baselineId)
              : "baseline-format";
          if (mismatch) throw new Error("旧移动起点与原始基线不一致");
        }
        stage = "核对历史版本间的文档身份";
        mismatch = (["documentId", "baselineId", "epoch", "version"] as const).find(
          key => current[key] !== identity?.[key]
        );
        if (mismatch) throw new Error("历史准入不能更换原文档身份");
      }
    }
    if (!identity) throw new Error("历史准入缺少原始检查点");
    return doc;
  } catch (error) {
    doc.destroy();
    throw Object.assign(new Error(`历史准入回放无效，${stage}失败，原材料保留`, { cause: error }), {
      historyIndex: index,
      historyLength: chain.length,
      historyCheckpoint: !!chain[index]?.checkpoint,
      historyMismatch: mismatch,
      historyKeyKind: historyKeyKind(chain[index]?.version_key ?? ""),
    });
  }
}

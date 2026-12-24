import * as Y from "yjs";
import {
  base64ToBytes,
  isSafeResource,
  prepareNodeResourceUpdate,
  readDocumentIdentity,
  replayHistoryResourceChain,
} from "@tau/collaboration";
import {
  canonicalJson,
  RESOURCE_REFERENCE_PREFIX,
  type HistoryResourceSet,
} from "@tau/db-schema/replication";
import { replicaDiagnosticId, replicaDiagnosticError } from "@tau/database-replication/diagnostics";
import {
  calculateHistoryResourceCandidate,
  type HistoryResourceCandidate,
} from "./content-history-resources";
import { historyTarget, type HistoryTarget } from "./replica-worker/protocol";
import { trackLibraryRequest } from "./ipc-requests";
import type { MobileCaptureScope, ReplicaInvoke } from "./replica-capture";

interface Recovery {
  chain: HistoryResourceCandidate["chain"];
  manifest: HistoryResourceSet | null;
  versions: number;
  heads: number;
  stamp: string;
}

async function proveMigration(
  chain: Recovery["chain"],
  manifest: HistoryResourceSet,
  source: string,
  prepare: (reference: string, field: string) => Promise<string>,
  check: () => void
) {
  const next = chain.at(-1);
  if (!next?.state) return false;
  const prior = chain.slice(0, -1);
  const head = prior.at(-1);
  if (!head || head.id !== next.previous_id) return false;
  for (const entry of prior) {
    const metadata = JSON.parse(entry.metadata);
    if (entry.retired || (metadata.kind === "edit" && metadata.sealed !== true)) return false;
    if (
      entry.version_key.startsWith("observed-base:") ||
      entry.version_key.startsWith("observed-mobile-base:")
    ) {
      const [owner] = JSON.parse(entry.version_key.slice(entry.version_key.indexOf(":") + 1));
      if (owner !== next.document_id && owner !== JSON.stringify([source, next.document_id]))
        return false;
    }
  }
  const original = await calculateHistoryResourceCandidate(
    { phase: "pending", ready: false, chain: prior },
    check
  );
  if (canonicalJson(original.value) !== canonicalJson(manifest)) return false;
  const versions = prior.map(entry => ({
    ...entry,
    state: entry.state === null ? null : base64ToBytes(entry.state),
  }));
  const version = versions.at(-1);
  if (!version) return false;
  const doc = replayHistoryResourceChain(version, versions);
  const current = new Y.Doc({ gc: false });
  try {
    const bytes = base64ToBytes(next.state);
    Y.applyUpdate(current, bytes);
    const added = [...current.store.clients.keys()].filter(id => !doc.store.clients.has(id));
    if (added.length !== 1) return false;
    const previous = Y.createDeleteSetFromStructStore(doc.store);
    const patch = await prepareNodeResourceUpdate(
      Y.encodeStateAsUpdate(doc),
      prepare,
      check,
      added[0]
    );
    if (!patch) return false;
    Y.applyUpdate(doc, patch);
    const matches = () => {
      const rebuilt = Y.encodeStateAsUpdate(doc);
      return rebuilt.length === bytes.length && rebuilt.every((byte, i) => byte === bytes[i]);
    };
    if (matches()) return true;
    // 桌面迁移还会清理本次替换的旧路径，移动端保留删除结构。
    Y.tryGc(
      Y.createDeleteSetFromStructStore(doc.store),
      doc.store,
      item => item.parentSub !== null && !Y.isDeleted(previous, item.id)
    );
    return matches();
  } finally {
    doc.destroy();
    current.destroy();
  }
}

async function recover(
  target: HistoryTarget,
  scope: MobileCaptureScope,
  transport: ReplicaInvoke,
  check: () => void
) {
  const invoke: ReplicaInvoke = <T>(command: string, args: { payload: unknown }) =>
    trackLibraryRequest(transport<T>(command, args), command);
  const { sourceId: source, generation } = scope.configuration;
  const payload = {
    ...target,
    database: scope.database,
    generation,
    source,
    operation: crypto.randomUUID(),
    time: Date.now(),
  };
  const detail = {
    documentHash: replicaDiagnosticId(target.document),
    step: "read",
    versions: 0,
    heads: 0,
    matched: false,
    archivedMatches: false,
    code: undefined as string | undefined,
  };
  try {
    const result = await invoke<Recovery>("recover_content_history", { payload });
    check();
    detail.versions = result.versions;
    detail.heads = result.heads;
    detail.archivedMatches = result.manifest?.stateHash === target.hash;
    const entry = result.chain.at(-1);
    if (!entry?.state || entry.document_id !== target.document) return false;
    detail.step = "identity";
    const current = new Y.Doc({ gc: false });
    try {
      Y.applyUpdate(current, base64ToBytes(entry.state));
      const identity = readDocumentIdentity(current).documentId;
      if (identity === target.document || !/^local:[a-f0-9]{64}$/.test(identity)) return false;
    } finally {
      current.destroy();
    }
    if (result.manifest) {
      detail.step = "resource";
      const verified = await proveMigration(
        result.chain,
        result.manifest,
        source,
        async (reference, field) => {
          if (
            reference.startsWith(RESOURCE_REFERENCE_PREFIX) ||
            (isSafeResource(reference, field) && !reference.startsWith("tau-collab"))
          )
            return reference;
          return invoke<string>("library_resource", {
            payload: {
              scope: {
                expectedDatabaseName: scope.database,
                expectedGeneration: generation,
                expectedSourceId: source,
              },
              action: "verifyLegacy",
              reference,
            },
          });
        },
        check
      );
      if (!verified) return false;
    } else if (
      result.chain.length !== 1 ||
      entry.previous_id !== null ||
      JSON.parse(entry.metadata).kind !== "baseline"
    )
      return false;
    detail.step = "replay";
    const { value } = await calculateHistoryResourceCandidate(
      { phase: "pending", ready: false, chain: result.chain },
      check
    );
    if (value.stateHash !== target.hash || value.unresolved.length) return false;
    check();
    detail.step = "commit";
    detail.matched = await invoke<boolean>("recover_content_history", {
      payload: { ...payload, proof: { stamp: result.stamp, value } },
    });
    return detail.matched === true;
  } catch (error) {
    check();
    detail.code = replicaDiagnosticError(typeof error === "string" ? new Error(error) : error);
    return false;
  } finally {
    console.info("[local-content] 旧正文历史核验", detail);
  }
}

export async function openWithHistoryRecovery<T>(
  open: () => Promise<T>,
  scope: MobileCaptureScope,
  invoke: ReplicaInvoke,
  check: () => void
): Promise<T> {
  const attempted = new Set<number>();
  for (;;) {
    check();
    try {
      return await open();
    } catch (error) {
      check();
      const target = historyTarget(error);
      if (!target || attempted.has(target.contentId)) throw error;
      attempted.add(target.contentId);
      // 失败的规划连接已关闭，只有主库新增了可复核的历史才重建基线。
      if (!(await recover(target, scope, invoke, check))) throw error;
    }
  }
}

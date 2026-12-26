import { toast } from "@tau/ui";
import { invoke, on, off } from "@/electron";
import { ensureModule, withModule } from "./module-init";
import type { WhiteboardDocumentBackend } from "@/services/whiteboard-documents/client";
import type { WhiteboardRemoteBackend } from "@/services/whiteboard-documents/remote";
import type {
  WhiteboardDocumentEvent,
  WhiteboardDocumentFlushRequest,
  WhiteboardDocumentResume,
  WhiteboardRemoteStatus,
  WhiteboardShareCandidate,
  WhiteboardShareStatus,
} from "@/types/whiteboard-document";
const call = <T>(method: string, ...args: unknown[]) =>
  withModule("whiteboard-documents", () => invoke<T>(`whiteboard-document:${method}`, ...args));
const subscribe = <T>(channel: string, listener: (value: T) => void) => {
  const handler = (_event: unknown, value: T) => listener(value);
  on(channel, handler);
  return () => off(channel, handler);
};
export const onWhiteboardDocumentProjected = (
  listener: (value: { databaseName: string; documentId: string; bodyOnly?: boolean }) => void
) => subscribe("whiteboard-document:projected", listener);

export const whiteboardDocumentBackend: WhiteboardDocumentBackend = {
  open: (target, viewId) => call("open", target.databaseName, target.contentId, viewId),
  append: (lease, batch, update, originals) =>
    originals
      ? call("append", lease, batch, update, originals)
      : call("append", lease, batch, update),
  draftOwners: lease => call("draft-owners", lease),
  snapshot: lease => call("snapshot", lease),
  flush: lease => call("flush", lease),
  release: (lease, draftsDrained) => call("release", lease, draftsDrained),
  events: listener => subscribe<WhiteboardDocumentEvent>("whiteboard-document:update", listener),
  drains: listener =>
    subscribe<WhiteboardDocumentFlushRequest>("whiteboard-document:drain", listener),
  resumes: listener => subscribe<WhiteboardDocumentResume>("whiteboard-document:resume", listener),
  detached: listener =>
    subscribe<{ leaseId: string }>("whiteboard-document:detached", event =>
      listener(event.leaseId)
    ),
  drained: (requestId, error, draft) => call("drained", requestId, error, draft),
};
export const readWhiteboardShareStatus = (databaseName: string, documentId: string) =>
  call<WhiteboardShareStatus>("share-status", databaseName, documentId);
export const whiteboardRemoteBackend: WhiteboardRemoteBackend = {
  agentPeers: lease => call("agent-peers", lease),
  onAgentPeers: listener => subscribe("whiteboard-document:agent-peers", listener),
  agentActivity: (lease, activity) => call("agent-activity", lease, activity),
  open: (leaseId, serverUrl) => call<WhiteboardRemoteStatus>("remote-open", leaseId, serverUrl),
  refreshCheckpoint: async leaseId => {
    const result = await call<{ restored?: string; keptJournal: boolean }>(
      "refresh-shared-checkpoint",
      leaseId
    );
    if (result.restored && result.keptJournal)
      toast.warning("离线副本已加入白板列表。部分草稿仅保留在本机，未能并入副本。");
    else if (result.restored)
      toast.info("已加载共享白板的最新内容。离线编辑已另存到白板列表中的「离线副本」。");
    else if (result.keptJournal)
      toast.warning("已加载共享白板的最新内容。离线改动已保留在本机日志中，未能生成可编辑副本。");
  },
  sync: leaseId => call<WhiteboardRemoteStatus>("remote-sync", leaseId),
  presence: (leaseId, value) => call<void>("presence", leaseId, value),
  realtime: listener => subscribe("whiteboard-document:realtime", listener),
};
/** 把已加入的共享白板落到当前资料库；已落库时返回原文档。 */
export const installSharedWhiteboard = (databaseName: string, serverUrl: string, roomId: string) =>
  call<{ documentId: string; boardId: number | null; contentIds: number[] }>(
    "remote-install",
    databaseName,
    serverUrl,
    roomId
  );
/** 尚未共享的整块白板，按标题检索（空关键词按最近更新），至多 30 条。 */
export const searchWhiteboardShareCandidates = (databaseName: string, keyword: string) =>
  call<WhiteboardShareCandidate[]>("share-candidates", databaseName, keyword);
export const locateWhiteboardDocument = (databaseName: string, contentId: number) =>
  call<{ documentId: string; pageId: string } | null>("locate", databaseName, contentId);
export const createWhiteboardDocument = (
  databaseName: string,
  requestId: string,
  state: Uint8Array,
  owner: "board" | "standalone"
) =>
  call<{ documentId: string; boardId: number | null; contentIds: number[] }>(
    "create",
    databaseName,
    requestId,
    state,
    owner
  );

export const resolveWhiteboardDocumentPage = (
  databaseName: string,
  documentId: string,
  pageId: string
) => call<number>("resolve-page", databaseName, documentId, pageId);

export const referenceWhiteboardEntity = (
  databaseName: string,
  kind: import("@tau/db-schema/content-identities").ContentEntityKind,
  id: number
) =>
  call<import("@tau/db-schema/content-identities").ContentEntityReference>(
    "reference-entity",
    databaseName,
    kind,
    id
  );
export const resolveWhiteboardEntity = (
  databaseName: string,
  reference: import("@tau/db-schema/content-identities").ContentEntityReference
) => call<number | null>("resolve-entity", databaseName, reference);

export const prepareWhiteboardDocumentResource = (
  leaseId: string,
  reference: string,
  file: Pick<import("@tau/collaboration").WhiteboardResourceFile, "name" | "mime">
) => call<string>("resource-prepare", leaseId, reference, file);
export const whiteboardLibraryReference = (leaseId: string, reference: string) =>
  call<string | undefined>("resource-library-reference", leaseId, reference);
export const downloadWhiteboardDocumentResource = (leaseId: string, reference: string) =>
  call<boolean>("resource-download", leaseId, reference);
export const resolveWhiteboardDocumentResource = (leaseId: string, reference: string) =>
  call<string>("resource-resolve", leaseId, reference);

export const importWhiteboardDocumentResource = (
  leaseId: string,
  sourceDocumentId: string,
  reference: string
) => call<string>("resource-import", leaseId, sourceDocumentId, reference);
export const readWhiteboardDocumentResource = async (
  leaseId: string,
  reference: string,
  original?: { size: number; hash: string },
  purpose?: "ink"
) => {
  if (purpose === "ink" && !original) {
    const { bytes, hash } = await call<
      Pick<import("@tau/collaboration").InkOriginal, "bytes" | "hash">
    >("resource-read", leaseId, reference, "byFile");
    return {
      name: hash + ".ink",
      mime: "application/octet-stream",
      size: bytes.byteLength,
      read: async (offset: number, length: number) => {
        if (offset !== 0 || length !== bytes.byteLength) throw new Error("原件读取范围无效");
        return bytes;
      },
    };
  }
  const file = original
    ? {
        name: original.hash + ".ink",
        mime: "application/octet-stream",
        size: original.size,
        version: "sha256:" + original.hash,
      }
    : await call<import("@tau/collaboration").WhiteboardResourceFile>(
        "resource-info",
        leaseId,
        reference
      );
  return {
    ...file,
    read: (offset: number, length: number) =>
      call<Uint8Array>("resource-read", leaseId, reference, {
        offset,
        length,
        version: file.version,
      } satisfies import("@tau/collaboration").WhiteboardResourceRange),
  };
};

export const copyWhiteboardDocumentContent = (leaseId: string, elementId: string) =>
  call<number>("copy-content", leaseId, elementId);
export const publishWhiteboard = (
  leaseId: string,
  request: { operationId: string; serverUrl: string; pageIds: string[] }
) => call<{ documentId: string; serverUrl: string; copy?: boolean }>("publish", leaseId, request);
export const resumeWhiteboardPublication = (databaseName: string, operationId: string) =>
  call<{ documentId: string; serverUrl: string; copy?: boolean }>(
    "publish-resume",
    databaseName,
    operationId
  );
export const cancelWhiteboardPublication = (databaseName: string, operationId: string) =>
  call<void>("publish-cancel", databaseName, operationId);
export const resumeWhiteboardUnshare = (databaseName: string, documentId: string) =>
  call<void>("unshare-resume", databaseName, documentId);
/** 结束共享（作者）、退出（成员）或在共享已结束/失去权限后转为本机白板。 */
export const unshareWhiteboard = (
  leaseId: string,
  request: { operationId: string; mode: "close" | "leave" | "detach" }
) => call<{ missing: number; recovered?: boolean }>("unshare", leaseId, request);

export async function applyWhiteboardAgentOperations(
  leaseId: string,
  request: import("../../shared/whiteboard-agent").AgentBoardRequest,
  signal: AbortSignal
) {
  await ensureModule("whiteboard-documents");
  signal.throwIfAborted();
  const executionId = crypto.randomUUID();
  const cancel = () => {
    void invoke("whiteboard-document:agent-cancel", executionId).catch(console.warn);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await invoke<
      import("@/types/whiteboard-document").WhiteboardDocumentReceipt & {
        ids: Record<string, string>;
        operationRevision: number;
      }
    >("whiteboard-document:agent-apply", leaseId, executionId, request);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

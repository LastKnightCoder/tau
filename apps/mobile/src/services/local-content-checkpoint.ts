import {
  recordReplicaDiagnostic,
  replicaDiagnosticId,
  type ReplicaDiagnosticContext,
} from "@tau/database-replication/diagnostics";
import { mobileReplicaDiagnosticContext } from "./replica-background";
import * as Y from "yjs";
import {
  base64ToBytes,
  bytesToBase64,
  readDocumentIdentity,
  readNodeDocument,
  contentProjectionsEqual,
  validateNodeDocument,
  waitForDocumentInput,
  assertContentResourceUrl,
} from "@tau/collaboration";
import type { ContentDetailResponse } from "../types";
import { priorLibraryResources } from "./library-content-resources";
import {
  ContentSaveSnapshot,
  observedContentStateHash,
  type ContentDocumentStateResponse,
  type ContentInitialMetadata,
  type PreparedContentSnapshot,
} from "./content-document-state";
import type { ContentWriteContext } from "./content-write-context";
import { serializeContentWrite } from "./contentWriteCoordinator";
import { parseInvokeError } from "./errors";
import { PluginConflictError } from "@tau/plugins";

export type LocalContentSaveTransport = (
  payload: PreparedContentSnapshot & {
    snapshot: ContentSaveSnapshot;
    writeContext: ContentWriteContext;
    count: number;
  }
) => Promise<ContentDetailResponse>;

interface CheckpointAccess {
  assertActive(): void;
  load(): Promise<ContentDetailResponse>;
  read(detail: ContentDetailResponse): Promise<ContentDocumentStateResponse | null>;
  flush(): Promise<void>;
  observed(detail: ContentDetailResponse, revision: string, pending: boolean): Promise<void>;
  initialMetadata?: ContentInitialMetadata;
  paths?: ReadonlyMap<string, string>;
  hasDrafts?: () => boolean;
  recover?(head: ContentDetailResponse, base?: ContentDocumentStateResponse): Promise<void>;
}

export type ContentCheckpointBinding = Pick<LocalContentCheckpoint, "dirty" | "save" | "receive">;

const sameIdentity = (left: ReturnType<typeof readDocumentIdentity>, right: typeof left) =>
  left.documentId === right.documentId &&
  left.baselineId === right.baselineId &&
  left.epoch === right.epoch;
const sameHead = (left: ContentDetailResponse, right: ContentDetailResponse) =>
  left.revision === right.revision &&
  left.stateHash === right.stateHash &&
  left.documentTitle === right.documentTitle &&
  left.stateIntent === right.stateIntent;
function sameBytes(left: Uint8Array, right: Uint8Array) {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
  return true;
}

/** 主库头只随完整状态接纳或准确回执前进，不把详情刷新当作保存确认。 */
export class LocalContentCheckpoint {
  private head: ContentDetailResponse;
  private base?: ContentDocumentStateResponse;
  private generation = 0;
  private confirmedGeneration = 0;
  private needsProjection = false;
  private synchronized = false;
  private stopped = false;
  private receipt?: { snapshot: ContentSaveSnapshot; generation: number };
  private readonly initialMetadata: CheckpointAccess["initialMetadata"];
  private readonly pending = new Set<Promise<unknown>>();
  private diagnosticContext?: ReplicaDiagnosticContext;
  private receiving?: { bytes: Uint8Array; encoded: string };

  // 本机草稿或迟到输入会改变完整状态，不能只凭状态向量复用远端编码。
  replicaBaseline(): string {
    const state = Y.encodeStateAsUpdate(this.doc);
    return this.receiving && sameBytes(state, this.receiving.bytes)
      ? this.receiving.encoded
      : bytesToBase64(state);
  }

  private readonly changed = (update: Uint8Array, origin: unknown) => {
    if (origin !== this) this.generation++;
    else {
      try {
        this.diagnosticContext ??= mobileReplicaDiagnosticContext(this.context);
      } catch {
        /* 旧会话只使用原来源摘要。 */
      }
      recordReplicaDiagnostic(this.diagnosticContext, "apply", "in-place", {
        bytes: update.byteLength,
        rowHash: replicaDiagnosticId(this.head.documentId ?? ""),
      });
    }
  };

  constructor(
    readonly doc: Y.Doc,
    head: ContentDetailResponse,
    base: ContentDocumentStateResponse | null,
    readonly context: ContentWriteContext,
    private readonly access: CheckpointAccess
  ) {
    this.context = Object.freeze({ ...context });
    this.head = structuredClone(head);
    this.initialMetadata = access.initialMetadata
      ? structuredClone(access.initialMetadata)
      : undefined;
    this.base = base ? structuredClone(base) : undefined;
    if (!base || !sameBytes(Y.encodeStateAsUpdate(doc), base64ToBytes(base.state)))
      this.generation++;
    this.needsProjection =
      !base ||
      base.projectionRevision !== head.revision ||
      !!base.intents?.length ||
      !!base.initial;
    doc.on("update", this.changed);
  }

  get dirty(): boolean {
    return (
      this.generation !== this.confirmedGeneration ||
      this.needsProjection ||
      !!this.receipt ||
      !!this.access.hasDrafts?.()
    );
  }

  private check() {
    if (this.stopped || this.doc.isDestroyed) {
      recordReplicaDiagnostic(this.diagnosticContext, "apply", "late", { reason: "closed" });
      throw new Error("CONTENT_SESSION_CHANGED: 正文会话已结束");
    }
    try {
      this.access.assertActive();
    } catch (error) {
      recordReplicaDiagnostic(
        this.diagnosticContext,
        "apply",
        "late",
        { reason: "generation" },
        error
      );
      throw error;
    }
  }

  private enqueue<T>(write: () => Promise<T>): Promise<T> {
    const operation = serializeContentWrite(this.context, this.head.documentId ?? "", async () => {
      this.check();
      return write();
    });
    this.pending.add(operation);
    return operation.finally(() => this.pending.delete(operation));
  }

  private async synchronize(
    head: ContentDetailResponse,
    base?: ContentDocumentStateResponse | null
  ) {
    this.check();
    if (
      head.contentId !== this.head.contentId ||
      head.documentId !== this.head.documentId ||
      head.librarySourceId !== this.head.librarySourceId ||
      head.createTime !== this.head.createTime
    )
      throw new Error("CONTENT_SOURCE_CONFLICT: 正文来源已变化，原输入已保留");
    const checkpoint = base === undefined ? await this.access.read(head) : base;
    await waitForDocumentInput(this.doc);
    this.check();
    if (checkpoint && observedContentStateHash(checkpoint) !== (head.stateHash ?? undefined))
      throw new Error("CONTENT_STATE_CONFLICT: 读取期间正文状态已变化，请重试");
    if (
      (checkpoint?.intents?.at(-1)?.id ?? checkpoint?.initial?.id) !==
      (head.stateIntent ?? undefined)
    )
      throw new Error("CONTENT_STATE_CONFLICT: 读取期间正文意图已变化，请重试");
    if (!checkpoint && head.stateHash) throw new Error("CONTENT_STATE_CONFLICT: 正文检查点缺失");
    if (checkpoint) {
      const snapshot = await ContentSaveSnapshot.reconcile(head, this.context, checkpoint);
      const prepared = await snapshot.prepare(),
        canonical = new Y.Doc({ gc: false }),
        candidate = new Y.Doc({ gc: false });
      try {
        const encoded = prepared.documentState.state;
        const bytes = base64ToBytes(encoded);
        Y.applyUpdate(canonical, bytes);
        if (!sameIdentity(readDocumentIdentity(canonical), readDocumentIdentity(this.doc)))
          throw new Error("CONTENT_BASELINE_CHANGED: 正文共同基线已变化，原输入已保留");
        Y.applyUpdate(candidate, Y.encodeStateAsUpdate(this.doc));
        Y.applyUpdate(candidate, Y.encodeStateAsUpdate(canonical));
        await validateNodeDocument(candidate, readDocumentIdentity(this.doc), this.doc, {
          allowLocalResources: true,
        });
        await waitForDocumentInput(this.doc);
        this.check();
        this.receiving = { bytes, encoded };
        try {
          Y.applyUpdate(this.doc, Y.encodeStateAsUpdate(candidate), this);
        } finally {
          this.receiving = undefined;
        }
        await this.access.flush();
        this.check();
      } finally {
        canonical.destroy();
        candidate.destroy();
      }
      this.base = structuredClone(checkpoint);
      this.needsProjection =
        checkpoint.projectionRevision !== head.revision ||
        !!checkpoint.intents?.length ||
        !!checkpoint.initial ||
        prepared.documentState.hash !== checkpoint.hash;
    } else if (this.base) {
      throw new Error("CONTENT_BASELINE_CHANGED: 已有共同检查点被移除，原输入已保留");
    } else if (
      !contentProjectionsEqual(readNodeDocument(this.doc).content, head.content) ||
      (head.documentTitle != null && this.doc.getText("title").toString() !== head.documentTitle)
    ) {
      if (!contentProjectionsEqual(readNodeDocument(this.doc).content, this.head.content))
        throw new Error("CONTENT_STATE_CONFLICT: 共同基线建立前出现快照冲突，原输入已保留");
      const state = Uint8Array.from(Y.encodeStateAsUpdate(this.doc));
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", state)), value =>
        value.toString(16).padStart(2, "0")
      ).join("");
      const { reconcileContentProjection } = await import("@tau/editor-collab");
      const candidate = await reconcileContentProjection(
        { state, hash, projectionRevision: this.head.revision ?? undefined },
        {
          revision: head.revision ?? "",
          title: head.documentTitle,
          content: head.content as import("@tau/collaboration").ContentNode[],
          contracts: head.contracts ?? {},
        }
      );
      try {
        await waitForDocumentInput(this.doc);
        this.check();
        Y.applyUpdate(this.doc, Y.encodeStateAsUpdate(candidate), this);
        await this.access.flush();
      } finally {
        candidate.destroy();
      }
      if (this.initialMetadata?.source)
        this.initialMetadata.source.projectionRevision = head.revision ?? undefined;
    }
    this.head = structuredClone(head);
    this.synchronized = true;
    await this.access.observed(
      head,
      checkpoint?.projectionRevision ?? head.revision ?? "",
      this.dirty
    );
    this.check();
  }

  private async acceptHead(head: ContentDetailResponse) {
    if (this.synchronized && sameHead(this.head, head)) return;
    try {
      await this.synchronize(head);
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? error.code
          : parseInvokeError(error).code;
      if (code !== "CONTENT_STATE_CONFLICT") throw error;
      const latest = await this.access.load();
      this.check();
      if (!this.synchronized || !sameHead(this.head, latest)) await this.synchronize(latest);
    }
  }

  receive(head: ContentDetailResponse): Promise<void> {
    const frozen = structuredClone(head);
    return this.enqueue(() => this.acceptHead(frozen));
  }

  private refreshQueued = false;

  refreshFromReplica(trace?: unknown): void {
    if (this.stopped || this.refreshQueued) return;
    this.refreshQueued = true;
    const queued = Date.now();
    let entered = false;
    // 在同一条写队列中读取最新头。读取期间的新提交至多再排一次，不冲洗本机草稿。
    void this.enqueue(async () => {
      entered = true;
      this.refreshQueued = false;
      const started = Date.now();
      const latest = await this.access.load();
      this.check();
      const read = Date.now();
      if (this.synchronized && sameHead(this.head, latest)) return;
      await this.acceptHead(latest);
      recordReplicaDiagnostic(trace, "apply", "summary", {
        step: "editor-refresh",
        queueMs: started - queued,
        readMs: read - started,
        applyMs: Date.now() - read,
        rowHash: replicaDiagnosticId(this.head.documentId ?? ""),
      });
    }).catch(error => {
      if (!entered) this.refreshQueued = false;
      recordReplicaDiagnostic(trace, "apply", "unconfirmed", { step: "editor-refresh" }, error);
    });
  }

  assertResourceInput(reference: string) {
    assertContentResourceUrl(reference, "", priorLibraryResources(this.head, this.base));
  }

  private async candidate(): Promise<{ snapshot: ContentSaveSnapshot; generation: number }> {
    if (this.base && (this.needsProjection || this.base.intents?.length)) {
      const restored = await ContentSaveSnapshot.reconcile(this.head, this.context, this.base);
      return {
        snapshot: restored.withDocument(this.doc, this.access.paths),
        generation: this.generation,
      };
    }
    return {
      snapshot: ContentSaveSnapshot.capture(this.doc, this.head, this.context, {
        base: this.base,
        paths: this.access.paths,
        initialMetadata: this.initialMetadata,
      }),
      generation: this.generation,
    };
  }

  save(
    write: LocalContentSaveTransport,
    options?: { force?: boolean }
  ): Promise<ContentDetailResponse> {
    return this.enqueue(async () => {
      const requestedGeneration = this.generation;
      if (!this.synchronized) await this.synchronize(this.head, this.base ?? null);
      let conflicts = 0;
      for (;;) {
        this.check();
        if (!this.receipt) {
          if (this.access.recover) {
            await this.access.flush();
            this.check();
            await this.access.recover(
              structuredClone(this.head),
              this.base && structuredClone(this.base)
            );
            this.check();
          }
          if (!this.dirty && !options?.force) return structuredClone(this.head);
          const candidate = await this.candidate();
          this.check();
          this.receipt = candidate;
        }
        const receipt = this.receipt;
        try {
          let prepared: PreparedContentSnapshot;
          try {
            prepared = await receipt.snapshot.prepare(priorLibraryResources(this.head, this.base));
          } catch (error) {
            // 尚未提交的候选必须可由下一次编辑纠正。
            this.receipt = undefined;
            throw error;
          }
          await this.access.flush();
          this.check();
          const result = await write({
            ...prepared,
            contentId: prepared.contentId,
            count: 0,
            snapshot: receipt.snapshot,
            writeContext: this.context,
          });
          await receipt.snapshot.assertCommitted(result);
          this.check();
          this.base = {
            state: prepared.documentState.state,
            hash: prepared.documentState.hash,
            projectionRevision: result.revision ?? "",
          };
          this.head = structuredClone(result);
          this.needsProjection = false;
          await this.access.observed(
            result,
            result.revision ?? "",
            this.generation !== receipt.generation
          );
          this.check();
          this.confirmedGeneration = Math.max(this.confirmedGeneration, receipt.generation);
          this.receipt = undefined;
          if (this.confirmedGeneration < requestedGeneration) continue;
          return result;
        } catch (error) {
          const code =
            error && typeof error === "object" && "code" in error
              ? error.code
              : parseInvokeError(error).code;
          if (
            conflicts++ ||
            (!["CONTENT_STATE_CONFLICT", "CONTENT_SOURCE_CONFLICT"].includes(String(code)) &&
              !(error instanceof PluginConflictError))
          )
            throw error;
          const head = await this.access.load();
          await this.synchronize(head);
          this.receipt = undefined;
        }
      }
    });
  }

  async settle(): Promise<void> {
    await Promise.allSettled([...this.pending]);
  }

  dispose(): void {
    this.stopped = true;
    this.doc.off("update", this.changed);
  }
}

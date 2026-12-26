import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import * as Y from "yjs";
import {
  normalizeServerUrl,
  DocumentWriteQueue,
  createWhiteboardBaseline,
  whiteboardPublicationScope,
  WhiteboardModel,
  type WhiteboardTransfer,
  mapTransferResources,
} from "@tau/collaboration";
import type { CollaborationClient } from "../collaboration/client";
import type { CollaborationLocalStore } from "../collaboration/local-store";
import {
  isVideoFile,
  type CollaborationAssetService,
  type ResolveLibraryAsset,
} from "../collaboration/asset-service";
import { WhiteboardDocumentRepository } from "@tau/database-replication/main/whiteboard-repository";
import { replicaDatabaseProfile } from "../database-replication/managed";
import { captureOrigin, originalBytes, originKey, roomIdentity, seedRoom } from "./shared-origin";
import { stateHash } from "./journal";
import { WhiteboardInstallation } from "./installation";

import { WhiteboardPublications, type PublicationJob } from "./publications";

/** 仅宿主显式调用，所有网络重试使用已经耐久固定的候选和房间身份。 */
export class WhiteboardTransitions {
  readonly publications: WhiteboardPublications;
  private readonly queue = new DocumentWriteQueue(16 * 1024 * 1024);
  constructor(
    readonly installation: WhiteboardInstallation,
    private readonly store: CollaborationLocalStore,
    private readonly client: CollaborationClient | (() => Promise<CollaborationClient>),
    private readonly assets: CollaborationAssetService,
    private readonly resolveResource?: (
      db: Database.Database,
      documentId: string,
      reference: string
    ) => ReturnType<ResolveLibraryAsset>
  ) {
    this.publications = new WhiteboardPublications(store);
  }
  // 旧客户端中断的原位任务没有保存个人基线，进入复制后只能按旧约定保留副本。
  private protectReplica(db: Database.Database, job: PublicationJob) {
    if (
      job.copy ||
      job.origin ||
      !this.replicatesBoard(db) ||
      this.installation.state.installation(job.operationId)?.decision
    )
      return;
    job.copy = true;
    this.save(job);
  }
  private replicatesBoard(db: Database.Database) {
    return (
      replicaDatabaseProfile(db)?.tables.some(table => table.name === "whiteboard_documents") ===
      true
    );
  }
  private remoteClient() {
    return typeof this.client === "function" ? this.client() : Promise.resolve(this.client);
  }

  /** 只读预检不建立发布任务、不冻结视图，也不创建远端房间。 */
  async preflight(
    state: Uint8Array,
    documentId: string,
    pageIds: string[],
    db?: Database.Database
  ) {
    const doc = new Y.Doc();
    const model = new WhiteboardModel(doc);
    try {
      Y.applyUpdate(doc, state);
      const bundle = whiteboardPublicationScope(model, documentId, pageIds);
      await this.checkResources(bundle, documentId, db);
    } finally {
      model.dispose();
      doc.destroy();
    }
  }
  private async checkResources(
    bundle: WhiteboardTransfer,
    documentId: string,
    db?: Database.Database
  ) {
    if (
      Object.values(bundle.contracts).some(contract =>
        ["host.whiteboard.recovery", "tau.recovery"].includes(contract.owner)
      )
    )
      throw new Error("旧不透明恢复元素须先确认资源与公开范围，不能直接发布");
    for (const reference of bundle.resources) {
      if (!/^tau-(?:collab-|resource:)/.test(reference)) continue;
      const file = await this.assets.inspectTransferFile(
        "",
        documentId,
        reference,
        db && this.resolveResource ? (id, ref) => this.resolveResource!(db, id, ref) : undefined
      );
      if (isVideoFile(file)) throw new Error("本机视频尚不支持共享发布，请移除视频后重试");
    }
  }
  blocked(name: string, documentId: string) {
    return Boolean(
      this.installation.pending(name, documentId) || this.publications.pending(name, documentId)
    );
  }
  pendingPublication(name: string, documentId: string) {
    const job = this.publications.pending(name, documentId);
    return job ? { operationId: job.operationId, roomCreated: Boolean(job.roomId) } : null;
  }
  publicationDocument(name: string, operationId: string) {
    const job = this.publications.get(operationId);
    return job?.workspaceId === name ? job.documentId : undefined;
  }
  private save(job: PublicationJob) {
    this.publications.save(job);
  }
  publish(
    db: Database.Database,
    name: string,
    documentId: string,
    request: { operationId: string; serverUrl: string; pageIds: string[] }
  ) {
    return this.queue.run(JSON.stringify([name, documentId]), 0, () =>
      this.publishOnce(db, name, documentId, request)
    );
  }
  private async publishOnce(
    db: Database.Database,
    name: string,
    documentId: string,
    request: { operationId: string; serverUrl: string; pageIds: string[] }
  ) {
    const repo = new WhiteboardDocumentRepository(db, name),
      source = repo.read(documentId);
    if (!source) throw new Error("白板不存在");
    const url = normalizeServerUrl(request.serverUrl);
    let job = this.publications.get(request.operationId);
    if (
      job &&
      (job.workspaceId !== name ||
        job.documentId !== documentId ||
        job.serverUrl !== url ||
        JSON.stringify(job.pageIds ?? job.bundle?.pages.map(page => page.id)) !==
          JSON.stringify(request.pageIds))
    )
      throw new Error("首次发布操作不能更换目标或范围");
    if (job?.cancelled) throw new Error("已取消的发布不能复活");
    if (job?.completed) {
      if (!job.roomId) throw new Error("已完成的发布缺少房间号");
      return { documentId: job.roomId, serverUrl: url, ...(job.copy ? { copy: true } : {}) };
    }
    const client = await this.remoteClient();
    if (!job) {
      if (this.store.get(`whiteboard-binding:${name}:${documentId}`, null))
        throw new Error("此白板已绑定共享，不能再次创建并行房间");
      if (this.blocked(name, documentId)) throw new Error("原白板共享操作尚未完成");
      const doc = new Y.Doc();
      Y.applyUpdate(doc, source.state);
      const model = new WhiteboardModel(doc);
      try {
        const snapshot = model.read();
        if (snapshot.recovery.length || snapshot.pages.some(page => page.recovery.length))
          throw new Error("请先处理恢复区再共享白板");
        const bundle = whiteboardPublicationScope(model, documentId, request.pageIds);
        // 保存屏障可能补入预检后的输入，固定任务前再次核验实际候选。
        await this.checkResources(bundle, documentId, db);
        if (repo.read(documentId)?.hash !== source.hash) throw new Error("发布准备期间白板已变化");
        job = {
          operationId: request.operationId,
          workspaceId: name,
          documentId,
          sourceHash: source.hash,
          origin: captureOrigin(source, request.pageIds),
          serverUrl: url,
          bundle,
          mappings: {},
        };
        this.save(job);
      } finally {
        model.dispose();
        doc.destroy();
      }
    }
    if (!job.bundle) throw new Error("发布候选缺失，原记录已保留");
    const record = this.installation.state.installation(job.operationId);
    // 发布期间或重开时可能已接入复制。保留原候选，不把陈旧基线装回个人库。
    this.protectReplica(db, job);
    if (
      !job.copy &&
      !job.origin &&
      !record?.decision &&
      repo.read(documentId)?.hash !== job.sourceHash
    )
      throw new Error("原白板已变化，发布候选已保留");
    if (!job.roomId) {
      const room = await client.request<{ id: string; status: string }>(
        url,
        "/v1/documents",
        "POST",
        { idempotencyKey: job.operationId }
      );
      if (room.status === "closed") throw new Error("原发布已关闭，不能复活");
      job.roomId = room.id;
      this.save(job);
    }
    if (!job.state) {
      for (const reference of job.bundle.resources) {
        if (!/^tau-(?:collab-|resource:)/.test(reference) || job.mappings[reference]) continue;
        const file = await this.assets.readTransferFile(
          "",
          documentId,
          reference,
          25 * 1024 * 1024,
          this.resolveResource ? (id, ref) => this.resolveResource!(db, id, ref) : undefined
        );
        if (isVideoFile(file)) throw new Error("本机视频尚不支持共享发布，请调整发布范围");
        job.mappings[reference] = await this.assets.enqueue(job.roomId, file);
        this.save(job);
      }
      await this.assets.flush(url, job.roomId);
      const bundle = mapTransferResources(job.bundle, job.mappings);
      const candidate = await createWhiteboardBaseline(bundle, {
        documentId: job.roomId,
        baselineId: randomUUID(),
        epoch: 0,
      });
      try {
        job.state = Buffer.from(Y.encodeStateAsUpdate(candidate)).toString("base64");
        this.save(job);
      } finally {
        candidate.destroy();
      }
    }
    if (!job.copy && !job.origin)
      await this.installation.prepare(db, name, {
        operationId: job.operationId,
        documentId,
        candidate: Buffer.from(job.state, "base64"),
        target: { boardId: source.boardId, pages: [] },
        publication: { roomId: job.roomId, serverUrl: url },
        evidence: {
          publication: job.roomId,
          sourceHash: job.sourceHash,
          selectedPages: request.pageIds,
        },
      });
    await client.request(url, `/v1/documents/${job.roomId}/publish`, "POST", {
      state: job.state,
    });
    const status = await client.request<{
      state: string;
      receipt: { candidateHash: string; baselineId: string; version: number } | null;
    }>(url, `/v1/documents/${job.roomId}/publication`);
    if (
      status.state !== "COMMITTED" ||
      status.receipt?.version !== 3 ||
      status.receipt.candidateHash !== stateHash(Buffer.from(job.state, "base64"))
    )
      throw new Error("发布结果尚未确认，候选已保留");
    this.protectReplica(db, job);
    if (job.origin) {
      const current = repo.read(documentId);
      if (!current) throw new Error("白板原稿不存在，发布结果已保留");
      originalBytes(job.origin, current);
      const binding = { documentId: job.roomId, serverUrl: url, personalKey: job.origin.key };
      const key = `whiteboard-binding:${name}:${documentId}`;
      if (this.store.get(key, null)) throw new Error("白板已绑定其他房间");
      seedRoom(
        this.installation.journal,
        roomIdentity(current, binding),
        Buffer.from(job.state, "base64")
      );
      const origin = { ...job.origin, mappings: job.mappings };
      const terminal = { ...job, completed: true };
      this.store.db.transaction(() => {
        this.store.set(originKey(name, documentId), origin);
        this.store.set(key, binding);
        this.save(terminal);
      })();
      return { documentId: job.roomId, serverUrl: url };
    }
    if (job.copy) {
      const prepared = this.installation.state.installation(job.operationId);
      if (prepared && !prepared.decision)
        this.installation.state.decideLocal(job.operationId, "abort");
      job.completed = true;
      this.save(job);
      return { documentId: job.roomId, serverUrl: url, copy: true };
    }
    this.store.set(`whiteboard-publication-receipt:${job.operationId}`, status.receipt);
    await this.installation.install(db, name, job.operationId);
    this.store.set(`whiteboard-binding:${name}:${documentId}`, {
      serverUrl: url,
      documentId: job.roomId,
    });
    job.completed = true;
    this.save(job);
    return { documentId: job.roomId, serverUrl: url };
  }
  async resumePublication(db: Database.Database, name: string, operationId: string) {
    const job = this.publications.get(operationId);
    if (!job || job.workspaceId !== name) throw new Error("发布操作不存在");
    return this.publish(db, name, job.documentId, {
      operationId,
      serverUrl: job.serverUrl,
      pageIds: job.pageIds ?? job.bundle?.pages.map(page => page.id) ?? [],
    });
  }
  async cancelPublication(name: string, operationId: string) {
    const job = this.publications.get(operationId);
    if (!job || job.workspaceId !== name) throw new Error("发布操作不存在");
    return this.queue.run(JSON.stringify([name, job.documentId]), 0, () =>
      this.cancelPublicationOnce(name, operationId)
    );
  }
  private async cancelPublicationOnce(name: string, operationId: string) {
    const job = this.publications.get(operationId);
    if (!job || job.workspaceId !== name) throw new Error("发布操作不存在");
    if (job.cancelled) return;
    const client = await this.remoteClient();
    // 创建响应丢失也先按原操作找回房间，再由服务端原子取消。
    if (!job.roomId) {
      const room = await client.request<{ id: string }>(job.serverUrl, "/v1/documents", "POST", {
        idempotencyKey: operationId,
      });
      job.roomId = room.id;
      this.save(job);
    }
    const result = await client.request<{ state: string }>(
      job.serverUrl,
      `/v1/documents/${job.roomId}/publication/cancel`,
      "POST",
      {}
    );
    if (result.state !== "ABORTED") throw new Error("服务端已激活，请继续安装原发布结果");
    if (this.installation.state.installation(operationId))
      this.installation.state.decideLocal(operationId, "abort");
    job.cancelled = true;
    job.completed = true;
    this.save(job);
  }
}

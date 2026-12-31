import * as Y from "yjs";
import {
  cacheRecoverySourceKey,
  base64ToBytes,
  bytesToBase64,
  CacheRecoveryMaterialError,
  NODE_DOCUMENT_MAX_BYTES,
  prepareCacheRecoveries,
  prepareNodeResourceUpdate,
  readDocumentIdentity,
  validateNodeDocument,
  waitForDocumentInput,
  type CacheRecoveryAdoption,
  type CacheRecoveryMaterial,
  type CacheRecoveryPage,
  type CacheRecoveryPort,
  type CacheRecoveryBatch,
  type CacheRecoveryDiscoveryPort,
  type CacheRecoverySource,
} from "@tau/collaboration";
import * as tauri from "./tauri";
import { matchingInputDrafts, nodeRetentions } from "../features/collaboration/core/retention";
import { parseInvokeError } from "./errors";
import { hasCacheDraftViews } from "./cache-draft-views";
import { assertLocalCacheScope } from "./local-cache-scope";

const PAGE_BYTES = 16 * 16 * 1024;
export class NativeCacheRecovery implements CacheRecoveryPort, CacheRecoveryDiscoveryPort {
  private readonly settings = new Map<string, string>();
  constructor(private readonly rejoinedCacheId?: string) {}
  private async read<T>(payload: Record<string, unknown>): Promise<T> {
    try {
      return await tauri.collabCacheRecoveryRead<T>(payload);
    } catch (error) {
      if (parseInvokeError(error).code === "CACHE_RECOVERY_CORRUPT")
        throw new CacheRecoveryMaterialError("本机恢复原件损坏");
      throw error;
    }
  }
  unindexed(after: string, limit: number) {
    return this.read<CacheRecoveryPage<CacheRecoveryMaterial>>({
      action: "discovery",
      after,
      limit,
    });
  }
  async index(material: CacheRecoveryMaterial, source: CacheRecoverySource) {
    await tauri.collabCacheRecoveryIndex({
      batchId: material.batchId,
      recordId: material.id,
      source,
    });
  }
  pending(documentId: string) {
    return this.read<boolean>({ action: "pending", documentId });
  }
  batches(_cacheId: string, _sourceKey: string, after: string) {
    return this.read<CacheRecoveryPage<CacheRecoveryBatch>>({
      action: "batches",
      cacheId: this.rejoinedCacheId,
      after,
    });
  }
  materials(batchId: string, after: string, table: string) {
    return this.read<CacheRecoveryPage<CacheRecoveryMaterial>>({
      action: "materials",
      batchId,
      after,
      table,
    });
  }
  async setting(batchId: string, key: string) {
    const material = await this.read<CacheRecoveryMaterial | null>({
      action: "setting",
      batchId,
      key,
    });
    if (material) this.settings.set(material.id, key);
    return material ?? undefined;
  }
  async inputSequence(
    documentId: string,
    baselineId: string,
    epoch: number,
    view: string,
    node: string,
    field: string
  ) {
    return (
      (await this.read<string | null>({
        action: "inputSequence",
        documentId,
        baselineId,
        epoch,
        view,
        node,
        field,
      })) ?? undefined
    );
  }
  async parts(material: CacheRecoveryMaterial, after: number) {
    const parts = await this.read<string[]>({
      action: "parts",
      batchId: material.batchId,
      recordId: material.id,
      after,
      key: this.settings.get(material.id),
    });
    return parts.map(base64ToBytes);
  }
  async *adoptions(
    _cacheId: string,
    sourceKey: string,
    baselineId: string,
    epoch: number
  ): AsyncIterable<CacheRecoveryAdoption> {
    let after = "";
    for (;;) {
      const value = await this.read<{
        id: string;
        batchId: string;
        hash: string;
        bytes: number;
        paths: string;
      } | null>({
        action: "adoptions",
        cacheId: this.rejoinedCacheId,
        sourceKey,
        baselineId,
        epoch,
        after,
      });
      if (!value) return;
      if (value.id === after) throw new CacheRecoveryMaterialError("本机接纳回执游标没有前进");
      const records: string[] = [];
      let cursor = "";
      for (;;) {
        const page = await this.read<CacheRecoveryPage<{ id: string }>>({
          action: "adoptionMaterials",
          id: value.id,
          after: cursor,
        });
        records.push(...page.entries.map(entry => entry.id));
        if (!page.hasMore) break;
        if (page.after === cursor) throw new CacheRecoveryMaterialError("本机接纳成员游标没有前进");
        cursor = page.after;
      }
      let state = new Uint8Array(),
        paths: Map<string, string> | undefined,
        hash = value.hash;
      try {
        if (
          !Number.isSafeInteger(value.bytes) ||
          value.bytes < 1 ||
          value.bytes > NODE_DOCUMENT_MAX_BYTES
        )
          throw new Error("invalid receipt size");
        const entries: unknown = JSON.parse(value.paths);
        if (
          !Array.isArray(entries) ||
          entries.some(
            entry =>
              !Array.isArray(entry) ||
              entry.length !== 2 ||
              entry.some(item => typeof item !== "string")
          )
        )
          throw new Error("invalid receipt paths");
        paths = new Map(entries);
        state = new Uint8Array(value.bytes);
      } catch {
        hash = "";
      }
      if (hash) {
        for (let offset = 0; offset < state.length; offset += PAGE_BYTES) {
          try {
            const part = base64ToBytes(
              await this.read<string>({ action: "adoptionParts", id: value.id, offset })
            );
            if (part.length !== Math.min(PAGE_BYTES, state.length - offset))
              throw new CacheRecoveryMaterialError("本机接纳回执分片未齐");
            state.set(part, offset);
          } catch (error) {
            if (!(error instanceof CacheRecoveryMaterialError)) throw error;
            hash = "";
            break;
          }
        }
      }
      yield { ...value, hash, state, records, paths };
      after = value.id;
    }
  }
}

const same = (left: Uint8Array, right: Uint8Array) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

/** 调用方持有普通正文写入协调器；原生修订 CAS 后才合入原文档。 */
export async function recoverNativeCache(options: {
  doc: Y.Doc;
  metadata: tauri.CachedContentSession;
  paths: Map<string, string>;
  check(): void;
  origin: unknown;
  trustedState?: Uint8Array;
  settledDrafts?(pending: readonly tauri.CachedInputDraft[]): void;
  prepare?(reference: string, field: string, paths: ReadonlyMap<string, string>): Promise<string>;
}) {
  const { doc, metadata, paths, check } = options;
  // 旧恢复原件和接纳回执按来源共享。重新配对后还须核对含新代次的本机缓存身份。
  const port = new NativeCacheRecovery(
    metadata.mode === "local" && metadata.source?.generation?.startsWith("rejoin-")
      ? metadata.id
      : undefined
  );
  check();
  if (
    metadata.frozen ||
    metadata.leaving ||
    metadata.status !== "active" ||
    (metadata.role !== "owner" && metadata.role !== "editor") ||
    !(await port.pending(metadata.id))
  )
    return undefined;
  check();
  let revision: string | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    const observed = Y.encodeStateAsUpdate(doc);
    const cached = await tauri.collabReadCache(metadata.id, { preserveCorrupt: true });
    check();
    const current = new Y.Doc({ gc: false });
    try {
      Y.applyUpdate(current, observed);
      if (cached) {
        if (metadata.mode === "local")
          assertLocalCacheScope(cached.metadata, metadata, "恢复期间缓存来源已变化，保留原输入");
        if (
          cacheRecoverySourceKey(cached.metadata) !== cacheRecoverySourceKey(metadata) ||
          cached.metadata.id !== metadata.id ||
          cached.metadata.baselineId !== metadata.baselineId ||
          cached.metadata.epoch !== metadata.epoch
        )
          throw new Error("COLLAB_BASELINE_CHANGED: 恢复期间缓存基线已变化");
        if (cached.pendingDrafts && !hasCacheDraftViews(metadata)) {
          if (!cached.draftRevision)
            throw new Error("COLLAB_CACHE_UPGRADE_REQUIRED: 草稿恢复端口缺少准确前缀");
          check();
          const promoted = await tauri.collabPromoteCache(
            metadata,
            cached.revision,
            cached.draftRevision
          );
          check();
          if (promoted) {
            attempt = -1;
            continue;
          }
        }
        Y.applyUpdate(current, base64ToBytes(cached.state));
        for (const update of cached.updates) Y.applyUpdate(current, base64ToBytes(update));
      }
      let accepted = false,
        initialized = false;
      for await (const plan of prepareCacheRecoveries({
        port,
        info: metadata,
        doc: current,
        paths,
        check,
        trustedState: options.trustedState,
        canRecoverInput: () => !hasCacheDraftViews(metadata),
      })) {
        if (!cached) {
          await validateNodeDocument(current, readDocumentIdentity(doc), doc, {
            allowLocalResources: metadata.mode === "local",
          });
          check();
          if (!same(observed, Y.encodeStateAsUpdate(doc))) break;
          revision = await tauri.collabAdoptCache({
            documentId: metadata.id,
            ...nodeRetentions(current),
            metadata: { ...metadata, resourcePaths: Object.fromEntries(paths) },
            state: bytesToBase64(Y.encodeStateAsUpdate(current)),
          });
          check();
          initialized = true;
          break;
        }
        const candidate = new Y.Doc({ gc: false });
        try {
          Y.applyUpdate(candidate, plan.state);
          const prepare = options.prepare;
          const prepared =
            prepare &&
            (await prepareNodeResourceUpdate(
              plan.state,
              (reference, field) => prepare(reference, field, plan.paths),
              check
            ));
          if (prepared) Y.applyUpdate(candidate, prepared);
          await validateNodeDocument(candidate, readDocumentIdentity(doc), doc, {
            allowLocalResources: metadata.mode === "local",
          });
          check();
          if (!same(observed, Y.encodeStateAsUpdate(doc))) break;
          const next = {
            ...metadata,
            title: candidate.getText("title").toString(),
            resourcePaths: Object.fromEntries(plan.paths),
            pending: true,
          };
          if (plan.recoveredInput && hasCacheDraftViews(metadata)) break;
          revision = await tauri.collabAdoptCache(
            {
              documentId: metadata.id,
              ...nodeRetentions(candidate),
              metadata: next,
              state: bytesToBase64(Y.encodeStateAsUpdate(candidate)),
              expectedRevision: cached?.revision,
              confirmedDrafts: matchingInputDrafts(candidate, cached?.inputDrafts ?? []),
            },
            plan.adoption && { ...plan.adoption, recoveredInput: plan.recoveredInput },
            cached.draftRevision
          );
          await waitForDocumentInput(doc);
          check();
          Object.assign(metadata, next);
          for (const [reference, path] of plan.paths) paths.set(reference, path);
          Y.applyUpdate(doc, Y.encodeStateAsUpdate(candidate), options.origin);
          accepted = true;
        } finally {
          candidate.destroy();
        }
        break;
      }
      if (accepted || initialized) {
        attempt = -1;
        continue;
      }
      if (!same(observed, Y.encodeStateAsUpdate(doc))) continue;
      if (cached) {
        await validateNodeDocument(current, readDocumentIdentity(doc), doc, {
          allowLocalResources: metadata.mode === "local",
        });
        await waitForDocumentInput(doc);
        check();
        for (const [reference, path] of Object.entries(cached.metadata.resourcePaths ?? {})) {
          if (typeof path !== "string" || (paths.has(reference) && paths.get(reference) !== path))
            throw new Error("CONTENT_SOURCE_CONFLICT: 恢复资源路径冲突");
          paths.set(reference, path);
        }
        metadata.resourcePaths = Object.fromEntries(paths);
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(current), options.origin);
        revision = cached.revision;
        if (!hasCacheDraftViews(metadata)) options.settledDrafts?.(cached.inputDrafts);
      }
      return revision;
    } catch (error) {
      if (parseInvokeError(error).code !== "COLLAB_CACHE_CONFLICT" || attempt === 2) throw error;
    } finally {
      current.destroy();
    }
  }
  throw new Error("COLLAB_CACHE_CONFLICT: 正文在恢复期间持续变化，原材料保留");
}

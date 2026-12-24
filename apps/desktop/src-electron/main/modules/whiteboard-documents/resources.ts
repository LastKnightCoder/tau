import { basename } from "node:path";
import { assetMetadata } from "../collaboration/asset-service";
import type { ResourceAlias } from "@tau/collaboration/replication";
import type Database from "better-sqlite3";

import { stateHash, type WhiteboardJournal } from "./journal";
import { prepareReplicaBytes } from "../database-replication/resource-source";

import {
  isLocalAssetReference,
  isSafeResource,
  INK_PACK_BYTES,
  WHITEBOARD_LIMITS,
  type InkOriginal,
} from "@tau/collaboration";
import {
  readBoardAliases,
  mergeBoardAliases,
  whiteboardResourceReferences,
  type WhiteboardResourceInput,
} from "./resource-references";
import {
  readResourceManifest,
  resourceReferenceId,
  RESOURCE_REFERENCE_PREFIX,
} from "@tau/db-schema/replication";
import type { CollaborationAssetService } from "../collaboration/asset-service";
import databaseModule from "../database";
import { prepareReplicaWrite } from "../database-replication/managed";
import {
  prepareReplicaFileForDatabase,
  replicaFilePreparation,
} from "../content-runtime/file-source-input";
import { hasReplicaResources } from "../content-runtime/resource-input-guard";

export function stageWhiteboardResource(
  db: Database.Database,
  documentId: string,
  journal: WhiteboardJournal,
  key: string,
  reference: string,
  file?: Pick<ResourceAlias, "name" | "mime">
) {
  if (!db.prepare("SELECT 1 FROM resource_blobs WHERE id=?").get(resourceReferenceId(reference)))
    throw new Error("白板资源清单缺失");
  const aliases = readBoardAliases(db, documentId);
  if (!aliases) throw new Error("白板文档不存在，无法登记资源");
  const { name, mime } = assetMetadata(file);
  for (const [alias, entry] of Object.entries(aliases))
    if (
      isLocalAssetReference(alias) &&
      entry.reference === reference &&
      entry.name === name &&
      entry.mime === mime
    )
      return alias;
  return journal.stageResource(key, { reference, name, mime });
}

// 原件先于日志登记。重开时允许重放同一份原件，不能改写已有别名。
export function incomingInk(originals: InkOriginal[]) {
  if (
    !Array.isArray(originals) ||
    !originals.length ||
    originals.length > WHITEBOARD_LIMITS.elements
  )
    throw Error("手写原件批次无效");
  let bytes = 0;
  const unique = new Set<string>();
  for (const file of originals) {
    if (
      !file ||
      typeof file.source !== "string" ||
      !isLocalAssetReference(file.source) ||
      unique.has(file.source) ||
      !(file.bytes instanceof Uint8Array) ||
      file.bytes.byteLength < 1 ||
      file.bytes.byteLength > INK_PACK_BYTES ||
      typeof file.hash !== "string" ||
      file.hash !== stateHash(file.bytes)
    )
      throw Error("手写原件校验失败");
    unique.add(file.source);
    bytes += file.bytes.byteLength;
    if (bytes > WHITEBOARD_LIMITS.documentBytes) throw Error("手写原件批次过大，已保留草稿");
  }
  return {
    bytes,
    // 日志回执只绑定文档增量，原件还须与当时登记的内容一致。重试不得补登记新文件。
    confirm(db: Database.Database, documentId: string, journal: WhiteboardJournal, scope: string) {
      const stored = readBoardAliases(db, documentId);
      const lookup = db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck();
      for (const { source, hash, bytes } of originals) {
        const pending = journal.pendingResource(scope, source);
        const alias = stored?.[source] ?? pending;
        if (
          !alias ||
          alias.name !== hash + ".ink" ||
          alias.mime !== "application/octet-stream" ||
          (pending &&
            (pending.reference !== alias.reference ||
              pending.name !== alias.name ||
              pending.mime !== alias.mime))
        )
          throw Error("白板手写原件与已保存批次不一致，已保留草稿");
        const id = resourceReferenceId(alias.reference);
        const raw = lookup.get(id);
        if (typeof raw !== "string") throw Error("白板手写原件清单缺失，已保留草稿");
        const manifest = readResourceManifest(JSON.parse(raw), stateHash);
        if (manifest.rootHash !== id || manifest.size !== bytes.byteLength)
          throw Error("白板手写原件与已保存批次不一致，已保留草稿");
        let offset = 0;
        for (const chunk of manifest.chunks) {
          const end = offset + chunk.size;
          const digest =
            chunk.size === bytes.byteLength ? hash : stateHash(bytes.subarray(offset, end));
          if (chunk.sha256 !== digest) throw Error("白板手写原件与已保存批次不一致，已保留草稿");
          offset = end;
        }
      }
    },
    async prepare(
      db: Database.Database,
      documentId: string,
      journal: WhiteboardJournal,
      scope: string,
      check: () => void
    ) {
      const input = replicaFilePreparation(db, check);
      for (const file of originals) {
        const reference = await prepareReplicaBytes(file.bytes, input);
        check();
        const { source } = file;
        const name = file.hash + ".ink",
          mime = "application/octet-stream";
        const stored = whiteboardResourceAlias(db, documentId, source);
        const pending = journal.pendingResource(scope, source);
        for (const entry of [stored, pending]) {
          if (
            entry &&
            (entry.reference !== reference || entry.name !== name || entry.mime !== mime)
          )
            throw Error("白板手写原件身份冲突，已保留草稿");
        }
        if (!stored && !pending) journal.stageResource(scope, { reference, name, mime }, source);
      }
    },
  };
}

export async function prepareWhiteboardResources(
  db: Database.Database,
  documentId: string,
  state: WhiteboardResourceInput,
  assets: CollaborationAssetService,
  options: {
    force?: boolean;
    historical?: boolean;
    url?: string;
    pending?: Record<string, ResourceAlias>;
    check?: () => void;
  } = {}
): Promise<Record<string, ResourceAlias>> {
  const prepareDocument = options.force || hasReplicaResources(db);
  if (!prepareDocument && (!options.pending || !Object.keys(options.pending).length)) return {};
  if (db.inTransaction) throw new Error("白板资源准备不能持有业务写锁");
  const name = [...databaseModule.databases].find(([, connection]) => connection === db)?.[0];
  if (!name) throw new Error("白板资源所属资料库未连接");
  const check = () => {
    options.check?.();
    if (!db.open || databaseModule.getDatabase(name) !== db)
      throw new Error("白板资源所属连接已变化，原件保留");
  };
  check();
  const stored = readBoardAliases(db, documentId);
  const aliases = stored ?? {};
  const additions: Record<string, ResourceAlias> = {};
  const original = "references" in state ? state : whiteboardResourceReferences(documentId, state);
  const { owner } = original;
  const references = new Set(original.references);
  if (options.historical)
    for (const id of new Set([owner, documentId]))
      for (const reference of assets.ownedReferences(id)) references.add(reference);
  for (const reference of references) {
    check();
    if (/^https?:\/\//i.test(reference) && isSafeResource(reference)) continue;
    if (options.pending && Object.hasOwn(options.pending, reference)) {
      const file = options.pending[reference];
      if (
        !db
          .prepare("SELECT 1 FROM resource_blobs WHERE id=?")
          .get(resourceReferenceId(file.reference))
      )
        throw new Error("白板暂存原件清单缺失");
      additions[reference] = file;
      continue;
    }
    if (!prepareDocument) continue;
    if (Object.hasOwn(aliases, reference)) {
      const alias = aliases[reference];
      if (
        !alias ||
        !db
          .prepare("SELECT 1 FROM resource_blobs WHERE id=?")
          .get(resourceReferenceId(alias.reference))
      )
        throw new Error("白板历史资源清单缺失，原映射保留");
      continue;
    }
    const input = reference.startsWith("tau-collab-")
      ? await assets.resolveReference(options.url ?? "", owner, reference)
      : reference;
    check();
    const metadata = reference.startsWith("tau-collab-")
      ? await assets.inspectTransferFile(options.url ?? "", owner, reference)
      : assets.resourceMetadata(owner, reference);
    additions[reference] = {
      reference: await prepareReplicaFileForDatabase(db, input, check),
      name: metadata?.name ?? basename(input),
      mime: metadata?.mime ?? "application/octet-stream",
    };
  }
  // 会话由投影事务接管，日志先行时可按同一批暂存资源恢复。
  if (options.pending) return additions;
  const ready = prepareReplicaWrite(db);
  if (ready) await ready;
  check();
  return db.transaction(() => {
    check();
    if (!stored && !readBoardAliases(db, documentId)) return additions;
    return mergeBoardAliases(db, documentId, additions);
  })();
}

export async function whiteboardResourceFile(
  db: Database.Database,
  documentId: string,
  reference: string,
  check: () => void,
  pending?: ResourceAlias
) {
  check();
  const alias = pending ?? whiteboardResourceAlias(db, documentId, reference);
  const canonical =
    alias?.reference ?? (reference.startsWith(RESOURCE_REFERENCE_PREFIX) ? reference : undefined);
  if (!canonical) return;
  const name = [...databaseModule.databases].find(([, connection]) => connection === db)?.[0];
  if (!name) throw new Error("白板资源所属资料库未连接");
  const path = await databaseModule.resolveReplicaResource(name, canonical, check);
  check();
  if (!path) throw new Error("白板原资源尚未到齐，原引用保留");
  return { path, name: alias?.name, mime: alias?.mime };
}

export function whiteboardResourceAlias(
  db: Database.Database,
  documentId: string,
  reference: string
): ResourceAlias | undefined {
  const aliases = readBoardAliases(db, documentId);
  return aliases && Object.hasOwn(aliases, reference) ? aliases[reference] : undefined;
}

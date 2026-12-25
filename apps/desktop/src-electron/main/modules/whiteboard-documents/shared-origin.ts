import { stateHash, journalKey, type JournalDocument, type WhiteboardJournal } from "./journal";
import type { StoredWhiteboardDocument } from "@tau/database-replication/main/whiteboard-repository";
import type { CollaborationLocalStore } from "../collaboration/local-store";
import type { WhiteboardDocumentIdentity } from "@/types/whiteboard-document";

export interface RoomOrigin {
  key: string;
  pageIds: string[];
  creationHash: string;
  hash: string;
  state: string;
  mappings: Record<string, string>;
}

export interface BoardBinding {
  serverUrl: string;
  documentId: string;
  personalKey?: string;
}

export function captureOrigin(source: StoredWhiteboardDocument, pageIds: string[]): RoomOrigin {
  return {
    pageIds,
    key: journalKey(source),
    creationHash: source.creationHash,
    hash: source.hash,
    state: Buffer.from(source.state).toString("base64"),
    mappings: {},
  };
}

export function originalBytes(origin: RoomOrigin, source: StoredWhiteboardDocument) {
  const base = Buffer.from(origin.state, "base64");
  if (
    journalKey(source) !== origin.key ||
    source.creationHash !== origin.creationHash ||
    stateHash(base) !== origin.hash
  )
    throw new Error("原稿来源或代次已变化，共享材料已保留");
  return base;
}

export const originKey = (name: string, id: string) => `whiteboard-origin:${name}:${id}`;
export function roomOrigin(
  store: CollaborationLocalStore,
  name: string,
  id: string,
  binding: BoardBinding
) {
  if (!binding.personalKey) return;
  const origin = store.get<RoomOrigin | null>(originKey(name, id), null);
  if (!origin || origin.key !== binding.personalKey)
    throw new Error("共享原稿缺失，不能覆盖个人白板");
  return origin;
}

// 同一个画布入口有独立的房间日志作用域，绝不把房间的检查点送入个人库复制。
export function roomIdentity(source: WhiteboardDocumentIdentity, binding: BoardBinding) {
  if (journalKey(source) !== binding.personalKey) throw new Error("共享白板所属资料库已变化");
  return {
    databaseName: source.databaseName,
    documentId: source.documentId,
    sourceId: source.sourceId,
    baselineId: "room:" + binding.documentId,
    epoch: 0,
  };
}

export function seedRoom(
  journal: WhiteboardJournal,
  identity: WhiteboardDocumentIdentity,
  state: Uint8Array
) {
  const hash = stateHash(state);
  const value: JournalDocument = {
    ...identity,
    state,
    hash,
    revision: 0,
    projectedRevision: 0,
    projectedHash: hash,
  };
  const previous = journal.load(journalKey(identity));
  if (!previous) journal.seed(value, []);
  else if (previous.hash !== hash) throw new Error("共享白板日志已存在，不能覆盖");
}

export function activeRoom(
  journal: WhiteboardJournal,
  source: StoredWhiteboardDocument,
  binding: BoardBinding
) {
  const identity = roomIdentity(source, binding);
  identity.epoch = journal.nextSharedEpoch(identity) - 1;
  const value = journal.load(journalKey(identity));
  if (!value || journalKey(value) !== journalKey(identity))
    throw new Error("无法读取共享白板日志，原稿保留");
  return value;
}

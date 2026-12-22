import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import * as Y from "yjs";
import { readResourceAliases, type ResourceAlias } from "@tau/collaboration/replication";
import { canonicalJson, sqlValue } from "@tau/db-schema/replication";
import { collectWhiteboardDocumentResources } from "@tau/collaboration";

export function collectBoardResources(documentId: string, doc: Y.Doc) {
  const owner = doc.share.has("meta") ? String(doc.getMap("meta").get("documentId")) : documentId;
  return { owner, references: collectWhiteboardDocumentResources(doc) };
}

export function whiteboardResourceReferences(documentId: string, state: Uint8Array) {
  const doc = new Y.Doc({ gc: false });
  try {
    Y.applyUpdate(doc, state);
    return collectBoardResources(documentId, doc);
  } finally {
    doc.destroy();
  }
}

export type WhiteboardResourceInput = Uint8Array | ReturnType<typeof whiteboardResourceReferences>;

interface Identity {
  documentId: string;
  source: string;
  baseline: string;
  epoch: bigint;
  revision: bigint;
  hash: string;
  creation: string;
}
export type HistoricalBoard = Identity & ReturnType<typeof whiteboardResourceReferences>;

export function historicalBoardGuard(
  db: Database.Database,
  board: HistoricalBoard,
  check: () => void
) {
  const current = db.prepare(`SELECT 1 FROM whiteboard_documents
    WHERE document_id=? AND source_id=? AND baseline_id=? AND epoch=? AND revision=? AND revision_hash=? AND creation_hash=?`);
  return () => {
    check();
    if (
      !current.get(
        board.documentId,
        board.source,
        board.baseline,
        board.epoch,
        board.revision,
        board.hash,
        board.creation
      )
    )
      throw new Error("REPLICA_PLAN_STALE: 白板已变化，原件保留");
  };
}

export async function prepareHistoricalBoards(
  db: Database.Database,
  check: () => void,
  consume: (board: HistoricalBoard) => Promise<void>
) {
  const sql = `SELECT document_id AS documentId,source_id AS source,baseline_id AS baseline,epoch,
    revision,revision_hash AS hash,creation_hash AS creation,state FROM whiteboard_documents`;
  const first = db.prepare(sql + " ORDER BY document_id LIMIT 1").safeIntegers(true);
  const next = db
    .prepare(sql + " WHERE document_id>? ORDER BY document_id LIMIT 1")
    .safeIntegers(true);
  // 在等待文件准备之前释放当前状态与 Y.Doc，也不跨异步边界保持读事务。
  const read = (after?: string): HistoricalBoard | undefined => {
    const row = (after === undefined ? first.get() : next.get(after)) as
      | (Identity & { state: Uint8Array })
      | undefined;
    if (!row) return;
    const { state, ...identity } = row;
    if (!identity.documentId || createHash("sha256").update(state).digest("hex") !== identity.hash)
      throw new Error("白板原始状态与版本不符，原件保留");
    return { ...identity, ...whiteboardResourceReferences(identity.documentId, state) };
  };
  let after: string | undefined;
  while (true) {
    check();
    const board = read(after);
    if (!board) return;
    await consume(board);
    after = board.documentId;
  }
}

export function readBoardAliases(db: Database.Database, documentId: string) {
  const raw = db
    .prepare("SELECT resources FROM whiteboard_documents WHERE document_id=?")
    .pluck()
    .get(documentId) as string | undefined;
  return raw === undefined ? undefined : readResourceAliases([sqlValue(raw)]);
}

/** 和文档投影在同一事务内追加，不能替换其他窗口已提交的原件。 */
export function mergeBoardAliases(
  db: Database.Database,
  documentId: string,
  additions: Record<string, ResourceAlias>
) {
  const current = readBoardAliases(db, documentId);
  if (!current) throw new Error("白板文档不存在，无法登记资源");
  let changed = false;
  for (const [key, value] of Object.entries(additions)) {
    if (Object.hasOwn(current, key)) {
      if (canonicalJson(current[key]) !== canonicalJson(value))
        throw new Error("白板原件映射在准备期间变化，原材料保留");
    } else {
      current[key] = value;
      changed = true;
    }
  }
  if (changed)
    db.prepare("UPDATE whiteboard_documents SET resources=? WHERE document_id=?").run(
      canonicalJson(current),
      documentId
    );
  return current;
}

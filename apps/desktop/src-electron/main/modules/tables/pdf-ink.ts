import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import type Database from "better-sqlite3";
import {
  checkPage,
  checkSource,
  readOperation,
  transformId,
  type PdfInkEdit,
  type PdfInkErasure,
  type PdfInkPage,
  type PdfInkResult,
  type PdfInkSource,
  type PdfInkStroke,
  type PdfInkWrite,
} from "@tau/pdf-ink/contract";

// 连接标识只活在当前进程。恢复设备草稿还需排除同路径备份替换和就地重配。
export function pdfInkDraftGeneration(db: Database.Database) {
  const { dev, ino, birthtimeNs } = statSync(db.name, { bigint: true });
  const generation = db
    .prepare(
      "SELECT key, value FROM schema_meta WHERE key IN ('local_generation','replica:rejoin') ORDER BY key"
    )
    .all();
  return createHash("sha256")
    .update(JSON.stringify([db.name, String(dev), String(ino), String(birthtimeNs), generation]))
    .digest("hex");
}

function checkBook(db: Database.Database, source: PdfInkSource) {
  checkSource(source);
  const row = db
    .prepare(
      `SELECT 1 FROM pdfs
     WHERE id=? AND create_time=? AND COALESCE(file_path,'')=? AND is_local=?
       AND COALESCE(remote_url,'')=? AND (SELECT source_id FROM library_identity WHERE id=1) IS ?
       AND (COALESCE(content_hash,'')='' OR lower(content_hash)=?)`
    )
    .get(
      source.pdfId,
      source.createdAt,
      source.filePath,
      Number(source.isLocal),
      source.remoteUrl,
      source.sourceId,
      source.revision
    );
  if (!row) throw new Error("PDF_INK_SOURCE_CHANGED");
  // 首笔可能只完成暂存。异版的待存和正式笔迹都阻止写入新版本。
  if (
    db
      .prepare(
        `SELECT 1 FROM pdf_ink_strokes WHERE pdf_id=? AND source_hash<?
     UNION ALL SELECT 1 FROM pdf_ink_strokes WHERE pdf_id=? AND source_hash>?
     UNION ALL SELECT 1 FROM pdf_ink_operations
       WHERE pdf_id=? AND (pdf_created_at,source_hash)<(?,?) AND pending IS NOT NULL
     UNION ALL SELECT 1 FROM pdf_ink_operations
       WHERE pdf_id=? AND (pdf_created_at,source_hash)>(?,?) AND pending IS NOT NULL LIMIT 1`
      )
      .get(
        source.pdfId,
        source.revision,
        source.pdfId,
        source.revision,
        source.pdfId,
        source.createdAt,
        source.revision,
        source.pdfId,
        source.createdAt,
        source.revision
      )
  )
    throw new Error("PDF_INK_SOURCE_CHANGED");
}

function pageRows(db: Database.Database, source: PdfInkSource, pageIndex: number): PdfInkPage {
  const args = [source.pdfId, source.revision, pageIndex];
  const strokes = db
    .prepare<(number | string)[], PdfInkStroke>(
      `SELECT stroke_id AS id, create_time AS createdAt, ink, dx, dy, placement, transform
     FROM pdf_ink_strokes WHERE pdf_id=? AND source_hash=? AND page_num=?
     ORDER BY create_time, stroke_id`
    )
    .all(...args);
  const erasures = db
    .prepare<(number | string)[], PdfInkErasure>(
      `SELECT e.erasure_id AS id, e.stroke_id AS strokeId, e.mask
     FROM pdf_ink_strokes s JOIN pdf_ink_erasures e ON e.stroke_id=s.stroke_id
     WHERE s.pdf_id=? AND s.source_hash=? AND s.page_num=?
     ORDER BY e.stroke_id, e.erasure_id`
    )
    .all(...args);
  return { pageIndex, strokes, erasures };
}

export function readPdfInkPage(
  db: Database.Database,
  source: PdfInkSource,
  pageIndex: number,
  expected?: string
) {
  checkBook(db, source);
  checkPage(source, pageIndex);
  const page = pageRows(db, source, pageIndex);
  if (expected !== undefined && expected !== pageDigest(page)) throw new Error("PDF_INK_CHANGED");
  return page;
}

function pageDigest(page: PdfInkPage) {
  const hash = createHash("sha256");
  for (const stroke of page.strokes) hash.update(JSON.stringify(stroke));
  for (const erasure of page.erasures) hash.update(JSON.stringify(erasure));
  return hash.digest("hex");
}

export function pdfInkExportPages(db: Database.Database, source: PdfInkSource) {
  checkBook(db, source);
  if (hasPending(db, source.pdfId)) throw new Error("PDF_INK_PENDING");
  // 只返回页清单和校验值。生成外观时逐页取原笔，避免在渲染进程常驻整书。
  const pages = db
    .prepare<[number, string], { pageIndex: number }>(
      `SELECT DISTINCT page_num AS pageIndex FROM pdf_ink_strokes
       WHERE pdf_id=? AND source_hash=? ORDER BY page_num`
    )
    .all(source.pdfId, source.revision);
  return pages.map(({ pageIndex }) => {
    checkPage(source, pageIndex);
    const page = pageRows(db, source, pageIndex);
    const hidden = new Set(page.erasures.filter(e => e.mask === null).map(e => e.strokeId));
    return {
      pageIndex,
      digest: pageDigest(page),
      visible: page.strokes.some(s => !hidden.has(s.id)),
    };
  });
}

function hasPending(db: Database.Database, pdfId: number) {
  return Boolean(
    db
      .prepare("SELECT 1 FROM pdf_ink_operations WHERE pdf_id=? AND pending IS NOT NULL LIMIT 1")
      .get(pdfId)
  );
}

export function pendingPdfInk(db: Database.Database, source: PdfInkSource) {
  checkBook(db, source);
  return db
    .prepare<[number, number, string], { pending: string }>(
      `SELECT pending FROM pdf_ink_operations
     WHERE pdf_id=? AND pdf_created_at=? AND source_hash=? AND pending IS NOT NULL
     ORDER BY rowid`
    )
    .all(source.pdfId, source.createdAt, source.revision)
    .map(item => item.pending);
}

interface Receipt {
  pdf_id: number;
  pdf_created_at: number;
  source_hash: string;
  payload_hash: string;
  result: PdfInkResult | null;
}

function receipt(db: Database.Database, write: PdfInkWrite) {
  const { source, packet } = write;
  checkSource(source);
  const op = readOperation(packet, source);
  const digest = createHash("sha256").update(packet).digest("hex");
  const prior = db
    .prepare<[string], Receipt>(
      `SELECT pdf_id, pdf_created_at, source_hash, payload_hash, result
     FROM pdf_ink_operations WHERE operation_id=?`
    )
    .get(op.id);
  if (
    prior &&
    (prior.pdf_id !== source.pdfId ||
      prior.pdf_created_at !== source.createdAt ||
      prior.source_hash !== source.revision ||
      prior.payload_hash !== digest)
  )
    throw new Error("PDF_INK_OPERATION_MISMATCH");
  return { op, prior, digest };
}

function placementsSaved(
  db: Database.Database,
  source: PdfInkSource,
  requires: string[] | undefined,
  staging: boolean
) {
  if (!requires) return true;
  const read = db.prepare<[string, number, number, string], { result: PdfInkResult | null }>(
    "SELECT result FROM pdf_ink_operations WHERE operation_id=? AND pdf_id=? AND pdf_created_at=? AND source_hash=?"
  );
  let saved = true;
  for (const id of requires) {
    const row = read.get(id, source.pdfId, source.createdAt, source.revision);
    if (!row) throw new Error("PDF_INK_OPERATION_MISMATCH");
    if (!staging && row.result === null) throw new Error("PDF_INK_PENDING");
    if (row.result !== "saved") saved = false;
  }
  return saved;
}

export function stagePdfInk(db: Database.Database, write: PdfInkWrite) {
  db.transaction(() => {
    const { op, prior, digest } = receipt(db, write);
    if (prior) return;
    const { source, packet } = write;
    checkBook(db, source);
    placementsSaved(db, source, op.requires, true);
    db.prepare(
      `INSERT INTO pdf_ink_operations(operation_id,pdf_id,pdf_created_at,source_hash,payload_hash,pending)
       VALUES(?,?,?,?,?,?)`
    ).run(op.id, source.pdfId, source.createdAt, source.revision, digest, packet);
  })();
}

function applyEdit(
  db: Database.Database,
  source: PdfInkSource,
  pageIndex: number,
  edit: PdfInkEdit
): PdfInkResult {
  const args = [source.pdfId, source.revision, pageIndex];
  switch (edit.kind) {
    case "add": {
      const { id, createdAt, ink } = edit.stroke;
      db.prepare(
        `INSERT INTO pdf_ink_strokes(stroke_id,pdf_id,source_hash,page_num,create_time,ink,placement)
         VALUES(?,?,?,?,?,?,?)`
      ).run(id, ...args, createdAt, ink, id);
      break;
    }
    case "move":
    case "transform": {
      const target = db.prepare<(string | number)[], { transform: string | null }>(
        `SELECT transform FROM pdf_ink_strokes s
         WHERE pdf_id=? AND source_hash=? AND page_num=? AND stroke_id=? AND placement=?
           AND NOT EXISTS(SELECT 1 FROM pdf_ink_erasures e WHERE e.stroke_id=s.stroke_id AND mask IS NULL)`
      );
      const changes = edit.kind === "move" ? edit.moves : edit.transforms;
      for (const item of changes) {
        const current = target.get(...args, item.strokeId, item.expected);
        if (!current || transformId(current.transform) !== (item.expectedTransform ?? null))
          return "conflict";
      }
      if (edit.kind === "transform") {
        const update = db.prepare("UPDATE pdf_ink_strokes SET transform=? WHERE stroke_id=?");
        for (const item of edit.transforms) {
          if (update.run(item.transform, item.strokeId).changes !== 1)
            throw new Error("PDF_INK_WRITE_FAILED");
        }
        break;
      }
      const move = db.prepare("UPDATE pdf_ink_strokes SET dx=?,dy=?,placement=? WHERE stroke_id=?");
      for (const item of edit.moves) {
        if (move.run(item.dx, item.dy, item.placement, item.strokeId).changes !== 1)
          throw new Error("PDF_INK_WRITE_FAILED");
      }
      break;
    }
    case "erase": {
      const target = db.prepare(
        "SELECT 1 FROM pdf_ink_strokes WHERE pdf_id=? AND source_hash=? AND page_num=? AND stroke_id=?"
      );
      if (!edit.erasures.every(e => target.get(...args, e.strokeId))) return "conflict";
      const insert = db.prepare(
        "INSERT INTO pdf_ink_erasures(erasure_id,stroke_id,mask) VALUES(?,?,?)"
      );
      for (const item of edit.erasures) insert.run(item.id, item.strokeId, item.mask);
      break;
    }
    case "restore": {
      const target = db.prepare(
        `SELECT 1 FROM pdf_ink_strokes s JOIN pdf_ink_erasures e ON s.stroke_id=e.stroke_id
         WHERE pdf_id=? AND source_hash=? AND page_num=? AND s.stroke_id=? AND e.erasure_id=?`
      );
      if (!edit.targets.every(e => target.get(...args, e.strokeId, e.id))) return "conflict";
      const restore = db.prepare("DELETE FROM pdf_ink_erasures WHERE erasure_id=? AND stroke_id=?");
      for (const item of edit.targets) {
        if (restore.run(item.id, item.strokeId).changes !== 1)
          throw new Error("PDF_INK_WRITE_FAILED");
      }
      break;
    }
  }
  return "saved";
}

export function commitPdfInk(db: Database.Database, write: PdfInkWrite): PdfInkResult {
  return db.transaction(() => {
    const { op, prior } = receipt(db, write);
    if (!prior) throw new Error("PDF_INK_NOT_STAGED");
    if (prior.result) return prior.result;
    checkBook(db, write.source);
    const result = placementsSaved(db, write.source, op.requires, false)
      ? applyEdit(db, write.source, op.pageIndex, op.edit)
      : "conflict";
    const closed = db
      .prepare(
        "UPDATE pdf_ink_operations SET result=?,pending=NULL WHERE operation_id=? AND pending IS NOT NULL"
      )
      .run(result, op.id);
    if (closed.changes !== 1) throw new Error("PDF_INK_WRITE_FAILED");
    return result;
  })();
}

export function pdfInkDeletionState(db: Database.Database, pdfId: number, readerRevision?: string) {
  if (hasPending(db, pdfId)) throw new Error("PDF_INK_PENDING");
  const hash = createHash("sha256");
  const source = db
    .prepare(
      "SELECT id,create_time,file_path,is_local,remote_url,content_hash FROM pdfs WHERE id=?"
    )
    .get(pdfId);
  if (!source) throw new Error("PDF_INK_SOURCE_CHANGED");
  hash.update(JSON.stringify(source));
  if (readerRevision) hash.update(readerRevision);
  // 原笔和切口的内容不可变，仅需复核身份、移动和变换版本。
  const rows = db
    .prepare(
      `SELECT s.stroke_id, s.placement, s.transform, e.erasure_id
     FROM pdf_ink_strokes s LEFT JOIN pdf_ink_erasures e ON e.stroke_id=s.stroke_id
     WHERE s.pdf_id=? ORDER BY s.stroke_id, e.erasure_id`
    )
    .raw()
    .iterate(pdfId);
  for (const row of rows) hash.update(JSON.stringify(row));
  return hash.digest("hex");
}

export function removePdfInk(db: Database.Database, pdfId: number) {
  if (hasPending(db, pdfId)) throw new Error("PDF_INK_PENDING");
  db.prepare(
    `DELETE FROM pdf_ink_erasures
     WHERE stroke_id IN (SELECT stroke_id FROM pdf_ink_strokes WHERE pdf_id=?)`
  ).run(pdfId);
  db.prepare("DELETE FROM pdf_ink_strokes WHERE pdf_id=?").run(pdfId);
  db.prepare("DELETE FROM pdf_ink_operations WHERE pdf_id=?").run(pdfId);
}

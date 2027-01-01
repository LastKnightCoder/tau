import { dialog } from "electron";
import { PdfHashMismatch, preparePdfSnapshot } from "../content-runtime/pdf-input";
import Database from "better-sqlite3";
import { basename, dirname, join } from "node:path";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import log from "electron-log";
import {
  Pdf,
  PdfFileIdentity,
  PdfAnnotation,
  PdfBookmark,
  PdfLibraryItem,
  PdfRelatedItems,
  EHighlightColor,
  PdfAnnotationType,
  CreatePdfAnnotation,
  type PdfCreateInput,
  type PdfImportResult,
  type PdfRecoveryRequest,
  type PdfRecoveryResult,
  type PdfMetaPatch,
  type PdfReadingStatus,
} from "@/types";
import { normalizeTags } from "@/utils/tags";
import Operation from "./operation";
import pdfIndexDBManager from "../pdf-index-db";
import ChatSessionTable from "./chat-session";
import EntityLineageTable from "./entity-lineage";
import PdfMetaTable from "./pdf-meta";
import { pdfInkReaderRevision, holdPdfInkReaders } from "../pdf-ink-lifecycle";
import type { DatabaseConnection } from "@/types/database-connection";
import { cancelPdfCopy, savePdfCopy } from "./pdf-copy";
import type { PdfInkSource, PdfInkOperation, PdfInkWrite } from "@tau/pdf-ink/contract";
import { broadcastDatabaseChange } from "../database-notifications";
import {
  commitPdfInk,
  pdfInkDeletionState,
  pdfInkDraftGeneration,
  pdfInkExportPages,
  pendingPdfInk,
  readPdfInkPage,
  removePdfInk,
  stagePdfInk,
} from "./pdf-ink";
import type { SqliteRow } from "../../types/table";
import { resolveLibraryResourcePath } from "@tau/shared/resource-path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import {
  asynchronousDatabaseCommand,
  singleQueryCommand,
  snapshotQueryCommand,
} from "../database-command";
import { prepareReplicaFileInput } from "../content-runtime/file-source-input";
import {
  canonicalJson,
  sqlValue,
  RESOURCE_REFERENCE_PREFIX,
  isRemoteFileWithoutSnapshot,
} from "@tau/db-schema/replication";
import { prepareReplicaAnnotationInput } from "../content-runtime/annotation-input";
import type { NativeScalar } from "../database-replication/driver";
import { replicaDatabaseBatch, replicaDatabaseProfile } from "../database-replication/managed";

const fileIdentity = (row: SqliteRow): PdfFileIdentity => ({
  filePath: typeof row.file_path === "string" ? row.file_path : "",
  isLocal: Boolean(row.is_local),
  remoteUrl: typeof row.remote_url === "string" ? row.remote_url : "",
});

function readPdfRow(db: Database.Database, id: number): SqliteRow {
  const row = db
    .prepare(
      "SELECT *, (SELECT source_id FROM library_identity WHERE id=1) AS library_source FROM pdfs WHERE id = ?"
    )
    .get(id) as SqliteRow | undefined;
  if (!row) throw new Error("PDF 来源已变化，请重新打开");
  return row;
}

export default class PdfTable {
  static getListenEvents() {
    return {
      "create-pdf": asynchronousDatabaseCommand(
        async (db: Database.Database, input: PdfCreateInput) => {
          const pdf = structuredClone(input);
          const filePath = await prepareReplicaFileInput(
            db,
            "pdfs",
            pdf.filePath,
            undefined,
            !pdf.isLocal ? pdf.remoteUrl : ""
          );
          return db.transaction(() => this.createPdf(db, { ...pdf, filePath }))();
        }
      ),
      "pdf:recover": asynchronousDatabaseCommand(this.recoverPdf.bind(this)),
      "pdf:import": asynchronousDatabaseCommand(
        async (db: Database.Database, input: PdfCreateInput) => {
          const pdf = structuredClone(input);
          const filePath = await prepareReplicaFileInput(
            db,
            "pdfs",
            pdf.filePath,
            undefined,
            !pdf.isLocal ? pdf.remoteUrl : ""
          );
          return this.importPdf(db, { ...pdf, filePath });
        }
      ),
      "get-pdf-by-id": singleQueryCommand(this.getPdfById.bind(this)),
      "get-pdf-list": singleQueryCommand(this.getPdfList.bind(this)),
      "update-pdf": asynchronousDatabaseCommand(async (db: Database.Database, input: Pdf) => {
        const pdf = structuredClone(input);
        const witness = () => {
          const row = db.prepare("SELECT * FROM pdfs WHERE id=?").safeIntegers(true).get(pdf.id) as
            | Record<string, NativeScalar>
            | undefined;
          if (!row) throw new Error("PDF 已删除，原输入保留");
          return canonicalJson(Object.entries(row).map(([key, value]) => [key, sqlValue(value)]));
        };
        const original = witness();
        const check = () => {
          if (witness() !== original) throw new Error("PDF 已变化，原输入保留，请重新读取后重试");
        };
        const filePath = await prepareReplicaFileInput(
          db,
          "pdfs",
          pdf.filePath,
          check,
          !pdf.isLocal ? pdf.remoteUrl : ""
        );
        check();
        return db.transaction(() => this.updatePdf(db, { ...pdf, filePath }))();
      }),
      "delete-pdf": asynchronousDatabaseCommand(this.removePdf.bind(this)),
      "pdf:library": singleQueryCommand(this.getPdfLibrary.bind(this)),
      "pdf:record-open": this.recordOpen.bind(this),
      "pdf:record-page": this.recordPage.bind(this),
      "pdf:save-thumbnail": this.saveThumbnail.bind(this),
      "pdf:list-related": snapshotQueryCommand(this.listRelated.bind(this)),
      "add-pdf-annotation": asynchronousDatabaseCommand(
        async (db: Database.Database, input: CreatePdfAnnotation) => {
          const prepared = await prepareReplicaAnnotationInput(db, input);
          return db.transaction(() => this.addPdfAnnotation(db, prepared))();
        }
      ),
      "update-pdf-annotation": asynchronousDatabaseCommand(
        async (db: Database.Database, input: PdfAnnotation) => {
          const annotation = structuredClone(input);
          const row = () => {
            const value = db
              .prepare("SELECT * FROM pdf_annotations WHERE id=?")
              .safeIntegers(true)
              .get(annotation.id) as Record<string, NativeScalar> | undefined;
            if (!value) throw new Error("PDF 批注已删除，原输入保留");
            return canonicalJson(
              Object.entries(value).map(([key, value]) => [key, sqlValue(value)])
            );
          };
          const before = row(),
            check = () => {
              if (row() !== before) throw new Error("PDF 批注已变化，原输入保留，请重新读取后重试");
            };
          const prepared = await prepareReplicaAnnotationInput(db, annotation, check);
          check();
          return db.transaction(() => this.updatePdfAnnotation(db, prepared))();
        }
      ),
      "get-pdf-annotations": singleQueryCommand(this.getPdfAnnotations.bind(this)),
      "pdf:ink-generation": snapshotQueryCommand(pdfInkDraftGeneration),
      "pdf:ink-page": snapshotQueryCommand(readPdfInkPage),
      "pdf:ink-pending": snapshotQueryCommand(pendingPdfInk),
      "pdf:ink-stage": stagePdfInk,
      "pdf:delete-impact": snapshotQueryCommand(
        (db: Database.Database, ids: number[], connection: DatabaseConnection) =>
          ids.map(id => ({
            id,
            revision: pdfInkDeletionState(db, id, pdfInkReaderRevision(connection, id)),
          }))
      ),
      "pdf:ink-commit": asynchronousDatabaseCommand(
        async (db: Database.Database, write: PdfInkWrite & { reader?: string }) => {
          const { edit, pageIndex } = JSON.parse(write.packet) as PdfInkOperation;
          const count =
            edit.kind === "add"
              ? 1
              : edit.kind === "move"
                ? edit.moves.length
                : edit.kind === "transform"
                  ? edit.transforms.length
                  : edit.kind === "erase"
                    ? edit.erasures.length
                    : edit.targets.length;
          const result = await replicaDatabaseBatch(db, count, () => commitPdfInk(db, write));
          // 表级复制通知不含具体页号，本机阅读器需要在下一手势前更新这页。
          if (result === "saved") {
            broadcastDatabaseChange("pdf:ink-changed", basename(db.name), {
              pdfId: write.source.pdfId,
              pageIndex,
              reader: write.reader,
            });
          }
          return result;
        }
      ),
      "pdf:save-copy": asynchronousDatabaseCommand(savePdfCopy, { readOnly: true }),
      "pdf:cancel-copy": singleQueryCommand(cancelPdfCopy),
      "pdf:ink-export": snapshotQueryCommand((db: Database.Database, source: PdfInkSource) => ({
        pages: pdfInkExportPages(db, source),
        records: this.getPdfAnnotations(db, source.pdfId),
      })),
      "delete-pdf-annotation": this.removePdfAnnotation.bind(this),
      "add-pdf-bookmark": this.addPdfBookmark.bind(this),
      "update-pdf-bookmark": this.updatePdfBookmark.bind(this),
      "get-pdf-bookmarks": singleQueryCommand(this.getPdfBookmarks.bind(this)),
      "delete-pdf-bookmark": this.removePdfBookmark.bind(this),
      ...PdfMetaTable.getListenEvents(),
      "pdf:patch-meta": (db: Database.Database, request: { id: number; patch: PdfMetaPatch }) => {
        PdfMetaTable.patchMeta(db, request);
        return this.getPdfById(db, request.id);
      },
    };
  }

  static parsePdf(pdf: SqliteRow, synchronized = false): Pdf {
    return {
      ...pdf,
      tags: JSON.parse((pdf.tags as string) || "[]"),
      isLocal: Boolean(pdf.is_local),
      createTime: pdf.create_time as number,
      updateTime: pdf.update_time as number,
      fileName: pdf.file_name as string,
      filePath: String(pdf.file_path ?? ""),
      remoteUrl: String(pdf.remote_url ?? ""),
      originalUnavailable: synchronized && isRemoteFileWithoutSnapshot(fileIdentity(pdf)),
      pageCount: (pdf.page_count as number | null) ?? null,
      lastOpenTime: (pdf.last_open_time as number | null) ?? null,
      lastPage: (pdf.last_page as number | null) ?? null,
      title: (pdf.title as string | null) ?? null,
      readingStatus: (pdf.reading_status as Pdf["readingStatus"]) ?? "unread",
      author: (pdf.author as string | null) ?? null,
      pubYear: (pdf.pub_year as number | null) ?? null,
      venue: (pdf.venue as string | null) ?? null,
      summary: (pdf.summary as string | null) ?? null,
      doi: (pdf.doi as string | null) ?? null,
      sourceId: typeof pdf.library_source === "string" ? pdf.library_source : null,
      contentHash: (pdf.content_hash as string | null) ?? null,
    } as Pdf;
  }

  static parsePdfAnnotation(record: SqliteRow): PdfAnnotation {
    return {
      id: record.id as number,
      annotationKey: (record.annotation_key as string | null) ?? undefined,
      createTime: record.create_time as number,
      updateTime: record.update_time as number,
      pdfId: record.pdf_id as number,
      annotation: JSON.parse(record.annotation_payload as string),
      color: (record.color as EHighlightColor | null) || undefined,
      notes: record.notes ? JSON.parse(record.notes as string) : [],
      type: (record.type as PdfAnnotationType | null) || undefined,
      areaData: record.area_data ? JSON.parse(record.area_data as string) : undefined,
    };
  }

  static parsePdfBookmark(record: SqliteRow): PdfBookmark {
    return {
      id: record.id as number,
      createTime: record.create_time as number,
      updateTime: record.update_time as number,
      pdfId: record.pdf_id as number,
      bookmark: JSON.parse(record.bookmark_payload as string),
    };
  }

  static createPdf(db: Database.Database, pdf: PdfCreateInput): Pdf {
    const stmt = db.prepare(`
      INSERT INTO pdfs
      (tags, is_local, category, file_name, file_path, remote_url, title, author, content_hash, create_time, update_time)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const now = Date.now();
    const res = stmt.run(
      JSON.stringify(normalizeTags(pdf.tags ?? [], { hierarchical: true })),
      Number(pdf.isLocal),
      pdf.category,
      pdf.fileName,
      pdf.filePath,
      pdf.remoteUrl,
      pdf.title?.trim() || null,
      pdf.author?.trim() || null,
      pdf.contentHash || null,
      now,
      now
    );

    Operation.insertOperation(db, "pdf", "insert", res.lastInsertRowid, now);

    return this.getPdfById(db, Number(res.lastInsertRowid));
  }

  static async recoverPdf(
    db: Database.Database,
    request: PdfRecoveryRequest
  ): Promise<PdfRecoveryResult> {
    const { id, createTime, remoteUrl, updateTime } = request;
    const read = () => {
      const row = readPdfRow(db, id);
      if (row.create_time !== createTime || row.remote_url !== remoteUrl)
        throw new Error("PDF 来源已变化，请重新打开");
      return this.parsePdf(row, Boolean(replicaDatabaseProfile(db)));
    };
    const original = read();
    if (!original.originalUnavailable) return original;
    const check = () => {
      const pdf = read();
      if (
        !pdf.originalUnavailable ||
        pdf.updateTime !== updateTime ||
        pdf.filePath !== original.filePath ||
        pdf.contentHash !== original.contentHash
      )
        throw new Error("PDF 来源已变化，请重新打开");
    };
    let source: { url: string } | { path: string } = { url: remoteUrl };
    if (request.source === "local") {
      const picked = await dialog.showOpenDialog({
        properties: ["openFile"],
        filters: [{ name: "PDF", extensions: ["pdf"] }],
      });
      if (picked.canceled || !picked.filePaths[0]) return "cancelled";
      source = { path: picked.filePaths[0] };
    }
    let filePath: string;
    try {
      filePath = await preparePdfSnapshot(db, source, check, original.contentHash);
    } catch (error) {
      if (error instanceof PdfHashMismatch) return "mismatch";
      throw error;
    }
    return db.transaction(() => {
      check();
      const now = Date.now();
      db.prepare("UPDATE pdfs SET file_path=?,update_time=? WHERE id=?").run(filePath, now, id);
      Operation.insertOperation(db, "pdf", "update", id, now);
      return this.getPdfById(db, id);
    })();
  }

  static importPdf(db: Database.Database, pdf: PdfCreateInput): PdfImportResult {
    if (!pdf.contentHash?.trim()) throw new Error("导入 PDF 缺少内容哈希");
    return db
      .transaction(() => {
        const existing = db
          .prepare("SELECT id FROM pdfs WHERE content_hash = ? ORDER BY id LIMIT 1")
          .get(pdf.contentHash) as { id: number } | undefined;
        if (existing) {
          PdfMetaTable.batchUpdate(db, { ids: [existing.id], addTags: pdf.tags });
          return { pdf: this.getPdfById(db, existing.id), created: false };
        }
        return { pdf: this.createPdf(db, pdf), created: true };
      })
      .immediate();
  }

  static updatePdf(db: Database.Database, pdf: Pdf): Pdf {
    const stmt = db.prepare(`
      UPDATE pdfs SET
        tags = ?,
        is_local = ?,
        category = ?,
        file_name = ?,
        file_path = ?,
        remote_url = ?,
        update_time = ?
      WHERE id = ?
    `);
    const now = Date.now();
    stmt.run(
      JSON.stringify(pdf.tags),
      Number(pdf.isLocal),
      pdf.category,
      pdf.fileName,
      pdf.filePath,
      pdf.remoteUrl,
      now,
      pdf.id
    );

    Operation.insertOperation(db, "pdf", "update", pdf.id, now);

    return this.getPdfById(db, pdf.id);
  }

  static getPdfById(db: Database.Database, id: number): Pdf {
    return this.parsePdf(readPdfRow(db, id), Boolean(replicaDatabaseProfile(db)));
  }

  static getPdfList(db: Database.Database): Pdf[] {
    const stmt = db.prepare(
      "SELECT *, (SELECT source_id FROM library_identity WHERE id=1) AS library_source FROM pdfs ORDER BY create_time DESC"
    );
    const pdfs = stmt.all() as SqliteRow[];
    const synchronized = Boolean(replicaDatabaseProfile(db));
    return pdfs.map(pdf => this.parsePdf(pdf, synchronized));
  }

  /** 可重建缓存随原件来源分开，替换文件后不沿用旧封面。 */
  static getThumbnailPath(db: Database.Database, id: number, source: PdfFileIdentity): string {
    const dbName = basename(db.name).replace(/\.db$/, "");
    const version = createHash("sha256")
      .update(JSON.stringify([source.filePath ?? "", source.isLocal, source.remoteUrl ?? ""]))
      .digest("hex");
    return join(dirname(db.name), "pdf-thumbnails", dbName, `${id}-${version}.webp`);
  }

  static getPdfLibrary(db: Database.Database): PdfLibraryItem[] {
    const context = { directory: dirname(db.name), home: os.homedir(), locationId: "local" };
    const rows = db
      .prepare(
        `SELECT p.*, (SELECT source_id FROM library_identity WHERE id=1) AS library_source, f.file_path AS resource_file_path,
           json_extract(b.manifest,'$.format')='tau-resource-unavailable' AS unavailable,
           (SELECT COUNT(*) FROM pdf_annotations a WHERE a.pdf_id = p.id) AS annotation_count
         FROM pdfs p LEFT JOIN resource_blobs b
           ON b.id=substr(p.file_path,length(:prefix)+1) AND substr(p.file_path,1,length(:prefix))=:prefix
         LEFT JOIN resource_local_files f ON f.blob_id=b.id
         ORDER BY p.create_time DESC`
      )
      .all({ prefix: RESOURCE_REFERENCE_PREFIX }) as SqliteRow[];
    return rows.map(({ resource_file_path: managedPath, ...row }) => {
      const managed =
        typeof row.file_path === "string" && row.file_path.startsWith(RESOURCE_REFERENCE_PREFIX);
      const filePath = managed ? managedPath : row.file_path;
      const available =
        (managed || Boolean(row.is_local)) &&
        !!filePath &&
        existsSync(resolveLibraryResourcePath(filePath as string, context));
      const thumbnailPath = this.getThumbnailPath(db, row.id as number, fileIdentity(row));
      const thumbnailVersion = existsSync(thumbnailPath) ? statSync(thumbnailPath).mtimeMs : null;
      return {
        ...this.parsePdf(row, Boolean(replicaDatabaseProfile(db))),
        annotationCount: Number(row.annotation_count) || 0,
        thumbnailPath: thumbnailVersion === null ? null : thumbnailPath,
        thumbnailVersion,
        fileMissing: managed ? Boolean(row.unavailable) : Boolean(row.is_local) && !available,
        filePending: managed && !row.unavailable && !available,
      };
    });
  }

  // 阅读记录不是内容修改：不动 update_time（阅读器以 updateTime 作为重载键），也不记 operation。
  // 返回推进后的阅读状态，渲染端据此决定是否提示「已标为…」
  static recordOpen(db: Database.Database, id: number): PdfReadingStatus | null {
    return db.transaction(() => {
      db.prepare("UPDATE pdfs SET last_open_time = ? WHERE id = ?").run(Date.now(), id);
      return PdfMetaTable.advanceOnOpen(db, id);
    })();
  }

  static recordPage(db: Database.Database, id: number, page: number): PdfReadingStatus | null {
    return db.transaction(() => {
      db.prepare("UPDATE pdfs SET last_page = ? WHERE id = ?").run(page, id);
      return PdfMetaTable.advanceOnPage(db, id, page);
    })();
  }

  static saveThumbnail(
    db: Database.Database,
    id: number,
    image: Uint8Array,
    pageCount: number,
    source: PdfFileIdentity
  ): void {
    if (
      !source ||
      typeof source.filePath !== "string" ||
      typeof source.remoteUrl !== "string" ||
      typeof source.isLocal !== "boolean"
    )
      throw new Error("缩略图缺少原件来源，原PDF保留");
    const { changes } = db
      .prepare(
        "UPDATE pdfs SET page_count = ? WHERE id = ? AND COALESCE(file_path,'') = ? AND is_local = ? AND COALESCE(remote_url,'') = ?"
      )
      .run(pageCount, id, source.filePath, Number(source.isLocal), source.remoteUrl);
    if (changes === 0) return;
    const thumbnailPath = this.getThumbnailPath(db, id, source);
    mkdirSync(dirname(thumbnailPath), { recursive: true });
    writeFileSync(thumbnailPath, image);
  }

  static async removePdf(
    db: Database.Database,
    id: number,
    expectedInk?: string,
    connection?: DatabaseConnection
  ): Promise<number> {
    const startedAt = Date.now();
    const context = { databaseName: basename(db.name), pdfId: id };
    let stage = "database";
    let changes = 0;
    log.info("[pdf-delete] database.start", context);
    try {
      if (db.inTransaction) throw new Error("PDF 删除准备不能持有业务事务");
      const row = () =>
        db.prepare("SELECT * FROM pdfs WHERE id=?").safeIntegers(true).get(id) as
          | Record<string, NativeScalar>
          | undefined;
      const original = row();
      if (!original) return 0;
      const thumbnailPath = this.getThumbnailPath(db, id, fileIdentity(original));
      const fingerprint = (value: Record<string, NativeScalar> | undefined) =>
        value && canonicalJson(Object.entries(value).map(([key, value]) => [key, sqlValue(value)]));
      const before = fingerprint(original);
      const inkState = () => pdfInkDeletionState(db, id, pdfInkReaderRevision(connection, id));
      const inkBefore = inkState();
      if (expectedInk !== undefined && expectedInk !== inkBefore)
        throw new Error("PDF_INK_SOURCE_CHANGED");
      const removeAnnotations = db.prepare("DELETE FROM pdf_annotations WHERE pdf_id = ?");
      const removeBookmarks = db.prepare("DELETE FROM pdf_bookmarks WHERE pdf_id = ?");
      const removePdf = db.prepare("DELETE FROM pdfs WHERE id = ?");
      const hold = await holdPdfInkReaders(connection, id);
      try {
        changes = await ChatSessionTable.removeDomainWithOwner(db, "pdf-chat", String(id), () => {
          hold.check();
          if (fingerprint(row()) !== before || inkState() !== inkBefore)
            throw new Error("删除准备期间 PDF 已变化，原资料保留，请重试");
          removePdfInk(db, id);
          removeAnnotations.run(id);
          removeBookmarks.run(id);
          const result = removePdf.run(id);
          if (result.changes > 0) {
            EntityLineageTable.removeFromSrc(db, { kind: "pdf", id }, "discussed_in");
            Operation.insertOperation(db, "pdf", "delete", id, Date.now());
          }
          return result.changes;
        });
      } finally {
        hold.release(changes > 0);
      }
      log.info("[pdf-delete] database.committed", {
        ...context,
        changes,
        elapsedMs: Date.now() - startedAt,
      });
      if (changes > 0) {
        stage = "index-cleanup";
        pdfIndexDBManager.deleteDatabase(basename(db.name), id);
        stage = "thumbnail-cleanup";
        try {
          rmSync(thumbnailPath, { force: true });
        } catch (error) {
          log.error(`[PdfTable] 删除缩略图失败: id=${id}, ${error}`);
        }
      }
      log.info("[pdf-delete] database.done", {
        ...context,
        changes,
        elapsedMs: Date.now() - startedAt,
      });
      return changes;
    } catch (error) {
      log.error(
        "[pdf-delete] database.failed",
        { ...context, stage, changes, elapsedMs: Date.now() - startedAt },
        error
      );
      throw error;
    }
  }

  static getPdfAnnotationById(db: Database.Database, id: number): PdfAnnotation {
    const stmt = db.prepare("SELECT * FROM pdf_annotations WHERE id = ?");
    const record = stmt.get(id) as SqliteRow;
    return this.parsePdfAnnotation(record);
  }

  static addPdfAnnotation(
    db: Database.Database,
    annotation: Omit<PdfAnnotation, "id" | "createTime" | "updateTime"> & { id?: number }
  ): PdfAnnotation {
    // 撤销删除带回原 id：仍空着就沿用，被占用则分配新 id
    const reuseId =
      Number.isSafeInteger(annotation.id) &&
      (annotation.id as number) > 0 &&
      !db.prepare("SELECT 1 FROM pdf_annotations WHERE id = ?").get(annotation.id)
        ? (annotation.id as number)
        : null;
    const stmt = db.prepare(`
      INSERT INTO pdf_annotations
      (id, pdf_id, page_num, annotation_payload, color, notes, type, area_data, create_time, update_time, annotation_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const now = Date.now();
    const res = stmt.run(
      reuseId,
      annotation.pdfId,
      annotation.annotation.pageIndex ?? 0,
      JSON.stringify(annotation.annotation),
      annotation.color ?? null,
      JSON.stringify(annotation.notes ?? []),
      annotation.type ?? null,
      annotation.areaData ? JSON.stringify(annotation.areaData) : null,
      now,
      now,
      annotation.annotationKey ?? randomUUID()
    );

    Operation.insertOperation(db, "pdf-annotation", "insert", res.lastInsertRowid, now);

    return this.getPdfAnnotationById(db, Number(res.lastInsertRowid));
  }

  static updatePdfAnnotation(db: Database.Database, annotation: PdfAnnotation): PdfAnnotation {
    const stmt = db.prepare(`
      UPDATE pdf_annotations SET
        pdf_id = ?,
        page_num = ?,
        annotation_payload = ?,
        color = ?,
        notes = ?,
        type = ?,
        area_data = ?,
        update_time = ?
      WHERE id = ?
    `);
    const now = Date.now();
    stmt.run(
      annotation.pdfId,
      annotation.annotation.pageIndex ?? 0,
      JSON.stringify(annotation.annotation),
      annotation.color ?? null,
      JSON.stringify(annotation.notes ?? []),
      annotation.type ?? null,
      annotation.areaData ? JSON.stringify(annotation.areaData) : null,
      now,
      annotation.id
    );

    Operation.insertOperation(db, "pdf-annotation", "update", annotation.id, now);

    return this.getPdfAnnotationById(db, annotation.id);
  }

  static getPdfAnnotations(db: Database.Database, pdfId: number): PdfAnnotation[] {
    const stmt = db.prepare(
      "SELECT * FROM pdf_annotations WHERE pdf_id = ? ORDER BY create_time ASC"
    );
    const annotations = stmt.all(pdfId) as SqliteRow[];
    return annotations.map(record => this.parsePdfAnnotation(record));
  }

  static removePdfAnnotation(db: Database.Database, id: number): number {
    const stmt = db.prepare("DELETE FROM pdf_annotations WHERE id = ?");
    Operation.insertOperation(db, "pdf-annotation", "delete", id, Date.now());
    return stmt.run(id).changes;
  }

  static getPdfBookmarkById(db: Database.Database, id: number): PdfBookmark {
    const stmt = db.prepare("SELECT * FROM pdf_bookmarks WHERE id = ?");
    const record = stmt.get(id) as SqliteRow;
    return this.parsePdfBookmark(record);
  }

  static addPdfBookmark(
    db: Database.Database,
    bookmark: Omit<PdfBookmark, "id" | "createTime" | "updateTime">
  ): PdfBookmark {
    const stmt = db.prepare(`
      INSERT INTO pdf_bookmarks
      (pdf_id, bookmark_payload, create_time, update_time)
      VALUES (?, ?, ?, ?)
    `);
    const now = Date.now();
    const res = stmt.run(bookmark.pdfId, JSON.stringify(bookmark.bookmark), now, now);

    Operation.insertOperation(db, "pdf-bookmark", "insert", res.lastInsertRowid, now);

    return this.getPdfBookmarkById(db, Number(res.lastInsertRowid));
  }

  static updatePdfBookmark(db: Database.Database, bookmark: PdfBookmark): PdfBookmark {
    const stmt = db.prepare(`
      UPDATE pdf_bookmarks SET
        pdf_id = ?,
        bookmark_payload = ?,
        update_time = ?
      WHERE id = ?
    `);
    const now = Date.now();
    stmt.run(bookmark.pdfId, JSON.stringify(bookmark.bookmark), now, bookmark.id);

    Operation.insertOperation(db, "pdf-bookmark", "update", bookmark.id, now);

    return this.getPdfBookmarkById(db, bookmark.id);
  }

  static getPdfBookmarks(db: Database.Database, pdfId: number): PdfBookmark[] {
    const stmt = db.prepare(
      "SELECT * FROM pdf_bookmarks WHERE pdf_id = ? ORDER BY create_time ASC"
    );
    const bookmarks = stmt.all(pdfId) as SqliteRow[];
    return bookmarks.map(record => this.parsePdfBookmark(record));
  }

  static removePdfBookmark(db: Database.Database, id: number): number {
    const stmt = db.prepare("DELETE FROM pdf_bookmarks WHERE id = ?");
    Operation.insertOperation(db, "pdf-bookmark", "delete", id, Date.now());
    return stmt.run(id).changes;
  }

  /**
   * 聚合与单篇 PDF 关联的对话、文档（卡片 / 文章 / 项目文档）与白板：
   * - 对话：entity_lineage(pdf -> discussed_in -> chat-session)
   * - 文档：entity_lineage(pdf -> card/article/project-item) 与 pdf_annotations -> excerpt_of -> 文档合并去重
   * - 白板：entity_lineage(pdf -> whiteboard)
   */
  static listRelated(db: Database.Database, pdfId: number): PdfRelatedItems {
    const pdfKey = String(pdfId);
    const chatRows = db
      .prepare(
        `SELECT DISTINCT s.id, s.title, s.update_time
         FROM entity_lineage l
         JOIN chat_session s ON s.id = l.dst_id
         WHERE l.src_kind = 'pdf' AND l.src_id = ?
           AND l.dst_kind = 'chat-session' AND l.relation = 'discussed_in'
         ORDER BY s.update_time DESC`
      )
      .all(pdfKey) as Array<{ id: string; title: string; update_time: number }>;

    const docLinks = db
      .prepare(
        `SELECT DISTINCT dst_kind, dst_id FROM (
           SELECT dst_kind, dst_id
           FROM entity_lineage
           WHERE src_kind = 'pdf' AND src_id = ?
             AND dst_kind IN ('card', 'article', 'project-item')
           UNION
           SELECT l.dst_kind, l.dst_id
           FROM entity_lineage l
           JOIN pdf_annotations a ON CAST(a.id AS TEXT) = l.src_id
           WHERE l.src_kind = 'pdf-annotation' AND a.pdf_id = ?
             AND l.dst_kind IN ('card', 'article', 'project-item')
         )`
      )
      .all(pdfKey, pdfId) as Array<{
      dst_kind: "card" | "article" | "project-item";
      dst_id: string;
    }>;

    const documents: PdfRelatedItems["documents"] = [];
    for (const link of docLinks) {
      const id = Number(link.dst_id);
      if (!Number.isSafeInteger(id) || id <= 0 || String(id) !== link.dst_id) continue;
      if (link.dst_kind === "card") {
        const row = db
          .prepare(
            `SELECT c.id, c.update_time, ct.content
             FROM cards c
             LEFT JOIN content_snapshots ct ON ct.id = c.content_id
             WHERE c.id = ?`
          )
          .get(id) as { id: number; update_time: number; content: string | null } | undefined;
        if (!row) continue;
        documents.push({
          kind: "card",
          id: row.id,
          title: extractCardPreviewTitle(row.content) || `卡片 #${row.id}`,
          updateTime: row.update_time,
        });
      } else if (link.dst_kind === "article") {
        const row = db
          .prepare(`SELECT id, title, update_time FROM articles WHERE id = ? AND is_delete = 0`)
          .get(id) as { id: number; title: string; update_time: number } | undefined;
        if (!row) continue;
        documents.push({
          kind: "article",
          id: row.id,
          title: row.title?.trim() || "未命名文章",
          updateTime: row.update_time,
        });
      } else if (link.dst_kind === "project-item") {
        const row = db
          .prepare(`SELECT id, title, update_time FROM project_item WHERE id = ?`)
          .get(id) as { id: number; title: string; update_time: number } | undefined;
        if (!row) continue;
        documents.push({
          kind: "project-item",
          id: row.id,
          title: row.title?.trim() || "未命名文档",
          updateTime: row.update_time,
        });
      }
    }
    documents.sort((a, b) => b.updateTime - a.updateTime);

    const wbRows = db
      .prepare(
        `SELECT DISTINCT w.id, w.title, w.update_time
         FROM entity_lineage l
         JOIN white_boards w ON CAST(w.id AS TEXT) = l.dst_id
         WHERE l.src_kind = 'pdf' AND l.src_id = ?
           AND l.dst_kind = 'whiteboard'
         ORDER BY w.update_time DESC`
      )
      .all(pdfKey) as Array<{ id: number; title: string | null; update_time: number }>;

    return {
      chats: chatRows.map(r => ({
        id: r.id,
        title: r.title?.trim() || "未命名对话",
        updateTime: r.update_time,
      })),
      documents,
      whiteboards: wbRows.map(r => ({
        id: r.id,
        title: r.title?.trim() || "未命名白板",
        updateTime: r.update_time,
      })),
    };
  }
}

function extractCardPreviewTitle(rawContent: string | null): string {
  if (!rawContent) return "";
  try {
    const parsed = JSON.parse(rawContent) as unknown;
    const collect = (node: unknown): string => {
      if (!node || typeof node !== "object") return "";
      if ("text" in node && typeof (node as { text?: unknown }).text === "string") {
        return (node as { text: string }).text;
      }
      if ("children" in node && Array.isArray((node as { children?: unknown }).children)) {
        return (node as { children: unknown[] }).children.map(collect).join("");
      }
      return "";
    };
    const nodes = Array.isArray(parsed) ? parsed : [parsed];
    for (const block of nodes) {
      const line = collect(block).replace(/\s+/g, " ").trim();
      if (line) return line.length > 36 ? `${line.slice(0, 36)}…` : line;
    }
  } catch {
    return "";
  }
  return "";
}

import { dialog } from "electron";
import type Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, renameSync, statSync } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { PdfCopyRequest, PdfCopyResult } from "@/types";
import { validRevision } from "@tau/pdf-ink/contract";
import { resolveLibraryResourcePath, type LibraryResourceContext } from "@tau/shared/resource-path";
import { RESOURCE_REFERENCE_PREFIX, resourceReferenceId } from "@tau/db-schema/replication";

interface CopyContext {
  windowId: number;
  assertWindowDatabase(): LibraryResourceContext;
}

const activeCopies = new WeakMap<Database.Database, Map<string, AbortController>>();

export function cancelPdfCopy(db: Database.Database, id: string, context: CopyContext) {
  activeCopies
    .get(db)
    ?.get(context.windowId + ":" + id)
    ?.abort();
}

function checkSource(db: Database.Database, { original }: PdfCopyRequest) {
  if (
    !db
      .prepare(
        `SELECT 1 FROM pdfs
     WHERE id=? AND create_time=? AND COALESCE(file_path,'')=? AND is_local=?
       AND COALESCE(remote_url,'')=? AND (SELECT source_id FROM library_identity WHERE id=1) IS ?
       AND COALESCE(content_hash,'')=?`
      )
      .get(
        original.id,
        original.createTime,
        original.filePath,
        Number(original.isLocal),
        original.remoteUrl,
        original.sourceId ?? null,
        original.contentHash ?? ""
      )
  )
    throw new Error("PDF_INK_SOURCE_CHANGED");
}

function sameFile(target: string, source: string) {
  const path = (name: string) => {
    const absolute = resolve(name);
    return process.platform === "linux" ? absolute : absolute.normalize("NFC").toLowerCase();
  };
  if (path(target) === path(source)) return true;
  const left = statSync(target, { bigint: true, throwIfNoEntry: false });
  const right = statSync(source, { bigint: true, throwIfNoEntry: false });
  return !!left && !!right && left.dev === right.dev && left.ino === right.ino;
}

function isOriginal(
  db: Database.Database,
  input: PdfCopyRequest,
  target: string,
  context: LibraryResourceContext
) {
  if (sameFile(target, input.resolvedPath)) return true;
  // 从学习资料的备用件打开时，原书可能在保存对话框打开后才重新可用。
  let registered = input.original.filePath;
  if (registered.startsWith(RESOURCE_REFERENCE_PREFIX)) {
    const file = db
      .prepare("SELECT file_path FROM resource_local_files WHERE blob_id=?")
      .pluck()
      .get(resourceReferenceId(registered));
    registered = typeof file === "string" ? file : "";
  }
  return !!registered && sameFile(target, resolveLibraryResourcePath(registered, context));
}

export async function savePdfCopy(
  db: Database.Database,
  input: PdfCopyRequest,
  context: CopyContext
): Promise<PdfCopyResult> {
  let active = activeCopies.get(db);
  if (!active) activeCopies.set(db, (active = new Map()));
  const key = context.windowId + ":" + input.requestId;
  if (!input.requestId || active.has(key)) throw new Error("PDF_COPY_INVALID");
  const controller = new AbortController();
  active.set(key, controller);
  try {
    return await writeCopy(db, input, context, controller.signal);
  } finally {
    active.delete(key);
  }
}

async function writeCopy(
  db: Database.Database,
  input: PdfCopyRequest,
  context: CopyContext,
  signal: AbortSignal
): Promise<PdfCopyResult> {
  const expected = input.revision ?? input.original.contentHash ?? "";
  if (!validRevision(expected)) throw new Error("PDF_INK_SOURCE_CHANGED");
  const check = () => {
    signal.throwIfAborted();
    const files = context.assertWindowDatabase();
    checkSource(db, input);
    return files;
  };
  check();
  const { canceled, filePath } = await dialog.showSaveDialog({
    defaultPath: basename(input.defaultFileName),
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  });
  if (canceled || !filePath) return { canceled: true, filePath: null };
  const refuse = { canceled: true, filePath: null, original: true } as const;
  if (isOriginal(db, input, filePath, check())) return refuse;
  const sourceStat = statSync(input.resolvedPath, { bigint: true });
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(input.resolvedPath, { signal })) hash.update(chunk);
  if (hash.digest("hex") !== expected) throw new Error("PDF_INK_SOURCE_CHANGED");
  check();
  // 同目录写完才替换目标。对话框和写入均可能跨越换库或文件替换。
  const temp = join(dirname(filePath), ".tau-" + randomUUID() + ".tmp");
  const file = await open(temp, "wx", 0o600);
  let published = false;
  try {
    try {
      await file.writeFile(input.data, { signal });
      await file.sync();
    } finally {
      await file.close();
    }
    if (isOriginal(db, input, filePath, check())) return refuse;
    const current = statSync(input.resolvedPath, { bigint: true });
    if (
      current.dev !== sourceStat.dev ||
      current.ino !== sourceStat.ino ||
      current.size !== sourceStat.size ||
      current.mtimeNs !== sourceStat.mtimeNs ||
      current.ctimeNs !== sourceStat.ctimeNs
    )
      throw new Error("PDF_INK_SOURCE_CHANGED");
    renameSync(temp, filePath);
    published = true;
    return { canceled: false, filePath };
  } finally {
    if (!published) await unlink(temp);
  }
}

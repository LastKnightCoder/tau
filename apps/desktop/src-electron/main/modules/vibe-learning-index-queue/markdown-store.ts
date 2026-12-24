import { pendingReplicaPreparation } from "../database-replication/managed";
import { promises as fs } from "fs";
import { join, dirname } from "node:path";
import databaseModule from "../database";
import VibeLearningResourceTable from "../tables/vibe-learning-resource";
import { vibeLearningMarkdownDir } from "../vibe-learning-resource-read-utils";
import { resourceReferenceId } from "@tau/db-schema/replication";
import { prepareLearningMarkdownPath } from "../content-runtime/learning-resource-input";

export async function saveMarkdown(
  mainDbName: string,
  projectId: number,
  resourceId: number,
  resourceName: string,
  content: string
): Promise<string> {
  const baseName = getBaseFileName(resourceName);
  const safeBaseName = sanitizeFileName(baseName);
  const fileName = `${safeBaseName}-${resourceId}.md`;
  const relativePath = `${vibeLearningMarkdownDir(mainDbName, projectId)}/${fileName}`;
  const absolutePath = getAbsoluteMarkdownPath(relativePath, mainDbName);

  // 确保目录存在
  await fs.mkdir(dirname(absolutePath), { recursive: true });

  // 写入文件
  await fs.writeFile(absolutePath, content, "utf-8");

  return relativePath;
}

export function getBaseFileName(fileName: string): string {
  const lastDotIndex = fileName.lastIndexOf(".");
  if (lastDotIndex === -1 || lastDotIndex === 0) {
    return fileName;
  }
  return fileName.substring(0, lastDotIndex);
}

export function sanitizeFileName(fileName: string): string {
  // 替换文件系统中不允许的字符
  return fileName.replace(/[<>:"/\\|?*]/g, "_").trim();
}

export function getAbsoluteMarkdownPath(relativePath: string, mainDbName: string): string {
  if (relativePath.startsWith("tau-resource:")) {
    const db = databaseModule.getDatabase(mainDbName);
    const file = db
      ?.prepare("SELECT file_path FROM resource_local_files WHERE blob_id=?")
      .pluck()
      .get(resourceReferenceId(relativePath));
    if (typeof file !== "string") throw new Error("学习资料原件尚未到齐");
    return file;
  }
  const appDir = databaseModule.replicaResourceContext(mainDbName).directory;
  return join(appDir, relativePath);
}

export async function updateResourceMarkdownPath(
  mainDbName: string,
  resourceId: number,
  markdownPath: string,
  check: () => void = () => undefined
): Promise<void> {
  const db = databaseModule.getDatabase(mainDbName);

  if (!db) {
    throw new Error("Database not found");
  }

  const pending = pendingReplicaPreparation(db);
  if (pending) await pending;
  check();
  if (!db.open || databaseModule.getDatabase(mainDbName) !== db)
    throw new Error("学习资料所属库已切换");
  const resource = await prepareLearningMarkdownPath(db, resourceId, markdownPath, check);
  db.transaction(() => {
    check();
    return VibeLearningResourceTable.updateMarkdownPath(db, resourceId, markdownPath, resource);
  })();
}

export async function checkMarkdownExists(
  relativePath: string,
  mainDbName: string
): Promise<boolean> {
  try {
    const absolutePath = getAbsoluteMarkdownPath(relativePath, mainDbName);
    await fs.access(absolutePath);
    return true;
  } catch {
    return false;
  }
}

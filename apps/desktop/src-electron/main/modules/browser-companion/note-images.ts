import type Database from "better-sqlite3";
import sharp from "sharp";
import { CLIP_IMAGE_MAX_BYTES } from "@tau/shared/browser-companion";
import { prepareReplicaBytes } from "../database-replication/resource-source";
import { replicaFilePreparation } from "../content-runtime/file-source-input";
import { hasReplicaResources } from "../content-runtime/resource-input-guard";

const DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i;
const ALLOWED_FORMATS = new Set(["png", "jpeg", "webp", "gif"]);

/**
 * 将扩展页面笔记里的内联图片（如视频截帧的 data URL）转为托管资源引用，
 * 以便通过正文资源校验并支持跨设备同步。非复制库保持原样。
 */
export async function materializeInlineNoteImages<T>(
  db: Database.Database,
  nodes: T,
  check: () => void
): Promise<T> {
  if (!hasReplicaResources(db)) return nodes;
  const cloned = structuredClone(nodes);
  const targets: Array<{ node: Record<string, unknown>; dataUrl: string }> = [];

  const collect = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) collect(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    const node = value as Record<string, unknown>;
    if (
      (node.type === "image" || node.type === "inline-image") &&
      typeof node.url === "string" &&
      node.url.startsWith("data:image/")
    ) {
      targets.push({ node, dataUrl: node.url });
    }
    if (Array.isArray(node.children)) collect(node.children);
  };
  collect(cloned);
  if (!targets.length) return cloned;

  const prep = replicaFilePreparation(db, check);
  const uploaded = new Map<string, string>();
  for (const target of targets) {
    const existing = uploaded.get(target.dataUrl);
    if (existing) {
      target.node.url = existing;
      continue;
    }
    const match = DATA_IMAGE_RE.exec(target.dataUrl);
    if (!match) throw new Error("笔记图片格式不受支持");
    const bytes = Buffer.from(match[1], "base64");
    if (!bytes.length || bytes.length > CLIP_IMAGE_MAX_BYTES) {
      throw new Error("笔记图片超过单图大小限制");
    }
    const meta = await sharp(bytes, { limitInputPixels: 40_000_000 }).metadata();
    if (
      !meta.format ||
      !ALLOWED_FORMATS.has(meta.format) ||
      !meta.width ||
      !meta.height ||
      meta.width * meta.height * (meta.pages ?? 1) > 40_000_000
    ) {
      throw new Error("笔记图片格式不支持或像素过大");
    }
    const ref = await prepareReplicaBytes(bytes, prep);
    uploaded.set(target.dataUrl, ref);
    target.node.url = ref;
  }
  return cloned;
}

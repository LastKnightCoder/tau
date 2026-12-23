import { promises as fs } from "node:fs";
import path from "node:path";
import log from "electron-log";
import { resolveLibraryResourcePath } from "@tau/shared/resource-path";
import { isOnlineVideoSourceType } from "@/types/vibe-learning";
import {
  isKnownAttachmentExtension,
  mediaKindForExtension,
  notebookFileName,
  notebookResourceType,
} from "../../../../shared/attachment-format";
import { libraryExecution, libraryRegistry } from "../../services/library-storage/host";
import { resourceContextForLocation } from "../../services/library-storage/resource-context";
import databaseModule from "../database";
import markitdownModule from "../markitdown";
import { extractRemoteVideoAudio, releaseOnlineVideoMedia } from "../online-video-cache";
import { buildSourceStableId, downloadRemoteFile } from "./media-download";
import { checkMediaKind } from "../../services/library-storage/attachment-inspection";
import { isRemoteUrl } from "./utils";
import type { PdfConversionOptions } from "../pdf-conversion";
import type { VibeLearningIndexQueue } from "./index";

export interface VLSourceConvertContext extends PdfConversionOptions {
  manager: Pick<
    VibeLearningIndexQueue,
    | "processingStatus"
    | "emit"
    | "processNoteResource"
    | "processMaterialResource"
    | "processOnlineVideo"
    | "processMediaResource"
    | "getImageDescriptionConfig"
  >;
  resourceId: number;
  resourceName: string;
  resourceType?: string;
  originalPath: string;
  mainDbName: string;
  sourceType: string | null | undefined;
  sourceMetaInfo: string | null | undefined;
}

export interface VLSourceMissingStatusResource {
  id: number;
  markdownPath: string | null;
  sourceType?: string | null;
  sourceMetaInfo?: string | null;
}

export interface VLSourceHandler {
  readonly id: string;
  matches(sourceType: string | null | undefined, sourceMetaInfo?: string | null): boolean;
  /** 升级索引时是否需要完整重新导出正文（如关联笔记 / 材料快照） */
  readonly forceFullOnUpgrade?: boolean;
  resolveMissingMarkdownStatus?(
    resource: VLSourceMissingStatusResource,
    mainDbName: string
  ): Promise<string | null>;
  convert(ctx: VLSourceConvertContext): Promise<string>;
}

function extractFileName(ctx: VLSourceConvertContext, localFilePath: string): string {
  const { resourceName, resourceType } = ctx;
  const name = notebookFileName(resourceName, resourceType);
  const ext = path.extname(name).slice(1).toLowerCase();
  if (ext && ext !== "bin" && ext !== "tmp") return name;
  // 下载地址只为缺少格式的旧记录补充已知后缀，不能把接口路径当作文档格式。
  const fallback = path.extname(localFilePath).slice(1).toLowerCase();
  return isKnownAttachmentExtension(fallback) || mediaKindForExtension(fallback)
    ? path.parse(name).name + "." + fallback
    : name;
}

const noteSourceHandler: VLSourceHandler = {
  id: "note",
  forceFullOnUpgrade: true,
  matches: (sourceType, sourceMetaInfo) => sourceType === "note" && Boolean(sourceMetaInfo),
  convert: ctx =>
    ctx.manager.processNoteResource(ctx.resourceId, ctx.sourceMetaInfo as string, ctx.mainDbName),
};

const materialSourceHandler: VLSourceHandler = {
  id: "material",
  forceFullOnUpgrade: true,
  matches: (sourceType, sourceMetaInfo) => sourceType === "material" && Boolean(sourceMetaInfo),
  convert: ctx =>
    ctx.manager.processMaterialResource(
      ctx.resourceId,
      ctx.sourceMetaInfo as string,
      ctx.mainDbName
    ),
};

const onlineVideoSourceHandler: VLSourceHandler = {
  id: "online-video",
  matches: (sourceType, sourceMetaInfo) =>
    Boolean(sourceType && isOnlineVideoSourceType(sourceType) && sourceMetaInfo),
  resolveMissingMarkdownStatus: async resource => (resource.markdownPath ? null : "need_convert"),
  convert: ctx =>
    ctx.manager.processOnlineVideo(
      ctx.resourceId,
      ctx.sourceType as string,
      ctx.sourceMetaInfo as string,
      ctx.resourceName,
      ctx.mainDbName,
      ctx.originalPath,
      ctx.check
    ),
};

const fileOrRemoteSourceHandler: VLSourceHandler = {
  id: "file-or-remote",
  matches: () => true,
  convert: async ctx => {
    const { manager, resourceId, resourceName, originalPath, mainDbName } = ctx;
    log.info(`[VibeLearningIndexQueue] Converting resource ${resourceId}`);

    let localFilePath = originalPath;
    let needCleanup = false;

    if (
      isRemoteUrl(originalPath) &&
      (ctx.resourceType === "video" ||
        notebookResourceType(extractFileName(ctx, originalPath)) === "video")
    ) {
      const location = libraryRegistry.location(mainDbName);
      const media = await libraryExecution.run(location.name, location.locationId, () =>
        extractRemoteVideoAudio(originalPath)
      );
      try {
        ctx.check?.();
        return await manager.processMediaResource(
          media.localPath,
          resourceId,
          resourceName,
          mainDbName,
          await buildSourceStableId(originalPath, media.localPath),
          media.mediaKind,
          originalPath,
          ctx.check
        );
      } finally {
        if (media.temporary) await releaseOnlineVideoMedia(media.temporaryId);
      }
    }
    if (isRemoteUrl(originalPath)) {
      manager.processingStatus.set(resourceId, "downloading");
      manager.emit("status-change", resourceId, "downloading");
      log.info(`[VibeLearningIndexQueue] Downloading remote file: ${originalPath}`);
      localFilePath = await downloadRemoteFile(originalPath);
      needCleanup = true;
      log.info(`[VibeLearningIndexQueue] Downloaded to: ${localFilePath}`);
    } else if (originalPath.startsWith("tau-resource:")) {
      const file = await databaseModule.resolveReplicaResource(mainDbName, originalPath, ctx.check);
      if (!file) throw new Error("学习资料原件尚未到齐");
      localFilePath = file;
    } else {
      localFilePath = resolveLibraryResourcePath(
        localFilePath,
        resourceContextForLocation(libraryRegistry.location(mainDbName))
      );
    }

    try {
      const fileName = extractFileName(ctx, localFilePath);
      const kind =
        ctx.resourceType && ctx.resourceType !== "other"
          ? ctx.resourceType
          : notebookResourceType(fileName);
      if (kind === "audio" || kind === "video") {
        await checkMediaKind(localFilePath, kind);
        ctx.check?.();
        const sourceStableId = await buildSourceStableId(originalPath, localFilePath);
        return await manager.processMediaResource(
          localFilePath,
          resourceId,
          resourceName,
          mainDbName,
          sourceStableId,
          kind,
          undefined,
          ctx.check
        );
      }

      manager.processingStatus.set(resourceId, "converting");
      manager.emit("status-change", resourceId, "converting");
      const params = {
        filePath: localFilePath,
        ...(kind === "pdf" ? { check: ctx.check, onPdfProgress: ctx.onPdfProgress } : {}),
        fileName,
        imageLlm: await manager.getImageDescriptionConfig(),
      };
      const result =
        kind === "image"
          ? await markitdownModule.convertImageFile(params)
          : await markitdownModule.convertFile(params);
      if (!result.success || !result.textContent) {
        throw new Error(result.error || "Conversion failed");
      }
      return result.textContent;
    } finally {
      if (needCleanup) {
        try {
          await fs.unlink(localFilePath);
          log.info(`[VibeLearningIndexQueue] Cleaned up temp file: ${localFilePath}`);
        } catch (error) {
          log.warn(`[VibeLearningIndexQueue] Failed to cleanup temp file: ${error}`);
        }
      }
    }
  },
};

const SOURCE_HANDLERS: readonly VLSourceHandler[] = [
  noteSourceHandler,
  materialSourceHandler,
  onlineVideoSourceHandler,
  fileOrRemoteSourceHandler,
];

export function resolveSourceHandler(
  sourceType: string | null | undefined,
  sourceMetaInfo?: string | null
): VLSourceHandler {
  return (
    SOURCE_HANDLERS.find(handler => handler.matches(sourceType, sourceMetaInfo)) ??
    fileOrRemoteSourceHandler
  );
}

export function shouldForceFullOnUpgrade(sourceType: string | null | undefined): boolean {
  // 升级判定时只拿得到 sourceType（可能无 meta），显式按类型检查
  return sourceType === "note" || sourceType === "material";
}

export async function resolveMissingMarkdownStatus(
  resource: VLSourceMissingStatusResource,
  mainDbName: string
): Promise<string | null> {
  const handler = resolveSourceHandler(resource.sourceType, resource.sourceMetaInfo);
  if (!handler.resolveMissingMarkdownStatus) return null;
  return handler.resolveMissingMarkdownStatus(resource, mainDbName);
}

export function convertResourceToMarkdown(ctx: VLSourceConvertContext): Promise<string> {
  return resolveSourceHandler(ctx.sourceType, ctx.sourceMetaInfo).convert(ctx);
}

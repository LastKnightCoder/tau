import type { SourceBinding } from "@tau/collaboration";
import type { ContentDetailResponse } from "../types";

export interface LocalCacheScope {
  id?: string;
  mode?: string;
  source?: Partial<SourceBinding>;
}

export function localCacheScope(
  id: string,
  detail: Pick<
    ContentDetailResponse,
    "contentId" | "createTime" | "librarySourceId" | "documentId"
  >,
  context: { database: string; generation: string }
): LocalCacheScope {
  return {
    id,
    mode: "local",
    source: {
      databaseName: context.database,
      generation: context.generation,
      librarySourceId: detail.librarySourceId ?? undefined,
      contentDocumentId: detail.documentId ?? undefined,
      contentId: detail.contentId,
      contentCreatedAt: detail.createTime,
    },
  };
}

// 旧缓存可能没有代次。其他归属字段必须完整匹配，日志只记录字段名。
export function assertLocalCacheScope(
  cached: LocalCacheScope,
  expected: LocalCacheScope,
  message: string
) {
  const conflict = (field: string): never => {
    console.warn("[local-content] 本机缓存来源冲突", { field });
    throw new Error(`CONTENT_SOURCE_CONFLICT: ${message}`);
  };
  if (cached?.mode !== "local" || expected.mode !== "local") conflict("mode");
  if (!cached.id || cached.id !== expected.id) conflict("id");
  const source = cached.source;
  if (!source || !expected.source) return conflict("source");
  for (const key of [
    "databaseName",
    "librarySourceId",
    "contentDocumentId",
    "contentId",
    "contentCreatedAt",
  ] as const) {
    if (source[key] == null || source[key] !== expected.source[key]) conflict(key);
  }
  if (source.generation != null && source.generation !== expected.source.generation)
    conflict("generation");
}

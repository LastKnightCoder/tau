import { activeDatabase } from "../../services/database-runtime";
import type { UnifiedBookEntry } from "../../services/ebooks";

export const AI_CHAT_STORAGE_PREFIX = "tau-mobile-ebook-ai-chat:";
export const PDF_THUMB_STORAGE_PREFIX = "tau-mobile-pdf-thumb:";

export function bookCacheKey(book: UnifiedBookEntry) {
  return JSON.stringify([
    book.sourceId ?? activeDatabase(),
    book.kind,
    book.id,
    book.createTime,
    book.contentHash ?? book.filePath,
    ...(!book.isLocal && book.remoteUrl ? [book.remoteUrl] : []),
    book.updateTime,
  ]);
}

export function evictBookCache(book: UnifiedBookEntry) {
  const key = bookCacheKey(book);
  try {
    localStorage.removeItem(AI_CHAT_STORAGE_PREFIX + key);
    localStorage.removeItem(PDF_THUMB_STORAGE_PREFIX + key);
  } catch {
    // 缓存不可用时不影响主库的删除结果。
  }
}

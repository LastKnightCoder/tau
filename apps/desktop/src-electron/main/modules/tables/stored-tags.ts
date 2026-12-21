// 旧版白板曾把 SQL NULL 回写为 JSON null，关联项目条目也可能带有这个值。
export function parseStoredTags(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const tags: unknown = JSON.parse(raw);
    return Array.isArray(tags) ? tags.filter(tag => typeof tag === "string") : [];
  } catch {
    return [];
  }
}

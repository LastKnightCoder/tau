import type { BoardEntry } from "./session";

export type WhiteboardScope =
  | { kind: "all" }
  | { kind: "shared" }
  | { kind: "untagged" }
  | { kind: "tag"; tag: string };

export type WhiteboardSort = "updated" | "created" | "title";
export type WhiteboardViewMode = "gallery" | "list";

export interface BoardTagStat {
  name: string;
  count: number;
}

export function normalizeBoardTags(tags: readonly string[]): string[] {
  return [...new Set(tags.map(t => t.trim()).filter(Boolean))];
}

export function boardElementCount(board: BoardEntry): number {
  return board.pages.reduce((sum, p) => sum + p.elementCount, 0);
}

export function boardSequenceCount(board: BoardEntry): number {
  // 文档投影在每一页重复同一份演示列表。
  if (board.documentId) return board.pages.find(page => page.sequences)?.sequences ?? 0;
  return board.pages.reduce((sum, p) => sum + p.sequences, 0);
}

export function activePageIndex(board: BoardEntry): number {
  if (board.activePageId !== null) {
    const idx = board.pages.findIndex(p => p.contentId === board.activePageId);
    if (idx >= 0) return idx;
  }
  return 0;
}

export function rankBoardTags(boards: readonly BoardEntry[]): BoardTagStat[] {
  const counts = new Map<string, number>();
  for (const board of boards) {
    for (const tag of board.tags) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "zh-CN"));
}

export function inBoardScope(
  board: BoardEntry,
  scope: WhiteboardScope,
  sharedIds: ReadonlySet<string>
): boolean {
  switch (scope.kind) {
    case "all":
      return true;
    case "shared":
      return Boolean(board.documentId && sharedIds.has(board.documentId));
    case "untagged":
      return board.tags.length === 0;
    case "tag":
      return board.tags.includes(scope.tag);
  }
}

export function scopeKey(scope: WhiteboardScope): string {
  return scope.kind === "tag" ? `tag:${scope.tag}` : scope.kind;
}

export function filterAndSortBoards(
  boards: readonly BoardEntry[],
  sharedIds: ReadonlySet<string>,
  scope: WhiteboardScope,
  query: string,
  sort: WhiteboardSort,
  fallbackTitle: string
): BoardEntry[] {
  const q = query.trim().toLowerCase();
  const list = boards.filter(board => {
    if (!inBoardScope(board, scope, sharedIds)) return false;
    if (!q) return true;
    const hay = [board.title || fallbackTitle, board.description || "", board.tags.join(" ")]
      .join(" ")
      .toLowerCase();
    return hay.includes(q);
  });

  list.sort((a, b) => {
    if (sort === "created") return b.created - a.created || b.boardId - a.boardId;
    if (sort === "title") {
      return (a.title.trim() || fallbackTitle).localeCompare(
        b.title.trim() || fallbackTitle,
        "zh-CN"
      );
    }
    return b.updated - a.updated || b.boardId - a.boardId;
  });
  return list;
}

export function titleHit(title: string, query: string): [number, number] | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const start = title.toLowerCase().indexOf(q);
  return start < 0 ? null : [start, start + q.length];
}

export type BoardTimeKey =
  | "whiteboard.list.timeJustNow"
  | "whiteboard.list.timeMinutes"
  | "whiteboard.list.timeHours"
  | "whiteboard.list.timeYesterday"
  | "whiteboard.list.timeDays";

export function formatBoardTime(
  ts: number,
  now: number,
  locale: string,
  t: (key: BoardTimeKey, params?: Record<string, string | number>) => string
): string {
  const diff = Math.max(0, now - ts);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diff < 5 * minute) return t("whiteboard.list.timeJustNow");
  if (diff < hour) return t("whiteboard.list.timeMinutes", { count: Math.floor(diff / minute) });
  if (diff < day) return t("whiteboard.list.timeHours", { count: Math.floor(diff / hour) });
  const days = Math.floor(diff / day);
  if (days === 1) return t("whiteboard.list.timeYesterday");
  if (days < 7) return t("whiteboard.list.timeDays", { count: days });
  try {
    return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(new Date(ts));
  } catch {
    return new Date(ts).toLocaleDateString();
  }
}

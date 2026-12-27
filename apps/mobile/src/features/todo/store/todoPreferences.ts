import { TODO_PRIORITIES, type TodoItemType, type TodoPriority } from "../../../types";
import type { TodoFilterState } from "./useTodoStore";

const STORAGE_KEY = "tau-mobile-todo-preferences";

const VALID_TYPES = new Set<TodoItemType | "all">([
  "all",
  "normal",
  "deadline",
  "planned",
  "recurring",
]);
const VALID_PRIORITIES = new Set<TodoPriority>(TODO_PRIORITIES);

export type PersistedTodoFilters = Omit<TodoFilterState, "keyword">;

export type PersistedTodoViewPrefs = {
  activeGroupId?: number | null;
  docTasksView?: boolean;
  filters?: PersistedTodoFilters;
};

type StoredTodoPreferencesRoot = {
  version: 1;
  libraries: Record<string, PersistedTodoViewPrefs>;
};

export function normalizeTodoDbKey(databaseName?: string | null): string {
  const trimmed = (databaseName ?? "").trim();
  return trimmed || "__default__";
}

function sanitizeFilters(raw: unknown): PersistedTodoFilters | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const next: PersistedTodoFilters = {
    type:
      typeof record.type === "string" && VALID_TYPES.has(record.type as TodoItemType | "all")
        ? (record.type as TodoItemType | "all")
        : "all",
  };

  if (typeof record.completed === "boolean") {
    next.completed = record.completed;
  }
  if (record.overdue === true) {
    next.overdue = true;
  }
  if (Array.isArray(record.priorities)) {
    const priorities = record.priorities.filter(
      (item): item is TodoPriority =>
        typeof item === "string" && VALID_PRIORITIES.has(item as TodoPriority)
    );
    if (priorities.length > 0) {
      next.priorities = [...new Set(priorities)];
    }
  }
  if (Array.isArray(record.tags)) {
    const tags = record.tags
      .filter((item): item is string => typeof item === "string")
      .map(tag => tag.trim())
      .filter(Boolean);
    if (tags.length > 0) {
      next.tags = [...new Set(tags)];
    }
  }

  return next;
}

function readRoot(): StoredTodoPreferencesRoot {
  if (typeof window === "undefined") {
    return { version: 1, libraries: {} };
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { version: 1, libraries: {} };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return { version: 1, libraries: {} };
    }
    const librariesRaw = (parsed as { libraries?: unknown }).libraries;
    if (!librariesRaw || typeof librariesRaw !== "object") {
      return { version: 1, libraries: {} };
    }
    return {
      version: 1,
      libraries: librariesRaw as Record<string, PersistedTodoViewPrefs>,
    };
  } catch {
    return { version: 1, libraries: {} };
  }
}

export function readTodoViewPrefs(databaseKey: string): PersistedTodoViewPrefs | null {
  const root = readRoot();
  const entry = root.libraries[databaseKey];
  if (!entry || typeof entry !== "object") return null;

  const result: PersistedTodoViewPrefs = {};
  if (
    entry.activeGroupId === null ||
    (typeof entry.activeGroupId === "number" &&
      Number.isFinite(entry.activeGroupId) &&
      entry.activeGroupId > 0)
  ) {
    result.activeGroupId = entry.activeGroupId;
  }
  if (typeof entry.docTasksView === "boolean") {
    result.docTasksView = entry.docTasksView;
  }
  const filters = sanitizeFilters(entry.filters);
  if (filters) {
    result.filters = filters;
  }
  return result;
}

export function patchTodoViewPrefs(
  databaseKey: string,
  patch: Partial<PersistedTodoViewPrefs>
): void {
  if (typeof window === "undefined") return;
  try {
    const root = readRoot();
    const prev = root.libraries[databaseKey] ?? {};
    const merged: PersistedTodoViewPrefs = {
      ...prev,
      ...patch,
    };
    const nextRoot: StoredTodoPreferencesRoot = {
      version: 1,
      libraries: {
        ...root.libraries,
        [databaseKey]: merged,
      },
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(nextRoot));
  } catch {
    // localStorage 不可用时保持当前会话内存态可用
  }
}

export function toPersistedTodoFilters(filters: TodoFilterState): PersistedTodoFilters {
  const persisted: PersistedTodoFilters = {};
  if (filters.completed !== undefined) persisted.completed = filters.completed;
  if (filters.overdue !== undefined) persisted.overdue = filters.overdue;
  if (filters.type !== undefined) persisted.type = filters.type;
  if (filters.priorities !== undefined) persisted.priorities = filters.priorities;
  if (filters.tags !== undefined) persisted.tags = filters.tags;
  return persisted;
}

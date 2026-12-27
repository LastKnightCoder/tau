// todo 域状态：仅保留 UI 态（激活分组/筛选）与 mutation 编排。
// 服务端数据（groups/stats/items）由组件经 features/todo/queries.ts 直接订阅 query 缓存，
// mutation 后 invalidateQueries(["todo"]) 驱动所有订阅刷新——单一状态源。

import { create } from "zustand";
import type { Descendant } from "slate";
import { getQueryClient } from "../../../router";
import * as tauri from "../../../services/tauri";
import type {
  ArchiveTodoGroupPayload,
  CreateTodoGroupPayload,
  CreateTodoItemPayload,
  CreateTodoItemRelativePayload,
  MoveAndReorderTodoItemPayload,
  ReorderTodoGroupsPayload,
  TodoGroup,
  TodoItem,
  TodoItemType,
  TodoPriority,
  TodoSystemGroupType,
  ToggleTodoCompletePayload,
  UpdateTodoGroupPayload,
  UpdateTodoItemPayload,
} from "../../../types";
import { resolveStatsMap } from "../queries";
import { applyOptimisticMoveAndReorder } from "../components/todoDragModel";
import { readReminderSettings } from "../../reminders/settings";
import { activeDatabase } from "../../../services/database-runtime";
import {
  normalizeTodoDbKey,
  patchTodoViewPrefs,
  readTodoViewPrefs,
  toPersistedTodoFilters,
} from "./todoPreferences";

const TODO_SYSTEM_TYPES: Exclude<TodoSystemGroupType, null>[] = [
  "all",
  "normal",
  "deadline",
  "recurring",
];

const TODO_QUERY_STALE_MS = 30_000;

export type TodoFilterState = {
  completed?: boolean;
  overdue?: boolean;
  keyword?: string;
  type?: TodoItemType | "all";
  priorities?: TodoPriority[];
  tags?: string[];
};

type TodoState = {
  activeGroupId: number | null;
  docTasksView: boolean;
  filters: TodoFilterState;
  initializing: boolean;
  hydratedDatabaseKey: string | null;
  /** 全局 ＋ 入口请求弹出新建任务 Sheet 的单调计数（兼容 keepAlive 复用） */
  pendingCreateRequest: number;

  initialize: (databaseName?: string | null) => Promise<void>;
  reloadAfterDatabaseChange: (databaseName?: string | null) => Promise<void>;
  setActiveGroup: (groupId: number | null) => void;
  setDocTasksView: (next: boolean | ((prev: boolean) => boolean)) => void;
  setFilters: (patch: Partial<TodoFilterState>) => void;
  clearFilters: () => void;
  requestOpenCreate: () => void;
  clearCreateRequest: () => void;

  createGroup: (payload: CreateTodoGroupPayload) => Promise<TodoGroup>;
  updateGroup: (payload: UpdateTodoGroupPayload) => Promise<TodoGroup>;
  archiveGroup: (payload: ArchiveTodoGroupPayload) => Promise<void>;
  reorderGroups: (payload: ReorderTodoGroupsPayload) => Promise<void>;

  createItem: (payload: CreateTodoItemPayload) => Promise<TodoItem>;
  createItemRelative: (payload: CreateTodoItemRelativePayload) => Promise<TodoItem>;
  updateItem: (payload: UpdateTodoItemPayload) => Promise<TodoItem>;
  patchItemDescriptionContent: (
    todoId: number,
    groupId: number,
    descriptionContent: Descendant[] | null
  ) => void;
  toggleCompleteCascade: (payload: ToggleTodoCompletePayload) => Promise<void>;
  moveAndReorder: (payload: MoveAndReorderTodoItemPayload) => Promise<TodoItem>;
  archiveItem: (id: number, isArchived: boolean) => Promise<void>;
  deleteItem: (id: number) => Promise<void>;
  deleteItemCascade: (id: number) => Promise<void>;
};

function invalidateTodoQueries() {
  getQueryClient().invalidateQueries({ queryKey: ["todo"] });
}

/** 缓存里查任务原状态（任一 items 订阅里有即可） */
function cachedItem(id: number): TodoItem | undefined {
  const direct = getQueryClient().getQueryData<TodoItem | null>(["todo", "item", id]);
  if (direct) return direct;
  for (const [, items] of getQueryClient().getQueriesData<TodoItem[]>({
    queryKey: ["todo", "items"],
  })) {
    const hit = Array.isArray(items) ? items.find(item => item.id === id) : undefined;
    if (hit) return hit;
  }
  return undefined;
}

/**
 * 任务刚成为「有截止时间的截止任务」且还没有提醒时，套用设置里的默认提醒；
 * 已有提醒或原本就是截止任务的不动。
 */
async function applyDefaultReminders(item: TodoItem, before?: TodoItem): Promise<TodoItem> {
  const becameDeadline =
    item.type === "deadline" &&
    item.dueAt != null &&
    !(before?.type === "deadline" && before.dueAt != null);
  if (!becameDeadline || item.remindBefore != null) return item;
  const defaults = readReminderSettings().todo;
  if (!defaults.length) return item;
  const saved = await tauri.reminderSet("todo", item.id, defaults);
  return { ...item, remindBefore: saved[0] ?? null };
}

async function fetchAllGroupData() {
  const queryClient = getQueryClient();
  const [groups, systemGroups, groupStats] = await Promise.all([
    queryClient.fetchQuery({
      queryKey: ["todo", "groups"],
      queryFn: () => tauri.todoListGroups(),
      meta: { replicaTables: ["todo_group"] },
      staleTime: TODO_QUERY_STALE_MS,
    }),
    queryClient.fetchQuery({
      queryKey: ["todo", "systemGroups"],
      queryFn: () => tauri.todoGetSystemGroups(),
      meta: { replicaTables: ["todo_group"] },
      staleTime: TODO_QUERY_STALE_MS,
    }),
    queryClient.fetchQuery({
      queryKey: ["todo", "stats"],
      meta: { replicaTables: ["todo_group", "todo_item"] },
      queryFn: async () => {
        const [groupStats, systemStats] = await Promise.all([
          tauri.todoGetGroupStats(),
          tauri.todoGetSystemGroupStats(),
        ]);
        return resolveStatsMap(groupStats, systemStats);
      },
      staleTime: TODO_QUERY_STALE_MS,
    }),
  ]);
  return { groups, systemGroups, groupStats };
}

function resolveItemsCacheKey(groupId: number | null, systemGroups: TodoGroup[]): string | null {
  if (groupId == null) {
    return null;
  }
  const systemType = systemGroups.find(group => group.id === groupId)?.systemType ?? null;
  if (systemType) {
    return `_system_${systemType}`;
  }
  return String(groupId);
}

function resolveFallbackGroupId(groups: TodoGroup[], systemGroups: TodoGroup[]): number | null {
  const preferredSystemOrder = new Map<string, number>();
  TODO_SYSTEM_TYPES.forEach((type, index) => {
    preferredSystemOrder.set(type, index);
  });
  const sortedSystemGroups = [...systemGroups].sort((a, b) => {
    const orderA = preferredSystemOrder.get(a.systemType ?? "") ?? 999;
    const orderB = preferredSystemOrder.get(b.systemType ?? "") ?? 999;
    return orderA - orderB;
  });
  return sortedSystemGroups[0]?.id ?? groups[0]?.id ?? null;
}

function groupExists(groupId: number, groups: TodoGroup[], systemGroups: TodoGroup[]): boolean {
  return (
    groups.some(group => group.id === groupId) || systemGroups.some(group => group.id === groupId)
  );
}

export function getTodoItemsCacheKey(
  activeGroupId: number | null,
  systemGroups: TodoGroup[]
): string | null {
  return resolveItemsCacheKey(activeGroupId, systemGroups);
}

export const useTodoStore = create<TodoState>()((set, get) => {
  const currentDbKey = () => get().hydratedDatabaseKey ?? normalizeTodoDbKey(activeDatabase());
  const initialDbKey = normalizeTodoDbKey(activeDatabase());
  const initialSaved = readTodoViewPrefs(initialDbKey);

  return {
    activeGroupId: initialSaved?.activeGroupId ?? null,
    docTasksView: initialSaved?.docTasksView ?? false,
    filters: initialSaved?.filters ?? { type: "all" },
    initializing: false,
    hydratedDatabaseKey: initialSaved ? initialDbKey : null,
    pendingCreateRequest: 0,

    initialize: async databaseName => {
      if (get().initializing) return;
      const dbKey = normalizeTodoDbKey(databaseName ?? activeDatabase());
      const prevDbKey = get().hydratedDatabaseKey;
      const switchingDb = prevDbKey !== dbKey;
      const switchingFromAnotherDb = switchingDb && prevDbKey !== null;
      const saved = switchingDb ? readTodoViewPrefs(dbKey) : null;

      if (switchingFromAnotherDb) {
        invalidateTodoQueries();
      }

      if (switchingDb) {
        set(state => ({
          initializing: true,
          hydratedDatabaseKey: dbKey,
          activeGroupId:
            saved?.activeGroupId !== undefined
              ? saved.activeGroupId
              : switchingFromAnotherDb
                ? null
                : state.activeGroupId,
          docTasksView:
            saved?.docTasksView ?? (switchingFromAnotherDb ? false : state.docTasksView),
          filters: saved?.filters
            ? { ...saved.filters }
            : switchingFromAnotherDb
              ? { type: "all" }
              : state.filters,
        }));
      } else {
        set({ initializing: true });
      }

      try {
        const { groups, systemGroups } = await fetchAllGroupData();
        const candidateGroupId = get().activeGroupId;
        const nextActiveGroupId =
          candidateGroupId != null && groupExists(candidateGroupId, groups, systemGroups)
            ? candidateGroupId
            : resolveFallbackGroupId(groups, systemGroups);
        if (nextActiveGroupId !== get().activeGroupId) {
          set({ activeGroupId: nextActiveGroupId });
        }
        if (saved?.activeGroupId != null && nextActiveGroupId !== saved.activeGroupId) {
          patchTodoViewPrefs(dbKey, { activeGroupId: nextActiveGroupId });
        }
      } finally {
        set({ initializing: false });
      }
    },

    reloadAfterDatabaseChange: async databaseName => {
      invalidateTodoQueries();
      const dbKey = normalizeTodoDbKey(databaseName ?? activeDatabase());
      const prevDbKey = get().hydratedDatabaseKey;
      const switchingDb = prevDbKey !== dbKey;
      const switchingFromAnotherDb = switchingDb && prevDbKey !== null;
      const saved = readTodoViewPrefs(dbKey);
      const { groups, systemGroups } = await fetchAllGroupData();
      const candidateGroupId =
        saved?.activeGroupId !== undefined
          ? saved.activeGroupId
          : switchingFromAnotherDb
            ? null
            : get().activeGroupId;
      const nextActiveGroupId =
        candidateGroupId != null && groupExists(candidateGroupId, groups, systemGroups)
          ? candidateGroupId
          : resolveFallbackGroupId(groups, systemGroups);
      set(state => ({
        hydratedDatabaseKey: dbKey,
        activeGroupId: nextActiveGroupId,
        docTasksView: saved?.docTasksView ?? (switchingFromAnotherDb ? false : state.docTasksView),
        filters: saved?.filters
          ? { ...saved.filters }
          : switchingFromAnotherDb
            ? { type: "all" }
            : state.filters,
      }));
    },

    // items 数据由 useTodoItems 按 key 订阅，切换分组即自动拉取并持久化当前资料库分组偏好
    setActiveGroup: groupId => {
      set({ activeGroupId: groupId });
      patchTodoViewPrefs(currentDbKey(), { activeGroupId: groupId });
    },
    setDocTasksView: next => {
      const resolved = typeof next === "function" ? next(get().docTasksView) : next;
      set({ docTasksView: resolved });
      patchTodoViewPrefs(currentDbKey(), { docTasksView: resolved });
    },
    setFilters: patch => {
      const nextFilters = { ...get().filters, ...patch };
      set({ filters: nextFilters });
      patchTodoViewPrefs(currentDbKey(), { filters: toPersistedTodoFilters(nextFilters) });
    },
    clearFilters: () => {
      const reset: TodoFilterState = { type: "all" };
      set({ filters: reset });
      patchTodoViewPrefs(currentDbKey(), { filters: toPersistedTodoFilters(reset) });
    },
    requestOpenCreate: () => {
      set(state => ({ pendingCreateRequest: state.pendingCreateRequest + 1 }));
    },
    clearCreateRequest: () => {
      set({ pendingCreateRequest: 0 });
    },

    createGroup: async payload => {
      const group = await tauri.todoCreateGroup(payload);
      invalidateTodoQueries();
      return group;
    },
    updateGroup: async payload => {
      const group = await tauri.todoUpdateGroup(payload);
      invalidateTodoQueries();
      return group;
    },
    archiveGroup: async payload => {
      await tauri.todoArchiveGroup(payload);
      await get().reloadAfterDatabaseChange(null);
    },
    reorderGroups: async payload => {
      await tauri.todoReorderGroups(payload);
      invalidateTodoQueries();
    },

    createItem: async payload => {
      const item = await applyDefaultReminders(await tauri.todoCreateItem(payload));
      invalidateTodoQueries();
      return item;
    },
    createItemRelative: async payload => {
      const item = await applyDefaultReminders(await tauri.todoCreateItemRelative(payload));
      invalidateTodoQueries();
      return item;
    },
    updateItem: async payload => {
      const before = cachedItem(payload.id);
      const item = await applyDefaultReminders(await tauri.todoUpdateItem(payload), before);
      invalidateTodoQueries();
      return item;
    },
    patchItemDescriptionContent: (todoId, _groupId, descriptionContent) => {
      // 乐观更新单条与全部 items 订阅缓存
      getQueryClient().setQueryData<TodoItem | null>(["todo", "item", todoId], prev =>
        prev ? { ...prev, descriptionContent } : prev
      );
      getQueryClient().setQueriesData<TodoItem[]>({ queryKey: ["todo", "items"] }, prev => {
        if (!Array.isArray(prev)) return prev;
        return prev.map(item => (item.id === todoId ? { ...item, descriptionContent } : item));
      });
    },
    toggleCompleteCascade: async payload => {
      await tauri.todoToggleCompleteCascade(payload);
      invalidateTodoQueries();
    },
    moveAndReorder: async payload => {
      const queryClient = getQueryClient();
      const snapshots = queryClient.getQueriesData<TodoItem[]>({ queryKey: ["todo", "items"] });
      for (const [queryKey, prev] of snapshots) {
        if (!Array.isArray(prev)) continue;
        const filterGroupId =
          queryKey[2] === "group" && typeof queryKey[3] === "number" ? queryKey[3] : undefined;
        queryClient.setQueryData<TodoItem[]>(
          queryKey,
          applyOptimisticMoveAndReorder(prev, payload, filterGroupId)
        );
      }
      try {
        const item = await tauri.todoMoveAndReorder(payload);
        invalidateTodoQueries();
        return item;
      } catch (error) {
        for (const [queryKey, prev] of snapshots) {
          queryClient.setQueryData(queryKey, prev);
        }
        invalidateTodoQueries();
        throw error;
      }
    },
    archiveItem: async (id, isArchived) => {
      await tauri.todoArchiveItem(id, isArchived);
      invalidateTodoQueries();
    },
    deleteItem: async id => {
      await tauri.todoDeleteItem(id);
      invalidateTodoQueries();
    },
    deleteItemCascade: async id => {
      await tauri.todoDeleteItemCascade(id);
      invalidateTodoQueries();
    },
  };
});

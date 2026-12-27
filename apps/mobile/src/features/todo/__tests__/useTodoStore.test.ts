// 订阅化后的 useTodoStore 测试：UI 态、初始化编排、mutation 失效、乐观更新。
// 服务端数据读取路径的测试由组件/hooks 层与 query 缓存行为承载。

import { beforeEach, describe, expect, it, vi } from "vitest";
import * as tauri from "../../../services/tauri";
import { getQueryClient } from "../../../router";
import { useTodoStore } from "../store/useTodoStore";

vi.mock("../../../services/tauri", () => ({
  todoListGroups: vi.fn(),
  todoGetSystemGroups: vi.fn(),
  todoGetGroupStats: vi.fn(),
  todoGetSystemGroupStats: vi.fn(),
  todoListItems: vi.fn(),
  todoListItemsByType: vi.fn(),
  todoCreateGroup: vi.fn(),
  todoUpdateGroup: vi.fn(),
  todoArchiveGroup: vi.fn(),
  todoReorderGroups: vi.fn(),
  todoCreateItem: vi.fn(),
  todoCreateItemRelative: vi.fn(),
  todoUpdateItem: vi.fn(),
  todoToggleCompleteCascade: vi.fn(),
  todoMoveAndReorder: vi.fn(),
  todoArchiveItem: vi.fn(),
  todoDeleteItem: vi.fn(),
  todoDeleteItemCascade: vi.fn(),
}));

function resetTodoStore() {
  window.localStorage.clear();
  useTodoStore.setState(
    {
      activeGroupId: null,
      docTasksView: false,
      filters: { type: "all" },
      initializing: false,
      hydratedDatabaseKey: null,
    },
    false
  );
}

describe("todo/useTodoStore（订阅化后）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetTodoStore();
    getQueryClient().clear();
  });

  it("initialize 预取分组数据并设置 fallback 激活分组", async () => {
    vi.mocked(tauri.todoGetSystemGroups).mockResolvedValue([
      {
        id: 1,
        title: "全部任务",
        color: null,
        sortIndex: 1,
        isArchived: false,
        isSystem: true,
        systemType: "all",
        createTime: 1,
        updateTime: 1,
      },
    ]);
    vi.mocked(tauri.todoListGroups).mockResolvedValue([]);
    vi.mocked(tauri.todoGetGroupStats).mockResolvedValue([]);
    vi.mocked(tauri.todoGetSystemGroupStats).mockResolvedValue([]);

    await useTodoStore.getState().initialize("data.db");
    expect(useTodoStore.getState().activeGroupId).toBe(1);
  });

  it("mutation 后失效 todo 查询缓存", async () => {
    const invalidateSpy = vi.spyOn(getQueryClient(), "invalidateQueries");
    vi.mocked(tauri.todoDeleteItem).mockResolvedValue(1);

    await useTodoStore.getState().deleteItem(9);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["todo"] });
  });

  it("patchItemDescriptionContent 乐观更新 items 订阅缓存", () => {
    const setSpy = vi.spyOn(getQueryClient(), "setQueriesData");
    useTodoStore.getState().patchItemDescriptionContent(5, 3, []);
    expect(setSpy).toHaveBeenCalledWith({ queryKey: ["todo", "items"] }, expect.any(Function));
  });

  it("setActiveGroup 生效，filters 支持部分更新", () => {
    useTodoStore.getState().setActiveGroup(2);
    expect(useTodoStore.getState().activeGroupId).toBe(2);

    useTodoStore.getState().setFilters({ completed: false });
    expect(useTodoStore.getState().filters).toEqual({
      type: "all",
      completed: false,
    });
  });

  it("按资料库记住上次的分组与筛选设置，已保存分组被删除时自动回退默认分组", async () => {
    const allGroup = {
      id: 1,
      title: "全部任务",
      color: null,
      sortIndex: 1,
      isArchived: false,
      isSystem: true,
      systemType: "all" as const,
      createTime: 1,
      updateTime: 1,
    };
    const workGroup = {
      id: 7,
      title: "工作",
      color: null,
      sortIndex: 2,
      isArchived: false,
      isSystem: false,
      systemType: null,
      createTime: 1,
      updateTime: 1,
    };
    vi.mocked(tauri.todoGetSystemGroups).mockResolvedValue([allGroup]);
    vi.mocked(tauri.todoListGroups).mockResolvedValue([workGroup]);
    vi.mocked(tauri.todoGetGroupStats).mockResolvedValue([]);
    vi.mocked(tauri.todoGetSystemGroupStats).mockResolvedValue([]);

    await useTodoStore.getState().initialize("lib-a.db");
    useTodoStore.getState().setActiveGroup(7);
    useTodoStore.getState().setFilters({
      completed: false,
      priorities: ["high"],
      tags: ["专注"],
      keyword: "临时搜索词不持久化",
    });

    // 模拟重启后重新初始化同一资料库：恢复分组与筛选条件，不携带临时搜索词
    useTodoStore.setState({
      activeGroupId: null,
      docTasksView: false,
      filters: { type: "all" },
      hydratedDatabaseKey: null,
    });
    await useTodoStore.getState().initialize("lib-a.db");
    expect(useTodoStore.getState().activeGroupId).toBe(7);
    expect(useTodoStore.getState().filters).toEqual({
      type: "all",
      completed: false,
      priorities: ["high"],
      tags: ["专注"],
    });

    // 切换到另一资料库：互不串扰
    await useTodoStore.getState().initialize("lib-b.db");
    expect(useTodoStore.getState().activeGroupId).toBe(1);
    expect(useTodoStore.getState().filters).toEqual({ type: "all" });

    // 原资料库中已保存分组被删除后重新初始化：保留筛选条件，分组安全回退至默认系统组
    vi.mocked(tauri.todoListGroups).mockResolvedValue([]);
    await useTodoStore.getState().initialize("lib-a.db");
    expect(useTodoStore.getState().activeGroupId).toBe(1);
    expect(useTodoStore.getState().filters).toMatchObject({
      completed: false,
      priorities: ["high"],
      tags: ["专注"],
    });
  });
});

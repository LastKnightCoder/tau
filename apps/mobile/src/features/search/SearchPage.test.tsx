import { mobileLocaleSource } from "../../services/i18n";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { UnifiedSearchResponse } from "../../types";

const state = vi.hoisted(() => ({
  revision: 1,
  addHistory: vi.fn(),
}));
vi.mock("../../services/pluginEntities", () => ({
  useMobileEntityHostRevision: () => state.revision,
}));
vi.mock("../../hooks/useSearchHistory", () => ({
  useSearchHistory: () => ({
    history: ["测试"],
    addHistory: state.addHistory,
    clearHistory: vi.fn(),
  }),
}));
import { SearchPage } from "./SearchPage";

let root: Root;
let host: HTMLElement;
const response = (page: number): UnifiedSearchResponse => ({
  total: 2,
  page,
  pageSize: 1,
  query: "测试",
  searchMode: "like",
  items: [
    {
      id: page,
      type: "plugin-entity",
      title: `笔记${page}`,
      excerpt: "",
      contentId: page * 10,
      updateTime: 10,
      score: 1,
      date: null,
      containerId: null,
      containerTitle: null,
      pluginEntity: { pluginId: "test", kind: "journal", label: "周记", icon: "", createdAt: 10 },
    },
  ],
});
const open = vi.fn();
let search: ReturnType<
  typeof vi.fn<(query: string, page?: number, types?: string[]) => Promise<UnifiedSearchResponse>>
>;
const button = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(item =>
    item.textContent?.includes(text)
  );
beforeEach(() => {
  state.revision = 1;
  state.addHistory.mockClear();
  open.mockClear();
  search = vi.fn(async (_query, page = 1) => response(page));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const render = () =>
  act(() =>
    root.render(
      <SearchPage onClose={() => {}} onSearch={search} onOpenResult={open} isSearching={false} />
    )
  );

it("显示持久插件类型名并有界加载下一页，结果交给打开入口", async () => {
  render();
  await act(async () => button("测试")?.click());
  expect(document.body.textContent).toContain("周记");
  await act(async () => button("加载更多")?.click());
  expect(search).toHaveBeenLastCalledWith("测试", 2);
  expect(button("笔记1")).toBeDefined();
  expect(button("笔记2")).toBeDefined();
  await act(async () => button("笔记2")?.click());
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: 2, type: "plugin-entity" }));
});

it("切换宿主工作区后丢弃迟到分页结果", async () => {
  let finish!: (result: UnifiedSearchResponse) => void;
  search.mockImplementation(async (_query, page = 1) =>
    page === 1
      ? response(1)
      : new Promise(resolve => {
          finish = resolve;
        })
  );
  render();
  await act(async () => button("测试")?.click());
  await act(async () => button("加载更多")?.click());
  state.revision++;
  render();
  await act(async () => finish(response(2)));
  expect(button("笔记2")).toBeUndefined();
  expect(document.body.textContent).toContain("搜索历史");
});

it("切换语言保留已加载结果和未提交输入，不重新搜索", async () => {
  const initialLocale = mobileLocaleSource.getSnapshot();
  render();
  await act(async () => button("测试")?.click());
  const result = button("笔记1");
  const field = document.querySelector("input");
  if (!field || !result) throw new Error("搜索状态未建立");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!setter) throw new Error("input setter missing");
    setter.call(field, "尚未提交的搜索词");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  field.setSelectionRange(1, 4);
  try {
    for (const locale of ["zh-TW", "en-US"]) {
      await act(async () => mobileLocaleSource.setLocale(locale));
      expect(button("笔记1")).toBe(result);
      expect(document.querySelector("input")).toBe(field);
      expect(field.value).toBe("尚未提交的搜索词");
      expect([field.selectionStart, field.selectionEnd]).toEqual([1, 4]);
      expect(search).toHaveBeenCalledTimes(1);
      expect(document.body.textContent).toContain("周记");
    }
    await act(async () => result.click());
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ id: 1, title: "笔记1", type: "plugin-entity" })
    );
  } finally {
    await act(async () => mobileLocaleSource.setLocale(initialLocale));
  }
});

it("即时检索防抖触发且不写入历史，组字期间不发请求，切换类型筛选与回切全部正常", async () => {
  vi.useFakeTimers();
  try {
    search.mockImplementation(async (q, page = 1, types) => ({
      total: types?.includes("article") ? 0 : 1,
      page,
      pageSize: 20,
      query: q,
      searchMode: "like",
      typeCounts: { card: 1 },
      items: types?.includes("article")
        ? []
        : [
            {
              id: 7,
              type: "card",
              title: "同步架构卡片",
              excerpt: "包含同步说明",
              contentId: 70,
              updateTime: 10,
              score: 1,
              date: null,
              containerId: null,
              containerTitle: null,
            },
          ],
    }));
    render();
    const field = document.querySelector<HTMLInputElement>("input");
    if (!field) throw new Error("input missing");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!setter) throw new Error("input setter missing");

    // 组字期间不触发即时检索
    await act(async () => {
      field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      setter.call(field, "tongbu");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(search).not.toHaveBeenCalled();

    // 组字结束后经防抖触发，但不污染搜索历史
    await act(async () => {
      setter.call(field, "同步");
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(search).toHaveBeenCalledWith("同步");
    expect(state.addHistory).not.toHaveBeenCalled();

    // 切到 0 命中的「文章」类型，提供一键回看全部
    await act(async () => button("文章")?.click());
    expect(search).toHaveBeenLastCalledWith("同步", 1, ["article"]);
    const switchAll = button("在全部结果中查看");
    expect(switchAll).toBeDefined();
    await act(async () => switchAll?.click());
    expect(search).toHaveBeenLastCalledWith("同步");

    // 点击结果项时记录搜索历史
    await act(async () => button("同步架构卡片")?.click());
    expect(state.addHistory).toHaveBeenCalledWith("同步");
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: 7, type: "card" }));
  } finally {
    vi.useRealTimers();
  }
});

async function changeQuery(value: string) {
  const field = host.querySelector("input");
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (!field || !setter) throw new Error("搜索输入框未挂载");
  await act(async () => {
    setter.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
}

it("回车提交取消同一关键词的待执行防抖，历史只记录一次", async () => {
  vi.useFakeTimers();
  try {
    render();
    const field = await changeQuery("测试");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(search.mock.calls).toEqual([["测试"]]);
    expect(state.addHistory.mock.calls).toEqual([["测试"]]);
  } finally {
    vi.useRealTimers();
  }
});

it("切类型的首屏请求未完成时，旧列表不能继续分页", async () => {
  let finish: ((result: UnifiedSearchResponse) => void) | undefined;
  search.mockImplementation(async (_query, page = 1, types) =>
    types
      ? new Promise(resolve => {
          finish = resolve;
        })
      : response(page)
  );
  render();
  await act(async () => button("测试")?.click());
  await act(async () => {
    button("文章")?.click();
    button("加载更多")?.click();
  });
  expect(search.mock.calls).toEqual([["测试"], ["测试", 1, ["article"]]]);
  if (!finish) throw new Error("文章请求未发起");
  const article = {
    ...response(1),
    items: [{ ...response(1).items[0], type: "article" as const, id: 10, title: "文章正文" }],
  };
  await act(async () => finish?.(article));
  await act(async () => button("文章正文")?.click());
  expect(open).toHaveBeenLastCalledWith(expect.objectContaining({ id: 10, type: "article" }));
  expect(button("笔记1")).toBeUndefined();
});

it("已发起的旧类型分页不会覆盖新类型首屏", async () => {
  let finish: ((result: UnifiedSearchResponse) => void) | undefined;
  search.mockImplementation(async (_query, page = 1, types) => {
    if (types)
      return {
        ...response(1),
        items: [{ ...response(1).items[0], type: "article", id: 10, title: "文章正文" }],
      };
    if (page > 1)
      return new Promise(resolve => {
        finish = resolve;
      });
    return response(1);
  });
  render();
  await act(async () => button("测试")?.click());
  await act(async () => button("加载更多")?.click());
  await act(async () => button("文章")?.click());
  if (!finish) throw new Error("旧类型分页未发起");
  await act(async () => finish?.(response(2)));
  expect(button("笔记2")).toBeUndefined();
  await act(async () => button("文章正文")?.click());
  expect(open).toHaveBeenLastCalledWith(expect.objectContaining({ id: 10, type: "article" }));
});

it("卡片标题取自同一段摘要时只展示一次引用文字，打开时仍传递原始结果", async () => {
  const raw =
    ':content-link[估值区间]{refId=3 contentId=4} :tau-node[]{type="tau.contract-payload" json="{&quot;type&quot;:';
  const batch = response(1);
  const item = { ...batch.items[0], type: "card", pluginEntity: null, title: raw, excerpt: raw };
  search.mockResolvedValue({ ...batch, items: [item] });
  render();
  await act(async () => button("测试")?.click());
  const result = button("估值区间");
  if (!result) throw new Error("未找到引用文字");
  expect(result.textContent?.match(/估值区间/g)).toHaveLength(1);
  expect(result.textContent).not.toMatch(/content-link|refId|tau-node|&quot;/);
  await act(async () => result.click());
  expect(open).toHaveBeenCalledWith(item);
});

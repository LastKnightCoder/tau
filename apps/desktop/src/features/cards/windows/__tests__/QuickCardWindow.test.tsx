import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setCommandBridge } from "@tau/rpc";
import { DEFAULT_CARD_CONTENT } from "@/constants/card";
import { invokingCommandScope, updateDatabaseConnection } from "@/services/command-context";
import useSettingStore from "@/stores/useSettingStore";
import QuickCardWindow from "../QuickCardWindow";

vi.mock("@/electron", async importOriginal => ({
  ...(await importOriginal<typeof import("@/electron")>()),
  on: () => () => undefined,
  invoke: async (channel: string) => {
    if (channel === "module-init:init-module") return { success: true };
    if (channel === "create-or-connect-database")
      return { databaseName: "book", connectionId: "first" };
  },
}));
vi.mock("@/app/useThemeRuntime", () => ({ useThemeRuntime: () => undefined }));
vi.mock("@/features/editor-window/EditorWindow", () => ({
  EditorWindow: () => <input data-editable="" />,
}));

const card = {
  id: 11,
  contentId: 12,
  create_time: 20,
  contentCreatedAt: 17,
  content: DEFAULT_CARD_CONTENT,
  tags: [],
};
const removals: unknown[] = [];
const host = document.createElement("div");
let root: ReturnType<typeof createRoot>;
beforeEach(async () => {
  removals.length = 0;
  useSettingStore.setState(state => ({
    inited: true,
    setting: { ...state.setting, database: { ...state.setting.database, active: "book" } },
  }));
  localStorage.setItem("quick-card-last", JSON.stringify({ databaseName: "book", id: card.id }));
  setCommandBridge({
    call: async (channel, args) => {
      if (channel === "get-card-by-id") return card;
      if (channel === "delete-card")
        removals.push({ request: args[0], scope: invokingCommandScope() });
      return 0;
    },
  });
  root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <QuickCardWindow />
      </QueryClientProvider>
    )
  );
  expect(host.querySelector("[data-editable]")).not.toBeNull();
});

afterEach(() => {
  act(() => root.unmount());
  localStorage.removeItem("quick-card-last");
  setCommandBridge(null);
});

it("同名库换代撤销旧文档，关窗不能按旧空卡判断删除新库同号卡片", () => {
  act(() => {
    updateDatabaseConnection({ databaseName: "book", connectionId: "second" });
    window.dispatchEvent(new Event("beforeunload"));
  });
  expect(host.querySelector("[data-editable]")).toBeNull();
  window.dispatchEvent(new Event("beforeunload"));
  expect(removals).toEqual([]);
});

it("正常关窗只请求在原连接上清理身份相符的空卡片", () => {
  window.dispatchEvent(new Event("beforeunload"));
  expect(removals).toEqual([
    {
      request: {
        id: 11,
        expectedCardCreatedAt: 20,
        expectedContentId: 12,
        expectedContentCreatedAt: 17,
      },
      scope: { databaseName: "book", connectionId: "first" },
    },
  ]);
});

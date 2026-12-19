import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { setCommandBridge } from "@tau/rpc";
import { invokingCommandScope, updateDatabaseConnection } from "@/services/command-context";
import useSettingStore from "@/stores/useSettingStore";
import EditorWindowPage from "../EditorWindowPage";

vi.mock("@/electron", async importOriginal => ({
  ...(await importOriginal<typeof import("@/electron")>()),
  invoke: async (channel: string, databaseName?: string) => {
    if (channel === "module-init:init-module") return { success: true };
    if (channel === "create-or-connect-database") return { databaseName, connectionId: "original" };
  },
}));
vi.mock("@/app/useThemeRuntime", () => ({ useThemeRuntime: () => undefined }));
vi.mock("@/app/plugins/ServiceProvider", () => ({
  DesktopPluginServicesProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../EditorWindow", () => ({ EditorWindow: () => <input data-editable="" /> }));

it("独立编辑窗口按 URL 连接其他库，原库换代后不再按旧编号读取或编辑", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  useSettingStore.setState(state => ({
    inited: true,
    setting: { ...state.setting, database: { ...state.setting.database, active: "main" } },
  }));
  const reads: unknown[] = [];
  setCommandBridge({
    call: async (channel, args) => {
      if (channel !== "get-card-by-id") return;
      reads.push({ id: args[0], ...invokingCommandScope() });
      return { id: 7, contentId: 18, content: [], tags: [], create_time: 1, update_time: 1 };
    },
  });
  try {
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={["/editor-window?kind=card&db=external&id=7"]}>
          <EditorWindowPage />
        </MemoryRouter>
      )
    );
    expect(host.querySelector("[data-editable]")).not.toBeNull();
    await act(async () => {
      updateDatabaseConnection({ databaseName: "external", connectionId: "replacement" });
      window.dispatchEvent(new Event("focus"));
    });
    expect(host.querySelector("[data-editable]")).toBeNull();
    expect(reads).toEqual([{ databaseName: "external", connectionId: "original", id: 7 }]);
  } finally {
    act(() => root.unmount());
    setCommandBridge(null);
  }
});

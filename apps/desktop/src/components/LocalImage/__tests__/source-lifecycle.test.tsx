import { win32 } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import LocalImage from "..";

const files = vi.hoisted(() => ({
  locationId: "work",
  read: vi.fn(),
}));
vi.mock("@/electron", () => ({
  invoke: async (channel: string, path: string) => {
    if (channel === "module-init:init-module") return { success: true };
    if (channel === "resolve-path") return win32.normalize(path);
    if (channel === "sync:file-read-local") return files.read(win32.normalize(path));
    throw new Error(channel);
  },
}));
vi.mock("@/platform", () => ({ platform: {} }));
vi.mock("@/commands/library-storage", () => ({
  readLibraryFileContext: async () => ({
    databaseName: "data.db",
    connectionId: "connection",
    locationId: files.locationId,
    directory: "D:\\资料库",
    home: "C:\\Users\\test",
  }),
}));
vi.mock("@/commands", () => ({
  inspectMissingResourceFile: async () => ({ reason: "missing" }),
}));
vi.mock("@/utils", () => ({ remoteResourceToLocal: vi.fn() }));

let root: Root;
let host: HTMLDivElement;
const failed = vi.fn();
const render = (url: string) =>
  act(async () => root.render(<LocalImage url={url} onLoadError={failed} />));
function image() {
  const img = host.querySelector("img");
  if (!img) throw new Error("未生成图片预览");
  return img;
}
const failPreview = () =>
  act(async () => {
    image().dispatchEvent(new Event("error"));
  });

beforeEach(() => {
  files.locationId = "work";
  files.read.mockReset();
  failed.mockClear();
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
});

// 旧项目正文的本机预览失败后，曾直接显示缺图，未区分原件是否可读。
it("本机预览失败时读取原库旧图片，解码仍失败只上报一次，换图时释放临时地址", async () => {
  files.read.mockImplementation(async path =>
    path === "D:\\资料库\\resources\\old.png" ? Uint8Array.of(1, 2, 3) : null
  );
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  await render("~/.editor/resources/old.png");
  expect(new URL(image().src).protocol).toBe("http:");
  await failPreview();
  const recovered = image().src;
  expect(new URL(recovered).protocol).toBe("blob:");
  expect(failed).not.toHaveBeenCalled();
  await failPreview();
  expect(failed).toHaveBeenCalledTimes(1);
  await render("data:image/png;base64,AQID");
  expect(revoke).toHaveBeenCalledWith(recovered);
});

it("预览失效后不从另一资料库读取同名原件", async () => {
  await render("~/.editor/resources/same.png");
  files.locationId = "personal";
  await failPreview();
  expect(files.read).not.toHaveBeenCalled();
  expect(failed).toHaveBeenCalledTimes(1);
});

it("更换图片之后旧原件的迟到结果不能覆盖当前预览", async () => {
  const pending = Promise.withResolvers<Uint8Array>();
  files.read.mockReturnValueOnce(pending.promise);
  await render("~/.editor/resources/slow.png");
  await failPreview();
  expect(files.read).toHaveBeenCalled();
  const next = "data:image/png;base64,BAUG";
  await render(next);
  await act(async () => pending.resolve(Uint8Array.of(1, 2, 3)));
  expect(image().src).toBe(next);
  expect(failed).not.toHaveBeenCalled();
});

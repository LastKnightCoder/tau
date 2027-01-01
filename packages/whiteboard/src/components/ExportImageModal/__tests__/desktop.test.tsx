import { Blob as NodeBlob } from "node:buffer";
import { act, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PDFDocument } from "pdf-lib";
import { WhiteboardModel } from "@tau/collaboration";
import { toast } from "@tau/ui";
import Whiteboard from "../../../Whiteboard";
import { createWhiteboardBinding } from "../../../collaboration/binding";
import { prepareBuiltinWhiteboardTypes } from "../../../collaboration/builtins";
import {
  createDocumentExtension,
  createImageExtension,
  createExportExtension,
  createFrameExtension,
  createGeometryExtension,
} from "../../../extensions/builtins";
import { imageExportMessages } from "../../../export-i18n";
import type { CaptureBlob } from "../../../hooks/useBoardCapture";
import { standaloneWhiteboardI18n } from "../../../locale-runtime";

// 两张不同比例的实图，PDF 的编码、分页和读取均走真实实现。
const wide =
  "iVBORw0KGgoAAAANSUhEUgAAAAMAAAABCAIAAACUgoPjAAAAC0lEQVR4nGNggAEAAAoAAX+AdF4AAAAASUVORK5CYII=";
const tall =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAADCAIAAADdv/LVAAAAC0lEQVR4nGNgQAAAAAwAAXxMRMIAAAAASUVORK5CYII=";
const cleanups: (() => void)[] = [];
afterEach(async () => {
  await act(async () =>
    cleanups
      .splice(0)
      .reverse()
      .forEach(cleanup => cleanup())
  );
  toast.items().forEach(item => toast.dismiss(item.id));
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function DelayedImage({ url }: { url: string }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 1600);
    return () => clearTimeout(timer);
  }, []);
  return ready ? <img src={url} alt="" /> : null;
}

async function setup(pageId = "wide", onCapture?: (model: WhiteboardModel, step: number) => void) {
  const doc = new Y.Doc({ gc: false });
  const model = new WhiteboardModel(doc);
  cleanups.push(() => {
    model.dispose();
    doc.destroy();
  });
  const { types, prepared } = await prepareBuiltinWhiteboardTypes();
  const shape = (id: string, page: string, width: number, height: number) => ({
    type: "create" as const,
    id,
    contractId: types.geometry.contractId,
    parent: { kind: "page" as const, id: page },
    geometry: { x: 0, y: 0, width, height, rotation: 0 },
    data: { geometryType: "rectangle", paths: [], text: { align: "center" } },
    body: [],
  });
  model.submit(
    [
      { type: "create_page", id: "blank", title: "空" },
      { type: "create_page", id: "tall", title: "竖" },
      { type: "create_page", id: "wide", title: "横" },
      { type: "move_page", id: "wide", beforeId: "blank" },
      shape("base", "wide", 420, 100),
      shape("neighbor", "wide", 190, 80),
      shape("front", "wide", 60, 60),
      shape("vertical", "tall", 100, 420),
    ],
    null,
    prepared
  );
  const binding = createWhiteboardBinding(model, { pageId, types, preparedContracts: prepared });
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "Date"],
  });
  // pdf-lib 用 instanceof 校验入参，Node 的 Blob 需要把缓冲区交回 jsdom 所在的执行环境。
  vi.stubGlobal(
    "Blob",
    class extends NodeBlob {
      override async arrayBuffer() {
        return Uint8Array.from(new Uint8Array(await super.arrayBuffer())).buffer;
      }
    }
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {
        return undefined;
      }
      unobserve() {
        return undefined;
      }
      disconnect() {
        return undefined;
      }
    }
  );
  const downloads: { name: string; blob: Blob }[] = [];
  const objects = new Map<string, Blob>();
  vi.spyOn(URL, "createObjectURL").mockImplementation(blob => {
    if (!(blob instanceof Blob)) throw new Error("下载内容不是文件");
    const url = "blob:export-" + objects.size;
    objects.set(url, blob);
    return url;
  });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement
  ) {
    const blob = objects.get(this.href);
    if (!blob) throw new Error("下载地址没有对应的文件");
    downloads.push({ name: this.download, blob });
  });
  const captures: { ids: (string | null)[]; viewBox: number[]; dpr: unknown }[] = [];
  const capture: CaptureBlob = async (target, options) => {
    const svg = target.querySelector("svg");
    if (!svg) throw new Error("缺少导出画布");
    const viewBox = (svg.getAttribute("viewBox") ?? "").split(" ").map(Number);
    captures.push({ ids: ids(target), viewBox, dpr: options.dpr });
    onCapture?.(model, captures.length);
    if (options.type === "svg")
      return new Blob([new XMLSerializer().serializeToString(svg)], { type: "image/svg+xml" });
    const [, , width, height] = viewBox;
    const bytes = Buffer.from(width > height ? wide : tall, "base64");
    return new Blob([bytes], { type: "image/png" });
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  cleanups.push(() => {
    root.unmount();
    host.remove();
  });
  await act(async () =>
    root.render(
      <Whiteboard
        initData={[]}
        document={binding}
        extensions={[
          createGeometryExtension(),
          createFrameExtension(),
          createDocumentExtension({ Body: () => null }),
          createImageExtension({ Image: DelayedImage }),
          createExportExtension(capture, undefined, { desktop: true }),
        ]}
        showToolbar={false}
        showAttributeSetter={false}
        showStatusBar={false}
      />
    )
  );
  const board = binding.board;
  if (!board?.extensions) throw new Error("画布未挂载");
  const open = async (format: "pdf" | "svg" | "png", ids?: string[]) => {
    await act(async () =>
      board.emit("tau.modal.open", {
        type: "export-image",
        action: ids ? "selection" : "board",
        selectedElementIds: ids,
      })
    );
    const choice = document.querySelector<HTMLInputElement>(`input[value="${format}"]`);
    if (!choice) throw new Error("缺少导出格式 " + format);
    await act(async () => choice.click());
  };
  return { model, board, binding, captures, downloads, open };
}

async function startExport() {
  const { t } = standaloneWhiteboardI18n.get(imageExportMessages);
  const button = [...document.querySelectorAll("button")].find(
    b => b.textContent === t("imageExport.export")
  );
  if (!button) throw new Error("导出动作未挂载");
  await act(async () => button.click());
}

async function submit() {
  await startExport();
  await settle();
}

async function settle() {
  for (let frame = 0; frame < 128; frame++) {
    await act(async () => vi.advanceTimersByTimeAsync(32));
    if (toast.items().some(item => item.type === "success" || item.type === "error")) return;
  }
  throw new Error("导出任务未返回结果");
}

function ids(target: Element | Document) {
  return [...target.querySelectorAll("[data-whiteboard-element-id]")].map(el =>
    el.getAttribute("data-whiteboard-element-id")
  );
}

it("快捷复制只写入选区的 PNG，按层叠顺序排除重合的邻居，输入和空选区让位", async () => {
  const { board, captures, downloads } = await setup();
  const clipboard: Blob[] = [];
  class Item {
    constructor(readonly data: Record<string, Blob | Promise<Blob>>) {}
  }
  vi.stubGlobal("ClipboardItem", Item);
  vi.stubGlobal("navigator", {
    clipboard: {
      async write([item]: Item[]) {
        clipboard.push(await item.data["image/png"]);
      },
    },
  });
  const copy = (target?: HTMLElement) => {
    const event = new KeyboardEvent("keydown", {
      key: "C",
      code: "KeyC",
      ctrlKey: true,
      shiftKey: true,
      cancelable: true,
    });
    target?.dispatchEvent(event);
    board.onKeyDown(event);
    return event.defaultPrevented;
  };
  expect(copy()).toBe(false);
  await act(async () => board.extensions?.api.select(["front", "base"]));
  const selection = board.selection;
  expect(copy(document.createElement("textarea"))).toBe(false);
  await act(async () => {
    expect(copy()).toBe(true);
  });
  await settle();
  expect(clipboard.map(item => item.type)).toEqual(["image/png"]);
  expect(captures).toEqual([
    { ids: ["base", "front"], viewBox: [-30, -30, 480, 160], dpr: window.devicePixelRatio },
  ]);
  expect(board.selection).toEqual(selection);
  expect(downloads).toEqual([]);
  toast.items().forEach(item => toast.dismiss(item.id));
  const hit = [board.children[1]];
  const context = {
    board,
    clientX: 0,
    clientY: 0,
    viewPortPoint: { x: 0, y: 0 },
    selectedElements: selection.selectedElements,
    targetElements: hit,
    hitElements: hit,
    isHitSelected: false,
  };
  const menuItem = board.getContextMenu(context).find(item => item.key === "copy-selection-png");
  if (!menuItem) throw new Error("未提供 PNG 复制动作");
  await act(async () => {
    menuItem.onSelect(context);
    board.setActive(false);
  });
  await settle();
  expect(captures[1].ids).toEqual(["neighbor"]);
  expect(clipboard.map(item => item.type)).toEqual(["image/png"]);
  expect(toast.items().map(item => item.type)).toContain("error");
});

it("导出选区 SVG 仅包含目标，整板 PDF 选项不进入选区", async () => {
  const { open, downloads } = await setup();
  await open("svg", ["neighbor"]);
  expect(document.querySelector('input[value="pdf"]')).toBeNull();
  await submit();
  expect(downloads.map(file => file.name)).toEqual([expect.stringMatching(/\.svg$/)]);
  const svg = new DOMParser().parseFromString(await downloads[0].blob.text(), "image/svg+xml");
  expect(svg.documentElement.localName).toBe("svg");
  expect(ids(svg)).toEqual(["neighbor"]);
});

it.each(["png", "svg"] as const)("导出 %s 时画框内隐藏的底图不绘制也不扩大取景", async format => {
  const { board, open, captures, downloads } = await setup("blank");
  const shape = {
    type: "geometry",
    geometryType: "rectangle",
    paths: [],
    y: 30,
    width: 60,
    height: 40,
  };
  await act(async () =>
    board.apply({
      type: "insert_node",
      path: [0],
      node: {
        id: "frame",
        type: "frame",
        title: "线稿",
        titlePosition: "inline",
        x: 0,
        y: 0,
        width: 200,
        height: 100,
        autoResize: false,
        children: [
          { ...shape, id: "reference", x: 1000, hidden: true },
          { ...shape, id: "line", x: 20 },
        ],
      },
    })
  );
  await open(format, format === "svg" ? ["frame"] : undefined);
  await submit();
  expect(captures.map(capture => capture.ids)).toEqual([["frame", "line"]]);
  const [left, , width] = captures[0].viewBox;
  expect(left + width / 2).toBe(100);
  expect(downloads.map(file => file.blob.type)).toEqual([
    format === "svg" ? "image/svg+xml" : "image/png",
  ]);
});

it("PDF 逐页排除隐藏项，全隐藏页保留空页且无需解析隐藏画框里的文档", async () => {
  const { binding, open, captures, downloads } = await setup("blank");
  binding.options.resolveEntity = async () => {
    throw new Error("资料库不可用");
  };
  const geometry = { x: 0, y: 0, width: 100, height: 80, rotation: 0 };
  await act(async () => {
    binding.submit([
      { type: "set_data", id: "base", patch: { hidden: true } },
      { type: "set_data", id: "vertical", patch: { hidden: true } },
      {
        type: "create",
        id: "reference",
        contractId: binding.options.types.frame.contractId,
        parent: { kind: "page", id: "tall" },
        geometry,
        data: { hidden: true },
      },
      {
        type: "create",
        contractId: binding.options.types.document.contractId,
        parent: { kind: "element", id: "reference" },
        geometry,
        data: { title: "参考文档" },
        entity: { kind: "article", sourceId: "source", entityId: "article" },
      },
    ]);
  });
  await open("pdf");
  await submit();
  expect(captures.map(capture => capture.ids)).toEqual([["neighbor", "front"]]);
  expect(downloads.map(file => file.blob.type)).toEqual(["application/pdf"]);
  const pdf = await PDFDocument.load(await downloads[0].blob.arrayBuffer());
  expect(
    pdf.getPages().map(page => page.node.normalizedEntries().XObject.keys().length > 0)
  ).toEqual([true, false, false]);
});

it("从空页导出 PDF 仍按移动后的页签顺序保留横页、空页和竖页，前台状态与文档不变", async () => {
  const { board, open, binding, model, downloads } = await setup("blank");
  const before = Y.encodeStateAsUpdate(model.doc);
  const viewport = board.viewPort;
  await open("pdf");
  await submit();
  expect(downloads.map(file => file.name)).toEqual([expect.stringMatching(/\.pdf$/)]);
  const pdf = await PDFDocument.load(await downloads[0].blob.arrayBuffer());
  const pages = pdf.getPages();
  expect(pages.map(page => page.node.normalizedEntries().XObject.keys().length > 0)).toEqual([
    true,
    false,
    true,
  ]);
  expect(pages[0].getWidth() / pages[0].getHeight()).toBeCloseTo(3);
  expect(pages[2].getHeight() / pages[2].getWidth()).toBeCloseTo(3);
  expect(binding.pageId).toBe("blank");
  expect(board.viewPort).toEqual(viewport);
  expect(board.canUndo()).toBe(false);
  expect(Y.encodeStateAsUpdate(model.doc)).toEqual(before);
});

it.each(["编码失败", "非当前页变更"])("处理末页时%s，停止下载并允许重试", async failure => {
  const { open, captures, downloads } = await setup("wide", (model, step) => {
    if (step !== 2) return;
    if (failure === "编码失败") throw new Error("编码失败");
    model.submit([{ type: "set_node", id: "vertical", patch: { name: "远端修改" } }], null);
  });
  await open("pdf");
  await submit();
  expect(captures.map(frame => frame.ids)).toEqual([["base", "neighbor", "front"], ["vertical"]]);
  expect(downloads).toEqual([]);
  expect(toast.items().map(item => item.type)).toContain("error");
  toast.items().forEach(item => toast.dismiss(item.id));
  await submit();
  expect(downloads.map(file => file.blob.type)).toEqual(["application/pdf"]);
});

it("SVG 编码完成时白板已失活，丢弃结果", async () => {
  const { open, board, downloads, captures } = await setup("wide", () => board.setActive(false));
  await open("svg");
  await submit();
  expect(captures.map(frame => frame.ids)).toEqual([["base", "neighbor", "front"]]);
  expect(downloads).toEqual([]);
  expect(toast.items().map(item => item.type)).toContain("error");
});

it("离屏页解析文档卡失败时拒绝下载残缺的 PDF", async () => {
  const { open, binding, downloads, captures } = await setup("blank");
  const resolve = vi.fn().mockRejectedValue(new Error("资料库不可用"));
  binding.options.resolveEntity = resolve;
  await act(async () => {
    binding.submit([
      {
        type: "create",
        contractId: binding.options.types.document.contractId,
        parent: { kind: "page", id: "wide" },
        geometry: { x: 0, y: 0, width: 100, height: 80, rotation: 0 },
        data: { title: "文档" },
        entity: { kind: "article", sourceId: "source", entityId: "article" },
      },
    ]);
  });
  await open("pdf");
  await submit();
  expect(resolve).toHaveBeenCalled();
  expect(captures).toEqual([]);
  expect(downloads).toEqual([]);
  expect(toast.items().map(item => item.type)).toContain("error");
});

it("图片地址解析较慢时等待图片出现，不能把暂时没有图片当作加载完成", async () => {
  vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true);
  vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(3);
  const { board, open, downloads, captures } = await setup("blank");
  await act(async () =>
    board.apply({
      type: "insert_node",
      path: [0],
      node: {
        type: "image",
        id: "photo",
        x: 0,
        y: 0,
        width: 90,
        height: 30,
        src: "https://example.com/photo.png",
      },
    })
  );
  await open("svg");
  await startExport();
  await act(async () => vi.advanceTimersByTimeAsync(1200));
  expect(captures).toEqual([]);
  await act(async () => vi.advanceTimersByTimeAsync(500));
  await settle();
  const svg = new DOMParser().parseFromString(await downloads[0].blob.text(), "image/svg+xml");
  expect(svg.querySelector("img")?.getAttribute("src")).toBe("https://example.com/photo.png");
});

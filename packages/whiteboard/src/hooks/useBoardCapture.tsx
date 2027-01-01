import { assertVisualExport, visibleExportElements } from "../utils/visualExport";
/**
 * 画布离屏截图（导出图片 / 列表缩略图共用）：把指定元素按导出视口渲染进一块屏外容器，
 * 等异步媒体就绪后用 snapdom 截成图片。截图层是独立 DOM，不改动画布本身。
 *
 * 用法：`const { capture, layer } = useBoardCapture(board)`，把 layer 渲染在 BoardContext
 * 等 Provider 之内（元素组件依赖这些上下文），再 `await capture(options)`。
 */

import {
  useContext,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import { useMemoizedFn } from "ahooks";
import { EditorThemeOverride } from "@tau/editor";
import { useThemeStore } from "@tau/themes/react";
import Board from "../Board";
import BoardContent from "../components/BoardContent";
import {
  BoardContext,
  BoardStateContext,
  SelectionContext,
  StaticSelectionContext,
  ThemeOverrideContext,
} from "../context";
import type { BoardElement, Selection, ViewPort } from "../types";
import { calculateExportBounds, createExportViewPort } from "../utils";
import {
  resolveCaptureFrame,
  resolveExportBackgroundColor,
  type CaptureRegion,
  type CaptureTarget,
} from "../utils/ExportImageUtil";
import { WhiteboardAPIProvider } from "../extensions/context";
import useTheme from "./useTheme";
import { isInteriorConnectElement } from "../utils/ConnectPointUtil";

export interface BoardCaptureOptions {
  sourceBoard?: Board;
  requireImages?: boolean;
  frame?: ReturnType<typeof resolveCaptureFrame>;
  signal?: AbortSignal;
  allowPlaceholders?: boolean;
  elements: BoardElement[];
  padding: number;
  backgroundColor: string | null;
  /** 输出像素比；传函数时按导出视口计算（缩略图按目标宽度缩放） */
  dpr: number | ((viewPort: ViewPort) => number);
  type?: "png" | "webp" | "jpeg" | "svg";
  quality?: number;
  /** 把导出视口扩成该宽高比（内容居中），缩略图用来对齐卡片比例 */
  aspect?: number;
  /**
   * 按「无选区」渲染但不改动画布选区（后台缩略图用，避免打扰正在编辑的用户）；
   * 缺省时由调用方自行清空选区（导出图片的做法）。
   */
  isolateSelection?: boolean;
  /** 导出时局部强制明暗主题（让导出的暗/浅底色与画布文字/连线/思维导图配色一致） */
  themeMode?: "light" | "dark";
}

interface CaptureRenderState {
  board: Board;
  frame?: BoardCaptureOptions["frame"];
  viewPort: ViewPort;
  backgroundColor: string | null;
  isolateSelection: boolean;
  themeMode?: "light" | "dark";
  centerConnectArrows: BoardElement[];
  noneCenterConnectArrows: BoardElement[];
  centerConnectAndSelectedArrows: BoardElement[];
}

const ASYNC_MEDIA_TYPES = new Set(["image", "document", "video", "audio"]);

const hasAsyncMediaElement = (elements: readonly BoardElement[]): boolean =>
  elements.some(
    el =>
      ASYNC_MEDIA_TYPES.has(el.type) ||
      (Array.isArray(el.children) && el.children.length > 0 && hasAsyncMediaElement(el.children))
  );

const EMPTY_SELECTION: Selection = { selectArea: null, selectedElements: [] };

const splitElementsForRender = (elements: BoardElement[], selectedIds: Set<string>) => {
  const centerConnectArrows: BoardElement[] = [];
  const noneCenterConnectArrows: BoardElement[] = [];
  const centerConnectAndSelectedArrows: BoardElement[] = [];

  for (const element of elements) {
    if (!isInteriorConnectElement(element)) {
      noneCenterConnectArrows.push(element);
      continue;
    }

    if (selectedIds.has(element.id)) {
      centerConnectAndSelectedArrows.push(element);
    } else {
      centerConnectArrows.push(element);
    }
  }

  return {
    centerConnectArrows,
    noneCenterConnectArrows,
    centerConnectAndSelectedArrows,
  };
};

const expandToAspect = (viewPort: ViewPort, aspect: number): ViewPort => {
  const { minX, minY, width, height } = viewPort;
  if (width / height > aspect) {
    const nextHeight = width / aspect;
    return { ...viewPort, minY: minY - (nextHeight - height) / 2, height: nextHeight };
  }
  const nextWidth = height * aspect;
  return { ...viewPort, minX: minX - (nextWidth - width) / 2, width: nextWidth };
};

const waitDoubleRaf = () =>
  new Promise<void>(resolve => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve());
    });
  });

const markNodeIgnored = (element: Element) => {
  (element as HTMLElement).dataset.exportIgnore = "true";
};

/**
 * 等待异步媒体组件（LocalImage / LocalVideo）完成 URL 解析并将标签渲染到 DOM
 *
 * 这些组件在异步解析 URL 期间返回 null，导致 DOM 中暂时不存在对应标签
 * （LocalAudio 解析期间渲染加载占位，audio 标签始终存在）。
 * 通过轮询检测媒体标签的总数量是否稳定，来判断所有异步媒体组件是否已完成渲染。
 *
 * 这一步必须在 prepareCaptureNode 之前执行，否则：
 * - img 标签不存在 → 无法等待图片数据加载完成
 * - video / audio 标签不存在 → 无法标记为 exportIgnore，可能意外出现在导出图中
 */
const waitForMediaRender = async (
  captureTarget: Element,
  required: Set<string>,
  check: () => void,
  maxWaitMs = 15000
): Promise<void> => {
  const POLL_INTERVAL = 200;
  const STABLE_THRESHOLD = 3;
  const startTime = Date.now();
  let previousCount = -1;
  let stableChecks = 0;

  // 只检查实际挂载的图片，折叠子树不需要等待。
  const pendingImage = () =>
    required.size > 0 &&
    Array.from(captureTarget.querySelectorAll("[data-whiteboard-element-id]")).some(
      node =>
        required.has(node.getAttribute("data-whiteboard-element-id") ?? "") &&
        !node.querySelector("img")
    );
  const countMediaElements = () => captureTarget.querySelectorAll("img, video, audio").length;

  while (Date.now() - startTime < maxWaitMs) {
    await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL));

    check();
    const currentCount = countMediaElements();

    if (currentCount === previousCount) {
      stableChecks++;
      if (stableChecks >= STABLE_THRESHOLD && !pendingImage()) return;
    } else {
      stableChecks = 0;
      previousCount = currentCount;
    }
  }
  if (pendingImage()) throw new Error("白板图片未能加载");
};

const waitImageReady = async (image: HTMLImageElement): Promise<void> => {
  if (!image.src) {
    throw new Error("图片地址为空");
  }

  if (image.complete && image.naturalWidth > 0) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      reject(new Error("图片加载超时"));
    }, 6000);

    const handleLoad = () => {
      window.clearTimeout(timeout);
      resolve();
    };
    const handleError = () => {
      window.clearTimeout(timeout);
      reject(new Error("图片加载失败"));
    };

    image.addEventListener("load", handleLoad, { once: true });
    image.addEventListener("error", handleError, { once: true });
  });

  if (typeof image.decode === "function") {
    await image.decode();
  }
};

// SVG 栅格化时替代字体可能把单行标签折到下一行，超出固定文字框后被裁掉。
function preserveSingleLineLabels(root: Element) {
  const range = document.createRange();
  const singleLine: HTMLElement[] = [];
  for (const text of root.querySelectorAll<HTMLElement>("[data-slate-string]")) {
    if (!text.textContent || text.textContent.includes("\n")) continue;
    range.selectNodeContents(text);
    if (range.getClientRects().length === 1) singleLine.push(text);
  }
  for (const text of singleLine) text.style.whiteSpace = "pre";
}

const prepareCaptureNode = async (captureTarget: Element, allowPlaceholders = false) => {
  // 导出时移除 RichText 容器的 box-shadow，避免阴影影响导出效果
  captureTarget.querySelectorAll<HTMLElement>("[id^='rich-text-container-']").forEach(element => {
    element.style.boxShadow = "none";
  });

  // 将 contenteditable 元素设为不可编辑，避免导出时出现光标和编辑态样式
  captureTarget
    .querySelectorAll<HTMLElement>(
      "[contenteditable='true'], [contenteditable='plaintext-only'], [data-slate-editor], [data-slate-editor='true']"
    )
    .forEach(element => {
      element.blur?.();
      element.setAttribute("contenteditable", "false");
      element.style.caretColor = "transparent";
    });

  const unstableTags = ["video", "audio", "iframe", "webview", "object", "embed"];
  unstableTags.forEach(tagName => {
    captureTarget.querySelectorAll(tagName).forEach(element => {
      markNodeIgnored(element);
    });
  });

  const images = Array.from(captureTarget.querySelectorAll("img"));
  await Promise.all(
    images.map(async image => {
      image.setAttribute("loading", "eager");
      image.setAttribute("decoding", "sync");
      try {
        await waitImageReady(image);
      } catch (error) {
        if (!allowPlaceholders) throw error;
        image.setAttribute("alt", "资源缺失");
      }
    })
  );
};

export class CaptureLayoutChanged extends Error {}

export type CaptureBlob = (element: Element, options: Record<string, unknown>) => Promise<Blob>;

export function useBoardCapture(
  host: Board,
  captureBlob: CaptureBlob
): {
  /** 元素为空或无法计算范围时返回 null；同一时刻只跑一次，重入返回 null */
  capture: (options: BoardCaptureOptions) => Promise<Blob | null>;
  layer: ReactNode;
} {
  const containerRef = useRef<HTMLDivElement>(null);
  const runningRef = useRef(false);
  const [state, setState] = useState<CaptureRenderState | null>(null);
  const themeKey = useThemeStore(s => s.theme);
  const parentBoardState = useContext(BoardStateContext);
  const exportBoardState = useMemo(
    () => ({ ...parentBoardState, simplifiedRenderZoomThreshold: 0 }),
    [parentBoardState]
  );

  const capture = useMemoizedFn(async (options: BoardCaptureOptions): Promise<Blob | null> => {
    const board = options.sourceBoard ?? host;
    const { elements, padding, backgroundColor, dpr, type = "png", quality = 0.95 } = options;
    options.signal?.throwIfAborted();
    if (runningRef.current || (!options.frame && elements.length === 0)) return null;
    assertVisualExport(board, elements, options.allowPlaceholders);
    let viewPort = options.frame?.viewPort;
    if (!viewPort) {
      const bounds = calculateExportBounds(board, elements);
      if (!bounds) return null;
      viewPort = createExportViewPort(bounds, padding);
      if (options.aspect) viewPort = expandToAspect(viewPort, options.aspect);
    }

    const version = board.getElementVersion();
    const check = () => {
      options.signal?.throwIfAborted();
      if (board.isDestroyed || host.isDestroyed) throw new Error("白板已关闭");
      if (board.getElementVersion() !== version)
        throw new CaptureLayoutChanged("导出期间画布已变化，请重试");
    };
    let release: (() => void) | undefined;
    runningRef.current = true;
    try {
      const ink = board.document?.ink?.model;
      if (ink?.blocks.active) release = await ink.prepareCapture(elements, check);
      check();
      const isolateSelection = Boolean(options.isolateSelection);
      const selectedIds = isolateSelection
        ? new Set<string>()
        : new Set((board.selection.selectedElements || []).map(element => element.id));
      setState({
        board,
        frame: options.frame,
        viewPort,
        backgroundColor,
        isolateSelection,
        themeMode: options.themeMode,
        ...splitElementsForRender(elements, selectedIds),
      });

      await waitDoubleRaf();
      await waitDoubleRaf();

      options.signal?.throwIfAborted();
      const captureTarget = containerRef.current;
      if (!captureTarget) {
        throw new Error("导出画布尚未准备完成");
      }

      // 如果存在使用异步媒体组件的元素（含容器内嵌套子元素），等待它们完成 URL 解析并渲染到 DOM
      const required = new Set<string>();
      const collectImages = (nodes: BoardElement[]) => {
        for (const node of nodes) {
          if (
            node.type === "image" ||
            (node.type === "excerpt" && "imageUrl" in node && node.imageUrl)
          )
            required.add(node.id);
          if (node.children) collectImages(node.children);
        }
      };
      if (options.requireImages) collectImages(elements);
      if (required.size || hasAsyncMediaElement(elements)) {
        await waitForMediaRender(captureTarget, required, check);
      }

      check();
      if (captureTarget.querySelector("[data-ink-unavailable]"))
        throw new Error("手写原件未能完整读取，已停止导出");
      if (!options.allowPlaceholders && captureTarget.querySelector("[data-unknown-element]"))
        throw new Error("存在无法完整渲染的元素，未生成不完整图片");
      await prepareCaptureNode(captureTarget, !options.requireImages && options.allowPlaceholders);
      await waitDoubleRaf();

      check();
      if (options.frame) preserveSingleLineLabels(captureTarget);
      const ratio = typeof dpr === "function" ? dpr(viewPort) : dpr;
      const blob = await captureBlob(captureTarget, {
        dpr: ratio > 0 ? ratio : 1,
        type,
        quality,
        filter: (element: Element) => {
          return !(element as HTMLElement)?.dataset?.exportIgnore;
        },
        filterMode: type === "svg" ? "remove" : "hide",
      });
      check();
      return blob;
    } finally {
      release?.();
      setState(null);
      runningRef.current = false;
    }
  });

  const layer = useMemo(() => {
    if (!state) return null;
    const { board } = state;
    const content = (
      // 截图静态树强制无选区并禁用低缩放 LOD，确保即使在低缩放下导出也是全保真内容
      <BoardStateContext.Provider value={exportBoardState}>
        <StaticSelectionContext.Provider value={state.isolateSelection}>
          <BoardContent
            board={board}
            viewPort={state.viewPort}
            centerConnectArrows={state.centerConnectArrows}
            noneCenterConnectArrows={state.noneCenterConnectArrows}
            centerConnectAndSelectedArrows={state.centerConnectAndSelectedArrows}
            gridVisible={false}
            disableViewportFilter={true}
            isolateStaticSelection={state.isolateSelection}
            showAssistLayers={false}
            backgroundColor={state.backgroundColor}
            preserveAspectRatio={state.frame ? "none" : undefined}
          />
        </StaticSelectionContext.Provider>
      </BoardStateContext.Provider>
    );
    const isolated =
      board !== host && board.extensions ? (
        <WhiteboardAPIProvider value={board.extensions.api}>
          <BoardContext.Provider value={board}>{content}</BoardContext.Provider>
        </WhiteboardAPIProvider>
      ) : (
        content
      );
    const wrappedContent = state.themeMode ? (
      <ThemeOverrideContext.Provider value={state.themeMode}>
        <EditorThemeOverride mode={state.themeMode} themeKey={themeKey}>
          {isolated}
        </EditorThemeOverride>
      </ThemeOverrideContext.Provider>
    ) : (
      isolated
    );
    // 只隐藏抓取目标的父层。透明画布能透出负 z-index 的副本，直接隐藏目标又会导出空图。
    return (
      <div
        aria-hidden="true"
        inert
        style={{
          position: "fixed",
          inset: 0,
          width: 0,
          height: 0,
          overflow: "hidden",
          pointerEvents: "none",
          opacity: 0,
        }}
      >
        <div
          ref={containerRef}
          data-whiteboard-export-capture="true"
          data-theme={state.themeMode ? themeKey : undefined}
          data-mode={state.themeMode}
          className={state.themeMode === "dark" ? "dark" : undefined}
          style={{
            position: "relative",
            width: state.frame?.pixelWidth ?? state.viewPort.width,
            height: state.frame?.pixelHeight ?? state.viewPort.height,
            pointerEvents: "none",
            overflow: "hidden",
            isolation: "isolate",
            colorScheme: state.themeMode,
          }}
        >
          {state.isolateSelection ? (
            <SelectionContext.Provider value={EMPTY_SELECTION}>
              {wrappedContent}
            </SelectionContext.Provider>
          ) : (
            wrappedContent
          )}
        </div>
      </div>
    );
  }, [host, state, themeKey, exportBoardState]);

  return { capture, layer };
}

export type WhiteboardCapture = (
  target: CaptureTarget,
  signal: AbortSignal
) => Promise<{
  blob: Blob;
  region: CaptureRegion;
  pixelWidth: number;
  pixelHeight: number;
}>;

export function useCaptureLayer(
  board: Board,
  captureBlob: CaptureBlob,
  captureRef: Ref<WhiteboardCapture>
) {
  const { capture, layer } = useBoardCapture(board, captureBlob);
  const { isDark } = useTheme();
  useImperativeHandle(
    captureRef,
    () => async (target, signal) => {
      signal.throwIfAborted();
      const frame = resolveCaptureFrame(board, target);
      const { viewPort, pixelWidth, pixelHeight } = frame;
      const { minX: x, minY: y, width, height } = viewPort;
      // ID 只决定镜头，按画布原有顺序渲染框内的连线、容器和相邻元素。
      const elements = visibleExportElements(
        board.filterElementsInViewport(board.children, 32, viewPort).map(item => item.element)
      );
      const themeMode = isDark ? "dark" : "light";
      const blob = await capture({
        frame,
        elements,
        signal,
        padding: 0,
        dpr: 1,
        themeMode,
        backgroundColor: resolveExportBackgroundColor(themeMode),
        isolateSelection: true,
      });
      signal.throwIfAborted();
      if (!blob) throw new Error("白板截图正在进行，请稍后重试");
      return { blob, region: { x, y, width, height }, pixelWidth, pixelHeight };
    },
    [board, capture, isDark]
  );
  return layer;
}

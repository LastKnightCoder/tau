import { useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { cn } from "@tau/ui";

import { BOARD_TO_CONTAINER } from "../../constants";
import { useBoard, useBoardState, useViewPort } from "../../hooks";
import type { BoardElement, MindNodeElement } from "../../types";
import { AttrBarContext, ChromeBar, stopCanvasEvents } from "../../chrome";
import { MindUtil, getRotateTargets } from "../../utils";

/** 工具条占据的顶部区域（top-3 + 38px 高 + 余量）：属性条不压到它 */
const TOP_RESERVED = 58;
const GAP = 12;
/** 选区可旋转时，上方要给旋转手柄（离选框 26px、半径 6px）留出位置 */
const ROTATE_HANDLE_GAP = 44;
const EDGE = 8;

function getMindNodeSelfBounds({ x, y, width, height }: MindNodeElement) {
  return { minX: x, minY: y, maxX: x + width, maxY: y + height };
}

function collectVisibleMindSiblings(node: MindNodeElement, out: MindNodeElement[]) {
  out.push(node);
  if (MindUtil.isCollapsed(node)) return;
  node.children.forEach((child, index) => {
    const side = child.direction ?? (index % 2 === 0 ? "right" : "left");
    if ((side === "left" && node.isLeftFold) || (side === "right" && node.isRightFold)) return;
    collectVisibleMindSiblings(child, out);
  });
}

/**
 * 属性浮动条：浮在选中元素上方 12px、水平居中；上方放不下时翻到元素下方，
 * 此时条目弹层改为向下展开（AttrBarContext.side），并避开选区（AttrBarContext.getAvoid）。拖动 / 缩放元素时隐去，松手回来。
 * 选区完全移出视口时不显示。
 */
function useFloatingBar(elements: BoardElement[], avoidMindBranches = false) {
  const board = useBoard();
  const viewPort = useViewPort();
  const { movingStore } = useBoardState();
  const isMoving = useSyncExternalStore(movingStore.subscribe, movingStore.getBoardMoving);
  const previewLayouts = useSyncExternalStore(
    board.mindThemePreviewStore.subscribe,
    () => board.mindThemePreviewStore.getState().layouts
  );
  const barRef = useRef<HTMLDivElement>(null);
  const container = BOARD_TO_CONTAINER.get(board);
  const [size, setSize] = useState({ w: 0, h: 0, cw: 0, ch: 0, reserved: TOP_RESERVED });

  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const tools = board.document?.touchControls
      ? container?.querySelector<HTMLElement>(".wb-ink .toolbar-primary")
      : null;
    const measure = () => {
      const w = el.offsetWidth,
        h = el.offsetHeight,
        cw = container?.clientWidth ?? 0,
        ch = container?.clientHeight ?? 0;
      const reserved = tools?.offsetHeight
        ? Math.max(TOP_RESERVED, tools.offsetTop + tools.offsetHeight + EDGE)
        : TOP_RESERVED;
      setSize(previous =>
        previous.w === w &&
        previous.h === h &&
        previous.cw === cw &&
        previous.ch === ch &&
        previous.reserved === reserved
          ? previous
          : { w, h, cw, ch, reserved }
      );
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (container) ro.observe(container);
    if (tools) ro.observe(tools);
    return () => ro.disconnect();
  }, [container, board]);

  const rotatable = getRotateTargets(board, elements).length > 0;
  const { cw, ch, reserved } = size;
  const scale = viewPort.width > 0 ? cw / viewPort.width : viewPort.zoom;

  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const el of elements) {
    // mind-node 的 getBounds 是整棵子树的包围盒，属性条只贴着节点自身（含布局实时预览态坐标）
    let b;
    if (el.type === "mind-node") {
      const root = MindUtil.getRoot(board, el as MindNodeElement);
      const previewNode = root ? previewLayouts[root.id]?.nodes.get(el.id) : undefined;
      b = getMindNodeSelfBounds(previewNode ?? (el as MindNodeElement));
    } else {
      b = board.getBounds(el);
    }
    if (!b) continue;
    minX = Math.min(minX, b.minX);
    minY = Math.min(minY, b.minY);
    maxX = Math.max(maxX, b.maxX);
    maxY = Math.max(maxY, b.maxY);
  }
  const box = Number.isFinite(minX)
    ? {
        left: (minX - viewPort.minX) * scale,
        top: (minY - viewPort.minY) * scale,
        right: (maxX - viewPort.minX) * scale,
        bottom: (maxY - viewPort.minY) * scale,
      }
    : null;
  const offscreen = !box || box.right < 0 || box.bottom < 0 || box.left > cw || box.top > ch;

  let side: "top" | "bottom" = "top";
  let top = 0;
  let left = 0;
  if (box) {
    left = Math.max(EDGE, Math.min((box.left + box.right) / 2 - size.w / 2, cw - size.w - EDGE));
    top = box.top - size.h - (rotatable ? ROTATE_HANDLE_GAP : GAP);
    if (top < reserved) {
      side = "bottom";
      top = box.bottom + GAP;
    }

    // 触屏浮动选区条更宽，选中导图节点时若紧邻分支在水平范围内微幅上翘，轻抬避开分支节点
    if (
      avoidMindBranches &&
      size.w > 0 &&
      elements.length === 1 &&
      elements[0].type === "mind-node"
    ) {
      const root = MindUtil.getRoot(board, elements[0] as MindNodeElement);
      if (root) {
        const previewMap = previewLayouts[root.id]?.nodes;
        const nodes: MindNodeElement[] = [];
        if (previewMap && previewMap.size > 0) {
          previewMap.forEach(n => nodes.push(n));
        } else {
          collectVisibleMindSiblings(root, nodes);
        }
        let adjustedTop = top;
        for (const n of nodes) {
          if (n.id === elements[0].id) continue;
          const nLeft = (n.x - viewPort.minX) * scale;
          const nRight = (n.x + n.width - viewPort.minX) * scale;
          if (nRight < left - 4 || nLeft > left + size.w + 4) continue;
          const nTop = (n.y - viewPort.minY) * scale;
          const nBottom = (n.y + n.height - viewPort.minY) * scale;
          if (nBottom >= adjustedTop - 4 && nTop <= adjustedTop + size.h + 4) {
            const lifted = nTop - size.h - GAP;
            if (lifted >= reserved && box.top - (lifted + size.h) <= 96) {
              adjustedTop = Math.min(adjustedTop, lifted);
            }
          }
        }
        top = adjustedTop;
      }
    }

    top = Math.max(reserved, Math.min(top, ch - size.h - EDGE));
    // 垂直 clamp 可能把条压回元素上方（上下都放不下时），按最终位置回算弹层展开方向
    side = top < box.top ? "top" : "bottom";
  }

  // 弹层避让选区：传视口坐标（弹层 portal 到 body，fixed 定位）
  const boxRef = useRef(box);
  boxRef.current = box;
  const [getAvoid] = useState(() => () => {
    const b = boxRef.current;
    const rect = BOARD_TO_CONTAINER.get(board)?.getBoundingClientRect();
    if (!b || !rect) return null;
    return {
      left: rect.left + b.left,
      top: rect.top + b.top,
      right: rect.left + b.right,
      bottom: rect.top + b.bottom,
    };
  });

  return {
    barRef,
    side,
    getAvoid,
    hidden: isMoving || offscreen || size.w === 0,
    style: {
      left,
      top: board.document?.touchControls
        ? `clamp(var(--wb-controls-top, 58px), ${top}px, calc(100% - var(--wb-controls-bottom, 0px) - ${size.h}px))`
        : top,
    },
  };
}

export function FloatingTouchBar({
  label,
  elements,
  children,
}: {
  label: string;
  elements: BoardElement[];
  children: ReactNode;
}) {
  const { barRef, style, hidden } = useFloatingBar(elements, true);
  return (
    <div
      ref={barRef}
      className="chrome-bar touch-selection"
      style={{ ...style, width: "max-content", visibility: hidden ? "hidden" : undefined }}
      role="toolbar"
      aria-label={label}
      {...stopCanvasEvents}
    >
      {children}
    </div>
  );
}

export default function FloatingAttrBar({
  elements,
  children,
}: {
  elements: BoardElement[];
  children: ReactNode;
}) {
  const { barRef, side, getAvoid, style, hidden } = useFloatingBar(elements);
  return (
    <AttrBarContext.Provider value={{ side, getAvoid }}>
      <ChromeBar
        data-wb-inspector=""
        ref={barRef}
        style={style}
        className={cn(
          "ease-tau-out z-[7] transition-opacity duration-150",
          hidden && "pointer-events-none opacity-0"
        )}
      >
        {children}
      </ChromeBar>
    </AttrBarContext.Provider>
  );
}

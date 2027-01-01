import {
  useSyncExternalStore,
  memo,
  useState,
  SVGProps,
  forwardRef,
  useMemo,
  useRef,
  useLayoutEffect,
} from "react";
import type { ReactNode, RefObject } from "react";
import { BoardElement, Selection, ViewPort } from "../../types";
import { CULL_CELL_PX, viewportCellStart } from "../../utils/ViewportUtil";
import { isTouchWebKit } from "../../utils/common";
import Grid from "../Grid";
import SelectArea from "../SelectArea";
import GroupSelectionBounds from "../GroupSelectionBounds";
import SelectionRotateHandle from "../SelectionRotateHandle";
import ReferenceLines from "../ReferenceLines";
import FindHighlightLayer from "../FindHighlightLayer";
import { ArrowMarkerSvg } from "../ArrowMarkers";
import ArrowCustomConnectOverlay from "../ArrowCustomConnectOverlay";
import MindDragOverlay from "../MindDragOverlay";
import MindRelationOverlay from "../MindRelationOverlay";
import { CreationPreview, InkPreview } from "../CreationPreview";
import Board from "../../Board";
import { SelectionScope } from "../SelectionScope";
import { useSelection } from "../../hooks/useSelection";
import {
  WhiteboardPresenceOverlay,
  previewPeerElements,
  alignPeerSelections,
} from "../../collaboration/presence";
import type { WhiteboardPeer } from "@tau/collaboration";
import { hasCommonBounds } from "../../plugins/CommonPlugin";
import { ElementLayer } from "./ElementLayer";

interface BoardContentProps extends SVGProps<SVGSVGElement> {
  cameraRef?: RefObject<HTMLDivElement | null>;
  peers?: readonly WhiteboardPeer[];
  board: Board;
  viewPort: ViewPort;
  centerConnectArrows: BoardElement[];
  noneCenterConnectArrows: BoardElement[];
  centerConnectAndSelectedArrows: BoardElement[];
  gridVisible?: boolean;
  disableViewportFilter?: boolean;
  isolateStaticSelection?: boolean;
  showAssistLayers?: boolean;
  backgroundColor?: string | null;
  connectPointOverlayRef?: RefObject<SVGGElement | null>;
}

const STATIC_LAYER_SELECTION: Selection = {
  selectArea: null,
  selectedElements: [],
};

const EMPTY_PEERS: readonly WhiteboardPeer[] = [];

// WebKit 把 foreignObject 内的定位层画在同一 SVG 的所有路径之上。
// 每张卡片之后的连续图形共用一个隔离层，保持原有顺序，不为每一笔创建合成层。
function renderWebKitElements(
  board: Board,
  visible: ReturnType<Board["filterElementsInViewport"]>,
  viewport: ViewPort
) {
  const { minX, minY, width, height } = viewport;
  const layers: ReactNode[] = [];
  let start = 0;
  const flush = (end: number) => {
    if (end <= start) return;
    const nodes = board.renderVisibleElements(visible.slice(start, end), true);
    if (!start) {
      layers.push(...nodes);
      return;
    }
    // WebKit 分块重绘时会裁掉隔离层边界外的路径。让绘制区域覆盖视口和平移余量。
    layers.push(
      <foreignObject
        key={`after:${visible[start - 1].element.id}`}
        x={minX}
        y={minY}
        width={width}
        height={height}
        pointerEvents="none"
      >
        <div style={{ position: "relative", isolation: "isolate", width: "100%", height: "100%" }}>
          <svg
            width="100%"
            height="100%"
            viewBox={`${minX} ${minY} ${width} ${height}`}
            preserveAspectRatio="none"
            style={{ display: "block" }}
          >
            <g pointerEvents="visiblePainted">{nodes}</g>
          </svg>
        </div>
      </foreignObject>
    );
  };
  for (let i = 0; i < visible.length; i++) {
    if (visible[i].element.type !== "richtext") continue;
    flush(i);
    layers.push(...board.renderVisibleElements([visible[i]], true));
    start = i + 1;
  }
  if (!start) return board.renderVisibleElements(visible, true);
  flush(visible.length);
  return layers;
}

// 只保留最近离开视口的少量正文编辑器。按当前根节点顺序复用，删除、换页和对象替换立即生效。
function retainTextCards(
  roots: BoardElement[],
  visible: ReturnType<Board["filterElementsInViewport"]>,
  previous?: ReadonlySet<BoardElement>
) {
  const recent = new Set<BoardElement>();
  for (const { element } of visible) {
    if (element.type === "richtext" && !element.children?.length) recent.add(element);
  }
  if (!previous?.size) return recent;
  // 视口内的卡片不占离屏额度。上一帧刚离开的卡片排在更早离开的前面。
  const keep = new Set<BoardElement>();
  for (const element of previous) {
    if (!recent.has(element)) keep.add(element);
    if (keep.size === 8) break;
  }
  if (!keep.size) return recent;
  let index = 0;
  for (const element of roots) {
    if (element === visible[index]?.element) index++;
    else if (element.hidden !== true && keep.delete(element)) {
      visible.splice(index++, 0, { element, children: [] });
      recent.add(element);
      if (!keep.size) break;
    }
  }
  return recent;
}

const noSubscription = () => () => undefined;
const noPacks = () => 0;

/** 每个渲染层只保留自己上次提交的可见集合，避免空箭头层清除文档层的退出缓冲。 */
function useVisibleLayer(
  board: Board,
  elements: BoardElement[],
  viewport: ViewPort | null,
  liveText: boolean,
  stableFrames = false,
  inkLayer = false,
  mainLayer = false
) {
  const ink = mainLayer ? board.document?.ink?.model : undefined;
  const packs = ink?.blocks.packs;
  const revision = useSyncExternalStore(
    packs?.subscribe ?? noSubscription,
    packs?.snapshot ?? noPacks,
    noPacks
  );
  const retained = useRef<{
    viewport: ViewPort | null;
    roots?: BoardElement[];
    revision: number;
    current: Set<string>;
    recentText?: ReadonlySet<BoardElement>;
    geometry: boolean;
    richtext: boolean;
    handwrite: boolean;
    inkBounds?: object;
  } | null>(null);
  const layer = useMemo(() => {
    const current = new Set<string>();
    const previous = retained.current;
    const stable =
      !!viewport && !board.framePresentation.isMoving() && !board.framePresentation.isRebasing();
    const geometry = stable && hasCommonBounds(board.getPlugin("geometry"));
    const richtext = stable && hasCommonBounds(board.getPlugin("richtext"));
    const handwrite = stable && hasCommonBounds(board.getPlugin("handwrite"));
    // 仅复用上次整层可见的手写层。追加时逐项核对旧投影，只对新笔做视口裁剪。
    const inkBounds = inkLayer && handwrite ? ink?.layerBounds(elements) : undefined;
    if (
      inkBounds &&
      previous?.inkBounds &&
      previous.revision === revision &&
      viewport &&
      previous.viewport === viewport &&
      elements.length >= 64
    ) {
      const tail = elements[elements.length - 1];
      const appended =
        previous.roots?.length === elements.length - 1 &&
        previous.roots.every((element, index) => elements[index] === element) &&
        board.filterElementsInViewport([tail], CULL_CELL_PX, viewport).length === 1;
      const nodes =
        (appended || previous.inkBounds === inkBounds) &&
        !elements.some(element => element.hidden === true) &&
        board.document?.ink?.sheet(elements, viewport);
      if (nodes) {
        let ids = previous.current;
        if (appended) ids = new Set(ids).add(tail.id);
        else if (ids.size !== elements.length) {
          for (const element of elements) current.add(element.id);
          ids = current;
        }
        return {
          ...previous,
          inkBounds,
          roots: elements,
          current: ids,
          sheet: true,
          nodes,
          geometry,
          richtext,
          handwrite,
        };
      }
    }
    const candidates =
      viewport && inkLayer && handwrite
        ? (board.document?.ink?.model.candidates(elements, viewport, CULL_CELL_PX) ?? elements)
        : elements;
    const visible = viewport
      ? board.filterElementsInViewport(candidates, CULL_CELL_PX, viewport, {
          previous: previous?.current ?? new Set(),
          current,
          sameViewport:
            candidates === elements &&
            stable &&
            viewport === previous?.viewport &&
            revision === previous.revision &&
            previous.roots
              ? {
                  roots: previous.roots,
                  geometry: previous.geometry && geometry,
                  richtext: previous.richtext && richtext,
                  handwrite: previous.handwrite && handwrite,
                }
              : undefined,
        })
      : undefined;
    const sheet =
      inkLayer &&
      handwrite &&
      viewport &&
      visible &&
      visible.length >= 64 &&
      board.document?.ink &&
      visible.every(node => !node.children.length && node.element.type === "handwrite")
        ? board.document.ink.sheet(
            visible.map(node => node.element),
            viewport
          )
        : null;
    const recentText =
      !sheet && mainLayer && visible && stable && board.document?.touchControls
        ? retainTextCards(candidates, visible, previous?.recentText)
        : undefined;
    const nodes =
      sheet ??
      (visible ? (
        mainLayer && viewport && isTouchWebKit && board.document?.touchControls ? (
          renderWebKitElements(board, visible, viewport)
        ) : stableFrames ? (
          <ElementLayer board={board} elements={visible} liveText={liveText} />
        ) : (
          board.renderVisibleElements(visible, liveText)
        )
      ) : (
        board.renderElements(elements)
      ));
    return {
      current,
      recentText,
      revision,
      sheet: !!sheet,
      inkBounds: sheet && current.size === elements.length ? inkBounds : undefined,
      nodes,
      viewport,
      geometry,
      richtext,
      handwrite,
      roots: stable ? elements : undefined,
    };
  }, [board, elements, viewport, liveText, stableFrames, inkLayer, mainLayer, revision, ink]);
  useLayoutEffect(() => {
    const previous = retained.current;
    retained.current = layer;
    if (layer.current === previous?.current) ink?.trim(layer.current);
    else ink?.prepareViewport(layer.current, layer.viewport, layer.sheet);
  }, [layer, ink]);
  return layer.nodes;
}

/**
 * 静态元素层（底两层）。独立 memo：BoardContent 因顶层选区 context 穿透重渲时，
 * 两层数组引用不变即整体跳过——内部 Provider 不重建，元素级选中订阅（useSelectState）
 * 不产生无谓的传播。截图树的选区隔离由宿主在树根挂 StaticSelectionContext（见 useBoardCapture）。
 */
const StaticLayers = memo(function StaticLayers({
  staticLayerSelection,
  visibleCenterConnectArrows,
  visibleNoneCenterConnectArrows,
}: {
  staticLayerSelection: Selection | null;
  visibleCenterConnectArrows: React.ReactNode;
  visibleNoneCenterConnectArrows: React.ReactNode;
}) {
  return (
    <SelectionScope value={staticLayerSelection}>
      {/* 1. 中心连接且未选中的箭头（最底层） */}
      <g data-layer="center-connect-arrows">{visibleCenterConnectArrows}</g>
      {/* 2. 非中心连接的元素（中间层） */}
      <g data-layer="main-elements">{visibleNoneCenterConnectArrows}</g>
    </SelectionScope>
  );
});

/**
 * 渲染画板内容的组件
 */
const BoardContent = memo(
  forwardRef<SVGSVGElement, BoardContentProps>((props, ref) => {
    const {
      board,
      viewPort,
      centerConnectArrows,
      noneCenterConnectArrows,
      centerConnectAndSelectedArrows,
      gridVisible = false,
      disableViewportFilter = false,
      isolateStaticSelection = false,
      showAssistLayers = true,
      backgroundColor = null,
      connectPointOverlayRef,
      peers = EMPTY_PEERS,
      cameraRef,
      ...svgProps
    } = props;

    const { minX, minY, width, height, zoom } = viewPort;
    const selection = useSelection();
    const staticLayerSelection = isolateStaticSelection ? STATIC_LAYER_SELECTION : selection;

    const preview = (items: BoardElement[]) =>
      showAssistLayers && peers.length
        ? previewPeerElements(
            items,
            peers,
            version => board.document?.hasPresenceVersion?.(version) ?? true
          )
        : items;
    const mainElements = preview(noneCenterConnectArrows);
    const behind = preview(centerConnectArrows);
    const inFront = preview(centerConnectAndSelectedArrows);
    const alignedPeers =
      showAssistLayers && peers.some(peer => peer.selection.length)
        ? alignPeerSelections(board, [...mainElements, ...behind, ...inFront], peers)
        : peers;

    // SVG 多铺一格覆盖平移余量，格内只平移合成层，跨格或缩放时重设 viewBox。
    const cell = CULL_CELL_PX / zoom;
    const left = viewportCellStart(minX, zoom);
    const top = viewportCellStart(minY, zoom);
    const cullViewport = useMemo(
      () =>
        disableViewportFilter
          ? null
          : { minX: left, minY: top, width: width + cell, height: height + cell, zoom },
      [disableViewportFilter, left, top, width, height, cell, zoom]
    );
    const liveText = Boolean(cameraRef);
    const visibleCenterConnectArrows = useVisibleLayer(board, behind, cullViewport, liveText);
    const visibleNoneCenterConnectArrows = useVisibleLayer(
      board,
      mainElements,
      cullViewport,
      liveText,
      liveText &&
        typeof Element !== "undefined" &&
        typeof Element.prototype.moveBefore === "function",
      liveText && !peers.length,
      liveText
    );
    const visibleCenterConnectAndSelectedArrows = useVisibleLayer(
      board,
      inFront,
      cullViewport,
      liveText
    );

    const svgViewport = cullViewport ?? viewPort;
    const svgSize = cullViewport ? `calc(100% + ${CULL_CELL_PX}px)` : "100%";
    // WKWebView 的 foreignObject 合成层可能忽略 viewBox 原点。整张 SVG 在同一坐标系平移缩放。
    const cssCamera = cameraRef && board.document?.touchControls && isTouchWebKit && cullViewport;
    const viewBox = `${svgViewport.minX} ${svgViewport.minY} ${svgViewport.width} ${svgViewport.height}`;
    const [inkFailed, setInkFailed] = useState(false);
    const separateInk = !inkFailed && liveText && !peers.length && typeof Path2D === "function";
    const svg = (
      <ArrowMarkerSvg
        {...svgProps}
        ref={ref}
        width={cameraRef ? "100%" : svgSize}
        height={cameraRef ? "100%" : svgSize}
        style={
          cssCamera
            ? {
                ...svgProps.style,
                width: svgViewport.width,
                height: svgViewport.height,
                overflow: "visible",
                transformOrigin: "0 0",
                transform: `translate(${-left * zoom}px, ${-top * zoom}px) scale(${zoom})`,
              }
            : cullViewport && !cameraRef
              ? {
                  ...svgProps.style,
                  transform: `translate3d(${(left - minX) * zoom}px, ${(top - minY) * zoom}px, 0)`,
                }
              : svgProps.style
        }
        data-whiteboard-canvas="true"
        viewBox={cssCamera ? undefined : viewBox}
      >
        {backgroundColor && (
          <rect x={minX} y={minY} width={width} height={height} fill={backgroundColor} />
        )}
        <Grid visible={gridVisible} viewPort={svgViewport} />
        <StaticLayers
          staticLayerSelection={staticLayerSelection}
          visibleCenterConnectArrows={visibleCenterConnectArrows}
          visibleNoneCenterConnectArrows={visibleNoneCenterConnectArrows}
        />
        {/* 连接点覆盖层（位于中间层之上，但低于选中箭头层） */}
        <g ref={connectPointOverlayRef} data-layer="connect-point-overlay" />
        {/* 自定义连接点：常驻标记 + 拖拽时吸附反馈，通过 overlay 上下文 portal 到上方覆盖层 */}
        {showAssistLayers && <ArrowCustomConnectOverlay />}
        {/* 3. 中心连接且被选中的箭头（最顶层） */}
        <g data-layer="selected-interaction-elements">{visibleCenterConnectAndSelectedArrows}</g>
        {showAssistLayers && (
          <>
            <MindDragOverlay board={board} />
            <MindRelationOverlay board={board} />
            <CreationPreview board={board} zoom={zoom} separateInk={separateInk} />
            <WhiteboardPresenceOverlay peers={alignedPeers} zoom={zoom} />
            <g data-export-ignore="true">
              <SelectArea />
            </g>
            <g data-export-ignore="true">
              <GroupSelectionBounds />
            </g>
            <SelectionRotateHandle />
            <g data-export-ignore="true">
              <ReferenceLines board={board} zoom={zoom} />
            </g>
            <FindHighlightLayer board={board} zoom={zoom} />
          </>
        )}
      </ArrowMarkerSvg>
    );
    return cameraRef ? (
      <div
        data-whiteboard-camera
        ref={cameraRef}
        style={{
          width: svgSize,
          height: svgSize,
          contain: "layout paint",
          willChange: "transform",
        }}
      >
        {svg}
        {separateInk && (
          <InkPreview board={board} viewport={svgViewport} onFailure={setInkFailed} />
        )}
      </div>
    ) : (
      svg
    );
  })
);

export default BoardContent;

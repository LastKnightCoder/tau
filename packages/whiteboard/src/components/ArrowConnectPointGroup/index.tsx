import {
  memo,
  useContext,
  type ComponentProps,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { useMemoizedFn } from "ahooks";

import { ARROW_CONNECT_ID } from "../../constants/arrow";
import { ARROW_CONNECT_POINT_FILL, ARROW_CONNECT_POINT_RADIUS } from "../../constants";
import { useBoard, useBoardState, usePresentationState } from "../../hooks";
import type { BoardElement, Point } from "../../types";
import ArrowConnectPoint from "../ArrowConnectPoint";
import { ArrowConnectPointOverlayContext, StaticSelectionContext } from "../../context";
import { rotatePoint } from "../../utils/tilt";

type ArrowConnectPointData = {
  connectId: string;
  point: Point;
};

interface ArrowConnectPointGroupProps {
  element: BoardElement;
  points: ArrowConnectPointData[];
  isSelected: boolean;
  disabled?: boolean;
  onReleaseInSpace?: ComponentProps<typeof ArrowConnectPoint>["onReleaseInSpace"];
}

const supportsHoverPointer = () => {
  if (typeof window === "undefined") return false;
  const hasTouchPoints = typeof navigator !== "undefined" && navigator.maxTouchPoints > 0;
  if (typeof window.matchMedia !== "function") {
    return !hasTouchPoints;
  }
  const prefersCoarsePointer = window.matchMedia("(pointer: coarse)").matches;
  const hasFinePointer = window.matchMedia("(any-pointer: fine)").matches;
  const isTouchOnlyDevice = hasTouchPoints && prefersCoarsePointer && !hasFinePointer;
  return !isTouchOnlyDevice;
};

const addMediaQueryChangeListener = (mediaQuery: MediaQueryList, listener: () => void) => {
  if (typeof mediaQuery.addEventListener === "function") {
    mediaQuery.addEventListener("change", listener);
    return;
  }
  mediaQuery.addListener(listener);
};

const removeMediaQueryChangeListener = (mediaQuery: MediaQueryList, listener: () => void) => {
  if (typeof mediaQuery.removeEventListener === "function") {
    mediaQuery.removeEventListener("change", listener);
    return;
  }
  mediaQuery.removeListener(listener);
};

const hoverListeners = new Set<() => void>();
let hoverMedia: MediaQueryList[] = [];
let hoverSupported: boolean | undefined;
function refreshHover() {
  hoverSupported = supportsHoverPointer();
  hoverListeners.forEach(listener => listener());
}
function subscribeHover(listener: () => void) {
  if (!hoverListeners.size && typeof window !== "undefined" && window.matchMedia) {
    hoverMedia = [
      "(hover: hover)",
      "(any-hover: hover)",
      "(pointer: coarse)",
      "(any-pointer: fine)",
    ].map(query => window.matchMedia(query));
    hoverMedia.forEach(media => addMediaQueryChangeListener(media, refreshHover));
    hoverSupported = supportsHoverPointer();
  }
  hoverListeners.add(listener);
  return () => {
    hoverListeners.delete(listener);
    if (!hoverListeners.size) {
      hoverMedia.forEach(media => removeMediaQueryChangeListener(media, refreshHover));
      hoverMedia = [];
      hoverSupported = undefined;
    }
  };
}
const useSupportsHoverPointer = () =>
  useSyncExternalStore(
    subscribeHover,
    () => hoverSupported ?? supportsHoverPointer(),
    () => false
  );

const subscribeNone = () => () => {};

// 未命中的元素只需要跟踪悬停归属。拖动中的起点要存活到同一指针结束。
const ArrowConnectPointGroup = memo((props: ArrowConnectPointGroupProps) => {
  const store = useBoardState().connectPointOwnerStore;
  const isOwner = useSyncExternalStore(
    store?.subscribe ?? subscribeNone,
    () => store?.getOwner() === props.element.id,
    () => false
  );
  const [dragging, setDragging] = useState(false);
  if (!props.isSelected && !isOwner && !dragging) return null;
  return <ActiveConnectPoints {...props} dragging={dragging} setDragging={setDragging} />;
});

function ActiveConnectPoints({
  element,
  points,
  isSelected,
  disabled = false,
  onReleaseInSpace,
  dragging,
  setDragging,
}: ArrowConnectPointGroupProps & { dragging: boolean; setDragging: (value: boolean) => void }) {
  const elementId = element.id;
  const store = useBoardState().connectPointOwnerStore;
  const supportsHover = useSupportsHoverPointer();
  const overlayRef = useContext(ArrowConnectPointOverlayContext);
  const { isPresentationMode } = usePresentationState();
  const board = useBoard();
  const isolated = useContext(StaticSelectionContext);
  const subscribeSelection = useMemoizedFn((listener: () => void) => {
    board.on("selection:change", listener);
    return () => board.off("selection:change", listener);
  });
  const hasSelectedArrow = useSyncExternalStore(
    subscribeSelection,
    () => !isolated && board.selection.selectedElements.some(element => element.type === "arrow"),
    () => false
  );
  const isConnectPointDisabled = disabled || isPresentationMode;
  const dragCount = useRef(0);
  const hoverCountRef = useRef(0);
  const handlePointPointerEnter = useMemoizedFn(() => {
    hoverCountRef.current += 1;
    store?.lock(elementId);
  });

  const handlePointPointerLeave = useMemoizedFn(() => {
    hoverCountRef.current = Math.max(0, hoverCountRef.current - 1);
    if (hoverCountRef.current === 0 && !dragCount.current) {
      store?.unlock(elementId);
    }
  });

  const handleConnectStart = useMemoizedFn(() => {
    dragCount.current++;
    setDragging(true);
    store?.lock(elementId);
    return () => {
      if (--dragCount.current) return;
      setDragging(false);
      if (!hoverCountRef.current) store?.unlock(elementId);
    };
  });

  useEffect(() => {
    if (dragging || (supportsHover && !isConnectPointDisabled && !hasSelectedArrow)) return;
    hoverCountRef.current = 0;
    store?.unlock(elementId);
  }, [elementId, dragging, supportsHover, isConnectPointDisabled, hasSelectedArrow, store]);
  useEffect(() => () => store?.unlock(elementId), [elementId, store]);

  const showConnectPoints =
    !isPresentationMode &&
    (isSelected || (supportsHover && (dragging || (!isConnectPointDisabled && !hasSelectedArrow))));
  const overlayContainer = overlayRef?.current ?? null;
  const rotation = overlayContainer ? board.getRotation(element) : 0;
  const connectPointNodes = showConnectPoints
    ? points.map(item => {
        // 触控拖动通常从对象中心起手，保留边缘连接点供显式连线。
        if (board.document?.touchControls && item.connectId === ARROW_CONNECT_ID.CENTER)
          return null;
        const point = rotation
          ? rotatePoint(
              item.point,
              {
                x: element.x + element.width / 2,
                y: element.y + element.height / 2,
              },
              rotation
            )
          : item.point;
        return (
          <ArrowConnectPoint
            key={`${element.id}-${item.connectId}`}
            element={element}
            connectId={item.connectId}
            x={point.x}
            y={point.y}
            r={ARROW_CONNECT_POINT_RADIUS}
            fill={ARROW_CONNECT_POINT_FILL}
            onConnectStart={handleConnectStart}
            onReleaseInSpace={onReleaseInSpace}
            onPointerEnter={handlePointPointerEnter}
            onPointerLeave={handlePointPointerLeave}
          />
        );
      })
    : null;

  return (
    <>
      {connectPointNodes &&
        (overlayContainer ? createPortal(connectPointNodes, overlayContainer) : connectPointNodes)}
    </>
  );
}

export default ArrowConnectPointGroup;

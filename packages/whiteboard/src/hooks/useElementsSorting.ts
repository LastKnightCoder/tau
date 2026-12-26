import { useMemo, useRef } from "react";
import { BoardElement, Selection } from "../types";
import { isInteriorConnectElement } from "../utils/ConnectPointUtil";

type ElementsSortingResult = {
  centerConnectArrows: BoardElement[];
  noneCenterConnectArrows: BoardElement[];
  centerConnectAndSelectedArrows: BoardElement[];
  isolateStaticSelection: boolean;
};

type RootLayerCache = {
  childrenRef: BoardElement[];
  rootOrderIndex: Map<string, number>;
  isInteriorById: Map<string, boolean>;
  promotedSelectedRootIds: Set<string>;
  centerConnectArrows: BoardElement[];
  noneCenterConnectArrows: BoardElement[];
  centerConnectAndSelectedArrows: BoardElement[];
};

type SelectionInfo = {
  selectedRootIds: Set<string>;
  hasNestedSelection: boolean;
};

// "中心连接"语义扩展为"端点落在图形 bbox 内部"：包含 center 以及自定义连接点中
// u、v 均严格处于 (0,1) 的内部点。这类箭头端点会被图形遮挡，需放在底层渲染。
const isCenterConnectElement = isInteriorConnectElement;

const shouldPromoteSelectedRootElement = (element: BoardElement, isInterior: boolean) => {
  return element.type === "arrow" || isInterior;
};

const isSameIdSet = (left: Set<string>, right: Set<string>) => {
  if (left.size !== right.size) return false;
  for (const id of left) {
    if (!right.has(id)) return false;
  }
  return true;
};

const removeById = (elements: BoardElement[], id: string) => {
  const index = elements.findIndex(element => element.id === id);
  if (index < 0) return elements;
  const next = elements.slice();
  next.splice(index, 1);
  return next;
};

const insertByRootOrder = (
  elements: BoardElement[],
  element: BoardElement,
  rootOrderIndex: Map<string, number>
) => {
  if (elements.some(item => item.id === element.id)) {
    return elements;
  }

  const targetOrder = rootOrderIndex.get(element.id) ?? Number.MAX_SAFE_INTEGER;
  let insertIndex = elements.length;

  for (let i = 0; i < elements.length; i++) {
    const currentOrder = rootOrderIndex.get(elements[i].id) ?? Number.MAX_SAFE_INTEGER;
    if (currentOrder > targetOrder) {
      insertIndex = i;
      break;
    }
  }

  const next = elements.slice();
  next.splice(insertIndex, 0, element);
  return next;
};

const collectSelectionInfo = (
  selectedElements: BoardElement[],
  rootOrderIndex: Map<string, number>
): SelectionInfo => {
  const selectedRootIds = new Set<string>();
  let hasNestedSelection = false;

  selectedElements.forEach(selectedElement => {
    const id = selectedElement?.id;
    if (!id) {
      return;
    }
    if (rootOrderIndex.has(id)) {
      selectedRootIds.add(id);
    } else {
      hasNestedSelection = true;
    }
  });

  return {
    selectedRootIds,
    hasNestedSelection,
  };
};

const buildRootLayerCache = (
  children: BoardElement[],
  selectedRootIds: Set<string>,
  rootOrderIndex: Map<string, number>
): RootLayerCache => {
  const isInteriorById = new Map<string, boolean>();
  const centerConnectArrows: BoardElement[] = [];
  const noneCenterConnectArrows: BoardElement[] = [];
  const centerConnectAndSelectedArrows: BoardElement[] = [];

  const promotedSelectedRootIds = new Set<string>();
  children.forEach(element => {
    const isInterior = isCenterConnectElement(element);
    isInteriorById.set(element.id, isInterior);

    const isSelected = selectedRootIds.has(element.id);
    const shouldPromoteSelected =
      isSelected && shouldPromoteSelectedRootElement(element, isInterior);
    if (shouldPromoteSelected) {
      promotedSelectedRootIds.add(element.id);
      centerConnectAndSelectedArrows.push(element);
      return;
    }
    if (isInterior) {
      centerConnectArrows.push(element);
    } else {
      noneCenterConnectArrows.push(element);
    }
  });

  return {
    childrenRef: children,
    rootOrderIndex,
    isInteriorById,
    promotedSelectedRootIds,
    centerConnectArrows,
    noneCenterConnectArrows,
    centerConnectAndSelectedArrows,
  };
};

/** 几何修改通常不改变根顺序和分层。只替换发生变化的层，保留其他层的可见集合。 */
function replaceLayerElements(
  cache: RootLayerCache,
  children: BoardElement[]
): RootLayerCache | undefined {
  if (cache.childrenRef.length !== children.length) return;
  let behind: BoardElement[] | undefined;
  let main: BoardElement[] | undefined;
  let front: BoardElement[] | undefined;
  let behindIndex = 0,
    mainIndex = 0,
    frontIndex = 0;
  for (let index = 0; index < children.length; index++) {
    const previous = cache.childrenRef[index],
      element = children[index];
    if (
      previous !== element &&
      (previous.id !== element.id ||
        previous.type !== element.type ||
        isCenterConnectElement(element) !== cache.isInteriorById.get(element.id))
    )
      return;
    if (cache.noneCenterConnectArrows[mainIndex] === previous) {
      if (previous !== element)
        (main ??= cache.noneCenterConnectArrows.slice())[mainIndex] = element;
      mainIndex++;
    } else if (cache.centerConnectArrows[behindIndex] === previous) {
      if (previous !== element)
        (behind ??= cache.centerConnectArrows.slice())[behindIndex] = element;
      behindIndex++;
    } else if (cache.centerConnectAndSelectedArrows[frontIndex] === previous) {
      if (previous !== element)
        (front ??= cache.centerConnectAndSelectedArrows.slice())[frontIndex] = element;
      frontIndex++;
    } else return;
  }
  return {
    ...cache,
    childrenRef: children,
    centerConnectArrows: behind ?? cache.centerConnectArrows,
    noneCenterConnectArrows: main ?? cache.noneCenterConnectArrows,
    centerConnectAndSelectedArrows: front ?? cache.centerConnectAndSelectedArrows,
  };
}

const updateRootLayerCacheBySelection = (
  cache: RootLayerCache,
  nextSelectedRootIds: Set<string>
): RootLayerCache => {
  const nextPromotedSelectedRootIds = new Set<string>();
  nextSelectedRootIds.forEach(id => {
    const index = cache.rootOrderIndex.get(id);
    if (index === undefined) return;
    const element = cache.childrenRef[index];
    const isInterior = cache.isInteriorById.get(id) ?? false;
    if (shouldPromoteSelectedRootElement(element, isInterior)) {
      nextPromotedSelectedRootIds.add(id);
    }
  });

  if (isSameIdSet(cache.promotedSelectedRootIds, nextPromotedSelectedRootIds)) {
    return cache;
  }

  let centerConnectArrows = cache.centerConnectArrows;
  let noneCenterConnectArrows = cache.noneCenterConnectArrows;
  let centerConnectAndSelectedArrows = cache.centerConnectAndSelectedArrows;

  cache.promotedSelectedRootIds.forEach(id => {
    if (nextPromotedSelectedRootIds.has(id)) return;
    const index = cache.rootOrderIndex.get(id);
    if (index === undefined) return;
    const element = cache.childrenRef[index];
    centerConnectAndSelectedArrows = removeById(centerConnectAndSelectedArrows, id);
    if (cache.isInteriorById.get(id)) {
      centerConnectArrows = insertByRootOrder(centerConnectArrows, element, cache.rootOrderIndex);
    } else {
      noneCenterConnectArrows = insertByRootOrder(
        noneCenterConnectArrows,
        element,
        cache.rootOrderIndex
      );
    }
  });

  nextPromotedSelectedRootIds.forEach(id => {
    if (cache.promotedSelectedRootIds.has(id)) return;
    const index = cache.rootOrderIndex.get(id);
    if (index === undefined) return;
    const element = cache.childrenRef[index];
    centerConnectAndSelectedArrows = insertByRootOrder(
      centerConnectAndSelectedArrows,
      element,
      cache.rootOrderIndex
    );
    if (cache.isInteriorById.get(id)) {
      centerConnectArrows = removeById(centerConnectArrows, id);
    } else {
      noneCenterConnectArrows = removeById(noneCenterConnectArrows, id);
    }
  });

  return {
    ...cache,
    promotedSelectedRootIds: nextPromotedSelectedRootIds,
    centerConnectArrows,
    noneCenterConnectArrows,
    centerConnectAndSelectedArrows,
  };
};

/**
 * 对元素进行分组和排序的 hook
 * 渲染顺序（从下到上）：
 * 1. 中心连接且未选中的箭头（最底层）
 * 2. 非中心连接的元素（中间层）
 * 3. 交互层元素（优先放置选中元素，确保箭头/连接点交互置顶）
 */
const useElementsSorting = (children: BoardElement[], selection: Selection, plainInk = false) => {
  const cacheRef = useRef<RootLayerCache | null>(null);

  return useMemo<ElementsSortingResult>(() => {
    if (plainInk) {
      cacheRef.current = null;
      return {
        centerConnectArrows: [],
        noneCenterConnectArrows: children,
        centerConnectAndSelectedArrows: [],
        isolateStaticSelection: !selection.selectedElements.length,
      };
    }
    const previousCache = cacheRef.current;
    const reusable =
      previousCache &&
      (previousCache.childrenRef === children
        ? previousCache
        : replaceLayerElements(previousCache, children));
    const rootOrderIndex =
      reusable?.rootOrderIndex ?? new Map(children.map((node, i) => [node.id, i]));
    const selectionInfo = collectSelectionInfo(selection.selectedElements, rootOrderIndex);
    const nextCache = reusable
      ? updateRootLayerCacheBySelection(reusable, selectionInfo.selectedRootIds)
      : buildRootLayerCache(children, selectionInfo.selectedRootIds, rootOrderIndex);
    cacheRef.current = nextCache;
    const hasNonPromotedRootSelection = Array.from(selectionInfo.selectedRootIds).some(
      id => !nextCache.promotedSelectedRootIds.has(id)
    );

    return {
      centerConnectArrows: nextCache.centerConnectArrows,
      noneCenterConnectArrows: nextCache.noneCenterConnectArrows,
      centerConnectAndSelectedArrows: nextCache.centerConnectAndSelectedArrows,
      isolateStaticSelection: !selectionInfo.hasNestedSelection && !hasNonPromotedRootSelection,
    };
  }, [children, selection.selectedElements, plainInk]);
};

export default useElementsSorting;

import { useMemo } from "react";
import { create } from "zustand";
import { serializeEntityLocation, type EntityLocation } from "@/entity/locate";
import { getDatabaseConnection, getWindowReadConnection } from "@/services/command-context";
import useSettingStore from "@/stores/useSettingStore";
import { isMainWindow } from "@/utils/window-role";

export type PinnedContentKind =
  | "card"
  | "article"
  | "project-item"
  | "diary-moment"
  | "plugin-entity"
  | "video-note-item"
  | "audio-note-item";

const PINNABLE_KINDS = new Set<string>([
  "card",
  "article",
  "project-item",
  "diary-moment",
  "plugin-entity",
  "video-note-item",
  "audio-note-item",
]);

export function isPinnableContentKind(value: string): value is PinnedContentKind {
  return PINNABLE_KINDS.has(value);
}

export type PinEntranceSource = "preview" | "search" | "dock";

export interface PinOriginRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PinContentRequest {
  contentId: number;
  kind: PinnedContentKind;
  refId: number;
  title?: string;
  at?: EntityLocation | string;
  source?: PinEntranceSource;
  originRect?: PinOriginRect | null;
  /** 可选正文创建时间（如插件文字装饰解码 contentRef 得到），用于核对正文身份 */
  expectedContentCreatedAt?: number;
  /** 可选覆盖数据库上下文（单测用；生产环境自动取当前主库与连接代次） */
  databaseName?: string;
  connectionId?: string;
}

export interface PinnedCardEntry {
  contentId: number;
  kind: PinnedContentKind;
  refId: number;
  databaseName: string;
  connectionId?: string;
  expectedContentCreatedAt?: number;
  title: string;
  titleResolved: boolean;
  at?: string;
  locationRequestId?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  zIndex: number;
  collapsed: boolean;
  missing: boolean;
  entrance: PinEntranceSource;
  originRect?: PinOriginRect | null;
  focusNonce: number;
  createdNonce: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export const DEFAULT_PINNED_WIDTH = 380;
export const DEFAULT_PINNED_HEIGHT = 320;
export const MIN_PINNED_WIDTH = 290;
export const MIN_PINNED_HEIGHT = 200;
export const COLLAPSED_PINNED_HEIGHT = 40;

const EDGE_MARGIN = 12;
const TOP_SAFE_MARGIN = 52;
const CASCADE_STEP_X = -34;
const CASCADE_STEP_Y = 34;

function defaultViewport(): ViewportSize {
  if (typeof window === "undefined") return { width: 1280, height: 800 };
  return { width: window.innerWidth, height: window.innerHeight };
}

export function snapshotOriginRect(rect?: DOMRect | PinOriginRect | null): PinOriginRect | null {
  if (!rect) return null;
  return {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
  };
}

function normalizeAt(at?: EntityLocation | string): string | undefined {
  if (!at) return undefined;
  return typeof at === "string" ? at : serializeEntityLocation(at);
}

export function clampCardDimensions(
  width: number,
  height: number,
  viewport: ViewportSize
): { width: number; height: number } {
  const maxWidth = Math.max(MIN_PINNED_WIDTH, viewport.width - EDGE_MARGIN * 2);
  const maxHeight = Math.max(MIN_PINNED_HEIGHT, viewport.height - TOP_SAFE_MARGIN - EDGE_MARGIN);
  return {
    width: Math.round(Math.max(MIN_PINNED_WIDTH, Math.min(width, maxWidth))),
    height: Math.round(Math.max(MIN_PINNED_HEIGHT, Math.min(height, maxHeight))),
  };
}

export function clampCardPosition(
  x: number,
  y: number,
  width: number,
  height: number,
  viewport: ViewportSize,
  collapsed = false
): { x: number; y: number } {
  const effectiveHeight = collapsed ? COLLAPSED_PINNED_HEIGHT : height;
  const maxX = Math.max(EDGE_MARGIN, viewport.width - width - EDGE_MARGIN);
  const maxY = Math.max(TOP_SAFE_MARGIN, viewport.height - effectiveHeight - EDGE_MARGIN);
  return {
    x: Math.round(Math.max(EDGE_MARGIN, Math.min(x, maxX))),
    y: Math.round(Math.max(TOP_SAFE_MARGIN, Math.min(y, maxY))),
  };
}

function slotPosition(
  index: number,
  width: number,
  height: number,
  viewport: ViewportSize
): { x: number; y: number } {
  const baseX = Math.max(EDGE_MARGIN, viewport.width - width - 24);
  const baseY = TOP_SAFE_MARGIN + 10;
  const usableHeight = Math.max(CASCADE_STEP_Y, viewport.height - height - EDGE_MARGIN - baseY);
  const rowsPerBand = Math.max(3, Math.min(6, Math.floor(usableHeight / CASCADE_STEP_Y) + 1));
  const band = Math.floor(index / rowsPerBand);
  const row = index % rowsPerBand;
  const bandOffsetX = band * -88;
  const bandOffsetY = (band % 2) * 18;
  return clampCardPosition(
    baseX + row * CASCADE_STEP_X + bandOffsetX,
    baseY + row * CASCADE_STEP_Y + bandOffsetY,
    width,
    height,
    viewport
  );
}

export function computeNextSlot(
  existing: readonly PinnedCardEntry[],
  width: number,
  height: number,
  viewport: ViewportSize
): { x: number; y: number } {
  const maxAttempts = Math.max(18, existing.length + 8);
  for (let i = 0; i < maxAttempts; i++) {
    const candidate = slotPosition(existing.length + i, width, height, viewport);
    const overlaps = existing.some(
      card => Math.abs(card.x - candidate.x) < 22 && Math.abs(card.y - candidate.y) < 22
    );
    if (!overlaps) return candidate;
  }
  return slotPosition(existing.length, width, height, viewport);
}

interface PinnedCardsState {
  cards: PinnedCardEntry[];
  /** 仅在成员集合增删或清空时变化，供外部轻订阅（拖拽/缩放不触发通知） */
  pinnedIds: ReadonlySet<number>;
  topZ: number;
  nonce: number;
  arrangeNonce: number;
  pin: (
    request: PinContentRequest,
    viewport?: ViewportSize
  ) => { card: PinnedCardEntry; deduplicated: boolean } | null;
  locate: (contentId: number, viewport?: ViewportSize) => void;
  unpin: (
    contentId: number,
    expected?: number | { createdNonce?: number; focusNonce?: number }
  ) => boolean;
  bringToFront: (contentId: number) => void;
  move: (contentId: number, x: number, y: number, viewport?: ViewportSize) => void;
  resize: (contentId: number, width: number, height: number, viewport?: ViewportSize) => void;
  toggleCollapse: (contentId: number, viewport?: ViewportSize) => void;
  setAllCollapsed: (collapsed: boolean, viewport?: ViewportSize) => void;
  arrangeAll: (viewport?: ViewportSize) => void;
  clampAllToViewport: (viewport?: ViewportSize) => void;
  updateTitle: (contentId: number, title: string, expectedCreatedNonce?: number) => void;
  markMissing: (contentId: number, missing: boolean, expectedCreatedNonce?: number) => void;
  clearAll: () => void;
}

const EMPTY_IDS: ReadonlySet<number> = new Set();

function buildPinnedIds(cards: readonly PinnedCardEntry[]): ReadonlySet<number> {
  return cards.length ? new Set(cards.map(card => card.contentId)) : EMPTY_IDS;
}

export const usePinnedCardsStore = create<PinnedCardsState>((set, get) => ({
  cards: [],
  pinnedIds: EMPTY_IDS,
  topZ: 1,
  nonce: 0,
  arrangeNonce: 0,

  locate: (contentId, viewport = defaultViewport()) =>
    set(state => {
      const target = state.cards.find(card => card.contentId === contentId);
      if (!target) return state;
      const nonce = state.nonce + 1;
      const topZ = state.topZ + 1;
      const position = clampCardPosition(
        target.x,
        target.y,
        target.width,
        target.height,
        viewport,
        false
      );
      return {
        nonce,
        topZ,
        cards: state.cards.map(card =>
          card === target
            ? { ...card, ...position, collapsed: false, zIndex: topZ, focusNonce: nonce }
            : card
        ),
      };
    }),

  pin: (request, viewport = defaultViewport()) => {
    if (
      !Number.isSafeInteger(request.contentId) ||
      request.contentId <= 0 ||
      !Number.isSafeInteger(request.refId) ||
      request.refId <= 0 ||
      !isPinnableContentKind(request.kind)
    ) {
      return null;
    }

    const databaseName =
      request.databaseName ?? useSettingStore.getState().setting.database.active ?? "";
    const connectionId =
      request.connectionId ??
      getWindowReadConnection(databaseName)?.connectionId ??
      (databaseName ? getDatabaseConnection(databaseName)?.connectionId : undefined);
    const serializedAt = normalizeAt(request.at);

    const state = get();
    const existing = state.cards.find(card => card.contentId === request.contentId);
    const nextZ = state.topZ + 1;
    const nextNonce = state.nonce + 1;

    if (existing) {
      const clamped = clampCardPosition(
        existing.x,
        existing.y,
        existing.width,
        existing.height,
        viewport,
        false
      );
      // 原宿主已失效时（无论同宿主恢复还是换宿主重绑），均允许重建实例并重新校验加载
      const rebindHost = existing.missing;

      const updated: PinnedCardEntry = rebindHost
        ? {
            ...existing,
            kind: request.kind,
            refId: request.refId,
            databaseName,
            connectionId,
            expectedContentCreatedAt:
              request.expectedContentCreatedAt ?? existing.expectedContentCreatedAt,
            titleResolved: false,
            title: request.title?.trim() || existing.title,
            at: serializedAt,
            locationRequestId: serializedAt ? `pin-${nextNonce}` : undefined,
            collapsed: false,
            missing: false,
            x: clamped.x,
            y: clamped.y,
            zIndex: nextZ,
            focusNonce: nextNonce,
            createdNonce: nextNonce,
          }
        : {
            ...existing,
            collapsed: false,
            x: clamped.x,
            y: clamped.y,
            zIndex: nextZ,
            focusNonce: nextNonce,
            expectedContentCreatedAt:
              existing.expectedContentCreatedAt ?? request.expectedContentCreatedAt,
            ...(!existing.titleResolved && !existing.title && request.title?.trim()
              ? { title: request.title.trim() }
              : {}),
            ...(serializedAt ? { at: serializedAt, locationRequestId: `pin-${nextNonce}` } : {}),
          };
      set({
        topZ: nextZ,
        nonce: nextNonce,
        cards: state.cards.map(card => (card.contentId === request.contentId ? updated : card)),
      });
      return { card: updated, deduplicated: true };
    }

    const { width, height } = clampCardDimensions(
      DEFAULT_PINNED_WIDTH,
      DEFAULT_PINNED_HEIGHT,
      viewport
    );
    const entrance = request.source ?? "preview";
    const position =
      entrance === "preview" && request.originRect
        ? clampCardPosition(
            request.originRect.left,
            request.originRect.top,
            width,
            height,
            viewport
          )
        : computeNextSlot(state.cards, width, height, viewport);

    const created: PinnedCardEntry = {
      contentId: request.contentId,
      kind: request.kind,
      refId: request.refId,
      databaseName,
      connectionId,
      expectedContentCreatedAt: request.expectedContentCreatedAt,
      title: request.title?.trim() ?? "",
      titleResolved: false,
      at: serializedAt,
      locationRequestId: serializedAt ? `pin-${nextNonce}` : undefined,
      x: position.x,
      y: position.y,
      width,
      height,
      zIndex: nextZ,
      collapsed: false,
      missing: false,
      entrance,
      originRect: request.originRect ?? null,
      focusNonce: 0,
      createdNonce: nextNonce,
    };

    const nextCards = [...state.cards, created];
    set({
      topZ: nextZ,
      nonce: nextNonce,
      cards: nextCards,
      pinnedIds: buildPinnedIds(nextCards),
    });
    return { card: created, deduplicated: false };
  },

  unpin: (contentId, expected) => {
    let removed = false;
    set(state => {
      const target = state.cards.find(card => card.contentId === contentId);
      if (!target) return state;
      const expectedCreatedNonce = typeof expected === "number" ? expected : expected?.createdNonce;
      const expectedFocusNonce =
        typeof expected === "object" && expected !== null ? expected.focusNonce : undefined;
      if (expectedCreatedNonce !== undefined && target.createdNonce !== expectedCreatedNonce) {
        return state;
      }
      if (expectedFocusNonce !== undefined && target.focusNonce !== expectedFocusNonce) {
        return state;
      }
      removed = true;
      const nextCards = state.cards.filter(card => card.contentId !== contentId);
      return {
        cards: nextCards,
        pinnedIds: buildPinnedIds(nextCards),
      };
    });
    return removed;
  },

  bringToFront: contentId =>
    set(state => {
      const target = state.cards.find(card => card.contentId === contentId);
      if (!target || target.zIndex === state.topZ) return state;
      const nextZ = state.topZ + 1;
      return {
        topZ: nextZ,
        cards: state.cards.map(card =>
          card.contentId === contentId ? { ...card, zIndex: nextZ } : card
        ),
      };
    }),

  move: (contentId, x, y, viewport = defaultViewport()) =>
    set(state => {
      const target = state.cards.find(card => card.contentId === contentId);
      if (!target) return state;
      const clamped = clampCardPosition(
        x,
        y,
        target.width,
        target.height,
        viewport,
        target.collapsed
      );
      if (clamped.x === target.x && clamped.y === target.y) return state;
      return {
        cards: state.cards.map(card =>
          card.contentId === contentId ? { ...card, x: clamped.x, y: clamped.y } : card
        ),
      };
    }),

  resize: (contentId, width, height, viewport = defaultViewport()) =>
    set(state => {
      const target = state.cards.find(card => card.contentId === contentId);
      if (!target) return state;
      const maxWidth = Math.max(MIN_PINNED_WIDTH, viewport.width - target.x - EDGE_MARGIN);
      const maxHeight = Math.max(MIN_PINNED_HEIGHT, viewport.height - target.y - EDGE_MARGIN);
      const nextW = Math.round(Math.max(MIN_PINNED_WIDTH, Math.min(width, maxWidth)));
      const nextH = Math.round(Math.max(MIN_PINNED_HEIGHT, Math.min(height, maxHeight)));
      if (nextW === target.width && nextH === target.height) return state;
      return {
        cards: state.cards.map(card =>
          card.contentId === contentId ? { ...card, width: nextW, height: nextH } : card
        ),
      };
    }),

  toggleCollapse: (contentId, viewport = defaultViewport()) =>
    set(state => ({
      cards: state.cards.map(card => {
        if (card.contentId !== contentId) return card;
        const nextCollapsed = !card.collapsed;
        if (nextCollapsed) return { ...card, collapsed: true };
        const clamped = clampCardPosition(card.x, card.y, card.width, card.height, viewport, false);
        return { ...card, collapsed: false, x: clamped.x, y: clamped.y };
      }),
    })),

  setAllCollapsed: (collapsed, viewport = defaultViewport()) =>
    set(state => ({
      cards: state.cards.map(card => {
        if (card.collapsed === collapsed) return card;
        if (collapsed) return { ...card, collapsed: true };
        const clamped = clampCardPosition(card.x, card.y, card.width, card.height, viewport, false);
        return { ...card, collapsed: false, x: clamped.x, y: clamped.y };
      }),
    })),

  arrangeAll: (viewport = defaultViewport()) =>
    set(state => {
      if (!state.cards.length) return state;
      const { width, height } = clampCardDimensions(364, 300, viewport);
      let nextZ = state.topZ;
      const ordered = [...state.cards].sort((a, b) => a.zIndex - b.zIndex);
      const positions = new Map<number, { x: number; y: number; zIndex: number }>();
      ordered.forEach((card, index) => {
        const pos = slotPosition(index, width, height, viewport);
        nextZ += 1;
        positions.set(card.contentId, { ...pos, zIndex: nextZ });
      });
      return {
        topZ: nextZ,
        arrangeNonce: state.arrangeNonce + 1,
        cards: state.cards.map(card => {
          const next = positions.get(card.contentId);
          return next
            ? {
                ...card,
                collapsed: false,
                width,
                height,
                x: next.x,
                y: next.y,
                zIndex: next.zIndex,
              }
            : card;
        }),
      };
    }),

  clampAllToViewport: (viewport = defaultViewport()) =>
    set(state => {
      if (!state.cards.length) return state;
      let changed = false;
      const nextCards = state.cards.map(card => {
        const dims = clampCardDimensions(card.width, card.height, viewport);
        const pos = clampCardPosition(
          card.x,
          card.y,
          dims.width,
          dims.height,
          viewport,
          card.collapsed
        );
        if (
          dims.width === card.width &&
          dims.height === card.height &&
          pos.x === card.x &&
          pos.y === card.y
        ) {
          return card;
        }
        changed = true;
        return { ...card, ...dims, ...pos };
      });
      return changed ? { cards: nextCards } : state;
    }),

  updateTitle: (contentId, title, expectedCreatedNonce) =>
    set(state => {
      const target = state.cards.find(card => card.contentId === contentId);
      if (!target || (target.titleResolved && target.title === title)) return state;
      if (expectedCreatedNonce !== undefined && target.createdNonce !== expectedCreatedNonce) {
        return state;
      }
      return {
        cards: state.cards.map(card =>
          card.contentId === contentId ? { ...card, title, titleResolved: true } : card
        ),
      };
    }),

  markMissing: (contentId, missing, expectedCreatedNonce) =>
    set(state => {
      const target = state.cards.find(card => card.contentId === contentId);
      if (!target || target.missing === missing) return state;
      if (expectedCreatedNonce !== undefined && target.createdNonce !== expectedCreatedNonce) {
        return state;
      }
      return {
        cards: state.cards.map(card =>
          card.contentId === contentId ? { ...card, missing } : card
        ),
      };
    }),

  clearAll: () =>
    set(state => {
      if (!state.cards.length && state.topZ === 1 && state.arrangeNonce === 0) return state;
      return { cards: [], pinnedIds: EMPTY_IDS, topZ: 1, arrangeNonce: 0 };
    }),
}));

/** 跨域窄接口：在主窗口中将内容钉在页面上方 */
export function pinContent(request: PinContentRequest) {
  if (!isMainWindow()) return null;
  return usePinnedCardsStore.getState().pin(request);
}

/** 跨域窄接口：清空全部浮卡（切库 / 连接重连） */
export function clearPinnedCards() {
  usePinnedCardsStore.getState().clearAll();
}

/** 跨域窄接口：仅订阅单个 contentId 是否已钉（拖拽/缩放不触发重渲染） */
export function useIsContentPinned(contentId: number | undefined): boolean {
  return usePinnedCardsStore(state =>
    contentId !== undefined && contentId > 0 ? state.pinnedIds.has(contentId) : false
  );
}

/** 跨域窄接口：订阅已钉 contentId 集合（仅增删时变化，拖拽/缩放不触发重渲染） */
export function usePinnedContentIds(): ReadonlySet<number> {
  return usePinnedCardsStore(state => state.pinnedIds);
}

/** 按成员集合变化订阅有序 contentId 数组，供 Host 隔离卡片间渲染 */
export function usePinnedCardIdList(): number[] {
  const pinnedIds = usePinnedCardsStore(state => state.pinnedIds);
  return useMemo(() => [...pinnedIds], [pinnedIds]);
}

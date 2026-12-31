import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { ArrowUpRight, ChevronDown, Lock, Minus, PanelRight, RotateCw, X } from "lucide-react";
import type { Descendant } from "slate";
import type { EditorRef } from "@tau/editor";
import { Button, ErrorBoundary, FadeScroll, Loading, cn, toast } from "@tau/ui";
import { CollaborativeTitleField } from "@/components/CollaborativeTitle";
import ContentEditor from "@/components/ContentEditor";
import { EditorBottomSpace } from "@/components/EditorBottomSpace";
import { createDomFindSource } from "@/components/GlobalFindBar/domFind";
import { useFindSource } from "@/components/GlobalFindBar/findOwner";
import { getContentById } from "@/commands";
import { getAudioNoteItemById } from "@/commands/audio-notes";
import { locatePluginEntity } from "@/commands/plugin-entities";
import { getVideoNoteItemById } from "@/commands/video-note-item";
import { off, on } from "@/electron";
import { parseEntityLocation } from "@/entity/locate";
import {
  DOCK_CONTENT_DRIVERS,
  type DockContentKind,
  type DocumentDriver,
  type EditorDocument,
} from "@/features/editor-window/documentDrivers";
import { useEditorDocument } from "@/features/editor-window/useEditorDocument";
import { isDockContentKind, openContentInDock } from "@/features/content-dock/openInDock";
import useCollaborationDocument from "@/hooks/useCollaborationDocument";
import useContentSession from "@/hooks/useContentSession";
import { useDatabaseConnectionId } from "@/hooks/useDatabaseCommands";
import { useActiveDatabaseQuery } from "@/hooks/useDatabaseQuery";
import { pluginEntityDetailKey } from "@/services/plugin-entity-kinds";
import { queryClient } from "@/queryClient";
import {
  bindDatabaseCommands,
  getWindowReadConnection,
  subscribeWindowReads,
} from "@/services/command-context";
import { isMediaNoteItemKind, openEntity, openMediaNoteItem } from "@/services/open-content";
import {
  COLLAPSED_PINNED_HEIGHT,
  usePinnedCardsStore,
  type PinnedCardEntry,
} from "@/services/pinned-cards";
import useSettingStore from "@/stores/useSettingStore";
import {
  defaultArticleEventBus,
  defaultCardEventBus,
  defaultProjectItemEventBus,
} from "@/utils/event-bus";
import { isMainWindow } from "@/utils/window-role";
import { usePinnedCardsI18n } from "./i18n";
import { usePinnedKindMeta } from "./pinnedCardMeta";

type CardAvailability = "loading" | "ready" | "unavailable";

const MEDIA_NOTE_COMMANDS = {
  getVideoNoteItemById,
  getAudioNoteItemById,
  getContentById,
};

const PLUGIN_ENTITY_COMMANDS = {
  locatePluginEntity,
  getContentById,
};

const ENTITY_QUERY_ROOTS: Record<DockContentKind, string> = {
  card: "cards",
  article: "articles",
  "project-item": "projects",
  "diary-moment": "diary",
};

interface PinnedCardProps {
  card: PinnedCardEntry;
  onSpawnSparks: (rect: { x: number; y: number; width: number; height: number }) => void;
}

const normalizeDb = (name?: string) => (name ?? "").replace(/\.db$/, "");

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** 提取无标题实体的纯文本摘要，达到字符上限即提前终止遍历，避免长文全文扫描 */
function summaryFromNodes(nodes: readonly Descendant[] | undefined, maxChars = 24): string {
  if (!nodes?.length) return "";
  let out = "";
  let pendingSpace = false;
  const walk = (list: readonly unknown[]) => {
    for (const node of list) {
      if (out.length > maxChars) return;
      if (!node || typeof node !== "object") continue;
      if ("text" in node && typeof (node as { text?: unknown }).text === "string") {
        const chunk = (node as { text: string }).text.replace(/\s+/g, " ");
        const trimmed = out.length === 0 ? chunk.trimStart() : chunk;
        if (!trimmed) {
          if (out.length > 0 && chunk.length > 0) pendingSpace = true;
          continue;
        }
        if (pendingSpace && !trimmed.startsWith(" ")) {
          out += " ";
        }
        pendingSpace = false;
        out += trimmed;
        if (out.length > maxChars) return;
      } else if ("children" in node && Array.isArray((node as { children?: unknown }).children)) {
        const prevLen = out.length;
        walk((node as { children: unknown[] }).children);
        if (out.length > prevLen) pendingSpace = true;
      }
    }
  };
  walk(nodes);
  const trimmed = out.trim();
  if (!trimmed) return "";
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars).trimEnd()}…` : trimmed;
}

function documentTitle(
  driver: DocumentDriver<unknown, string>,
  doc: EditorDocument,
  overrideNodes?: readonly Descendant[]
): string {
  if (driver.hasTitle) return (doc.title ?? "").trim();
  return (doc.aiTitle ?? "").trim() || summaryFromNodes(overrideNodes ?? doc.content);
}

/** 单卡订阅槽位：按 createdNonce 挂 key，同批次清空重建或宿主重绑不会复用旧 DOM 与退场终态 */
export const PinnedCardSlot = memo(function PinnedCardSlot({
  contentId,
  onSpawnSparks,
}: {
  contentId: number;
  onSpawnSparks: PinnedCardProps["onSpawnSparks"];
}) {
  const card = usePinnedCardsStore(state => state.cards.find(item => item.contentId === contentId));
  if (!card) return null;
  return <PinnedCard key={card.createdNonce} card={card} onSpawnSparks={onSpawnSparks} />;
});

export const PinnedCard = memo(function PinnedCard({ card, onSpawnSparks }: PinnedCardProps) {
  const { t } = usePinnedCardsI18n();
  const bringToFront = usePinnedCardsStore(s => s.bringToFront);
  const move = usePinnedCardsStore(s => s.move);
  const resize = usePinnedCardsStore(s => s.resize);
  const toggleCollapse = usePinnedCardsStore(s => s.toggleCollapse);
  const unpin = usePinnedCardsStore(s => s.unpin);
  const updateTitle = usePinnedCardsStore(s => s.updateTitle);
  const markMissing = usePinnedCardsStore(s => s.markMissing);
  const arrangeNonce = usePinnedCardsStore(s => s.arrangeNonce);

  const activeDatabase = useSettingStore(s => s.setting.database.active);
  const activeConnectionId = useDatabaseConnectionId(activeDatabase);
  const readConnection = useSyncExternalStore(
    subscribeWindowReads,
    () => getWindowReadConnection(activeDatabase || undefined),
    () => undefined
  );
  const hasKnownConnection = Boolean(activeConnectionId || card.connectionId);
  const connectionValid =
    (!card.databaseName || normalizeDb(card.databaseName) === normalizeDb(activeDatabase)) &&
    (!card.connectionId ||
      (Boolean(readConnection) && readConnection?.connectionId === card.connectionId)) &&
    (!hasKnownConnection || Boolean(readConnection));

  const kindMeta = usePinnedKindMeta(card.kind, card.refId);
  const Icon = kindMeta.icon;
  const canDock = isDockContentKind(card.kind) && isMainWindow();

  const cardRef = useRef<HTMLDivElement>(null);
  const bodyFindRef = useRef<HTMLDivElement>(null);
  const closingRef = useRef(false);
  const closeAnimRef = useRef<Animation | null>(null);
  const entranceAnimRef = useRef<Animation | null>(null);
  const arrangeAnimRef = useRef<Animation | null>(null);
  const pointerCleanupRef = useRef<(() => void) | null>(null);
  const prevGeometryRef = useRef({
    x: card.x,
    y: card.y,
    width: card.width,
    height: card.collapsed ? COLLAPSED_PINNED_HEIGHT : card.height,
  });

  const [closing, setClosing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [editing, setEditing] = useState(false);
  const [findActive, setFindActive] = useState(false);
  const [availability, setAvailability] = useState<CardAvailability>("loading");
  const [effectKind, setEffectKind] = useState<"none" | "entrance" | "dedupe">("none");
  const [effectKey, setEffectKey] = useState(0);
  const animatedCreatedRef = useRef(0);
  const animatedFocusRef = useRef(card.focusNonce);
  const seenArrangeRef = useRef(arrangeNonce);
  const spawnSparksRef = useRef(onSpawnSparks);
  spawnSparksRef.current = onSpawnSparks;

  const cancelGeometryAnimations = useCallback(() => {
    entranceAnimRef.current?.cancel();
    entranceAnimRef.current = null;
    arrangeAnimRef.current?.cancel();
    arrangeAnimRef.current = null;
  }, []);

  // 卸载时清理全部进行中的动画与指针监听，防止旧回调触发误删
  useEffect(
    () => () => {
      closingRef.current = false;
      if (closeAnimRef.current) {
        closeAnimRef.current.onfinish = null;
        closeAnimRef.current.oncancel = null;
        closeAnimRef.current.cancel();
        closeAnimRef.current = null;
      }
      cancelGeometryAnimations();
      pointerCleanupRef.current?.();
    },
    [cancelGeometryAnimations]
  );

  // 首次入场动效放在 useLayoutEffect（首帧绘制前启动），消除落点 1 帧闪烁
  useLayoutEffect(() => {
    if (animatedCreatedRef.current === card.createdNonce) return;
    animatedCreatedRef.current = card.createdNonce;
    const el = cardRef.current;
    if (!el || prefersReducedMotion()) return;

    cancelGeometryAnimations();
    if (card.entrance === "search") {
      const fromX = card.originRect ? card.originRect.left : window.innerWidth * 0.35;
      const fromY = card.originRect ? card.originRect.top : 160;
      const anim = el.animate?.(
        [
          {
            opacity: 0,
            transform: `translate3d(${fromX}px, ${fromY}px, 0) scale(0.76) rotate(-2.2deg)`,
          },
          {
            opacity: 1,
            transform: `translate3d(${card.x - 4}px, ${card.y - 6}px, 0) scale(1.03) rotate(0.6deg)`,
            offset: 0.64,
          },
          {
            opacity: 1,
            transform: `translate3d(${card.x}px, ${card.y}px, 0) scale(1) rotate(0deg)`,
          },
        ],
        {
          duration: 460,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        }
      );
      if (anim) {
        entranceAnimRef.current = anim;
        anim.onfinish = () => {
          if (entranceAnimRef.current === anim) entranceAnimRef.current = null;
        };
      }
      setEffectKind("entrance");
      setEffectKey(k => k + 1);
      spawnSparksRef.current({
        x: card.x,
        y: card.y,
        width: card.width,
        height: card.height,
      });
    } else {
      const anim = el.animate?.(
        [
          {
            opacity: 0.72,
            transform: `translate3d(${card.x}px, ${card.y + 4}px, 0) scale(0.97)`,
          },
          {
            opacity: 1,
            transform: `translate3d(${card.x}px, ${card.y}px, 0) scale(1)`,
          },
        ],
        {
          duration: 200,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        }
      );
      if (anim) {
        entranceAnimRef.current = anim;
        anim.onfinish = () => {
          if (entranceAnimRef.current === anim) entranceAnimRef.current = null;
        };
      }
      setEffectKind("entrance");
      setEffectKey(k => k + 1);
    }
    const timer = window.setTimeout(() => setEffectKind("none"), 720);
    return () => window.clearTimeout(timer);
    // 仅在首次创建序号变化时播放一次入场动画
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [card.createdNonce]);

  // 同内容去重定位脉冲（若正处于退场动画中，同步在 layout 阶段取消退场避免误删）
  useLayoutEffect(() => {
    if (card.focusNonce <= 0 || card.focusNonce === animatedFocusRef.current) return;
    animatedFocusRef.current = card.focusNonce;
    if (closingRef.current) {
      closingRef.current = false;
      setClosing(false);
      if (closeAnimRef.current) {
        closeAnimRef.current.onfinish = null;
        closeAnimRef.current.oncancel = null;
        closeAnimRef.current.cancel();
        closeAnimRef.current = null;
      }
    }
    if (prefersReducedMotion()) return;
    setEffectKind("dedupe");
    setEffectKey(k => k + 1);
    const timer = window.setTimeout(() => setEffectKind("none"), 700);
    return () => window.clearTimeout(timer);
  }, [card.focusNonce]);

  // 折叠、退场或连接失效时立即中止手势、清理焦点/查找归属并撤销本卡挂在全局 Portal 的子预览
  useLayoutEffect(() => {
    if (!card.collapsed && !closing && connectionValid) return;
    pointerCleanupRef.current?.();
    setEditing(false);
    setFindActive(false);
    cardRef.current?.dispatchEvent(new CustomEvent("tau:dismiss-portals"));
    const active = document.activeElement;
    if (active instanceof HTMLElement && cardRef.current?.contains(active)) {
      active.blur();
    }
  }, [card.collapsed, closing, connectionValid]);

  useEffect(() => {
    if (availability !== "ready") {
      setFindActive(false);
    }
  }, [availability]);

  // 追踪浮卡及其查找交互链：焦点或点击离开浮卡和查找条后立即释放查找归属
  useEffect(() => {
    if (!findActive) return;
    const releaseIfOutside = (target: EventTarget | null) => {
      if (!(target instanceof Element)) return;
      if (cardRef.current?.contains(target)) return;
      if (target.closest('[data-global-find-ui="true"]')) return;
      setFindActive(false);
      setEditing(false);
    };
    const onFocusIn = (event: FocusEvent) => releaseIfOutside(event.target);
    const onPointerDown = (event: PointerEvent) => releaseIfOutside(event.target);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [findActive]);

  // 整齐排布时用 FLIP 风格 WAAPI 从旧几何平滑过渡到新几何（普通拖拽/缩放零延迟）
  useLayoutEffect(() => {
    const prev = prevGeometryRef.current;
    const nextHeight = card.collapsed ? COLLAPSED_PINNED_HEIGHT : card.height;
    const next = { x: card.x, y: card.y, width: card.width, height: nextHeight };
    prevGeometryRef.current = next;

    if (arrangeNonce === seenArrangeRef.current) return;
    seenArrangeRef.current = arrangeNonce;
    const el = cardRef.current;
    if (!el || prefersReducedMotion() || typeof el.animate !== "function") return;
    if (
      prev.x === next.x &&
      prev.y === next.y &&
      prev.width === next.width &&
      prev.height === next.height
    ) {
      return;
    }
    cancelGeometryAnimations();
    const anim = el.animate(
      [
        {
          transform: `translate3d(${prev.x}px, ${prev.y}px, 0)`,
          width: `${prev.width}px`,
          height: `${prev.height}px`,
        },
        {
          transform: `translate3d(${next.x}px, ${next.y}px, 0)`,
          width: `${next.width}px`,
          height: `${next.height}px`,
        },
      ],
      { duration: 260, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }
    );
    arrangeAnimRef.current = anim;
    anim.onfinish = () => {
      if (arrangeAnimRef.current === anim) arrangeAnimRef.current = null;
    };
  }, [
    arrangeNonce,
    card.x,
    card.y,
    card.width,
    card.height,
    card.collapsed,
    cancelGeometryAnimations,
  ]);

  // 浮卡获焦（及焦点在其查找条交互链中）时以 overlay 优先级向 GlobalFindBar 注册正文查找范围
  const findSource = useMemo(() => createDomFindSource(() => bodyFindRef.current), []);
  useFindSource(
    findSource,
    findActive && !card.collapsed && !closing && connectionValid && availability === "ready",
    "overlay"
  );

  const handleClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    cancelGeometryAnimations();
    pointerCleanupRef.current?.();
    const expected = { createdNonce: card.createdNonce, focusNonce: card.focusNonce };
    const el = cardRef.current;
    if (!el || prefersReducedMotion() || typeof el.animate !== "function") {
      unpin(card.contentId, expected);
      return;
    }
    const baseTransform = `translate3d(${card.x}px, ${card.y}px, 0)`;
    const animation = el.animate(
      [
        { opacity: 1, transform: `${baseTransform} scale(1)` },
        { opacity: 0, transform: `${baseTransform} scale(0.94)` },
      ],
      { duration: 150, easing: "ease", fill: "forwards" }
    );
    closeAnimRef.current = animation;
    const finishIfClosing = () => {
      if (closeAnimRef.current !== animation) return;
      closeAnimRef.current = null;
      if (closingRef.current && !unpin(card.contentId, expected)) {
        animation.onfinish = null;
        animation.oncancel = null;
        animation.cancel();
        closingRef.current = false;
        setClosing(false);
      }
    };
    animation.onfinish = finishIfClosing;
    animation.oncancel = finishIfClosing;
  }, [
    cancelGeometryAnimations,
    card.contentId,
    card.createdNonce,
    card.focusNonce,
    card.x,
    card.y,
    unpin,
  ]);

  const handleTitleResolved = useCallback(
    (resolved: string) => {
      updateTitle(card.contentId, resolved, card.createdNonce);
    },
    [card.contentId, card.createdNonce, updateTitle]
  );

  const handleAvailabilityChange = useCallback(
    (next: CardAvailability) => {
      setAvailability(next);
      if (next !== "loading") {
        markMissing(card.contentId, next === "unavailable", card.createdNonce);
      }
    },
    [card.contentId, card.createdNonce, markMissing]
  );

  const isInstanceStillLive = useCallback(() => {
    if (closingRef.current) return false;
    const currentDb = useSettingStore.getState().setting.database.active;
    if (card.databaseName && normalizeDb(currentDb) !== normalizeDb(card.databaseName)) {
      return false;
    }
    if (card.connectionId) {
      const currentReadConn = getWindowReadConnection(card.databaseName || undefined);
      if (!currentReadConn || currentReadConn.connectionId !== card.connectionId) return false;
    }
    const live = usePinnedCardsStore
      .getState()
      .cards.find(item => item.contentId === card.contentId);
    return Boolean(
      live &&
      live.createdNonce === card.createdNonce &&
      live.focusNonce === card.focusNonce &&
      !live.missing
    );
  }, [card.connectionId, card.contentId, card.createdNonce, card.focusNonce, card.databaseName]);

  const canNavigate = availability === "ready" && connectionValid && !closing;

  const handleOpenInDock = async () => {
    if (!isDockContentKind(card.kind) || !canNavigate || !isInstanceStillLive()) return;
    const at = parseEntityLocation(card.at);
    try {
      await openContentInDock(
        { kind: card.kind, id: card.refId },
        { ...(at ? { at } : {}), available: isInstanceStillLive }
      );
      if (isInstanceStillLive()) {
        unpin(card.contentId, { createdNonce: card.createdNonce, focusNonce: card.focusNonce });
      }
    } catch (error) {
      if (isInstanceStillLive()) {
        toast.error(error instanceof Error ? error.message : t("openFailed"));
      }
    }
  };

  const handleOpenAsPage = async () => {
    if (!canNavigate || !isInstanceStillLive()) return;
    const at = parseEntityLocation(card.at);
    try {
      if (isMediaNoteItemKind(card.kind)) {
        await openMediaNoteItem(card.kind, card.refId, {
          ...(at ? { at } : {}),
          available: isInstanceStillLive,
        });
      } else {
        await openEntity(
          { kind: card.kind, id: card.refId },
          { ...(at ? { at } : {}), available: isInstanceStillLive }
        );
      }
    } catch (error) {
      if (isInstanceStillLive()) {
        toast.error(error instanceof Error ? error.message : t("openFailed"));
      }
    }
  };

  // 标题栏拖拽移动：已有活动手势时拒绝第二指针抢占，按动画帧合并 pointermove
  const onDragStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary || closingRef.current || pointerCleanupRef.current) {
      return;
    }
    if ((event.target as HTMLElement).closest("button, input, [contenteditable='true']")) return;
    event.preventDefault();
    cancelGeometryAnimations();
    bringToFront(card.contentId);

    const target = event.currentTarget;
    const activePointerId = event.pointerId;
    try {
      target.setPointerCapture(activePointerId);
    } catch {
      // 测试环境或非活动指针忽略捕获失败
    }
    const startX = event.clientX;
    const startY = event.clientY;
    const originX = card.x;
    const originY = card.y;
    setDragging(true);

    let rafId = 0;
    let pending: { x: number; y: number } | null = null;
    const flushPending = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (pending) {
        const next = pending;
        pending = null;
        move(card.contentId, next.x, next.y);
      }
    };

    const cleanup = (flush = false) => {
      if (flush) flushPending();
      else if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
        pending = null;
      }
      if (pointerCleanupRef.current === abortCleanup) pointerCleanupRef.current = null;
      setDragging(false);
      target.removeEventListener("pointermove", onMove);
      target.removeEventListener("pointerup", onUp);
      target.removeEventListener("pointercancel", onCancel);
      target.removeEventListener("lostpointercapture", onCancel);
      window.removeEventListener("blur", abortCleanup);
      if (target.hasPointerCapture?.(activePointerId)) {
        try {
          target.releasePointerCapture(activePointerId);
        } catch {
          // 已释放
        }
      }
    };
    const abortCleanup = () => cleanup(false);
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      const nextX = originX + (ev.clientX - startX);
      const nextY = originY + (ev.clientY - startY);
      if (!rafId) {
        move(card.contentId, nextX, nextY);
        rafId = window.requestAnimationFrame(() => {
          rafId = 0;
          if (pending) {
            const next = pending;
            pending = null;
            move(card.contentId, next.x, next.y);
          }
        });
      } else {
        pending = { x: nextX, y: nextY };
      }
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      cleanup(true);
    };
    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      cleanup(false);
    };
    pointerCleanupRef.current = abortCleanup;
    target.addEventListener("pointermove", onMove);
    target.addEventListener("pointerup", onUp);
    target.addEventListener("pointercancel", onCancel);
    target.addEventListener("lostpointercapture", onCancel);
    window.addEventListener("blur", abortCleanup);
  };

  // 右下角拖拽缩放：已有活动手势时拒绝第二指针抢占，按动画帧合并 pointermove
  const onResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary || closingRef.current || pointerCleanupRef.current) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    cancelGeometryAnimations();
    bringToFront(card.contentId);

    const target = event.currentTarget;
    const activePointerId = event.pointerId;
    try {
      target.setPointerCapture(activePointerId);
    } catch {
      // 忽略捕获失败
    }
    const startX = event.clientX;
    const startY = event.clientY;
    const originW = card.width;
    const originH = card.height;

    let rafId = 0;
    let pending: { width: number; height: number } | null = null;
    const flushPending = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (pending) {
        const next = pending;
        pending = null;
        resize(card.contentId, next.width, next.height);
      }
    };

    const cleanup = (flush = false) => {
      if (flush) flushPending();
      else if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
        pending = null;
      }
      if (pointerCleanupRef.current === abortCleanup) pointerCleanupRef.current = null;
      target.removeEventListener("pointermove", onMove);
      target.removeEventListener("pointerup", onUp);
      target.removeEventListener("pointercancel", onCancel);
      target.removeEventListener("lostpointercapture", onCancel);
      window.removeEventListener("blur", abortCleanup);
      if (target.hasPointerCapture?.(activePointerId)) {
        try {
          target.releasePointerCapture(activePointerId);
        } catch {
          // 已释放
        }
      }
    };
    const abortCleanup = () => cleanup(false);
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      const nextW = originW + (ev.clientX - startX);
      const nextH = originH + (ev.clientY - startY);
      if (!rafId) {
        resize(card.contentId, nextW, nextH);
        rafId = window.requestAnimationFrame(() => {
          rafId = 0;
          if (pending) {
            const next = pending;
            pending = null;
            resize(card.contentId, next.width, next.height);
          }
        });
      } else {
        pending = { width: nextW, height: nextH };
      }
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      cleanup(true);
    };
    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      cleanup(false);
    };
    pointerCleanupRef.current = abortCleanup;
    target.addEventListener("pointermove", onMove);
    target.addEventListener("pointerup", onUp);
    target.addEventListener("pointercancel", onCancel);
    target.addEventListener("lostpointercapture", onCancel);
    window.addEventListener("blur", abortCleanup);
  };

  const displayTitle = card.title || t("fallbackTitle", { kind: kindMeta.label, id: card.refId });
  const interactive = !card.collapsed && !closing && connectionValid;

  return (
    <div
      ref={cardRef}
      data-pinned-card=""
      data-content-id={card.contentId}
      onPointerDownCapture={() => bringToFront(card.contentId)}
      onFocusCapture={() => {
        bringToFront(card.contentId);
        if (!card.collapsed && !closing && connectionValid) {
          setEditing(true);
          setFindActive(true);
        }
      }}
      onBlurCapture={event => {
        const next = event.relatedTarget as HTMLElement | null;
        if (next && event.currentTarget.contains(next)) return;
        setEditing(false);
        if (!next?.closest('[data-global-find-ui="true"]')) {
          setFindActive(false);
        }
      }}
      className={cn(
        "bg-surface border-line-1 rounded-tau-lg pointer-events-auto fixed top-0 left-0 flex flex-col overflow-hidden border will-change-transform",
        closing && "pointer-events-none",
        dragging
          ? "shadow-[0_26px_56px_-12px_rgba(120,100,70,0.44),0_6px_14px_rgba(120,100,70,0.14)] select-none"
          : "shadow-float",
        editing && "border-[color:color-mix(in_srgb,var(--tau-accent)_62%,var(--tau-line-1))]",
        effectKind === "dedupe" && "tau-pin-pulse border-accent"
      )}
      style={{
        width: card.width,
        height: card.collapsed ? COLLAPSED_PINNED_HEIGHT : card.height,
        zIndex: card.zIndex,
        transform: `translate3d(${card.x}px, ${card.y}px, 0)`,
      }}
    >
      {/* 暖金流光扫过层（入场 / 去重定位） */}
      {effectKind !== "none" && (
        <span
          key={effectKey}
          aria-hidden="true"
          className="tau-pin-shimmer pointer-events-none absolute inset-0 z-20"
        />
      )}

      {/* 顶部拖拽栏 */}
      <div
        data-pinned-drag-handle=""
        onPointerDown={onDragStart}
        onDoubleClick={event => {
          if ((event.target as HTMLElement).closest("button")) return;
          toggleCollapse(card.contentId);
        }}
        className={cn(
          "bg-surface flex h-10 flex-none cursor-grab touch-none items-center gap-2 pr-2 pl-2.5 select-none active:cursor-grabbing",
          !card.collapsed && "border-line-2 border-b"
        )}
      >
        <span
          key={effectKind !== "none" ? `stamp-${effectKey}` : "idle"}
          title={kindMeta.label}
          className={cn(
            "rounded-tau-sm grid size-[22px] shrink-0 place-items-center",
            kindMeta.tone,
            effectKind !== "none" && "tau-pin-stamp"
          )}
        >
          <Icon className="size-[13px]" strokeWidth={1.8} />
        </span>
        <span
          className="text-tau-sm text-ink-1 min-w-0 flex-1 truncate font-semibold"
          title={displayTitle}
        >
          {displayTitle}
        </span>
        <div
          className="flex flex-none items-center gap-0.5"
          onPointerDown={event => event.stopPropagation()}
        >
          {canDock && (
            <button
              type="button"
              title={t("openDock")}
              aria-label={t("openDock")}
              disabled={!canNavigate}
              onClick={() => void handleOpenInDock()}
              className="text-ink-3 hover:bg-hover hover:text-ink-1 grid size-6 place-items-center rounded-[6px] transition-colors disabled:pointer-events-none disabled:opacity-35"
            >
              <PanelRight size={13} strokeWidth={1.8} />
            </button>
          )}
          <button
            type="button"
            title={t("openPage")}
            aria-label={t("openPage")}
            disabled={!canNavigate}
            onClick={() => void handleOpenAsPage()}
            className="text-ink-3 hover:bg-hover hover:text-ink-1 grid size-6 place-items-center rounded-[6px] transition-colors disabled:pointer-events-none disabled:opacity-35"
          >
            <ArrowUpRight size={13} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            title={card.collapsed ? t("expand") : t("collapse")}
            aria-label={card.collapsed ? t("expand") : t("collapse")}
            disabled={closing}
            onClick={() => toggleCollapse(card.contentId)}
            className="text-ink-3 hover:bg-hover hover:text-ink-1 grid size-6 place-items-center rounded-[6px] transition-colors disabled:pointer-events-none disabled:opacity-35"
          >
            {card.collapsed ? (
              <ChevronDown size={13} strokeWidth={1.8} />
            ) : (
              <Minus size={13} strokeWidth={1.8} />
            )}
          </button>
          <button
            type="button"
            title={t("close")}
            aria-label={t("close")}
            onClick={handleClose}
            className="text-ink-3 hover:bg-danger-soft hover:text-danger grid size-6 place-items-center rounded-[6px] transition-colors"
          >
            <X size={13} strokeWidth={1.8} />
          </button>
        </div>
      </div>

      {/* 正文区：折叠时隐藏、禁用交互并移出全局查找，不成为隐式写入目标 */}
      <div
        ref={bodyFindRef}
        inert={card.collapsed || closing || undefined}
        data-find-ignore={card.collapsed || closing ? "true" : undefined}
        className={cn("flex min-h-0 flex-1 flex-col", card.collapsed && "hidden")}
      >
        {!connectionValid ? null : isDockContentKind(card.kind) ? (
          <EditableDockBody
            kind={card.kind}
            refId={card.refId}
            expectedContentId={card.contentId}
            expectedContentCreatedAt={card.expectedContentCreatedAt}
            databaseName={card.databaseName}
            connectionId={card.connectionId}
            interactive={interactive}
            at={card.at}
            locationRequestId={card.locationRequestId}
            kindLabel={kindMeta.label}
            onTitleResolved={handleTitleResolved}
            onAvailabilityChange={handleAvailabilityChange}
          />
        ) : isMediaNoteItemKind(card.kind) ? (
          <MediaNoteBody
            kind={card.kind}
            refId={card.refId}
            expectedContentId={card.contentId}
            expectedContentCreatedAt={card.expectedContentCreatedAt}
            interactive={interactive}
            at={card.at}
            locationRequestId={card.locationRequestId}
            kindLabel={kindMeta.label}
            onTitleResolved={handleTitleResolved}
            onAvailabilityChange={handleAvailabilityChange}
          />
        ) : (
          <PluginEntityBody
            refId={card.refId}
            expectedContentId={card.contentId}
            expectedContentCreatedAt={card.expectedContentCreatedAt}
            at={card.at}
            locationRequestId={card.locationRequestId}
            kindLabel={kindMeta.label}
            onTitleResolved={handleTitleResolved}
            onAvailabilityChange={handleAvailabilityChange}
          />
        )}
      </div>

      {/* 右下内角拖拽缩放手柄（不遮挡 FadeScroll 内缩滚动条） */}
      {!card.collapsed && !closing && (
        <div
          role="separator"
          aria-label={t("resize")}
          title={t("resize")}
          onPointerDown={onResizeStart}
          className="text-ink-3 hover:text-accent-text absolute right-[3px] bottom-[3px] z-10 grid size-4 cursor-nwse-resize touch-none place-items-center opacity-45 transition-opacity hover:opacity-100"
        >
          <svg
            width="10"
            height="10"
            viewBox="0 0 10 10"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M9 3.5 3.5 9" />
            <path d="M9 7 7 9" />
          </svg>
        </div>
      )}
    </div>
  );
});

/** 卡片 / 文章 / 项目文档 / 日记：绑定连接、核对正文身份与实时删除后才挂载协作编辑器 */
const EditableDockBody = memo(function EditableDockBody({
  kind,
  refId,
  expectedContentId,
  expectedContentCreatedAt,
  databaseName,
  connectionId,
  interactive,
  at,
  locationRequestId,
  kindLabel,
  onTitleResolved,
  onAvailabilityChange,
}: {
  kind: DockContentKind;
  refId: number;
  expectedContentId: number;
  expectedContentCreatedAt?: number;
  databaseName: string;
  connectionId?: string;
  interactive: boolean;
  at?: string;
  locationRequestId?: string;
  kindLabel: string;
  onTitleResolved: (title: string) => void;
  onAvailabilityChange: (availability: CardAvailability) => void;
}) {
  const { t } = usePinnedCardsI18n();
  const driver = DOCK_CONTENT_DRIVERS[kind];
  const docScope = useMemo(
    () => (databaseName || connectionId ? { databaseName, connectionId } : undefined),
    [databaseName, connectionId]
  );
  const {
    document: doc,
    status,
    saveState,
    updateFields,
    reload,
  } = useEditorDocument(driver, refId, { scope: docScope });
  const [deleted, setDeleted] = useState(false);
  const [previewNodes, setPreviewNodes] = useState<readonly Descendant[] | undefined>(undefined);
  const [identityNonce, setIdentityNonce] = useState(0);
  const reportedSaveErrorRef = useRef(false);
  const docContentId = doc?.contentId;
  const identityRequest = useMemo(() => {
    if (
      expectedContentCreatedAt === undefined ||
      status !== "ready" ||
      docContentId !== expectedContentId
    )
      return null;
    return {
      kind,
      refId,
      scope: docScope,
      contentId: expectedContentId,
      createdAt: expectedContentCreatedAt,
      identityNonce,
    };
  }, [
    kind,
    refId,
    docScope,
    docContentId,
    expectedContentId,
    expectedContentCreatedAt,
    status,
    identityNonce,
  ]);
  const [checked, setChecked] = useState<{
    request: NonNullable<typeof identityRequest>;
    result: "verified" | "mismatch" | "missing" | "error";
  }>();
  const contentIdentity =
    expectedContentCreatedAt === undefined
      ? "verified"
      : identityRequest && checked?.request === identityRequest
        ? checked.result
        : "checking";

  useEffect(() => {
    if (!identityRequest) return;
    let alive = true;
    const { scope, contentId, createdAt } = identityRequest;
    const commands = scope ? bindDatabaseCommands({ getContentById }, scope) : { getContentById };
    void commands
      .getContentById(contentId)
      .then(content => {
        if (!alive) return;
        const result = !content
          ? "missing"
          : content.id !== contentId || content.createTime !== createdAt
            ? "mismatch"
            : "verified";
        setChecked({ request: identityRequest, result });
      })
      .catch(() => {
        if (alive) setChecked({ request: identityRequest, result: "error" });
      });
    return () => {
      alive = false;
    };
  }, [identityRequest]);

  // 监听真实删除/变更路径：事件总线 + QueryCache 领域失效 + diary:changed IPC，驱动受连接保护的回查
  useEffect(() => {
    setDeleted(false);
    const cleanups: Array<() => void> = [];
    if (kind === "card") {
      const bus = defaultCardEventBus.createEditor();
      cleanups.push(bus.subscribeToCardWithId("card:deleted", refId, () => setDeleted(true)));
    } else if (kind === "article") {
      const bus = defaultArticleEventBus.createEditor();
      cleanups.push(bus.subscribeToArticleWithId("article:deleted", refId, () => setDeleted(true)));
    } else if (kind === "project-item") {
      const bus = defaultProjectItemEventBus.createEditor();
      cleanups.push(
        bus.subscribeToProjectItemWithId("project-item:deleted", refId, () => setDeleted(true))
      );
    }

    let queued = false;
    const scheduleRecheck = () => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        void reload({ silent: true });
      });
    };

    const rootKey = ENTITY_QUERY_ROOTS[kind];
    cleanups.push(
      queryClient.getQueryCache().subscribe(event => {
        if (event.query.queryKey[0] !== rootKey) return;
        if (
          event.type === "removed" ||
          (event.type === "updated" && event.action.type === "invalidate")
        ) {
          scheduleRecheck();
        }
      })
    );

    if (kind === "diary-moment" && typeof window !== "undefined" && Boolean(window.electron)) {
      const onDiaryChanged = (_event: unknown, payload?: { databaseName?: string }) => {
        if (
          payload?.databaseName &&
          databaseName &&
          normalizeDb(payload.databaseName) !== normalizeDb(databaseName)
        ) {
          return;
        }
        scheduleRecheck();
      };
      on("diary:changed", onDiaryChanged);
      cleanups.push(() => off("diary:changed", onDiaryChanged));
    }

    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }, [databaseName, kind, refId, reload]);

  useEffect(() => {
    if (saveState === "error" && !reportedSaveErrorRef.current) {
      reportedSaveErrorRef.current = true;
      toast.error(t("saveFailed"));
    } else if (saveState !== "error") {
      reportedSaveErrorRef.current = false;
    }
  }, [saveState, t]);

  const identityMismatch =
    Boolean(doc && doc.contentId !== expectedContentId) || contentIdentity === "mismatch";
  const loadError = status === "error" || contentIdentity === "error";
  const loading =
    status === "loading" ||
    (status === "ready" &&
      doc !== null &&
      !deleted &&
      doc.contentId === expectedContentId &&
      contentIdentity === "checking");
  const available =
    !loading &&
    status === "ready" &&
    Boolean(doc) &&
    !deleted &&
    !identityMismatch &&
    contentIdentity === "verified";

  useEffect(() => {
    onAvailabilityChange(loading ? "loading" : available ? "ready" : "unavailable");
  }, [available, loading, onAvailabilityChange]);

  const resolvedTitle = useMemo(() => {
    if (!available || !doc) return "";
    return documentTitle(driver, doc, previewNodes);
  }, [available, driver, doc, previewNodes]);

  useEffect(() => {
    if (available) onTitleResolved(resolvedTitle);
  }, [available, resolvedTitle, onTitleResolved]);

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <Loading />
      </div>
    );
  }
  if (loadError) {
    return (
      <div className="text-tau-meta text-ink-3 flex flex-1 flex-col items-center justify-center gap-2 px-4 text-center">
        <span>{t("loadFailed")}</span>
        <Button
          size="sm"
          variant="ghost"
          icon={RotateCw}
          onClick={() => {
            setIdentityNonce(n => n + 1);
            void reload();
          }}
        >
          {t("retry")}
        </Button>
      </div>
    );
  }
  if (identityMismatch) {
    return (
      <div className="text-tau-meta text-ink-3 flex flex-1 items-center justify-center px-4 text-center">
        {t("identityMismatch")}
      </div>
    );
  }
  if (!available || !doc) {
    return (
      <div className="text-tau-meta text-ink-3 flex flex-1 items-center justify-center px-4 text-center">
        {t("missing", { kind: kindLabel })}
      </div>
    );
  }

  return (
    <EditableDockContent
      kind={kind}
      driver={driver}
      doc={doc}
      interactive={interactive}
      at={at}
      locationRequestId={locationRequestId}
      updateFields={updateFields}
      onPreviewNodesChange={setPreviewNodes}
    />
  );
});

/** 独立标题协作包装：仅文章/项目文档需要，避免无标题卡片/日记创建多余协作绑定 */
function DockCollaborativeTitle({
  docId,
  contentId,
  kind,
  defaultTitle,
  interactive,
  onTitleChange,
  onPressEnter,
}: {
  docId: number;
  contentId: number;
  kind: Exclude<DockContentKind, "diary-moment">;
  defaultTitle?: string;
  interactive: boolean;
  onTitleChange: (value: string) => void;
  onPressEnter: () => void;
}) {
  const { t } = usePinnedCardsI18n();
  const source = useMemo(
    () => ({ sourceType: kind, sourceId: docId, sourceTitle: defaultTitle }),
    [kind, docId, defaultTitle]
  );
  const { entry } = useContentSession(contentId, source);
  const collab = useCollaborationDocument(entry?.documentId, entry?.mode);

  return (
    <CollaborativeTitleField
      binding={collab.binding}
      article={collab.article}
      frozen={collab.frozen}
      error={collab.error}
      defaultValue={defaultTitle}
      placeholder={t("titlePlaceholder")}
      contentEditable={interactive}
      onChange={onTitleChange}
      onPressEnter={onPressEnter}
      className="text-ink-1 mb-2.5 text-[16px] leading-[1.35] font-semibold outline-none [--placeholder-color:var(--tau-ink-3)]"
    />
  );
}

function EditableDockContent({
  kind,
  driver,
  doc,
  interactive,
  at,
  locationRequestId,
  updateFields,
  onPreviewNodesChange,
}: {
  kind: DockContentKind;
  driver: DocumentDriver<unknown, string>;
  doc: EditorDocument;
  interactive: boolean;
  at?: string;
  locationRequestId?: string;
  updateFields: (fields: { title?: string; content?: Descendant[] }, releasing?: boolean) => void;
  onPreviewNodesChange: (nodes: readonly Descendant[]) => void;
}) {
  const editorRef = useRef<EditorRef>(null);
  const docId = doc.id;
  const docContentId = doc.contentId;
  const docTitle = doc.title;

  const source = useMemo(
    () =>
      kind === "diary-moment"
        ? { sourceType: "content" as const, sourceId: docContentId }
        : { sourceType: kind, sourceId: docId, sourceTitle: docTitle },
    [kind, docId, docContentId, docTitle]
  );
  const extensions = useMemo(() => driver.extensions?.(docId) ?? [], [driver, docId]);

  const handleContentChange = useCallback(
    (content: Descendant[]) => {
      if (kind === "diary-moment") onPreviewNodesChange(content);
      else updateFields({ content });
    },
    [kind, onPreviewNodesChange, updateFields]
  );

  return (
    <FadeScroll className="min-h-0 flex-1 pt-2.5 pr-2.5 pb-4 pl-4">
      <div className="flex min-h-full flex-col">
        {driver.hasTitle && kind !== "diary-moment" && (
          <DockCollaborativeTitle
            docId={docId}
            contentId={docContentId}
            kind={kind}
            defaultTitle={docTitle}
            interactive={interactive}
            onTitleChange={value => updateFields({ title: value })}
            onPressEnter={() => editorRef.current?.focus()}
          />
        )}
        <div
          className="min-h-[96px] cursor-text"
          onMouseDown={event => {
            if (event.button !== 0 || event.target !== event.currentTarget) return;
            event.preventDefault();
            editorRef.current?.focus({ ensureTrailingParagraph: true });
          }}
        >
          <ErrorBoundary>
            <ContentEditor
              ref={editorRef}
              contentId={docContentId}
              source={source}
              initValue={doc.content}
              at={at}
              locationRequestId={locationRequestId}
              onChange={handleContentChange}
              onLocalContent={
                kind === "diary-moment"
                  ? (content, releasing) => updateFields({ content }, releasing)
                  : undefined
              }
              extensions={extensions}
              readonly={!interactive}
              editingContext={interactive ? { entityType: kind, entityId: docId } : undefined}
            />
          </ErrorBoundary>
        </div>
        <EditorBottomSpace editorRef={editorRef} grow />
      </div>
    </FadeScroll>
  );
}

/** 视频笔记 / 音频笔记条目：绑定活动数据库连接、监听 media-note:changed 并校验正文身份 */
const MediaNoteBody = memo(function MediaNoteBody({
  kind,
  refId,
  expectedContentId,
  expectedContentCreatedAt,
  interactive,
  at,
  locationRequestId,
  kindLabel,
  onTitleResolved,
  onAvailabilityChange,
}: {
  kind: "video-note-item" | "audio-note-item";
  refId: number;
  expectedContentId: number;
  expectedContentCreatedAt?: number;
  interactive: boolean;
  at?: string;
  locationRequestId?: string;
  kindLabel: string;
  onTitleResolved: (title: string) => void;
  onAvailabilityChange: (availability: CardAvailability) => void;
}) {
  const { t } = usePinnedCardsI18n();
  const editorRef = useRef<EditorRef>(null);
  const activeDatabase = useSettingStore(s => s.setting.database.active);

  const query = useActiveDatabaseQuery(MEDIA_NOTE_COMMANDS, {
    queryKey: [
      "pinned-cards",
      "media-note",
      kind,
      refId,
      expectedContentId,
      expectedContentCreatedAt ?? null,
    ],
    queryFn: async commands => {
      const [item, content] = await Promise.all([
        kind === "video-note-item"
          ? commands.getVideoNoteItemById(refId)
          : commands.getAudioNoteItemById(refId),
        commands.getContentById(expectedContentId),
      ]);
      if (!item || !content) return { kind: "missing" as const };
      if (
        item.contentId !== expectedContentId ||
        (expectedContentCreatedAt !== undefined && content.createTime !== expectedContentCreatedAt)
      ) {
        return { kind: "mismatch" as const };
      }
      return { kind: "ready" as const, item, content };
    },
    staleTime: 0,
    refetchOnWindowFocus: true,
  });

  const refetchRef = useRef(query.refetch);
  refetchRef.current = query.refetch;
  useEffect(() => {
    const cleanups: Array<() => void> = [];
    if (typeof window !== "undefined" && Boolean(window.electron)) {
      const onChanged = (_event: unknown, payload?: { databaseName?: string }) => {
        if (
          payload?.databaseName &&
          activeDatabase &&
          normalizeDb(payload.databaseName) !== normalizeDb(activeDatabase)
        ) {
          return;
        }
        void refetchRef.current();
      };
      on("media-note:changed", onChanged);
      cleanups.push(() => off("media-note:changed", onChanged));
    }
    cleanups.push(
      queryClient.getQueryCache().subscribe(event => {
        if (event.query.queryKey[0] !== "media-notes") return;
        if (
          event.type === "removed" ||
          (event.type === "updated" && event.action.type === "invalidate")
        ) {
          void refetchRef.current();
        }
      })
    );
    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }, [activeDatabase]);

  const ready = !query.isPending && !query.isError && query.data?.kind === "ready";
  useEffect(() => {
    onAvailabilityChange(query.isPending ? "loading" : ready ? "ready" : "unavailable");
  }, [query.isPending, ready, onAvailabilityChange]);

  useEffect(() => {
    if (ready && query.data?.kind === "ready") {
      onTitleResolved(query.data.item.title?.trim() ?? "");
    }
  }, [ready, query.data, onTitleResolved]);

  if (query.isPending) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <Loading />
      </div>
    );
  }
  if (query.isError) {
    return (
      <div className="text-tau-meta text-ink-3 flex flex-1 flex-col items-center justify-center gap-2 px-4 text-center">
        <span>{t("loadFailed")}</span>
        <Button size="sm" variant="ghost" icon={RotateCw} onClick={() => void query.refetch()}>
          {t("retry")}
        </Button>
      </div>
    );
  }
  if (query.data?.kind === "mismatch") {
    return (
      <div className="text-tau-meta text-ink-3 flex flex-1 items-center justify-center px-4 text-center">
        {t("identityMismatch")}
      </div>
    );
  }
  if (!query.data || query.data.kind !== "ready") {
    return (
      <div className="text-tau-meta text-ink-3 flex flex-1 items-center justify-center px-4 text-center">
        {t("missing", { kind: kindLabel })}
      </div>
    );
  }

  return (
    <FadeScroll className="min-h-0 flex-1 pt-2.5 pr-2.5 pb-4 pl-4">
      <div className="flex min-h-full flex-col">
        <ErrorBoundary>
          <ContentEditor
            ref={editorRef}
            contentId={expectedContentId}
            initValue={query.data.content.content}
            at={at}
            locationRequestId={locationRequestId}
            readonly={!interactive}
            editingContext={interactive ? { entityType: kind, entityId: refId } : undefined}
          />
        </ErrorBoundary>
        <EditorBottomSpace editorRef={editorRef} grow />
      </div>
    </FadeScroll>
  );
});

/** 插件实体：宿主侧绑定活动数据库连接、校验正文身份并如实保持只读 */
const PluginEntityBody = memo(function PluginEntityBody({
  refId,
  expectedContentId,
  expectedContentCreatedAt,
  at,
  locationRequestId,
  kindLabel,
  onTitleResolved,
  onAvailabilityChange,
}: {
  refId: number;
  expectedContentId: number;
  expectedContentCreatedAt?: number;
  at?: string;
  locationRequestId?: string;
  kindLabel: string;
  onTitleResolved: (title: string) => void;
  onAvailabilityChange: (availability: CardAvailability) => void;
}) {
  const { t } = usePinnedCardsI18n();
  const databaseName = useSettingStore(s => s.setting.database.active);
  const connectionId = useDatabaseConnectionId(databaseName);
  const query = useActiveDatabaseQuery(PLUGIN_ENTITY_COMMANDS, {
    queryKey: [
      ...pluginEntityDetailKey(databaseName, connectionId, refId),
      expectedContentId,
      expectedContentCreatedAt ?? null,
    ],
    queryFn: async commands => {
      const [entity, content] = await Promise.all([
        commands.locatePluginEntity(databaseName, refId),
        expectedContentCreatedAt !== undefined
          ? commands.getContentById(expectedContentId)
          : Promise.resolve(undefined),
      ]);
      if (!entity) return { kind: "missing" as const };
      if (entity.contentId !== expectedContentId) return { kind: "mismatch" as const };
      if (expectedContentCreatedAt !== undefined) {
        if (!content) return { kind: "missing" as const };
        if (content.createTime !== expectedContentCreatedAt) return { kind: "mismatch" as const };
      }
      return { kind: "ready" as const, entity };
    },
    staleTime: 0,
    refetchOnWindowFocus: true,
  });

  const ready = !query.isPending && !query.isError && query.data?.kind === "ready";
  useEffect(() => {
    onAvailabilityChange(query.isPending ? "loading" : ready ? "ready" : "unavailable");
  }, [query.isPending, ready, onAvailabilityChange]);

  useEffect(() => {
    if (ready && query.data?.kind === "ready") {
      onTitleResolved(query.data.entity.title?.trim() ?? "");
    }
  }, [ready, query.data, onTitleResolved]);

  if (query.isPending) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <Loading />
      </div>
    );
  }
  if (query.isError) {
    return (
      <div className="text-tau-meta text-ink-3 flex flex-1 flex-col items-center justify-center gap-2 px-4 text-center">
        <span>{t("loadFailed")}</span>
        <Button size="sm" variant="ghost" icon={RotateCw} onClick={() => void query.refetch()}>
          {t("retry")}
        </Button>
      </div>
    );
  }
  if (query.data?.kind === "mismatch") {
    return (
      <div className="text-tau-meta text-ink-3 flex flex-1 items-center justify-center px-4 text-center">
        {t("identityMismatch")}
      </div>
    );
  }
  if (!query.data || query.data.kind !== "ready") {
    return (
      <div className="text-tau-meta text-ink-3 flex flex-1 items-center justify-center px-4 text-center">
        {t("missing", { kind: kindLabel })}
      </div>
    );
  }

  return (
    <FadeScroll className="min-h-0 flex-1 pt-2.5 pr-2.5 pb-4 pl-4">
      <div className="bg-hover text-tau-micro text-ink-2 rounded-tau-sm mb-2.5 flex items-center gap-1.5 px-2.5 py-1.5">
        <Lock size={12} strokeWidth={1.8} className="shrink-0" />
        <span>{t("readonlyPlugin")}</span>
      </div>
      <ErrorBoundary>
        <ContentEditor
          contentId={expectedContentId}
          source={{ sourceType: "content", sourceId: expectedContentId }}
          at={at}
          locationRequestId={locationRequestId}
          readonly
        />
      </ErrorBoundary>
    </FadeScroll>
  );
});

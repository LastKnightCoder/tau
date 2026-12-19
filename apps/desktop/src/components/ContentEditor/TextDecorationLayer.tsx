import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type CSSProperties,
} from "react";
import type { PluginTextDecorationCandidate } from "@tau/plugins";
import { AnchoredPanel, Popover, cn, toast } from "@tau/ui";
import type { DecorationHit } from "@/app/plugins/text-decorations";
import { contentLinkTranslator } from "@/editor-extensions/content-link/i18n";
import { getWindowDatabaseConnection, getWindowReadConnection } from "@/services/command-context";
import {
  isPinnableContentKind,
  pinContent,
  snapshotOriginRect,
  useIsContentPinned,
} from "@/services/pinned-cards";
import { isMainWindow } from "@/utils/window-role";
import type { TextDecorationView } from "./text-decoration-view";

import { useDecorationHover } from "./useDecorationHover";
const PreviewContent = lazy(() => import("@/editor-extensions/content-link/components/Content"));

interface Choosing {
  hit: DecorationHit;
  anchor: HTMLElement;
  candidates: readonly PluginTextDecorationCandidate[];
}

function mark(view: TextDecorationView, hit: DecorationHit, name: "hot" | "busy", on: boolean) {
  for (const element of view.elementsOf(hit)) element.toggleAttribute(`data-${name}`, on);
}

/** 预览脱离菜单的尺寸计算，ResizeObserver 重新定位时不会把光标下的候选行移走。 */
function CandidatePreview({
  anchor,
  keep,
  leave,
  children,
}: {
  anchor: HTMLElement;
  keep: () => void;
  leave: () => void;
  children: ReactNode;
}) {
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden" });
  useLayoutEffect(() => {
    const menu = anchor.closest<HTMLElement>('[role="dialog"]');
    if (!menu) return;
    const place = () => {
      const rect = menu.getBoundingClientRect();
      const gap = 4,
        margin = 8;
      const right = window.innerWidth - rect.right - gap - margin;
      const left = rect.left - gap - margin;
      const width = Math.min(380, window.innerWidth - 2 * margin);
      if (Math.max(left, right) >= Math.min(300, width)) {
        const useRight = right >= width || right >= left;
        setStyle({
          [useRight ? "left" : "right"]: `calc(100% + ${gap}px)`,
          width: Math.min(width, useRight ? right : left),
          maxHeight: "min(400px, calc(100vh - 16px))",
          top: Math.min(
            0,
            window.innerHeight - margin - rect.top - Math.min(400, window.innerHeight - 2 * margin)
          ),
        });
      } else {
        const below = window.innerHeight - rect.bottom - gap - margin,
          above = rect.top - gap - margin;
        setStyle({
          [below >= above ? "top" : "bottom"]: `calc(100% + ${gap}px)`,
          left: Math.min(0, window.innerWidth - margin - rect.left - width),
          width,
          maxHeight: Math.max(0, Math.max(below, above)),
        });
      }
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchor]);
  return (
    <div
      data-decoration-candidate-preview
      className="rounded-tau-lg border-line-1 bg-surface shadow-float absolute overflow-auto border"
      style={style}
      onPointerEnter={keep}
      onPointerLeave={leave}
    >
      {children}
    </div>
  );
}

/** 宿主统一绘制的悬停提示与同名候选菜单，插件只提供文案和候选数据。 */
export function TextDecorationLayer({
  view,
  allowPreview = true,
}: {
  view: TextDecorationView;
  allowPreview?: boolean;
}) {
  const { hover: tip, show, clear: clearHover, leave, keep } = useDecorationHover(allowPreview);
  const [choosing, setChoosing] = useState<Choosing | null>(null);
  const [index, setIndex] = useState(0);
  const hovered = useRef<DecorationHit | null>(null);
  const busy = useRef(new Set<DecorationHit>());
  const choose = useRef<(choice: Choosing, candidate: PluginTextDecorationCandidate) => void>(
    () => undefined
  );
  const choosingRef = useRef(choosing);
  choosingRef.current = choosing;

  useEffect(() => {
    const run = async (hit: DecorationHit, anchor: HTMLElement, choice?: string) => {
      if (busy.current.has(hit) || !hit.activate || hit.lifetime?.aborted) return;
      busy.current.add(hit);
      mark(view, hit, "busy", true);
      clearHover();
      const owner = anchor.closest("[data-pinned-card]");
      let dismissed = false;
      const dismiss = () => {
        dismissed = true;
      };
      owner?.addEventListener("tau:dismiss-portals", dismiss);
      try {
        const candidates = await hit.activate(choice);
        if (!dismissed && candidates?.length && anchor.isConnected && !anchor.closest("[inert]")) {
          setIndex(0);
          setChoosing({ hit, anchor, candidates });
          mark(view, hit, "hot", true);
        }
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "文字标记操作失败");
      } finally {
        owner?.removeEventListener("tau:dismiss-portals", dismiss);
        busy.current.delete(hit);
        mark(view, hit, "busy", false);
      }
    };
    view.layer = {
      hover(hit, element) {
        if (choosingRef.current) return;
        if (hovered.current && hovered.current !== hit) mark(view, hovered.current, "hot", false);
        hovered.current = element ? hit : null;
        mark(view, hit, "hot", !!element);
        if (!element) {
          leave();
          return;
        }
        show(hit, element);
      },
      activate: (hit, element) => void run(hit, element),
    };
    choose.current = (choice: Choosing, candidate: PluginTextDecorationCandidate) => {
      mark(view, choice.hit, "hot", false);
      setChoosing(null);
      void run(choice.hit, choice.anchor, candidate.key);
    };
    // 按住 ⌘/Ctrl 时所有装饰显形，方便扫一眼哪些可点。
    const root = document.documentElement;
    const sync = (event: globalThis.KeyboardEvent) =>
      root.toggleAttribute("data-tau-decoration-mod", event.metaKey || event.ctrlKey);
    const clear = () => root.removeAttribute("data-tau-decoration-mod");
    window.addEventListener("keydown", sync);
    window.addEventListener("keyup", sync);
    window.addEventListener("blur", clear);
    return () => {
      clearHover();
      view.layer = undefined;
      window.removeEventListener("keydown", sync);
      window.removeEventListener("keyup", sync);
      window.removeEventListener("blur", clear);
      clear();
    };
  }, [view, show, leave, clearHover]);

  const close = (current = choosing) => {
    clearHover();
    if (!current) return;
    mark(view, current.hit, "hot", false);
    setChoosing(null);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (!choosing || event.nativeEvent.isComposing) return;
    const count = choosing.candidates.length;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = (index + (event.key === "ArrowDown" ? 1 : -1) + count) % count;
      setIndex(next);
      const anchor = event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]')[next];
      if (anchor) show(choosing.hit, anchor, choosing.candidates[next].key);
    } else if (event.key === "Enter") {
      event.preventDefault();
      choose.current(choosing, choosing.candidates[index]);
    }
  };

  useEffect(() => {
    if (!choosing?.hit.lifetime) return;
    const cancel = () => setChoosing(null);
    const signal = choosing.hit.lifetime;
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
    return () => signal.removeEventListener("abort", cancel);
  }, [choosing]);

  // 所属浮卡折叠/退场/断连时立即撤销挂在全局 Portal 的预览与候选菜单
  useLayoutEffect(() => {
    const activeAnchor = choosing?.anchor ?? tip?.anchor;
    if (!activeAnchor) return;
    const pinnedCard = activeAnchor.closest("[data-pinned-card]");
    if (!pinnedCard) return;
    const dismiss = () => {
      clearHover();
      if (choosingRef.current) {
        mark(view, choosingRef.current.hit, "hot", false);
        setChoosing(null);
      }
    };
    if (activeAnchor.closest("[inert]")) {
      dismiss();
      return;
    }
    pinnedCard.addEventListener("tau:dismiss-portals", dismiss);
    return () => pinnedCard.removeEventListener("tau:dismiss-portals", dismiss);
  }, [tip?.anchor, choosing?.anchor, clearHover, view]);
  const preview = tip?.preview;
  const previewKind = preview
    ? preview.target.ref.kind === "document"
      ? "project-item"
      : preview.target.ref.kind
    : undefined;
  const previewRefId = preview ? Number(preview.target.ref.id) : Number.NaN;
  const previewContentId = preview?.contentId;
  const previewPinned = useIsContentPinned(previewContentId);
  const canPinPreview = Boolean(
    isMainWindow() &&
    preview &&
    previewContentId &&
    Number.isSafeInteger(previewContentId) &&
    previewContentId > 0 &&
    Number.isSafeInteger(previewRefId) &&
    previewRefId > 0 &&
    previewKind &&
    isPinnableContentKind(previewKind)
  );
  const card = preview && (
    <Suspense fallback={null}>
      <PreviewContent
        content={{
          id: preview.target.ref.id,
          updateTime: preview.snapshot.updatedAt,
          count: preview.snapshot.wordCount,
          contracts: preview.snapshot.contracts,
          content: preview.snapshot.nodes?.slice(preview.target.at?.block ?? 0) ?? [],
        }}
        contentType={previewKind ?? preview.target.ref.kind}
        refId={Number.isSafeInteger(previewRefId) ? previewRefId : undefined}
        contentTitle={preview.title}
        unshared={false}
        pinned={previewPinned}
        onPin={
          canPinPreview && previewKind && isPinnableContentKind(previewKind) && previewContentId
            ? originRect => {
                const origin = snapshotOriginRect(originRect);
                const block = preview.target.at?.block;
                const startConnection = getWindowReadConnection() ?? getWindowDatabaseConnection();
                void (async () => {
                  try {
                    if (preview.verify && !(await preview.verify())) {
                      toast.error(contentLinkTranslator.t("previewChanged"));
                      return;
                    }
                    const currentConnection =
                      getWindowReadConnection() ?? getWindowDatabaseConnection();
                    if (
                      startConnection &&
                      (!currentConnection ||
                        currentConnection.connectionId !== startConnection.connectionId ||
                        currentConnection.databaseName !== startConnection.databaseName)
                    ) {
                      return;
                    }
                    pinContent({
                      contentId: previewContentId,
                      kind: previewKind,
                      refId: previewRefId,
                      title: preview.title,
                      expectedContentCreatedAt: preview.contentCreatedAt,
                      at: block !== undefined ? { block } : undefined,
                      source: "preview",
                      originRect: origin,
                    });
                  } catch (error) {
                    toast.error(
                      error instanceof Error && error.message !== "PREVIEW_TARGET_CHANGED"
                        ? error.message
                        : contentLinkTranslator.t(
                            error instanceof Error && error.message === "PREVIEW_TARGET_CHANGED"
                              ? "previewChanged"
                              : "openFailed"
                          )
                    );
                  } finally {
                    close();
                  }
                })();
              }
            : undefined
        }
        onOpen={() => {
          void preview
            .open()
            .catch(error =>
              toast.error(
                error instanceof Error && error.message !== "PREVIEW_TARGET_CHANGED"
                  ? error.message
                  : contentLinkTranslator.t(
                      error instanceof Error && error.message === "PREVIEW_TARGET_CHANGED"
                        ? "previewChanged"
                        : "openFailed"
                    )
              )
            )
            .finally(() => close());
        }}
      />
    </Suspense>
  );
  return (
    <>
      <AnchoredPanel
        anchor={tip && tip.choice === undefined ? tip.anchor : null}
        open={!!tip}
        placement="bottom-start"
        fitVerticalSpace={!!preview}
        role={preview ? undefined : "tooltip"}
        onPointerEnter={keep}
        onPointerLeave={leave}
        className={
          preview
            ? "w-[380px] max-w-[min(380px,calc(100vw-16px))]"
            : "bg-ink-1 text-ink-inverse border-ink-inverse/15 shadow-card rounded-tau-sm pointer-events-none z-[300] max-w-[320px] min-w-0 px-2.5 py-[5px] text-[12px] leading-[1.55]"
        }
      >
        {card ?? (
          <>
            {tip?.hit.label}
            <span className="opacity-60"> · {tip?.hit.pluginName}</span>
          </>
        )}
      </AnchoredPanel>
      {choosing && (
        <Popover
          anchor={choosing.anchor}
          open
          placement="bottom-start"
          arrow={false}
          onOpenChange={open => !open && close()}
          className="w-[320px] max-w-[min(320px,calc(100vw-16px))] p-[5px]"
        >
          <div
            role="listbox"
            data-autofocus
            tabIndex={-1}
            aria-activedescendant={`tau-decoration-option-${index}`}
            className="max-h-[45vh] overflow-y-auto outline-none"
            onKeyDown={onKeyDown}
          >
            <div className="text-ink-3 px-2 pt-1 pb-1.5 text-[11.5px]">
              有 {choosing.candidates.length} 个匹配内容
            </div>
            {choosing.candidates.map((candidate, i) => (
              <div
                key={candidate.key}
                id={`tau-decoration-option-${i}`}
                role="option"
                aria-selected={i === index}
                onPointerEnter={event => {
                  setIndex(i);
                  show(choosing.hit, event.currentTarget, candidate.key);
                }}
                onPointerLeave={leave}
                onClick={() => choose.current(choosing, candidate)}
                className={cn(
                  "rounded-tau-sm cursor-pointer px-2.5 py-1.5",
                  i === index && "bg-hover"
                )}
              >
                <div className="text-tau-body text-ink-1 truncate">{candidate.title}</div>
                {candidate.description && (
                  <div className="text-ink-3 truncate text-[11.5px]">{candidate.description}</div>
                )}
              </div>
            ))}
          </div>
          {tip?.choice !== undefined && card && (
            <CandidatePreview anchor={tip.anchor} keep={keep} leave={leave}>
              {card}
            </CandidatePreview>
          )}
        </Popover>
      )}
    </>
  );
}

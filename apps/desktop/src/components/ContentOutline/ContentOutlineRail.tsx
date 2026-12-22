/** 独立阅读器把刻度条固定在右留白，正文页面在自己的网格内复用刻度和预览。 */

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useMemoizedFn } from "ahooks";
import { FadeScroll, cn } from "@tau/ui";
import { PAGE_MARGIN_CSS } from "@/utils/pageMargin";
import type { OutlineHeader } from "./types";
import {
  getOutlineBaseLevel,
  useActiveOutlineItem,
  useOutlineHeight,
  useOutlineSync,
  type ResolveOutlineAnchor,
} from "./useOutlineSync";
import { OutlineItems } from "./OutlineItems";
import { useContentOutlineI18n } from "./i18n";

const TICK_MAX_HEIGHT = 12;
const TICK_MIN_HEIGHT = 6;
const CLOSE_DELAY_MS = 160;

interface ContentOutlineRailProps {
  headers: OutlineHeader[];
  scrollEl?: HTMLElement | null;
  resolveAnchor?: ResolveOutlineAnchor;
  onNavigate?: (header: OutlineHeader, index: number) => void;
  /** 宿主正文使用自有宽度时，刻度条须落在同一套右留白内。 */
  gutterWidth?: CSSProperties["width"];
  /** 刻度条顶边距滚动视口顶边（px），与宿主常驻大纲列的吸顶偏移一致 */
  top?: number;
}

export function ContentOutlineRail({
  headers: incomingHeaders,
  scrollEl,
  resolveAnchor,
  onNavigate,
  gutterWidth = PAGE_MARGIN_CSS,
  top = 16,
}: ContentOutlineRailProps) {
  const { t } = useContentOutlineI18n();
  const { headers, activeId, scrollToHeader } = useOutlineSync(
    incomingHeaders,
    scrollEl,
    resolveAnchor
  );
  const maxHeight = useOutlineHeight(scrollEl, top);
  if (!headers.length) return null;

  return (
    <div className="pointer-events-none sticky top-0 z-10 h-0">
      <div className="ml-auto flex justify-center" style={{ width: gutterWidth, paddingTop: top }}>
        <nav aria-label={t("title")} className="pointer-events-auto">
          <OutlineRail
            headers={headers}
            activeId={activeId}
            onSelect={onNavigate ?? scrollToHeader}
            maxHeight={maxHeight}
          />
        </nav>
      </div>
    </div>
  );
}

export function OutlineRail({
  headers,
  activeId,
  onSelect,
  maxHeight,
}: {
  headers: OutlineHeader[];
  activeId: string | null;
  onSelect(header: OutlineHeader, index: number): void;
  maxHeight: number;
}) {
  const { t } = useContentOutlineI18n();
  const closeTimer = useRef(0);
  const [open, setOpen] = useState(false);
  const railRef = useActiveOutlineItem(activeId, maxHeight);
  const panelScrollRef = useActiveOutlineItem(open ? activeId : null, maxHeight);

  useEffect(() => () => window.clearTimeout(closeTimer.current), []);

  const show = () => {
    window.clearTimeout(closeTimer.current);
    setOpen(true);
  };
  const hide = () => {
    window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => setOpen(false), CLOSE_DELAY_MS);
  };

  const navigate = useMemoizedFn((header: OutlineHeader, index: number) => {
    if (panelScrollRef.current?.contains(document.activeElement)) {
      railRef.current?.focus({ preventScroll: true });
    }
    setOpen(false);
    onSelect(header, index);
  });
  const baseLevel = getOutlineBaseLevel(headers);

  // 刻度条上下各 8px 内边距不参与刻度分配
  const railMaxHeight = maxHeight - 16;
  const tickHeight = Math.max(
    TICK_MIN_HEIGHT,
    Math.min(TICK_MAX_HEIGHT, railMaxHeight / headers.length)
  );

  return (
    <div
      className="relative"
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocus={show}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) hide();
      }}
      onKeyDown={event => {
        if (event.key !== "Escape" || !open) return;
        railRef.current?.focus({ preventScroll: true });
        setOpen(false);
      }}
    >
      {/* 键盘聚焦刻度条后进入完整的标题列表，避免逐个遍历短横线。 */}
      <div
        ref={railRef}
        tabIndex={0}
        aria-label={t("title")}
        className="rounded-tau-sm flex w-6 flex-col items-end overflow-y-auto py-2 outline-none [scrollbar-width:none] focus-visible:shadow-[var(--tau-focus-ring)] [&::-webkit-scrollbar]:hidden"
        style={{ maxHeight: maxHeight || undefined }}
      >
        {headers.map((header, index) => {
          const active = header.id === activeId;
          const depth = Math.min(header.level - baseLevel, 1);
          return (
            <button
              key={header.id}
              type="button"
              tabIndex={-1}
              aria-hidden
              aria-current={active ? "location" : undefined}
              onClick={() => navigate(header, index)}
              style={{ height: tickHeight }}
              className="group/tick flex w-6 shrink-0 cursor-pointer items-center justify-end"
            >
              <span
                className={cn(
                  "ease-tau-out block h-0.5 rounded-full transition-[width,background-color] duration-150",
                  active
                    ? cn("bg-accent", depth ? "w-3" : "w-[18px]")
                    : cn(
                        "bg-line-2 group-hover/tick:bg-ink-3",
                        open && "bg-ink-3",
                        depth ? "w-2" : "w-3.5"
                      )
                )}
              />
            </button>
          );
        })}
      </div>
      <div
        inert={!open}
        className={cn(
          "bg-surface border-line-1 shadow-float rounded-tau-md ease-tau-out absolute top-0 right-[calc(100%+8px)] z-10 flex w-[248px] max-w-[calc(100cqi-48px)] flex-col overflow-hidden border transition-[opacity,translate] duration-150",
          open ? "translate-x-0 opacity-100" : "pointer-events-none translate-x-1.5 opacity-0"
        )}
        style={{ maxHeight: maxHeight || undefined }}
      >
        {/* 右内边距扣掉 FadeScroll 的 6px 透明边 */}
        <FadeScroll scrollRef={panelScrollRef} className="min-h-0 flex-1 pt-1 pr-0.5 pb-2.5 pl-2">
          <OutlineItems headers={headers} activeId={activeId} onSelect={navigate} />
        </FadeScroll>
      </div>
    </div>
  );
}

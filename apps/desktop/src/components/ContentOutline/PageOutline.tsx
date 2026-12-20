import type { ReactNode } from "react";
import { ChevronsRight } from "lucide-react";
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from "motion/react";
import { FadeScroll, IconButton, Tooltip, cn } from "@tau/ui";
import { PAGE_OUTLINE_WIDTH } from "@/utils/pageMargin";
import { OutlineRail } from "./ContentOutlineRail";
import { OutlineItems } from "./OutlineItems";
import { useContentOutlineI18n } from "./i18n";
import type { OutlineHeader } from "./types";
import {
  useActiveOutlineItem,
  useOutlineHeight,
  useOutlineSync,
  type ResolveOutlineAnchor,
} from "./useOutlineSync";

const OUTLINE_HEADER_HEIGHT = 30;

/** 两种形态在同一个格子里交接，退出的那一层立即让出鼠标和键盘。 */
function OutlineLayer({ expanded, children }: { expanded: boolean; children: ReactNode }) {
  const present = useIsPresent();
  const reduced = useReducedMotion();
  const offset = expanded ? 14 : -10;
  return (
    <motion.div
      inert={!present}
      className={cn(
        "col-start-1 row-start-1 min-w-0 self-start justify-self-end",
        expanded && "w-full",
        present && "pointer-events-auto"
      )}
      initial={{ opacity: 0, x: offset }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: offset }}
      transition={
        reduced
          ? { duration: 0 }
          : { duration: present ? 0.18 : 0.12, delay: present ? 0.06 : 0, ease: "easeOut" }
      }
    >
      {children}
    </motion.div>
  );
}

export interface PageOutlineContent {
  headers: OutlineHeader[];
  scrollEl: HTMLElement | null;
  /** 长文源码的定位目标是编辑器内部滚动区，排版仍按外层纸面计算。 */
  anchorScrollEl?: HTMLElement | null;
  resolveAnchor: ResolveOutlineAnchor;
  top: number;
}

export function PageOutline({
  headers: incomingHeaders,
  scrollEl,
  anchorScrollEl = scrollEl,
  resolveAnchor,
  top,
  mode,
  onToggle,
}: PageOutlineContent & {
  mode: "expanded" | "collapsed" | "compact";
  onToggle(): void;
}) {
  const fits = mode !== "compact";
  const expanded = mode === "expanded";
  const { t } = useContentOutlineI18n();
  const { headers, activeId, scrollToHeader } = useOutlineSync(
    incomingHeaders,
    anchorScrollEl,
    resolveAnchor
  );
  const height = useOutlineHeight(scrollEl, top);
  const maxHeight = Math.max(0, height - (fits ? OUTLINE_HEADER_HEIGHT : 0));
  const listRef = useActiveOutlineItem(expanded ? activeId : null, maxHeight);
  const label = t(expanded ? "collapse" : "expand");

  return (
    <nav
      aria-label={t("title")}
      className={cn(
        "pointer-events-none sticky z-10 col-start-3 col-end-5 row-start-1 min-w-0 self-start justify-self-end",
        fits ? "pr-4" : "pr-1"
      )}
      style={{ top, width: fits ? PAGE_OUTLINE_WIDTH : undefined }}
    >
      {fits && (
        <div className="flex items-center gap-0.5" style={{ height: OUTLINE_HEADER_HEIGHT }}>
          <span
            aria-hidden={!expanded}
            className={cn(
              "text-ink-1 text-tau-meta ease-tau-out font-semibold motion-safe:transition-[flex-grow,opacity,translate] motion-safe:duration-(--tau-dur-normal)",
              !expanded && "grow translate-x-3 opacity-0"
            )}
          >
            {t("title")}
          </span>
          <Tooltip content={label} placement={expanded ? "top" : "left"}>
            <IconButton
              aria-label={label}
              aria-expanded={expanded}
              onClick={onToggle}
              className={cn("pointer-events-auto size-6 shrink-0", expanded && "text-ink-3")}
            >
              <ChevronsRight
                size={16}
                strokeWidth={1.75}
                className={cn(
                  "ease-tau-out motion-safe:transition-transform motion-safe:duration-(--tau-dur-normal)",
                  !expanded && "rotate-180"
                )}
              />
            </IconButton>
          </Tooltip>
        </div>
      )}
      <div className="grid">
        <AnimatePresence initial={false} key={fits ? "wide" : "compact"}>
          <OutlineLayer key={mode} expanded={expanded}>
            {expanded ? (
              <div className="flex flex-col" style={{ maxHeight }}>
                <FadeScroll scrollRef={listRef} className="min-h-0 overscroll-y-contain pl-2">
                  <OutlineItems
                    headers={headers}
                    activeId={activeId}
                    onSelect={scrollToHeader}
                    itemClassName="text-ink-2 text-tau-body mt-0.5 border-l-0 px-2 py-1"
                  />
                </FadeScroll>
              </div>
            ) : (
              <OutlineRail
                headers={headers}
                activeId={activeId}
                onSelect={scrollToHeader}
                maxHeight={maxHeight}
              />
            )}
          </OutlineLayer>
        </AnimatePresence>
      </div>
    </nav>
  );
}

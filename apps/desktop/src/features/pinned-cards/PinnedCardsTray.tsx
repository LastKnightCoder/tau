import { memo, useState } from "react";
import { Pin } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { FadeScroll, Popover, cn } from "@tau/ui";
import { usePinnedCardIdList, usePinnedCardsStore } from "@/services/pinned-cards";
import { usePinnedCardsI18n } from "./i18n";
import { usePinnedKindMeta } from "./pinnedCardMeta";

const TrayCardRow = memo(function TrayCardRow({
  contentId,
  onSelect,
}: {
  contentId: number;
  onSelect: () => void;
}) {
  const { t } = usePinnedCardsI18n();
  const card = usePinnedCardsStore(
    useShallow(state => {
      const item = state.cards.find(entry => entry.contentId === contentId);
      return item
        ? { kind: item.kind, refId: item.refId, title: item.title, collapsed: item.collapsed }
        : null;
    })
  );
  const locate = usePinnedCardsStore(s => s.locate);
  const kindMeta = usePinnedKindMeta(card?.kind ?? "card", card?.refId ?? 0);
  if (!card) return null;

  const Icon = kindMeta.icon;
  const title = card.title || t("fallbackTitle", { kind: kindMeta.label, id: card.refId });

  return (
    <button
      type="button"
      onClick={() => {
        onSelect();
        locate(contentId);
      }}
      className="hover:bg-hover flex w-full items-center gap-2 rounded-[8px] px-2 py-1.5 text-left transition-colors"
    >
      <span
        className={cn("rounded-tau-sm grid size-[22px] shrink-0 place-items-center", kindMeta.tone)}
      >
        <Icon className="size-[13px]" strokeWidth={1.8} />
      </span>
      <span className="text-tau-sm text-ink-1 min-w-0 flex-1 truncate">{title}</span>
      {card.collapsed && (
        <span className="bg-hover text-ink-3 text-tau-tiny shrink-0 rounded px-1.5 py-0.5">
          {t("tray.collapsed")}
        </span>
      )}
    </button>
  );
});

/** 标题栏图钉收纳胶囊：仅屏幕存在已钉浮卡时出现，常态零占位；不订阅坐标/尺寸，拖拽零重渲染 */
export function PinnedCardsTray() {
  const { t } = usePinnedCardsI18n();
  const cardIds = usePinnedCardIdList();
  const allCollapsed = usePinnedCardsStore(
    state => state.cards.length > 0 && state.cards.every(card => card.collapsed)
  );
  const setAllCollapsed = usePinnedCardsStore(s => s.setAllCollapsed);
  const arrangeAll = usePinnedCardsStore(s => s.arrangeAll);
  const clearAll = usePinnedCardsStore(s => s.clearAll);
  const [open, setOpen] = useState(false);

  if (!cardIds.length) return null;

  return (
    <div className="app-region-no-drag">
      <Popover
        open={open}
        onOpenChange={setOpen}
        placement="bottom-end"
        arrow={false}
        className="w-[280px] max-w-[280px] p-1.5"
        trigger={
          <button
            type="button"
            title={t("tray.title")}
            aria-label={t("tray.title")}
            className="bg-accent-soft text-accent-text hover:border-accent/40 text-tau-micro inline-flex h-[28px] items-center gap-1.5 rounded-full border border-transparent px-2.5 font-medium tabular-nums transition-colors"
          >
            <Pin size={13} strokeWidth={1.8} className="fill-current" />
            <span>{cardIds.length}</span>
          </button>
        }
      >
        <div className="text-ink-3 text-tau-tiny flex items-center justify-between px-2 pt-1 pb-1.5 select-none">
          <span>{t("tray.heading")}</span>
          <span className="tabular-nums">{t("tray.count", { count: cardIds.length })}</span>
        </div>
        <FadeScroll className="max-h-[260px]">
          {cardIds.map(contentId => (
            <TrayCardRow key={contentId} contentId={contentId} onSelect={() => setOpen(false)} />
          ))}
        </FadeScroll>
        <div className="border-line-2 mt-1.5 flex items-center gap-1 border-t pt-1.5">
          <button
            type="button"
            onClick={() => {
              setAllCollapsed(!allCollapsed);
              setOpen(false);
            }}
            className="text-ink-2 hover:bg-hover hover:text-ink-1 text-tau-micro flex-1 rounded-[7px] px-1.5 py-1 text-center transition-colors"
          >
            {allCollapsed ? t("tray.expandAll") : t("tray.collapseAll")}
          </button>
          <button
            type="button"
            onClick={() => {
              arrangeAll();
              setOpen(false);
            }}
            className="text-ink-2 hover:bg-hover hover:text-ink-1 text-tau-micro flex-1 rounded-[7px] px-1.5 py-1 text-center transition-colors"
          >
            {t("tray.arrange")}
          </button>
          <button
            type="button"
            onClick={() => {
              clearAll();
              setOpen(false);
            }}
            className="text-ink-2 hover:bg-danger-soft hover:text-danger text-tau-micro flex-1 rounded-[7px] px-1.5 py-1 text-center transition-colors"
          >
            {t("tray.closeAll")}
          </button>
        </div>
      </Popover>
    </div>
  );
}

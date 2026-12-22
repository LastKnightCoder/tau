import { ebooksT } from "../i18n";
import {
  Check,
  Copy,
  FilePlus2,
  Highlighter,
  Layers,
  MessageSquare,
  Sparkles,
  Strikethrough,
  Trash2,
  Underline,
  Waves,
} from "lucide-react";
import { cn } from "@tau/ui";
import { MOBILE_AI_ENABLED } from "../../../config/aiFeature";
import { useWindowClass } from "../../../router/windowClass";
import type { BookHighlightColor, BookMarkupStyle } from "../../../services/ebooks";
import { PICKABLE_COLORS } from "../model";

interface BookFloatToolbarProps {
  position?: "top" | "center" | "bottom";
  activeColor: BookHighlightColor;
  activeStyle: BookMarkupStyle;
  isExisting: boolean;
  excerptDocTitle?: string | null;
  onSelectColor: (color: BookHighlightColor) => void;
  onSelectStyle: (style: BookMarkupStyle) => void;
  onWriteNote: () => void;
  onExcerptToDoc: () => void;
  onToCard: () => void;
  onQuickAi: () => void;
  onCopy: () => void;
  onDelete?: () => void;
}

const STYLE_ITEMS: Array<{ key: BookMarkupStyle; label: string; Icon: typeof Highlighter }> = [
  {
    key: "highlight",
    get label() {
      return ebooksT("reading.highlight");
    },
    Icon: Highlighter,
  },
  {
    key: "underline",
    get label() {
      return ebooksT("reading.underline");
    },
    Icon: Underline,
  },
  {
    key: "squiggly",
    get label() {
      return ebooksT("reading.squiggly");
    },
    Icon: Waves,
  },
  {
    key: "strikeout",
    get label() {
      return ebooksT("reading.strikeout");
    },
    Icon: Strikethrough,
  },
];

export function BookFloatToolbar({
  position = "top",
  activeColor,
  activeStyle,
  isExisting,
  excerptDocTitle,
  onSelectColor,
  onSelectStyle,
  onWriteNote,
  onExcerptToDoc,
  onToCard,
  onQuickAi,
  onCopy,
  onDelete,
}: BookFloatToolbarProps) {
  const windowClass = useWindowClass();
  const isPhone = windowClass === "compact";

  return (
    <div
      role="toolbar"
      aria-label={ebooksT("reading.markupBar")}
      onPointerDown={e => e.stopPropagation()}
      className={cn(
        "bg-surface border-line-1 shadow-float absolute left-1/2 z-30 flex max-w-[calc(100%-20px)] -translate-x-1/2 flex-col gap-1.5 rounded-2xl border px-2.5 py-2",
        position === "center"
          ? "top-1/2 -translate-y-1/2"
          : position === "bottom"
            ? "bottom-3"
            : "top-3"
      )}
    >
      <div className="flex items-center gap-1 overflow-x-auto">
        {PICKABLE_COLORS.map(c => (
          <button
            key={c.key}
            type="button"
            onClick={() => onSelectColor(c.key)}
            style={{ background: c.dotColor }}
            aria-label={c.label}
            className={cn(
              "grid h-[22px] w-[22px] shrink-0 place-items-center rounded-full border-2 text-white",
              activeColor === c.key ? "border-ink-1" : "border-transparent"
            )}
          >
            {activeColor === c.key && <Check size={12} strokeWidth={2.6} />}
          </button>
        ))}

        <span className="bg-line-1 mx-1 h-4 w-[1px] shrink-0" />

        {STYLE_ITEMS.map(({ key, label, Icon }) => (
          <button
            key={key}
            type="button"
            onClick={() => onSelectStyle(key)}
            title={label}
            aria-label={label}
            className={cn(
              "grid h-7 w-7 shrink-0 place-items-center rounded-lg transition-colors",
              activeStyle === key ? "bg-accent-soft text-accent-text" : "text-ink-2 hover:bg-hover"
            )}
          >
            <Icon size={15} />
          </button>
        ))}

        {isExisting && onDelete && (
          <>
            <span className="bg-line-1 mx-0.5 h-4 w-[1px] shrink-0" />
            <button
              type="button"
              onClick={onDelete}
              title={ebooksT("reading.deleteMark")}
              aria-label={ebooksT("reading.deleteMark")}
              className="text-danger hover:bg-danger-soft grid h-7 w-7 shrink-0 place-items-center rounded-lg"
            >
              <Trash2 size={14} />
            </button>
          </>
        )}
      </div>

      <div className="flex items-center gap-1 overflow-x-auto">
        <button
          type="button"
          onClick={onExcerptToDoc}
          className="bg-accent text-ink-inverse inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-[11.5px] font-semibold whitespace-nowrap"
        >
          <FilePlus2 size={13} />
          <span className="max-w-[130px] truncate">
            {excerptDocTitle && !isPhone
              ? ebooksT("reading.addTo", { title: excerptDocTitle })
              : ebooksT("reading.addNote")}
          </span>
        </button>

        <button
          type="button"
          onClick={onWriteNote}
          className="text-ink-1 hover:bg-hover inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-[11.5px] font-semibold whitespace-nowrap"
        >
          <MessageSquare size={13} />
          <span>{ebooksT("reading.writeNote")}</span>
        </button>

        {MOBILE_AI_ENABLED && (
          <button
            type="button"
            onClick={onQuickAi}
            className="text-ink-1 hover:bg-hover inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-[11.5px] font-semibold whitespace-nowrap"
          >
            <Sparkles size={13} />
            <span>{ebooksT("reading.ask")}</span>
          </button>
        )}

        {!isPhone && (
          <button
            type="button"
            onClick={onToCard}
            className="text-ink-1 hover:bg-hover inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-[11.5px] font-semibold whitespace-nowrap"
          >
            <Layers size={13} />
            <span>{ebooksT("reading.toCard")}</span>
          </button>
        )}

        <button
          type="button"
          onClick={onCopy}
          className="text-ink-1 hover:bg-hover inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-[11.5px] font-semibold whitespace-nowrap"
        >
          <Copy size={13} />
          <span>{ebooksT("reading.copy")}</span>
        </button>
      </div>
    </div>
  );
}

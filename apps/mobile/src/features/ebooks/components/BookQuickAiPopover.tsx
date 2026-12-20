import { ebooksT } from "../i18n";
import { Copy, Loader2, Sparkles, X } from "lucide-react";
import { cn } from "@tau/ui";
import type { QuickBookAiAction } from "../ebookAi";

interface BookQuickAiPopoverProps {
  open: boolean;
  action: QuickBookAiAction;
  content: string;
  loading: boolean;
  error?: string | null;
  onChangeAction: (action: QuickBookAiAction) => void;
  onSaveAsNote?: () => void;
  onPromoteToChat: () => void;
  onCopy: () => void;
  onClose: () => void;
}

const ACTIONS: Array<{ key: QuickBookAiAction; label: string }> = [
  {
    key: "explain",
    get label() {
      return ebooksT("reading.explain");
    },
  },
  {
    key: "translate",
    get label() {
      return ebooksT("reading.translate");
    },
  },
  {
    key: "summarize",
    get label() {
      return ebooksT("reading.summarize");
    },
  },
];

export function BookQuickAiPopover({
  open,
  action,
  content,
  loading,
  error,
  onChangeAction,
  onSaveAsNote,
  onPromoteToChat,
  onCopy,
  onClose,
}: BookQuickAiPopoverProps) {
  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-label={ebooksT("reading.ask")}
      onPointerDown={e => e.stopPropagation()}
      className="bg-surface border-line-1 shadow-float absolute bottom-4 left-1/2 z-30 flex w-[min(360px,calc(100%-24px))] -translate-x-1/2 flex-col gap-2.5 rounded-[18px] border p-3.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Sparkles size={14} className="text-accent-text shrink-0" />
          <div className="flex items-center gap-1">
            {ACTIONS.map(item => (
              <button
                key={item.key}
                type="button"
                onClick={() => onChangeAction(item.key)}
                className={cn(
                  "rounded-md px-2 py-0.5 text-[11.5px] font-semibold transition-colors",
                  action === item.key
                    ? "bg-accent-soft text-accent-text"
                    : "text-ink-2 hover:bg-hover"
                )}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="text-ink-2 hover:bg-hover grid h-6 w-6 place-items-center rounded-lg"
        >
          <X size={14} />
        </button>
      </div>

      <div className="text-ink-2 max-h-44 overflow-y-auto text-[13px] leading-relaxed whitespace-pre-wrap">
        {error ? (
          <span className="text-danger">{error}</span>
        ) : loading && !content ? (
          <span className="inline-flex items-center gap-1.5">
            <Loader2 size={14} className="animate-spin" />
            <span>{ebooksT("reading.generating")}</span>
          </span>
        ) : (
          content
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {onSaveAsNote && content && !loading && (
          <button
            type="button"
            onClick={onSaveAsNote}
            className="bg-accent text-ink-inverse h-7 rounded-lg px-2.5 text-[11.5px] font-semibold"
          >
            {ebooksT("reading.saveMargin")}
          </button>
        )}
        <button
          type="button"
          onClick={onPromoteToChat}
          className="text-ink-1 hover:bg-hover h-7 rounded-lg px-2.5 text-[11.5px] font-semibold"
        >
          {ebooksT("reading.continueChat")}
        </button>
        {content && (
          <button
            type="button"
            onClick={onCopy}
            className="text-ink-2 hover:bg-hover inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11.5px] font-semibold"
          >
            <Copy size={12} />
            <span>{ebooksT("reading.copy")}</span>
          </button>
        )}
      </div>
    </div>
  );
}

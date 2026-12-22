import { lazy, Suspense } from "react";
import { Copy, Loader2, Sparkles, X } from "lucide-react";
import { useThemeStore } from "@tau/themes/react";
import { cn } from "@tau/ui";
import { ebooksT } from "../i18n";
import type { QuickBookAiAction } from "../ebookAi";

const MarkdownRenderer = __TAU_MOBILE_AI_ENABLED__
  ? lazy(() =>
      import("@tau/chat-ui/conversation").then(module => ({ default: module.MarkdownRenderer }))
    )
  : null;

interface BookQuickAiPopoverProps {
  open: boolean;
  action: QuickBookAiAction;
  content: string;
  loading: boolean;
  saving: boolean;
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
  saving,
  error,
  onChangeAction,
  onSaveAsNote,
  onPromoteToChat,
  onCopy,
  onClose,
}: BookQuickAiPopoverProps) {
  const isDark = useThemeStore(state => state.mode === "dark");
  if (!open || !MarkdownRenderer) return null;

  const generating = (
    <span className="inline-flex items-center gap-1.5">
      <Loader2 size={14} className="animate-spin" />
      <span>{ebooksT("reading.generating")}</span>
    </span>
  );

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

      <div className="text-ink-2 max-h-44 overflow-y-auto overscroll-contain text-[13px] leading-relaxed wrap-anywhere">
        {error ? (
          <span className="text-danger whitespace-pre-wrap">{error}</span>
        ) : loading && !content ? (
          generating
        ) : (
          <Suspense fallback={generating}>
            <MarkdownRenderer content={content} isDark={isDark} />
          </Suspense>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {onSaveAsNote && !loading && !error && content.trim() && (
          <button
            type="button"
            disabled={saving}
            onClick={onSaveAsNote}
            className="bg-accent text-ink-inverse h-7 rounded-lg px-2.5 text-[11.5px] font-semibold"
          >
            {saving ? ebooksT("reading.saving") : ebooksT("reading.saveMargin")}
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

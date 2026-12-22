import { bookErrorMessage, ebooksT } from "../i18n";
import { splitTxtInWorker } from "@tau/epub-engine/txt-worker";
import { useEffect, useRef, useMemo, useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import {
  DEFAULT_TXT_PARSE_OPTIONS,
  TXT_SPLIT_PRESETS,
  compileSafeChapterRegex,
  decodeTxtBytes,
  normalizeTxtParseOptions,
  type TxtSplitResult,
  type TxtEncodingOption,
  type TxtParseOptions,
} from "@tau/epub-engine/txt";
import { useAppContext } from "../../../app/AppContext";
import BottomSheet from "../../../components/BottomSheet";
import { toast } from "../../../components/toast";
import { MOBILE_AI_ENABLED } from "../../../config/aiFeature";
import { suggestTxtSplitRuleWithAi } from "../ebookAi";
import { useEbooksI18n } from "../i18n";

interface TxtSplitSheetProps {
  open: boolean;
  fileName: string;
  bytes: Uint8Array | null;
  initialOptions?: TxtParseOptions;
  isResplit?: boolean;
  existingAnnotationCount?: number;
  submitting?: boolean;
  onClose: () => void;
  onConfirm: (options: TxtParseOptions) => void | Promise<void>;
}

const ENCODINGS: Array<{ value: TxtEncodingOption; label: string }> = [
  {
    value: "auto",
    get label() {
      return ebooksT("reading.auto");
    },
  },
  { value: "utf-8", label: "UTF-8" },
  { value: "gb18030", label: "GB18030" },
  { value: "utf-16le", label: "UTF-16LE" },
];

export function TxtSplitSheet({
  open,
  fileName,
  bytes,
  initialOptions,
  isResplit = false,
  existingAnnotationCount = 0,
  submitting = false,
  onClose,
  onConfirm,
}: TxtSplitSheetProps) {
  const { t } = useEbooksI18n();
  const app = useAppContext();
  const [options, setOptions] = useState<TxtParseOptions>(() =>
    normalizeTxtParseOptions(initialOptions ?? DEFAULT_TXT_PARSE_OPTIONS)
  );
  const [aiPrompt, setAiPrompt] = useState("");
  const [aiLoading, setAiLoading] = useState(false);
  const [aiReason, setAiReason] = useState("");

  const [preview, setPreview] = useState<TxtSplitResult>();
  const decoded = useMemo(
    () => (open && bytes ? decodeTxtBytes(bytes, options.encoding) : null),
    [open, bytes, options.encoding]
  );
  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    setPreview(undefined);
    if (!decoded) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void splitTxtInWorker(decoded.text, options, decoded.detectedEncoding, controller.signal)
        .then(result => {
          if (!controller.signal.aborted) setPreview(result);
        })
        .catch(() => {
          if (!controller.signal.aborted) toast.error(ebooksT("split.failed"));
        });
    }, 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [decoded, options]);
  useEffect(() => () => pending.current?.abort(), [open, bytes]);
  const regexCheck = useMemo(() => {
    if (!options.chapterPattern.trim()) return null;
    return compileSafeChapterRegex(options.chapterPattern);
  }, [options.chapterPattern]);

  const handleAiSuggest = async () => {
    if (!decoded) return;
    const ctrl = new AbortController();
    pending.current?.abort();
    pending.current = ctrl;
    setAiLoading(true);
    setAiReason("");
    try {
      const result = await suggestTxtSplitRuleWithAi({
        setting: app.syncSettings.safeSetting,
        fileName,
        signal: ctrl.signal,
        rawText: decoded.text,
        currentOptions: options,
        userInstruction: aiPrompt,
      });
      if (ctrl.signal.aborted) return;
      setOptions(result.options);
      setAiReason(result.reason);
      toast.success(ebooksT("reading.splitApplied"));
    } catch (err) {
      if (!ctrl.signal.aborted) toast.error(bookErrorMessage(err, ebooksT("reading.detectFailed")));
    } finally {
      if (pending.current === ctrl) setAiLoading(false);
    }
  };

  return (
    <BottomSheet
      dismissible={!submitting}
      open={open}
      title={t("txtSplit.title")}
      onClose={onClose}
    >
      <div className="space-y-3.5 pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-ink-1 truncate text-[14px] font-bold">{fileName}</div>
            <div className="text-ok text-[12px]">
              {preview
                ? ebooksT("reading.encoding", {
                    encoding: preview.detectedEncoding.toUpperCase(),
                    count: preview.chapters.length,
                  })
                : ebooksT("reading.preparing")}
            </div>
          </div>

          <select
            value={options.encoding}
            onChange={e =>
              setOptions(prev =>
                normalizeTxtParseOptions({
                  ...prev,
                  encoding: e.target.value as TxtEncodingOption,
                })
              )
            }
            className="border-line-1 bg-surface text-ink-1 h-8 rounded-lg border px-2 text-[12px]"
          >
            {ENCODINGS.map(enc => (
              <option key={enc.value} value={enc.value}>
                {enc.label}
              </option>
            ))}
          </select>
        </div>

        {isResplit && existingAnnotationCount > 0 && (
          <div className="bg-warn-soft text-warn rounded-xl px-3 py-2 text-[12px] leading-relaxed">
            {ebooksT("reading.anchorHint", { count: existingAnnotationCount })}
          </div>
        )}

        {/* 预设分章规则 */}
        <div className="flex flex-wrap gap-1.5">
          {TXT_SPLIT_PRESETS.map(preset => {
            const label =
              preset.id === "smart"
                ? t("split.smart")
                : preset.id === "english"
                  ? t("split.english")
                  : preset.id === "numeric"
                    ? t("split.numeric")
                    : t("split.length");
            const active = options.chapterPattern === preset.options.chapterPattern;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() =>
                  setOptions(prev =>
                    normalizeTxtParseOptions({
                      ...prev,
                      ...preset.options,
                      ruleLabel: label,
                    })
                  )
                }
                className={`rounded-full border px-2.5 py-1 text-[12px] font-medium transition-colors ${
                  active
                    ? "bg-accent-soft text-accent-text border-accent/40 font-semibold"
                    : "border-line-1 bg-surface text-ink-2"
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>

        {/* AI 智能分章 / 白话指令 */}
        {MOBILE_AI_ENABLED && (
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={aiPrompt}
                onChange={e => setAiPrompt(e.target.value)}
                placeholder={t("txtSplit.promptPlaceholder")}
                className="border-line-1 bg-surface text-ink-1 placeholder:text-ink-3 focus:border-accent h-9 min-w-0 flex-1 rounded-xl border px-3 text-[12.5px] outline-none"
              />
              <button
                type="button"
                disabled={aiLoading || !preview}
                onClick={() => void handleAiSuggest()}
                className="border-line-1 bg-surface text-accent-text active:bg-hover inline-flex h-9 shrink-0 items-center gap-1 rounded-xl border px-3 text-[12.5px] font-semibold disabled:opacity-50"
              >
                {aiLoading ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Sparkles size={14} />
                )}
                <span>{aiPrompt.trim() ? t("txtSplit.generate") : t("txtSplit.aiRule")}</span>
              </button>
            </div>
            {aiReason && <div className="text-ink-2 text-[11.5px]">{aiReason}</div>}
          </div>
        )}

        {/* 自定义正则输入 */}
        <div className="space-y-1">
          <div className="text-ink-2 text-[11.5px] font-semibold">{ebooksT("reading.pattern")}</div>
          <input
            type="text"
            value={options.chapterPattern}
            onChange={e =>
              setOptions(prev =>
                normalizeTxtParseOptions({
                  ...prev,
                  chapterPattern: e.target.value,
                  ruleLabel: ebooksT("reading.custom"),
                })
              )
            }
            className="border-line-1 bg-surface text-ink-1 w-full rounded-xl border px-3 py-2 font-mono text-[12px] outline-none"
          />
          {regexCheck?.error && (
            <div className="text-danger text-[11.5px]">{t("split.invalid")}</div>
          )}
        </div>

        {/* 目录实时预览 */}
        {preview && (
          <div className="border-line-1 max-h-48 space-y-1 overflow-y-auto rounded-xl border p-2">
            {preview.chapters.slice(0, 30).map((ch, idx) => (
              <div
                key={`${idx}-${ch.title}`}
                className="border-line-2 flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[12.5px]"
              >
                <span className="text-ink-1 min-w-0 flex-1 truncate">
                  {idx + 1}. {ch.title}
                </span>
                <span className="text-ink-3 shrink-0 font-mono text-[11px]">
                  {ebooksT("reading.chars", { count: ch.charCount.toLocaleString() })}
                </span>
              </div>
            ))}
            {preview.chapters.length > 30 && (
              <div className="text-ink-3 py-1 text-center text-[11.5px]">
                {ebooksT("reading.previewLimit", { count: preview.chapters.length })}
              </div>
            )}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="border-line-1 bg-surface text-ink-1 h-10 shrink-0 rounded-xl border px-4 text-[13.5px] font-semibold whitespace-nowrap"
          >
            {ebooksT("reading.cancel")}
          </button>
          <button
            type="button"
            disabled={submitting || !preview || Boolean(regexCheck?.error)}
            onClick={() => void onConfirm(options)}
            className="bg-accent text-ink-inverse inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl px-4 text-[13.5px] font-bold whitespace-nowrap disabled:opacity-50"
          >
            {submitting && <Loader2 size={15} className="animate-spin" />}
            <span>{isResplit ? t("txtSplit.resplitConfirm") : t("txtSplit.confirm")}</span>
          </button>
        </div>
      </div>
    </BottomSheet>
  );
}

import { formatTimestampSec } from "../../../services/mediaTime";
import {
  captureContentWriteContext,
  assertContentWriteContext,
  type ContentWriteContext,
} from "../../../services/content-write-context";
import { mediaT } from "../i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import { Captions, Quote, Upload, Sparkles, X } from "lucide-react";
import type { MediaChapterItem, TranscriptSegmentItem } from "../../../services/mediaNotes";
import { parseSubtitleText } from "../../../services/mediaNotes";
import { useLongPress } from "../../../hooks/useLongPress";
import { toast } from "../../../components/toast";

interface MediaTranscriptViewProps {
  transcript: string;
  hasTranscript: boolean;
  segments: TranscriptSegmentItem[];
  chapters?: MediaChapterItem[];
  speakers: Record<string, string>;
  currentTimeMs: number;
  canFetchCaptions: boolean;
  fetchingCaptions?: boolean;
  onFetchCaptions?: () => Promise<void>;
  onImportTranscript: (
    segments: TranscriptSegmentItem[],
    plainText: string,
    context: ContentWriteContext
  ) => Promise<void>;
  onSeek: (timeSec: number) => void;
  onAsk?: (text: string, timeSec: number) => void;
  onQuote?: (text: string, timeSec: number) => void;
}

const SPEAKER_TONES = [
  "bg-tag-1-soft text-tag-1",
  "bg-tag-2-soft text-tag-2",
  "bg-tag-3-soft text-tag-3",
  "bg-tag-4-soft text-tag-4",
  "bg-tag-5-soft text-tag-5",
] as const;

function speakerTone(speakerKey: string): string {
  let hash = 0;
  for (let i = 0; i < speakerKey.length; i += 1) {
    hash = (hash * 31 + speakerKey.charCodeAt(i)) | 0;
  }
  return SPEAKER_TONES[Math.abs(hash) % SPEAKER_TONES.length];
}

export function MediaTranscriptView(props: MediaTranscriptViewProps) {
  const {
    segments,
    chapters = [],
    speakers,
    currentTimeMs,
    canFetchCaptions,
    fetchingCaptions = false,
    onFetchCaptions,
    onImportTranscript,
    onSeek,
    onQuote,
    onAsk,
  } = props;

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const activeRowRef = useRef<HTMLDivElement>(null);
  const userScrolledAtRef = useRef(0);
  const [importing, setImporting] = useState(false);
  const [quotedIndices, setQuotedIndices] = useState<Set<number>>(() => new Set());

  const [selection, setSelection] = useState<{ anchor: number; end: number }>();
  const press = useLongPress(target => {
    const index = target.closest<HTMLElement>("[data-segment]")?.dataset.segment;
    if (index !== undefined) setSelection({ anchor: Number(index), end: Number(index) });
  });
  const start = selection ? Math.min(selection.anchor, selection.end) : -1;
  const end = selection ? Math.max(selection.anchor, selection.end) : -1;
  const selecting = !!onAsk && !!segments[start] && !!segments[end];
  useEffect(() => setSelection(undefined), [segments]);
  const selectedText = () =>
    segments
      .slice(start, end + 1)
      .map(seg => seg.text)
      .join("\n");
  const copySelection = async () => {
    try {
      await navigator.clipboard.writeText(selectedText());
      toast.success(mediaT("selection.copied"));
      setSelection(undefined);
    } catch {
      toast.error(mediaT("selection.copyFailed"));
    }
  };
  const sortedChapters = useMemo(() => [...chapters].sort((a, b) => a.start - b.start), [chapters]);

  // 为每条分段定位它之前首次出现的章节头
  const chapterBySegIndex = useMemo(() => {
    const map = new Map<number, MediaChapterItem[]>();
    if (!sortedChapters.length || !segments.length) return map;
    let chapCursor = 0;
    for (let i = 0; i < segments.length; i += 1) {
      const segStart = segments[i].start;
      const bucket: MediaChapterItem[] = [];
      while (chapCursor < sortedChapters.length) {
        const chap = sortedChapters[chapCursor];
        if (chap.start <= segStart) {
          bucket.push(chap);
          chapCursor += 1;
        } else {
          break;
        }
      }
      if (bucket.length > 0) {
        map.set(i, bucket);
      }
    }
    return map;
  }, [segments, sortedChapters]);

  const activeIndex = useMemo(() => {
    if (!segments.length) return -1;
    return segments.findIndex(seg => currentTimeMs >= seg.start && currentTimeMs < seg.end);
  }, [segments, currentTimeMs]);

  useEffect(() => {
    if (activeIndex < 0 || selecting) return;
    if (Date.now() - userScrolledAtRef.current < 3000) return;
    const scroller = scrollRef.current;
    const row = activeRowRef.current;
    if (!scroller || !row) return;
    const viewport = scroller.getBoundingClientRect();
    const target = row.getBoundingClientRect();
    scroller.scrollBy({
      top: target.top - viewport.top + (target.height - viewport.height) / 2,
      behavior: "smooth",
    });
  }, [activeIndex, selecting]);

  const handleFileChange = async (file: File | undefined) => {
    if (!file) return;
    setImporting(true);
    try {
      const context = await captureContentWriteContext();
      const raw = await file.text();
      assertContentWriteContext(context);
      const parsed = parseSubtitleText(raw);
      if (parsed.length === 0) {
        toast({ type: "warning", text: mediaT("captions.invalid") });
        return;
      }
      const plain = parsed.map(seg => seg.text).join("\n");
      await onImportTranscript(parsed, plain, context);
      toast({ type: "success", text: mediaT("captions.imported", { value: parsed.length }) });
    } catch (error) {
      toast({
        type: "error",
        text: String(error).includes("MEDIA_TRANSCRIPT_CONFLICT")
          ? mediaT("conflict")
          : mediaT("captions.importFailed"),
      });
    } finally {
      setImporting(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  if (!segments.length && props.hasTranscript)
    return (
      <div className="mobile-page-scroll min-h-0 flex-1 overflow-auto px-4 pt-4 whitespace-pre-wrap">
        {props.transcript || mediaT("captions.exists")}
      </div>
    );
  if (segments.length === 0) {
    return (
      <div className="mobile-page-scroll flex min-h-0 flex-1 flex-col items-center justify-center-safe gap-3 overflow-y-auto px-6 pt-4 text-center">
        <div className="bg-hover text-ink-3 grid h-12 w-12 shrink-0 place-items-center rounded-2xl">
          <Captions size={22} />
        </div>
        <p className="text-ink-2 text-[14px] font-medium">{mediaT("captions.empty")}</p>
        <div className="mt-1 flex flex-wrap items-center justify-center gap-2.5">
          {canFetchCaptions && onFetchCaptions && (
            <button
              type="button"
              disabled={fetchingCaptions}
              onClick={() => void onFetchCaptions()}
              className="bg-accent text-ink-inverse inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[13px] font-semibold disabled:opacity-55"
            >
              <Captions size={14} />
              <span>{fetchingCaptions ? mediaT("captions.busy") : mediaT("captions.get")}</span>
            </button>
          )}
          <button
            type="button"
            disabled={importing}
            onClick={() => fileInputRef.current?.click()}
            className="bg-hover text-ink-1 active:bg-press inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[13px] font-semibold disabled:opacity-55"
          >
            <Upload size={14} />
            <span>{importing ? mediaT("import.busy") : mediaT("captions.import")}</span>
          </button>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept=".srt,.vtt,text/plain"
          className="hidden"
          onChange={e => void handleFileChange(e.target.files?.[0])}
        />
      </div>
    );
  }

  return (
    <>
      <div
        ref={scrollRef}
        {...(onAsk ? press : {})}
        className="mobile-page-scroll min-h-0 flex-1 overflow-y-auto px-4 pt-3"
        data-allow-touchmove="true"
        onWheel={() => {
          userScrolledAtRef.current = Date.now();
        }}
        onTouchStart={() => {
          userScrolledAtRef.current = Date.now();
        }}
      >
        <div className="space-y-2">
          {segments.map((seg, idx) => {
            const isActive = idx === activeIndex;
            const isSelected = selecting && idx >= start && idx <= end;
            const isQuoted = onQuote && quotedIndices.has(idx);
            const prevSpeaker = idx > 0 ? segments[idx - 1].speakerId : undefined;
            const showSpeaker = Boolean(seg.speakerId && seg.speakerId !== prevSpeaker);
            const speakerLabel = seg.speakerId ? speakers[seg.speakerId] || seg.speakerId : "";
            const chapterHeaders = chapterBySegIndex.get(idx);
            const startSec = seg.start / 1000;

            return (
              <div key={`${seg.start}-${idx}`}>
                {chapterHeaders?.map((chap, cIdx) => {
                  const chapSec = chap.start / 1000;
                  return (
                    <button
                      key={`${chap.start}-${cIdx}`}
                      type="button"
                      onClick={() => onSeek(chapSec)}
                      className="bg-hover text-ink-1 mt-2 mb-2 flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-[12.5px] font-bold"
                    >
                      <span className="text-ink-3 font-mono text-[11px]">
                        {formatTimestampSec(chapSec)}
                      </span>
                      <span className="truncate">{chap.title}</span>
                    </button>
                  );
                })}

                {showSpeaker && speakerLabel && (
                  <div className="mt-2 mb-1">
                    <span
                      className={`inline-flex rounded-md px-2 py-0.5 text-[11px] font-semibold ${speakerTone(
                        seg.speakerId!
                      )}`}
                    >
                      {speakerLabel}
                    </span>
                  </div>
                )}

                <div
                  ref={isActive ? activeRowRef : undefined}
                  data-segment={idx}
                  onClick={() => {
                    if (selecting && selection) setSelection({ ...selection, end: idx });
                    else onSeek(startSec);
                  }}
                  className={`group flex items-start gap-2.5 rounded-xl px-2.5 py-2 transition-colors ${onAsk ? "select-none [-webkit-touch-callout:none]" : ""} ${
                    isSelected
                      ? "bg-accent-soft"
                      : selecting
                        ? "active:bg-hover"
                        : isActive
                          ? "bg-accent-soft"
                          : isQuoted
                            ? "bg-accent-soft/45"
                            : "active:bg-hover"
                  }`}
                >
                  <span
                    className={`mt-0.5 shrink-0 font-mono text-[11.5px] font-semibold tabular-nums ${
                      isActive ? "text-accent-text" : "text-ink-3"
                    }`}
                  >
                    {formatTimestampSec(startSec)}
                  </span>
                  <p
                    className={`min-w-0 flex-1 text-[14px] leading-relaxed ${
                      isActive ? "text-ink-1 font-medium" : "text-ink-1"
                    }`}
                  >
                    {seg.text}
                  </p>
                  {onQuote && !selecting && (
                    <button
                      type="button"
                      onClick={e => {
                        e.stopPropagation();
                        setQuotedIndices(prev => {
                          const next = new Set(prev);
                          next.add(idx);
                          return next;
                        });
                        onQuote(seg.text, startSec);
                      }}
                      className={`mt-0.5 inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-[11px] font-semibold ${
                        isQuoted
                          ? "bg-accent-soft text-accent-text"
                          : "text-ink-3 hover:text-accent-text active:bg-press"
                      }`}
                      aria-label={mediaT("quote.add")}
                    >
                      <Quote size={11} />
                      <span>{isQuoted ? mediaT("quote.again") : mediaT("quote")}</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
      {selecting && onAsk && (
        <div className="border-line-2 bg-surface shadow-float shrink-0 border-t px-3 pt-2 pb-[calc(8px+var(--mobile-screen-safe-bottom))]">
          <div className="text-ink-3 mb-1 flex items-center justify-between text-[12px]">
            <span>{mediaT("selection.hint", { count: end - start + 1 })}</span>
            <button
              type="button"
              aria-label={mediaT("selection.cancel")}
              className="grid size-8 place-items-center"
              onClick={() => setSelection(undefined)}
            >
              <X size={16} />
            </button>
          </div>
          <div className="flex items-center gap-2 overflow-x-auto text-[13px] font-semibold whitespace-nowrap">
            <button
              type="button"
              className="bg-accent text-ink-inverse inline-flex h-9 flex-auto items-center justify-center gap-1 rounded-full px-3"
              onClick={() => {
                onAsk(selectedText(), segments[start].start / 1000);
                setSelection(undefined);
              }}
            >
              <Sparkles size={14} />
              {mediaT("ai.ask")}
            </button>
            {onQuote && (
              <button
                type="button"
                className="bg-hover h-9 flex-auto rounded-full px-3"
                onClick={() => {
                  onQuote(selectedText(), segments[start].start / 1000);
                  setQuotedIndices(
                    previous =>
                      new Set([
                        ...previous,
                        ...Array.from({ length: end - start + 1 }, (_, i) => start + i),
                      ])
                  );
                  setSelection(undefined);
                }}
              >
                {mediaT("quote.add")}
              </button>
            )}
            <button
              type="button"
              className="bg-hover h-9 flex-auto rounded-full px-3"
              onClick={() => void copySelection()}
            >
              {mediaT("selection.copy")}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Captions, Copy, RefreshCw, Search, Sparkles } from "lucide-react";
import type { VideoCaptionCue } from "@tau/shared/browser-companion";
import { Button, cn, Select } from "@tau/ui";
import { formatTimestamp } from "../../shared/media";
import { useActionsI18n } from "../actions.i18n";
import { groupTranscriptCues } from "../page/transcript";
import { HIGHLIGHT_HEX } from "../page/highlights";
import { useCompanion } from "../state/store";
import { useController } from "./context";

type TranscriptViewMode = "lines" | "chapters";

/** 视频字幕页签：支持逐行 / 章节视图、关键词搜索、播放进度跟随，以及单句高亮 / 引到笔记 / 问 AI */
export function TranscriptTab() {
  const { t } = useActionsI18n();
  const controller = useController();
  const transcript = useCompanion(state => state.transcript);
  const annotations = useCompanion(state => state.annotations);
  const [view, setView] = useState<TranscriptViewMode>("lines");
  const [query, setQuery] = useState("");
  const [follow, setFollow] = useState(true);
  const activeRowRef = useRef<HTMLDivElement | null>(null);

  const hasChapters = transcript.chapters.length >= 2;
  const effectiveView: TranscriptViewMode =
    view === "chapters" && hasChapters ? "chapters" : "lines";

  // 当前播放时间对应的字幕索引
  const activeIndex = useMemo(() => {
    const cues = transcript.cues;
    if (!cues.length) return -1;
    const now = transcript.currentTime;
    let found = -1;
    for (let i = 0; i < cues.length; i += 1) {
      if (cues[i].start <= now + 0.35) found = i;
      else break;
    }
    return found;
  }, [transcript.cues, transcript.currentTime]);

  useEffect(() => {
    if (!follow || activeIndex < 0 || query.trim()) return;
    activeRowRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [activeIndex, follow, query, effectiveView]);

  const highlightedKeySet = useMemo(() => {
    const set = new Set<string>();
    for (const item of annotations) {
      if (!item.anchor?.videoTime) continue;
      set.add(`${Math.round(item.anchor.videoTime.start)}:${item.text}`);
    }
    return set;
  }, [annotations]);

  const isCueHighlighted = (cue: VideoCaptionCue) =>
    highlightedKeySet.has(`${Math.round(cue.start)}:${cue.text.replace(/\s+/g, " ").trim()}`);

  const normalizedQuery = query.trim().toLowerCase();
  const filteredCues = useMemo(() => {
    if (!normalizedQuery) return transcript.cues;
    return transcript.cues.filter(cue => cue.text.toLowerCase().includes(normalizedQuery));
  }, [transcript.cues, normalizedQuery]);

  const chapterGroups = useMemo(
    () => groupTranscriptCues(filteredCues, transcript.chapters),
    [filteredCues, transcript.chapters]
  );

  const trackLabel = useMemo(() => {
    const selected = transcript.tracks[transcript.selectedTrackIndex];
    if (selected?.label) return selected.label;
    if (transcript.language) return transcript.language.toUpperCase();
    return t("transcript.defaultTrack");
  }, [transcript.tracks, transcript.selectedTrackIndex, transcript.language, t]);

  const renderCueRow = (cue: VideoCaptionCue, index: number) => {
    const isActive = transcript.cues[activeIndex] === cue;
    const highlighted = isCueHighlighted(cue);
    const yellowHex = HIGHLIGHT_HEX.yellow;
    return (
      <div
        key={`${cue.start}-${index}`}
        ref={isActive ? activeRowRef : undefined}
        onClick={() => controller.seekVideo(cue.start)}
        className={cn(
          "group rounded-tau-sm relative flex cursor-pointer items-start gap-2 pt-2 pr-2 pb-7 pl-3 transition-colors",
          isActive ? "bg-selected" : "hover:bg-hover"
        )}
      >
        {(isActive || highlighted) && (
          <span
            aria-hidden
            className="absolute top-2 bottom-2 left-1 w-[3px] rounded-full"
            style={{
              background: isActive
                ? "var(--tau-accent)"
                : `color-mix(in srgb, ${yellowHex} 75%, transparent)`,
            }}
          />
        )}
        <span
          className={cn(
            "text-tau-micro font-tau-mono mt-0.5 flex-none rounded px-1.5 py-0.5 font-medium tabular-nums",
            isActive ? "bg-accent text-ink-inverse" : "bg-hover text-ink-2"
          )}
        >
          {formatTimestamp(cue.start)}
        </span>
        <p className="text-tau-body text-ink-1 min-w-0 flex-1 leading-relaxed wrap-anywhere">
          <span
            style={
              highlighted
                ? {
                    background: `color-mix(in srgb, ${yellowHex} 16%, transparent)`,
                    textDecoration: `underline 2px color-mix(in srgb, ${yellowHex} 65%, transparent)`,
                    textUnderlineOffset: "3px",
                    borderRadius: "2px",
                  }
                : undefined
            }
          >
            {cue.text}
          </span>
        </p>
        <div
          onClick={event => event.stopPropagation()}
          className="pointer-events-none absolute right-1.5 bottom-1 flex items-center gap-0.5 opacity-0 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100"
        >
          <button
            type="button"
            title={highlighted ? t("transcript.unhighlight") : t("transcript.highlight")}
            onClick={() => controller.toggleTranscriptHighlight(cue)}
            className="text-ink-1 hover:bg-hover text-tau-micro inline-flex h-[22px] items-center gap-1 rounded-[5px] px-1.5 whitespace-nowrap transition-colors"
          >
            <span
              aria-hidden
              className="inline-block size-2.5 flex-none rounded-full"
              style={{
                background: `color-mix(in srgb, ${yellowHex} 32%, var(--tau-bg-surface))`,
                boxShadow: `inset 0 0 0 1.5px color-mix(in srgb, ${yellowHex} 80%, transparent)`,
              }}
            />
            <span>{highlighted ? t("transcript.highlighted") : t("transcript.highlight")}</span>
          </button>
          <button
            type="button"
            title={t("transcript.toNote")}
            onClick={() => controller.excerptTranscriptCue(cue)}
            className="text-ink-2 hover:bg-hover hover:text-ink-1 text-tau-micro h-[22px] rounded-[5px] px-1.5 whitespace-nowrap transition-colors"
          >
            {t("transcript.noteShort")}
          </button>
          <button
            type="button"
            title={t("transcript.askAi")}
            onClick={() => controller.askTranscriptCue(cue)}
            className="text-accent-text hover:bg-accent-soft text-tau-micro h-[22px] rounded-[5px] px-1.5 font-medium whitespace-nowrap transition-colors"
          >
            {t("ask")}
          </button>
        </div>
      </div>
    );
  };

  const trackSelector =
    transcript.tracks.length > 1 ? (
      <div className="w-[126px] min-w-0 shrink">
        <Select
          size="sm"
          aria-label={t("transcript.selectTrack")}
          value={String(transcript.selectedTrackIndex)}
          onValueChange={val => void controller.transcript.selectTrack(Number(val))}
          options={transcript.tracks.map((track, idx) => ({
            value: String(idx),
            label: track.label,
          }))}
        />
      </div>
    ) : null;

  if (transcript.status === "loading" && transcript.cues.length === 0) {
    return (
      <div className="text-tau-meta text-ink-3 flex flex-1 flex-col items-center justify-center gap-2.5 px-6 py-10 text-center">
        <span className="border-line-1 border-t-accent size-5 animate-spin rounded-full border-2" />
        <span>{t("transcript.loading")}</span>
        {trackSelector}
      </div>
    );
  }

  if (transcript.cues.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-10 text-center">
        <Captions size={24} strokeWidth={1.6} className="text-ink-3" />
        <div className="space-y-1">
          <div className="text-tau-body text-ink-1 font-medium">
            {transcript.status === "error" ? t("transcript.failed") : t("transcript.emptyTitle")}
          </div>
          <p className="text-tau-meta text-ink-3 max-w-[260px] leading-relaxed">
            {transcript.error || t("transcript.emptyHint")}
          </p>
        </div>
        {trackSelector}
        <div className="flex items-center gap-2 pt-1">
          <Button
            size="sm"
            variant="secondary"
            onClick={() => void controller.transcript.load(true)}
          >
            <RefreshCw size={12.5} strokeWidth={1.9} />
            <span>{t("transcript.retry")}</span>
          </Button>
          <Button size="sm" variant="primary" onClick={() => controller.openVideoHandoff()}>
            <span>{t("transcript.handoffAsr")}</span>
            <ArrowRight size={12.5} strokeWidth={2} />
          </Button>
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="border-line-2 flex items-center gap-1.5 border-b px-3.5 py-2">
        {hasChapters && (
          <div className="bg-surface-hover text-tau-micro inline-flex flex-none rounded-[8px] p-0.5">
            <button
              type="button"
              onClick={() => setView("lines")}
              className={cn(
                "rounded-[6px] px-2 py-1 font-medium whitespace-nowrap transition-colors",
                effectiveView === "lines"
                  ? "bg-surface text-ink-1 shadow-card"
                  : "text-ink-3 hover:text-ink-1"
              )}
            >
              {t("transcript.viewLines")}
            </button>
            <button
              type="button"
              onClick={() => setView("chapters")}
              className={cn(
                "rounded-[6px] px-2 py-1 font-medium whitespace-nowrap transition-colors",
                effectiveView === "chapters"
                  ? "bg-surface text-ink-1 shadow-card"
                  : "text-ink-3 hover:text-ink-1"
              )}
            >
              {t("transcript.viewChapters")}
            </button>
          </div>
        )}
        <div className="relative min-w-0 flex-1">
          <Search
            size={12.5}
            strokeWidth={1.9}
            className="text-ink-3 pointer-events-none absolute top-1/2 left-2 -translate-y-1/2"
          />
          <input
            type="text"
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder={t("transcript.searchPlaceholder")}
            aria-label={t("transcript.searchPlaceholder")}
            className="bg-surface-hover border-line-1 text-ink-1 placeholder:text-ink-3 focus:border-accent text-tau-sm h-7 w-full rounded-[8px] border pr-2 pl-7 outline-none"
          />
        </div>
        <button
          type="button"
          aria-pressed={follow}
          onClick={() => setFollow(value => !value)}
          className={cn(
            "text-tau-sm inline-flex h-7 flex-none items-center gap-1 rounded-[8px] px-2 font-medium whitespace-nowrap transition-colors",
            follow
              ? "bg-accent-soft text-accent-text"
              : "bg-surface-hover text-ink-3 hover:text-ink-1"
          )}
        >
          <span className={cn("size-1.5 rounded-full", follow ? "bg-accent" : "bg-ink-3")} />
          <span>{t("transcript.follow")}</span>
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {filteredCues.length === 0 ? (
          <div className="text-tau-meta text-ink-3 flex h-full items-center justify-center px-6 py-10 text-center">
            {t("transcript.noMatch")}
          </div>
        ) : effectiveView === "chapters" ? (
          <div className="space-y-2">
            {chapterGroups.map(({ chapter, cues }) => {
              if (!chapter) return cues.map(renderCueRow);
              if (normalizedQuery && cues.length === 0) return null;
              return (
                <div
                  key={`${chapter.start}-${chapter.title}`}
                  className="border-line-1 rounded-tau-md border p-2"
                >
                  <button
                    type="button"
                    onClick={() => controller.seekVideo(chapter.start)}
                    className="hover:bg-hover rounded-tau-sm flex w-full items-center justify-between gap-2 px-1.5 py-1 text-left transition-colors"
                  >
                    <span className="text-tau-body text-ink-1 min-w-0 flex-1 truncate font-semibold">
                      {chapter.title}
                    </span>
                    <span className="bg-accent-soft text-accent-text text-tau-micro font-tau-mono flex-none rounded px-1.5 py-0.5 tabular-nums">
                      {formatTimestamp(chapter.start)}
                    </span>
                  </button>
                  {cues.length > 0 && (
                    <div className="border-line-2 mt-1 space-y-0.5 border-t pt-1">
                      {cues.map(renderCueRow)}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="space-y-0.5">{filteredCues.map(renderCueRow)}</div>
        )}
      </div>

      <div className="border-line-2 text-tau-sm text-ink-3 flex items-center gap-1.5 border-t px-3.5 py-2">
        {trackSelector ?? (
          <span className="text-tau-sm font-tau-mono min-w-0 truncate tabular-nums">
            {t("transcript.footerCount", {
              track: trackLabel,
              count: transcript.cues.length,
            })}
          </span>
        )}
        <span className="flex-1" />
        <button
          type="button"
          onClick={() => {
            controller.openPanel("chat");
            void controller.chat.ask(t("transcript.summaryPrompt"), { transcriptOnly: true });
          }}
          className="bg-accent-soft text-accent-text rounded-tau-sm text-tau-sm inline-flex h-7 flex-none items-center gap-1 px-2.5 font-medium whitespace-nowrap transition-opacity hover:opacity-90"
        >
          <Sparkles size={12.5} strokeWidth={1.9} />
          <span>{t("transcript.summarize")}</span>
        </button>
        <button
          type="button"
          onClick={() => void controller.copyTranscriptMarkdown()}
          className="bg-hover text-ink-1 hover:bg-press rounded-tau-sm text-tau-sm inline-flex h-7 flex-none items-center gap-1 px-2 whitespace-nowrap transition-colors"
        >
          <Copy size={12.5} strokeWidth={1.8} />
          <span>{t("transcript.copy")}</span>
        </button>
      </div>
    </>
  );
}

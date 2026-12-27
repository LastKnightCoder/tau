import {
  describeReplicaActivity,
  formatClock,
  formatDuration,
  formatRoundSummary,
  formatRoundTrigger,
  type ReplicaActivityProps,
} from "@tau/database-replication/activity";
import { formatSpaceBytes } from "@tau/shared/space-optimization";
import { cn } from "@tau/ui";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useSyncI18n } from "../sync/i18n";

type SyncActivityStripProps = ReplicaActivityProps & {
  feedbackAction?: ReactNode;
};

export function SyncActivityStrip({ feedbackAction, ...props }: SyncActivityStripProps) {
  const { t, locale } = useSyncI18n();
  const { view } = props;
  const formatBytes = (bytes: number) => formatSpaceBytes(bytes, locale);
  const { lead, sub, metric, metricAccent, tone, triggerText, showTrack } = describeReplicaActivity(
    props,
    t,
    locale,
    formatBytes
  );
  const dotClass =
    tone === "warn"
      ? "bg-warn"
      : tone === "danger"
        ? "bg-danger"
        : tone === "ok"
          ? "bg-ok"
          : tone === "accent"
            ? "bg-accent"
            : "bg-ink-3";
  const [expanded, setExpanded] = useState(false);
  return (
    <div
      className={cn(
        "border-line-2 bg-hover mt-3.5 overflow-hidden rounded-[11px] border transition-colors duration-200",
        "hover:border-line-1",
        view.activityMode === "error" && "bg-danger-soft border-danger/25"
      )}
    >
      {/* 严格 4 列定格网格（39px）+ 3px 进度轨 + 2px 边框 = 恒定 44px，零横纵抖动 */}
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}
        className="grid h-[39px] w-full grid-cols-[14px_minmax(0,1fr)_82px_54px] items-center gap-2.5 px-3 text-left"
      >
        <span
          className={cn(
            "size-[7px] justify-self-center rounded-full transition-colors duration-300",
            dotClass
          )}
          aria-hidden="true"
        />
        <span role="status" className="text-tau-meta text-ink-1 min-w-0 truncate tabular-nums">
          <span className="font-medium">{lead}</span>
          {sub && <span className="text-ink-2 font-normal"> · {sub}</span>}
        </span>
        <span
          className={cn(
            "text-tau-sm min-w-0 truncate text-right font-semibold tabular-nums",
            metricAccent ? "text-accent-text" : "text-ink-2"
          )}
        >
          {metric}
        </span>
        <span className="text-tau-micro text-ink-2 inline-flex min-w-0 items-center justify-end gap-0.5 font-medium whitespace-nowrap">
          {expanded ? t("activity.hideDetail") : t("activity.detail")}
          {expanded ? (
            <ChevronUp size={12} aria-hidden="true" />
          ) : (
            <ChevronDown size={12} aria-hidden="true" />
          )}
        </span>
      </button>

      {/* 永久占位 3px 细线轨：DOM 永不卸载，纯 opacity/width 过渡 */}
      <div
        className={cn(
          "relative h-[3px] w-full overflow-hidden transition-colors duration-300",
          showTrack ? "bg-track" : "bg-transparent"
        )}
      >
        <div
          className={cn(
            "absolute inset-y-0 left-0 rounded-full transition-[width,opacity] duration-300 motion-reduce:transition-none",
            view.trackMode === "error"
              ? "bg-danger w-full opacity-50"
              : view.trackMode === "determinate"
                ? view.activityMode === "settled"
                  ? "bg-ok opacity-100"
                  : "bg-accent opacity-100"
                : "bg-accent opacity-0"
          )}
          style={{
            width:
              view.trackMode === "determinate"
                ? `${view.trackPercent}%`
                : view.trackMode === "error"
                  ? "100%"
                  : "0%",
          }}
        />
        <div
          style={{ animationPlayState: view.trackMode === "glide" ? "running" : "paused" }}
          className={cn(
            "bg-ink-3 sync-progress-glide pointer-events-none absolute inset-y-0 rounded-full transition-opacity duration-300",
            view.trackMode === "glide" ? "opacity-45" : "opacity-0"
          )}
        />
      </div>

      {/* 点击展开：4 步流水线 + 最近同步动态 */}
      {expanded && (
        <div className="border-line-2 bg-surface grid h-[min(260px,45vh)] grid-cols-1 gap-4 overflow-y-auto border-t p-3.5 sm:grid-cols-2">
          <div>
            <div className="text-tau-micro text-ink-3 mb-2.5 flex min-h-7 items-center justify-between gap-2 font-semibold">
              <span>
                {t("activity.pipelineTitle")}
                {triggerText ? ` · ${triggerText}` : ""}
              </span>
              <span>{t("activity.pipelineSource")}</span>
            </div>
            <ol className="space-y-2">
              {view.pipeline.map(item => (
                <li key={item.step} className="flex items-center gap-2.5 text-left">
                  <span
                    className={cn(
                      "text-tau-tiny grid size-[18px] shrink-0 place-items-center rounded-full font-bold tabular-nums",
                      item.status === "done"
                        ? "bg-ok-soft text-ok"
                        : item.status === "active"
                          ? "bg-accent-soft text-accent-text"
                          : item.status === "error"
                            ? "bg-danger-soft text-danger"
                            : "bg-hover text-ink-3"
                    )}
                  >
                    {item.status === "done"
                      ? "✓"
                      : item.status === "error"
                        ? "!"
                        : item.status === "skipped"
                          ? "–"
                          : item.index}
                  </span>
                  <span
                    className={cn(
                      "text-tau-sm min-w-0 flex-1 truncate",
                      item.status === "pending" ? "text-ink-3" : "text-ink-1 font-medium"
                    )}
                  >
                    {t(`activity.step.${item.step}`)}
                  </span>
                  <span className="text-tau-micro text-ink-3 shrink-0 tabular-nums">
                    {t(`activity.stepStatus.${item.status}`)}
                  </span>
                </li>
              ))}
            </ol>
          </div>

          <div>
            <div className="text-tau-micro text-ink-3 mb-2.5 flex min-h-7 items-center justify-between gap-2 font-semibold">
              <span className="flex flex-wrap gap-x-2">
                <span>{t("activity.recentTitle")}</span>
                <span className="font-normal">{t("activity.recentMemory")}</span>
              </span>
              {feedbackAction}
            </div>
            {view.recentRounds.length === 0 ? (
              <p className="text-tau-sm text-ink-3 py-1">{t("activity.recentEmpty")}</p>
            ) : (
              <ul className="space-y-1.5 tabular-nums">
                {view.recentRounds.slice(0, 5).map(round => (
                  <li
                    key={round.roundId ?? `${round.finishedAt}-${round.trigger}`}
                    className="bg-hover text-tau-micro flex items-baseline justify-between gap-2 rounded-[8px] px-2 py-1.5"
                  >
                    <div className="flex min-w-0 items-baseline gap-1.5">
                      <span className="text-ink-3 shrink-0">
                        {formatClock(round.finishedAt, locale) ?? "—"}
                      </span>
                      <span className="border-line-2 bg-surface text-ink-2 shrink-0 rounded-[5px] border px-1 py-[1px] text-[10.5px] font-medium">
                        {formatRoundTrigger(round, t)}
                      </span>
                      <span className="text-ink-1 min-w-0 [overflow-wrap:anywhere]">
                        {round.error || formatRoundSummary(round, t, formatBytes)}
                      </span>
                    </div>
                    <span className="text-ink-3 shrink-0">{formatDuration(round.durationMs)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

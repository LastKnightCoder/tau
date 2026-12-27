import {
  describeReplicaActivity,
  formatClock,
  formatDuration,
  formatRoundSummary,
  formatRoundTrigger,
  type ReplicaActivityProps,
} from "@tau/database-replication/activity";
import { historyReplayBlocked } from "@tau/database-replication/diagnostics";
import { formatElapsedClock, formatSpaceBytes } from "@tau/shared/space-optimization";
import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { BottomSheet } from "../../../components/BottomSheet";
import { describeLocalVerification } from "./format";
import { useSyncI18n } from "./i18n";

export function SyncActivityStrip(props: ReplicaActivityProps) {
  const { t, locale } = useSyncI18n();
  const { view, errorText } = props;
  const formatBytes = (bytes: number) => formatSpaceBytes(bytes, locale);
  const { lead, sub, metric, metricAccent, tone, triggerText, showTrack } = describeReplicaActivity(
    props,
    t,
    locale,
    formatBytes
  );
  const progress =
    view.activityMode === "active" && view.macroStep !== "check" ? view.progress : undefined;
  const activeLabel = progress?.applyStep
    ? t(`activity.${progress.applyStep}`)
    : progress && t(`progress.${progress.stage}`);
  const verification = describeLocalVerification(progress, { t, locale });
  const step =
    progress && view.stepIndex
      ? t("activity.currentStep", { step: view.stepIndex, total: view.pipeline.length })
      : undefined;
  const elapsed =
    view.archivePreparation || view.elapsedSeconds === undefined
      ? undefined
      : t("activity.roundElapsed", { time: formatElapsedClock(view.elapsedSeconds) });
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
  const [sheetOpen, setSheetOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setSheetOpen(true)}
        className={`active:bg-press mt-3 block w-full overflow-hidden rounded-[12px] border text-left transition-colors duration-200 ${
          view.activityMode === "error"
            ? "bg-danger-soft border-danger/25"
            : "border-line-2 bg-hover"
        }`}
      >
        {/* 严格 55px 两行 + 3px 进度轨 + 2px 边框 = 恒定 60px，零横纵跳动 */}
        <div className="flex h-[55px] flex-col justify-center gap-0.5 px-2.5">
          <div className="grid grid-cols-[12px_minmax(0,1fr)_minmax(54px,max-content)_14px] items-center gap-2">
            <span
              className={`size-[7px] justify-self-center rounded-full transition-colors duration-300 ${dotClass}`}
              aria-hidden="true"
            />
            <span
              role="status"
              className="text-ink-1 text-tau-sm min-w-0 truncate font-semibold tabular-nums"
            >
              {activeLabel ?? lead}
            </span>
            <span
              className={`text-tau-micro min-w-0 truncate text-right font-semibold tabular-nums ${
                metricAccent ? "text-accent-text" : "text-ink-2"
              }`}
            >
              {step ?? elapsed ?? metric}
            </span>
            <ChevronRight size={14} className="text-ink-3 justify-self-end" aria-hidden="true" />
          </div>
          <div className="text-ink-2 text-tau-micro flex h-4 items-center justify-between gap-2 pl-5 leading-4 tabular-nums">
            <span className="truncate">{verification?.count ?? sub}</span>
            {step && (
              <span className="shrink-0">
                {view.trackMode === "determinate" ? metric : elapsed}
              </span>
            )}
          </div>
        </div>

        {/* 永久占位 3px 进度线 */}
        <div
          className={`relative h-[3px] w-full overflow-hidden transition-colors duration-300 ${
            showTrack ? "bg-track" : "bg-transparent"
          }`}
        >
          <div
            className={`absolute inset-y-0 left-0 rounded-full transition-[width,opacity] duration-300 motion-reduce:transition-none ${
              view.trackMode === "error"
                ? "bg-danger w-full opacity-50"
                : view.trackMode === "determinate"
                  ? view.activityMode === "settled"
                    ? "bg-ok opacity-100"
                    : "bg-accent opacity-100"
                  : "bg-accent opacity-0"
            }`}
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
            className={`bg-ink-3 sync-progress-glide pointer-events-none absolute inset-y-0 rounded-full transition-opacity duration-300 ${
              view.trackMode === "glide" ? "opacity-45" : "opacity-0"
            }`}
          />
        </div>
      </button>

      <BottomSheet
        open={sheetOpen}
        title={t("activity.sheetTitle")}
        onClose={() => setSheetOpen(false)}
      >
        <div className="space-y-4 pb-2">
          {view.activityMode === "error" && (
            <p className="text-danger text-tau-sm [overflow-wrap:anywhere]">
              {errorText} · {sub}
            </p>
          )}
          <div className="border-line-2 bg-hover text-ink-2 text-tau-micro flex flex-wrap items-center justify-between gap-2 rounded-[11px] border px-3 py-2.5">
            {triggerText && (
              <span className="text-ink-1 font-medium">
                {t("activity.triggerLabel", { trigger: triggerText })}
              </span>
            )}
            <span>{t("automatic.backgroundHint")}</span>
          </div>

          <div>
            <div className="text-tau-micro text-ink-3 mb-2 flex items-center justify-between font-semibold">
              <span>{t("activity.pipelineTitle")}</span>
              <span className="tabular-nums">{elapsed ?? t("activity.pipelineSource")}</span>
            </div>
            {verification && (
              <div className="mb-3 space-y-1">
                <p className="text-ink-1 text-tau-sm font-medium tabular-nums">
                  {[verification.title, verification.count].filter(Boolean).join(" · ")}
                </p>
                <p className="text-ink-2 text-tau-micro">{t("activity.verificationHint")}</p>
                {props.retryError && (
                  <p className="text-warn text-tau-micro [overflow-wrap:anywhere]">
                    {t("automatic.retryingAfterError", { reason: props.retryError })}
                  </p>
                )}
              </div>
            )}
            <ol className="space-y-2.5">
              {view.pipeline.map(item => (
                <li key={item.step} className="flex items-center gap-2.5 text-left">
                  <span
                    className={`text-tau-tiny grid size-5 shrink-0 place-items-center rounded-full font-bold tabular-nums ${
                      item.status === "done"
                        ? "bg-ok-soft text-ok"
                        : item.status === "active"
                          ? "bg-accent-soft text-accent-text"
                          : item.status === "error"
                            ? "bg-danger-soft text-danger"
                            : "bg-hover text-ink-3"
                    }`}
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
                    className={`text-tau-sm min-w-0 flex-1 truncate ${
                      item.status === "pending" ? "text-ink-3" : "text-ink-1 font-medium"
                    }`}
                  >
                    {item.step === "transfer" && item.status === "active" && activeLabel
                      ? activeLabel
                      : t(`activity.step.${item.step}`)}
                  </span>
                  <span className="text-tau-micro text-ink-3 shrink-0 tabular-nums">
                    {t(`activity.stepStatus.${item.status}`)}
                  </span>
                </li>
              ))}
            </ol>
          </div>

          <div>
            <div className="text-tau-micro text-ink-3 mb-2 flex items-center justify-between font-semibold">
              <span>{t("activity.recentTitle")}</span>
              <span>{t("activity.recentMemory")}</span>
            </div>
            {view.recentRounds.length === 0 ? (
              <p className="text-tau-sm text-ink-3 py-1">{t("activity.recentEmpty")}</p>
            ) : (
              <ul className="space-y-1.5 tabular-nums">
                {view.recentRounds.slice(0, 5).map(round => (
                  <li
                    key={round.roundId ?? `${round.finishedAt}-${round.trigger}`}
                    className="bg-hover text-tau-micro flex items-baseline justify-between gap-2 rounded-[9px] px-2.5 py-2"
                  >
                    <div className="flex min-w-0 items-baseline gap-1.5">
                      <span className="text-ink-3 shrink-0">
                        {formatClock(round.finishedAt, locale) ?? "—"}
                      </span>
                      <span className="border-line-2 bg-surface text-ink-2 shrink-0 rounded-[5px] border px-1.5 py-[1px] text-[10.5px] font-medium">
                        {formatRoundTrigger(round, t)}
                      </span>
                      <span className="text-ink-1 min-w-0 [overflow-wrap:anywhere]">
                        {round.error && historyReplayBlocked(round.error.split(":", 1)[0])
                          ? t("automatic.historyTitle")
                          : round.error || formatRoundSummary(round, t, formatBytes)}
                      </span>
                    </div>
                    <span className="text-ink-3 shrink-0">{formatDuration(round.durationMs)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </BottomSheet>
    </>
  );
}

import { ChevronRight, LoaderCircle, TriangleAlert } from "lucide-react";
import {
  dismissSpaceOptimizationBanner,
  expandSpaceOptimizationDialog,
  isOptimizationBusy,
  openSpaceOptimizationPrecheck,
  useSpaceOptimization,
} from "@tau/shared/space-optimization";
import { GroupLabel } from "../../../components/GroupLabel";
import { GroupCard, GroupNote, GroupRow, IconSparkles } from "../components/ui";
import {
  formatElapsedClock,
  formatLastOptimizedLabel,
  formatSpaceBytes,
  formatStageName,
  useMobileSpaceOptimizationI18n,
} from "./i18n";
import { MobileProgressTrack } from "./SpaceOptimizationParts";

/** 数据库页顶部的异常中断恢复 / 同步待恢复横幅（常态零占位）。 */
export function MobileOptimizationBanner({ database }: { database: string }) {
  const { t } = useMobileSpaceOptimizationI18n();
  const state = useSpaceOptimization(database);
  const ex = state.phase === "exception" ? state.exception : null;

  if (!database || !ex || ex.bannerDismissed) return null;
  if (ex.reason !== "interrupted" && ex.reason !== "sync-pending") return null;

  const isInterrupted = ex.reason === "interrupted";
  return (
    <div className="bg-warn-soft border-warn/25 mb-3 flex items-start justify-between gap-2.5 rounded-[14px] border p-3">
      <div className="flex min-w-0 items-start gap-2.5">
        <TriangleAlert size={16} strokeWidth={2} className="text-warn mt-0.5 shrink-0" />
        <div className="min-w-0">
          <div className="text-ink-1 text-[13px] font-semibold">
            {t(isInterrupted ? "ex.interrupted.title" : "ex.sync-pending.title")}
          </div>
          <div className="text-ink-2 mt-0.5 text-[11.5px] leading-snug">
            {t(isInterrupted ? "ex.interrupted.bannerBody" : "ex.sync-pending.bannerBody")}
          </div>
        </div>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1">
        <button
          type="button"
          onClick={() => expandSpaceOptimizationDialog(database)}
          className="bg-surface border-line-1 text-ink-1 rounded-full border px-2.5 py-1 text-[11.5px] font-semibold"
        >
          {t("action.viewDetail")}
        </button>
        {isInterrupted && (
          <button
            type="button"
            onClick={() => dismissSpaceOptimizationBanner(database)}
            className="text-ink-3 px-1.5 text-[11px]"
          >
            {t("action.gotIt")}
          </button>
        )}
      </div>
    </div>
  );
}

/** 融入「我的 → 同步 → 数据库」列表下方的当前数据库维护分组。 */
export function DatabaseMaintenanceSection({
  database,
  disabled,
}: {
  database: string;
  disabled?: boolean;
}) {
  const { t, locale } = useMobileSpaceOptimizationI18n();
  const state = useSpaceOptimization(database, true);

  if (!database) return null;

  const busy = isOptimizationBusy(state);
  const sizeText = formatSpaceBytes(state.summary?.currentBytes ?? 0, locale);
  const lastTime = formatLastOptimizedLabel(t, state.summary?.lastOptimizedAt ?? null);

  return (
    <div className="mt-4 space-y-1">
      <GroupLabel>{t("entry.groupLabel")}</GroupLabel>
      <GroupCard>
        {busy && state.running ? (
          <GroupRow onClick={() => expandSpaceOptimizationDialog(database)}>
            <span className="bg-accent-soft text-accent-text grid h-8 w-8 shrink-0 place-items-center rounded-[10px]">
              <LoaderCircle size={17} strokeWidth={2} className="animate-spin" />
            </span>
            <span className="min-w-0 flex-1 space-y-1.5">
              <span className="flex items-center justify-between gap-2">
                <span className="text-ink-1 truncate text-[14px] font-medium tabular-nums">
                  {t("entry.runningTitle", {
                    step: state.running.stageIndex,
                    stage: formatStageName(t, state.running.stage),
                  })}
                </span>
                <span className="text-accent-text shrink-0 text-[12px] font-semibold tabular-nums">
                  {formatElapsedClock(state.running.elapsedSec)}
                </span>
              </span>
              <MobileProgressTrack
                percent={state.phase === "stopping" ? null : state.running.percent}
                label={formatStageName(t, state.running.stage)}
              />
            </span>
            <ChevronRight size={16} className="text-ink-3 shrink-0" aria-hidden="true" />
          </GroupRow>
        ) : (
          <GroupRow
            disabled={disabled}
            onClick={() => void openSpaceOptimizationPrecheck(database)}
          >
            <IconSparkles />
            <span className="min-w-0 flex-1">
              <span className="text-ink-1 flex items-center gap-1.5 text-[14.5px] font-medium">
                <span>{t("entry.title")}</span>
              </span>
              <span className="text-ink-3 block text-[11.5px] tabular-nums">
                {state.summary ? t("entry.meta", { size: sizeText, lastTime }) : "—"}
              </span>
            </span>
            <span className="text-ink-2 flex shrink-0 items-center gap-1 text-[12.5px]">
              <span>{t("entry.actionShort")}</span>
              <ChevronRight size={16} className="text-ink-3" aria-hidden="true" />
            </span>
          </GroupRow>
        )}
      </GroupCard>
      <GroupNote>{t("entry.footnote")}</GroupNote>
    </div>
  );
}

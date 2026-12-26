import { Info } from "lucide-react";
import { Button, Spinner } from "@tau/ui";
import {
  dismissSpaceOptimizationBanner,
  expandSpaceOptimizationDialog,
  isOptimizationBusy,
  openSpaceOptimizationPrecheck,
  useSpaceOptimization,
} from "@tau/shared/space-optimization";
import useSettingStore from "@/stores/useSettingStore";
import { Banner, FlowTrack } from "../parts";
import {
  formatElapsedClock,
  formatLastOptimizedLabel,
  formatSpaceBytes,
  formatStageName,
  useDesktopSpaceOptimizationI18n,
} from "./i18n";

/** 标题栏右上角实时进度胶囊（30px 高，对齐 SubagentAttention，仅在收起后运行中展示）。 */
export function SpaceOptimizationAttention() {
  const { t } = useDesktopSpaceOptimizationI18n();
  const active = useSettingStore(state => state.setting.database.active);
  const state = useSpaceOptimization(active);

  if (
    active &&
    state.exception?.reason === "interrupted" &&
    !state.exception.bannerDismissed &&
    !state.dialogOpen
  ) {
    return (
      <div className="app-region-no-drag">
        <Button size="sm" onClick={() => expandSpaceOptimizationDialog(active)}>
          <Info className="size-3.5" />
          {t("ex.interrupted.title")}
        </Button>
      </div>
    );
  }
  if (!active || !isOptimizationBusy(state) || state.dialogOpen || !state.running) {
    return null;
  }

  const progressText =
    state.phase === "stopping"
      ? t("titlebar.stopping")
      : t("titlebar.running", {
          progress:
            state.running.percent !== null
              ? `${state.running.stageIndex}/6 (${state.running.percent}%)`
              : `${state.running.stageIndex}/6`,
        });

  return (
    <div className="app-region-no-drag flex items-center">
      <button
        type="button"
        onClick={() => expandSpaceOptimizationDialog(active)}
        className="bg-surface text-ink-1 border-line-1 hover:bg-hover text-tau-meta shadow-card flex h-[30px] items-center gap-2 rounded-full border px-3 font-medium tabular-nums"
      >
        <Spinner className="size-3 border-[1.5px]" />
        <span>{progressText}</span>
        <span className="text-ink-3">{formatElapsedClock(state.running.elapsedSec)}</span>
      </button>
    </div>
  );
}

/** 主工作区顶栏只读提示条：仅在空间优化后台运行期间出现，日常零占位。 */
export function SpaceOptimizationReadOnlyStrip() {
  const { t } = useDesktopSpaceOptimizationI18n();
  const active = useSettingStore(state => state.setting.database.active);
  const state = useSpaceOptimization(active);

  if (!active || !isOptimizationBusy(state) || !state.running) {
    return null;
  }

  return (
    <div className="border-line-1 bg-info-soft text-ink-1 flex flex-none items-center justify-between gap-3 border-b px-4 py-2">
      <div className="flex min-w-0 items-center gap-2 text-[12.5px]">
        <Info size={14} strokeWidth={1.75} className="text-info flex-none" />
        <span className="truncate">
          <b className="font-semibold">{t("readonly.bannerTitle")}</b>
          {" · "}
          <span className="text-ink-2 tabular-nums">
            {t("readonly.bannerBody", {
              step: state.running.stageIndex,
              stage: formatStageName(t, state.running.stage),
            })}
          </span>
        </span>
      </div>
      <Button size="sm" onClick={() => expandSpaceOptimizationDialog(active)}>
        {t("entry.viewProgress")}
      </Button>
    </div>
  );
}

/** 本地数据库设置页顶部恢复/待处理横幅（覆盖异常中断恢复与完成但同步未恢复）。 */
export function LocalDatabaseOptimizationBanner({ databaseName }: { databaseName: string }) {
  const { t } = useDesktopSpaceOptimizationI18n();
  const state = useSpaceOptimization(databaseName);
  const ex = state.phase === "exception" ? state.exception : null;

  if (!ex || ex.bannerDismissed) return null;
  if (ex.reason !== "interrupted" && ex.reason !== "sync-pending") return null;

  const isInterrupted = ex.reason === "interrupted";
  return (
    <Banner
      tone="warn"
      className="mb-4"
      actions={
        <>
          <Button size="sm" onClick={() => expandSpaceOptimizationDialog(databaseName)}>
            {t("action.viewDetail")}
          </Button>
          {isInterrupted && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => dismissSpaceOptimizationBanner(databaseName)}
            >
              {t("action.gotIt")}
            </Button>
          )}
        </>
      }
    >
      <b>{t(isInterrupted ? "ex.interrupted.title" : "ex.sync-pending.title")}</b>
      <br />
      {t(isInterrupted ? "ex.interrupted.bannerBody" : "ex.sync-pending.bannerBody")}
    </Banner>
  );
}

/** 融入「当前数据库」分组底部的低负担空间优化行（运行中收起后就地展示阶段进度条）。 */
export function LocalDatabaseOptimizationRow({ databaseName }: { databaseName: string }) {
  const { t, locale } = useDesktopSpaceOptimizationI18n();
  const state = useSpaceOptimization(databaseName, true);
  const busy = isOptimizationBusy(state);

  if (busy && state.running) {
    const stageLabel = formatStageName(t, state.running.stage);
    return (
      <div className="border-line-2 mt-3 grid gap-2 border-t pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-tau-body text-ink-1 flex items-center gap-2 font-medium tabular-nums">
            <Spinner className="size-3.5" />
            <span>
              {t("entry.runningTitle", { step: state.running.stageIndex, stage: stageLabel })}
            </span>
          </div>
          <div className="flex items-center gap-2.5 tabular-nums">
            <span className="text-tau-meta text-ink-2">
              {t("entry.runningElapsed", {
                elapsed: formatElapsedClock(state.running.elapsedSec),
              })}
            </span>
            <Button size="sm" onClick={() => expandSpaceOptimizationDialog(databaseName)}>
              {t("entry.viewProgress")}
            </Button>
          </div>
        </div>
        {state.running.percent !== null && state.phase === "running" ? (
          <div className="bg-track relative h-2 w-full overflow-hidden rounded-full">
            <div
              className="bg-accent h-full rounded-full transition-[width] duration-200"
              style={{ width: `${state.running.percent}%` }}
            />
          </div>
        ) : (
          <FlowTrack label={stageLabel} />
        )}
      </div>
    );
  }

  const sizeText = formatSpaceBytes(state.summary?.currentBytes ?? 0, locale);
  const lastTime = formatLastOptimizedLabel(t, state.summary?.lastOptimizedAt ?? null);

  return (
    <div className="border-line-2 mt-3 flex flex-wrap items-center justify-between gap-3 border-t pt-3">
      <div className="min-w-0">
        <div className="text-tau-body text-ink-1 flex items-center gap-2 font-medium">
          <span>{t("entry.title")}</span>
        </div>
        <div className="text-tau-meta text-ink-3 mt-0.5 tabular-nums">
          {state.summary ? t("entry.meta", { size: sizeText, lastTime }) : "—"}
        </div>
      </div>
      <Button onClick={() => void openSpaceOptimizationPrecheck(databaseName)}>
        {t("entry.action")}
      </Button>
    </div>
  );
}

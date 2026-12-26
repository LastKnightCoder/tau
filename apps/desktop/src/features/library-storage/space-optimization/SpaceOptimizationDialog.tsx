import "./adapter";
import { useEffect, useState } from "react";
import clsx from "clsx";
import { Lock } from "lucide-react";
import { Button, Dialog, DialogBody, toast } from "@tau/ui";
import {
  askStopSpaceOptimization,
  cancelStopSpaceOptimization,
  collapseSpaceOptimizationDialog,
  confirmStopSpaceOptimization,
  dismissSpaceOptimizationBanner,
  openSpaceOptimizationPrecheck,
  retrySpaceOptimizationSync,
  startSpaceOptimization,
  useSpaceOptimization,
  watchSpaceRecovery,
} from "@tau/shared/space-optimization";
import useSettingStore from "@/stores/useSettingStore";
import { libraryDisplayName } from "../move-state";
import { describeExceptionCopy, useDesktopSpaceOptimizationI18n } from "./i18n";
import {
  CompletedSummaryBody,
  ExceptionSafetyBody,
  PrecheckBody,
  RunningProgressBody,
} from "./SpaceOptimizationParts";

/** 桌面端空间优化全局弹窗：挂载于 LibraryGate，支持收起至后台继续只读浏览笔记。 */
export function SpaceOptimizationDialog() {
  const { t, locale } = useDesktopSpaceOptimizationI18n();
  const active = useSettingStore(state => state.setting.database.active);
  const state = useSpaceOptimization(active);
  useEffect(() => watchSpaceRecovery(active), [active]);
  const [retryingSync, setRetryingSync] = useState(false);

  if (!active || state.phase === "idle") return null;

  const displayName = libraryDisplayName(active);
  const isChecking = state.phase === "prechecking";
  const isStopping = state.phase === "stopping";
  const locked = isChecking || isStopping;

  const handleOpenChange = (open: boolean) => {
    if (open || locked) return;
    collapseSpaceOptimizationDialog(active);
  };

  let title = t("dialog.precheckTitle", { name: displayName });
  let badgeNode: React.ReactNode = null;

  if (state.phase === "running" || state.phase === "stopping") {
    title = t("dialog.runningTitle", { name: displayName });
  } else if (state.phase === "completed") {
    title = t("dialog.doneTitle");
    badgeNode = (
      <span className="bg-ok-soft text-ok text-tau-micro rounded-full px-2 py-0.5 font-medium">
        {t("dialog.verifiedBadge")}
      </span>
    );
  } else if (state.phase === "exception" && state.exception) {
    const copy = describeExceptionCopy(t, state.exception, locale);
    title = copy.title;
    const tone =
      state.exception.reason === "disk-full" || state.exception.reason === "integrity-failed"
        ? "bg-danger-soft text-danger"
        : state.exception.reason === "no-need" || state.exception.reason === "user-stopped"
          ? "bg-info-soft text-info"
          : "bg-warn-soft text-warn";
    badgeNode = (
      <span className={clsx("text-tau-micro rounded-full px-2 py-0.5 font-medium", tone)}>
        {copy.badge}
      </span>
    );
  }

  let footer: React.ReactNode = null;

  if (state.phase === "prechecking" || state.phase === "ready") {
    footer = (
      <>
        <span className="text-tau-meta text-ink-3 mr-auto min-w-0 truncate">
          {isChecking ? t("dialog.checkingHint") : t("dialog.readyHint")}
        </span>
        <Button disabled={isChecking} onClick={() => collapseSpaceOptimizationDialog(active)}>
          {t("action.cancel")}
        </Button>
        <Button
          variant="primary"
          disabled={isChecking}
          onClick={() => startSpaceOptimization(active)}
        >
          {t("action.start")}
        </Button>
      </>
    );
  } else if ((state.phase === "running" || state.phase === "stopping") && state.running) {
    if (state.running.confirmingStop) {
      footer = (
        <div className="bg-warn-soft border-warn/30 rounded-tau-sm flex w-full items-center justify-between gap-3 border px-3 py-2">
          <span className="text-tau-sm text-ink-1">{t("stop.confirmPrompt")}</span>
          <div className="flex flex-none items-center gap-1.5">
            <Button size="sm" onClick={() => cancelStopSpaceOptimization(active)}>
              {t("stop.keepRunning")}
            </Button>
            <Button
              size="sm"
              variant="danger"
              onClick={() => void confirmStopSpaceOptimization(active)}
            >
              {t("stop.confirmAction")}
            </Button>
          </div>
        </div>
      );
    } else if (isStopping) {
      footer = (
        <>
          <span className="text-tau-meta text-ink-3 mr-auto min-w-0 truncate">
            {t("hint.stopping")}
          </span>
          <Button loading disabled>
            {t("stop.stoppingButton")}
          </Button>
        </>
      );
    } else if (!state.running.stoppable) {
      footer = (
        <>
          <span className="bg-hover text-ink-2 text-tau-micro mr-auto inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-medium">
            <Lock size={12} strokeWidth={1.85} />
            {t("stop.lockedBadge")}
          </span>
          <Button onClick={() => collapseSpaceOptimizationDialog(active)}>
            {t("action.collapse")}
          </Button>
        </>
      );
    } else {
      footer = (
        <>
          <Button
            variant="ghost"
            className="mr-auto"
            onClick={() => askStopSpaceOptimization(active)}
          >
            {t("stop.ask")}
          </Button>
          <Button onClick={() => collapseSpaceOptimizationDialog(active)}>
            {t("action.collapse")}
          </Button>
        </>
      );
    }
  } else if (state.phase === "completed") {
    footer = (
      <>
        <span className="text-tau-meta text-ink-3 mr-auto min-w-0 truncate">
          {t("done.footHint")}
        </span>
        <Button variant="primary" onClick={() => collapseSpaceOptimizationDialog(active)}>
          {t("action.done")}
        </Button>
      </>
    );
  } else if (state.phase === "exception" && state.exception) {
    const reason = state.exception.reason;

    if (reason === "interrupted") {
      footer = (
        <Button variant="primary" onClick={() => dismissSpaceOptimizationBanner(active)}>
          {t("action.gotIt")}
        </Button>
      );
    } else if (reason === "no-need" || reason === "user-stopped") {
      footer = (
        <Button variant="primary" onClick={() => collapseSpaceOptimizationDialog(active)}>
          {reason === "no-need" ? t("action.gotIt") : t("action.done")}
        </Button>
      );
    } else if (reason === "sync-busy" || reason === "disk-full" || reason === "unconfirmed") {
      footer = (
        <>
          <Button onClick={() => collapseSpaceOptimizationDialog(active)}>
            {t("action.close")}
          </Button>
          <Button variant="primary" onClick={() => void openSpaceOptimizationPrecheck(active)}>
            {t("action.recheck")}
          </Button>
        </>
      );
    } else if (reason === "sync-pending") {
      footer = (
        <>
          <Button disabled={retryingSync} onClick={() => collapseSpaceOptimizationDialog(active)}>
            {t("action.close")}
          </Button>
          <Button
            variant="primary"
            loading={retryingSync}
            onClick={async () => {
              setRetryingSync(true);
              try {
                if (!(await retrySpaceOptimizationSync(active)))
                  toast.error(t("ex.sync-pending.title"));
              } finally {
                setRetryingSync(false);
              }
            }}
          >
            {t("action.retrySync")}
          </Button>
        </>
      );
    }
  }

  return (
    <Dialog
      open={state.dialogOpen}
      onOpenChange={handleOpenChange}
      locked={locked}
      title={title}
      subtitle={displayName}
      width={560}
      footer={footer}
    >
      <DialogBody>
        <div className="grid gap-3.5">
          {badgeNode && <div className="flex flex-wrap items-center gap-2">{badgeNode}</div>}

          {(state.phase === "prechecking" || state.phase === "ready") && (
            <PrecheckBody checking={isChecking} precheck={state.precheck} />
          )}

          {state.stopFailed && state.phase === "running" && <p role="alert">{t("stop.failed")}</p>}
          {(state.phase === "running" || state.phase === "stopping") && state.running && (
            <RunningProgressBody running={state.running} isStopping={isStopping} />
          )}

          {state.phase === "completed" && state.completed && (
            <CompletedSummaryBody completed={state.completed} databaseName={displayName} />
          )}

          {state.phase === "exception" && state.exception && (
            <ExceptionSafetyBody exception={state.exception} />
          )}
        </div>
      </DialogBody>
    </Dialog>
  );
}

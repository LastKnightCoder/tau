import "./adapter";
import { useEffect, useState } from "react";
import { Lock } from "lucide-react";
import {
  askStopSpaceOptimization,
  cancelStopSpaceOptimization,
  collapseSpaceOptimizationDialog,
  confirmStopSpaceOptimization,
  dismissSpaceOptimizationBanner,
  expandSpaceOptimizationDialog,
  openSpaceOptimizationPrecheck,
  retrySpaceOptimizationSync,
  startSpaceOptimization,
  useSpaceOptimization,
  watchSpaceRecovery,
} from "@tau/shared/space-optimization";
import { BottomSheet } from "../../../components/BottomSheet";
import { toast } from "../../../components/toast";
import { databaseDisplayName } from "../../../services/database-name";
import { describeExceptionCopy, useMobileSpaceOptimizationI18n } from "./i18n";
import {
  MobileCompletedBody,
  MobileExceptionBody,
  MobilePrecheckBody,
  MobileRunningBody,
} from "./SpaceOptimizationParts";

const PRIMARY_BTN =
  "bg-accent text-ink-inverse active:bg-accent-hover flex min-h-11 w-full items-center justify-center rounded-[12px] px-4 text-[14px] font-semibold transition-colors disabled:opacity-45";
const SECONDARY_BTN =
  "border-line-1 bg-surface text-ink-1 active:bg-hover flex min-h-10 w-full items-center justify-center rounded-[12px] border px-4 text-[13.5px] font-semibold transition-colors disabled:opacity-45";
const GHOST_BTN =
  "text-ink-2 active:bg-hover flex h-9 w-full items-center justify-center rounded-[11px] px-4 text-[13px] font-medium transition-colors disabled:opacity-45";
const DANGER_BTN =
  "bg-danger text-ink-inverse flex min-h-10 w-full items-center justify-center rounded-[11px] px-3 text-[13px] font-semibold transition-opacity active:opacity-88";

export function SpaceOptimizationSheet({ database }: { database: string }) {
  const { t, locale } = useMobileSpaceOptimizationI18n();
  const state = useSpaceOptimization(database);
  useEffect(() => watchSpaceRecovery(database), [database]);
  const [retryingSync, setRetryingSync] = useState(false);

  const needsAttention =
    state.exception?.reason === "interrupted" && !state.exception.bannerDismissed;
  useEffect(() => {
    if (!database || !needsAttention) return;
    return toast({
      type: "warning",
      text: t("ex.interrupted.title"),
      duration: 8000,
      action: {
        label: t("action.viewDetail"),
        onClick: () => expandSpaceOptimizationDialog(database),
      },
    });
  }, [database, needsAttention, t]);

  if (!database || state.phase === "idle") return null;

  const displayName = databaseDisplayName(database);
  const isChecking = state.phase === "prechecking";
  const isStopping = state.phase === "stopping";
  const locked = isChecking || isStopping;

  let title = t("dialog.precheckTitle", { name: displayName });
  let statusBadge: { text: string; className: string } | null = null;

  if (state.phase === "running" || state.phase === "stopping") {
    title = t("dialog.runningTitle", { name: displayName });
  } else if (state.phase === "completed") {
    title = t("dialog.doneTitle");
    statusBadge = { text: t("dialog.verifiedBadge"), className: "bg-ok-soft text-ok" };
  } else if (state.phase === "exception" && state.exception) {
    const copy = describeExceptionCopy(t, state.exception, locale);
    title = copy.title;
    const tone =
      state.exception.reason === "disk-full" || state.exception.reason === "integrity-failed"
        ? "bg-danger-soft text-danger"
        : state.exception.reason === "no-need" || state.exception.reason === "user-stopped"
          ? "bg-info-soft text-info"
          : "bg-warn-soft text-warn";
    statusBadge = { text: copy.badge, className: tone };
  }

  const collapse = () => {
    if (!locked) collapseSpaceOptimizationDialog(database);
  };

  let footerNode: React.ReactNode = null;

  if (state.phase === "prechecking" || state.phase === "ready") {
    footerNode = (
      <div className="space-y-2 pt-1">
        <button
          type="button"
          className={PRIMARY_BTN}
          disabled={isChecking}
          onClick={() => startSpaceOptimization(database)}
        >
          {t("action.start")}
        </button>
        <button type="button" className={GHOST_BTN} disabled={isChecking} onClick={collapse}>
          {t("action.cancel")}
        </button>
      </div>
    );
  } else if ((state.phase === "running" || state.phase === "stopping") && state.running) {
    if (state.running.confirmingStop) {
      footerNode = (
        <div className="bg-warn-soft border-warn/30 space-y-2.5 rounded-[12px] border p-3">
          <p className="text-ink-1 text-[12.5px] leading-snug">{t("stop.confirmPrompt")}</p>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              className={SECONDARY_BTN}
              onClick={() => cancelStopSpaceOptimization(database)}
            >
              {t("stop.keepRunning")}
            </button>
            <button
              type="button"
              className={DANGER_BTN}
              onClick={() => void confirmStopSpaceOptimization(database)}
            >
              {t("stop.confirmAction")}
            </button>
          </div>
        </div>
      );
    } else if (isStopping) {
      footerNode = (
        <button type="button" className={SECONDARY_BTN} disabled>
          {t("stop.stoppingButton")}
        </button>
      );
    } else if (!state.running.stoppable) {
      footerNode = (
        <div className="space-y-2 pt-1">
          <div className="text-ink-3 flex items-center justify-center gap-1.5 text-[11.5px]">
            <Lock size={12} strokeWidth={1.9} />
            <span>{t("stop.lockedBadge")}</span>
          </div>
          <button type="button" className={SECONDARY_BTN} onClick={collapse}>
            {t("action.collapse")}
          </button>
        </div>
      );
    } else {
      footerNode = (
        <div className="space-y-1.5 pt-1">
          <button type="button" className={SECONDARY_BTN} onClick={collapse}>
            {t("action.collapse")}
          </button>
          <button
            type="button"
            className={GHOST_BTN}
            onClick={() => askStopSpaceOptimization(database)}
          >
            {t("stop.ask")}
          </button>
        </div>
      );
    }
  } else if (state.phase === "completed") {
    footerNode = (
      <div className="space-y-2 pt-1">
        <p className="text-ink-3 text-center text-[11.5px]">{t("done.footHint")}</p>
        <button type="button" className={PRIMARY_BTN} onClick={collapse}>
          {t("action.done")}
        </button>
      </div>
    );
  } else if (state.phase === "exception" && state.exception) {
    const reason = state.exception.reason;

    if (reason === "interrupted") {
      footerNode = (
        <button
          type="button"
          className={PRIMARY_BTN}
          onClick={() => dismissSpaceOptimizationBanner(database)}
        >
          {t("action.gotIt")}
        </button>
      );
    } else if (reason === "no-need" || reason === "user-stopped") {
      footerNode = (
        <button type="button" className={PRIMARY_BTN} onClick={collapse}>
          {reason === "no-need" ? t("action.gotIt") : t("action.done")}
        </button>
      );
    } else if (reason === "sync-busy" || reason === "disk-full" || reason === "unconfirmed") {
      footerNode = (
        <div className="space-y-1.5 pt-1">
          <button
            type="button"
            className={PRIMARY_BTN}
            onClick={() => void openSpaceOptimizationPrecheck(database)}
          >
            {t("action.recheck")}
          </button>
          <button type="button" className={GHOST_BTN} onClick={collapse}>
            {t("action.close")}
          </button>
        </div>
      );
    } else if (reason === "sync-pending") {
      footerNode = (
        <div className="space-y-1.5 pt-1">
          <button
            type="button"
            className={PRIMARY_BTN}
            disabled={retryingSync}
            onClick={async () => {
              setRetryingSync(true);
              try {
                if (!(await retrySpaceOptimizationSync(database)))
                  toast({ type: "error", text: t("ex.sync-pending.title") });
              } finally {
                setRetryingSync(false);
              }
            }}
          >
            {t("action.retrySync")}
          </button>
          <button type="button" className={GHOST_BTN} disabled={retryingSync} onClick={collapse}>
            {t("action.close")}
          </button>
        </div>
      );
    }
  }

  return (
    <BottomSheet
      open={state.dialogOpen}
      title={title}
      dismissible={!locked}
      backDismiss={!locked}
      onClose={collapse}
    >
      <div className="space-y-3">
        {statusBadge && (
          <div className="flex flex-wrap items-center justify-center gap-1.5">
            {statusBadge && (
              <span
                className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${statusBadge.className}`}
              >
                {statusBadge.text}
              </span>
            )}
          </div>
        )}

        {(state.phase === "prechecking" || state.phase === "ready") && (
          <MobilePrecheckBody checking={isChecking} precheck={state.precheck} />
        )}

        {state.stopFailed && state.phase === "running" && <p role="alert">{t("stop.failed")}</p>}
        {(state.phase === "running" || state.phase === "stopping") && state.running && (
          <MobileRunningBody running={state.running} isStopping={isStopping} />
        )}

        {state.phase === "completed" && state.completed && (
          <MobileCompletedBody completed={state.completed} databaseName={displayName} />
        )}

        {state.phase === "exception" && state.exception && (
          <MobileExceptionBody exception={state.exception} />
        )}

        {footerNode}
      </div>
    </BottomSheet>
  );
}

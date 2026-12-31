import { useEffect, useRef, useState, type FormEvent } from "react";
import { CircleCheck, Cloud, LoaderCircle, Trash2, TriangleAlert } from "lucide-react";
import { BottomSheet } from "../../../components/BottomSheet";
import { databaseDisplayName } from "../../../services/database-name";
import { mapErrorToMessage, parseInvokeError } from "../../../services/errors";
import type { DatabaseDeleteInfo, DatabaseItem, DeleteDatabaseResponse } from "../../../types";
import { databaseSyncLabel, useSettingsShellI18n } from "../shell.i18n";
import { formatSpaceBytes } from "../space-optimization/i18n";

export function DeleteDatabaseSheet({
  open,
  database,
  info,
  infoLoading,
  inspectError,
  busy,
  onClose,
  onDelete,
  onDeleted,
}: {
  open: boolean;
  database: DatabaseItem | null;
  info: DatabaseDeleteInfo | null;
  infoLoading: boolean;
  inspectError: string | null;
  busy: boolean;
  onClose: () => void;
  onDelete: (name: string, targetId: string) => Promise<DeleteDatabaseResponse>;
  onDeleted: (res: DeleteDatabaseResponse) => void;
}) {
  const language = useSettingsShellI18n();
  const { t, locale } = language;
  const [confirmInput, setConfirmInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const pending = useRef(false);
  const displayName = databaseDisplayName(database?.name);
  const activeInfo = database && info?.name === database.name && info.targetId ? info : null;
  const isSynced = activeInfo?.isSynced === true;
  const retryable =
    submitError &&
    ["DB_DELETE_FAILED", "AI_LIBRARY_BUSY", "RESOURCE_SYNC_ALREADY_RUNNING", "SYNC_BUSY"].includes(
      submitError
    );
  const blocked = Boolean(inspectError || (submitError && !retryable));
  const requiresNameConfirm = activeInfo && !isSynced && !blocked;
  const nameMatches =
    confirmInput.trim().normalize("NFC").toLowerCase() === displayName.trim().toLowerCase();
  const canSubmit =
    Boolean(activeInfo) &&
    !infoLoading &&
    !submitting &&
    !busy &&
    !blocked &&
    (isSynced || (displayName.length > 0 && nameMatches));

  useEffect(() => {
    setConfirmInput("");
    setSubmitError(null);
  }, [open, database?.name, activeInfo?.targetId]);

  const sizeText =
    activeInfo && activeInfo.estimatedBytes > 0
      ? formatSpaceBytes(activeInfo.estimatedBytes, locale)
      : "";

  const title = isSynced ? t("database.delete.syncedTitle") : t("database.delete.localTitle");
  const errorMessage = inspectError
    ? mapErrorToMessage(inspectError, t("database.delete.failedFallback"))
    : submitError
      ? mapErrorToMessage(submitError, t("database.delete.failedFallback"))
      : null;

  const removeBody = (() => {
    const base = isSynced
      ? t("database.delete.impactRemoveSynced")
      : t("database.delete.impactRemoveLocal");
    const withSize = sizeText
      ? `${base}${t("database.delete.impactRemoveSize", { size: sizeText })}`
      : base;
    return activeInfo?.sharedResources
      ? `${withSize}${t("database.delete.sharedKeptNote")}`
      : withSize;
  })();

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!activeInfo || !canSubmit || pending.current) return;
    pending.current = true;
    setSubmitting(true);
    setSubmitError(null);
    let result: DeleteDatabaseResponse;
    try {
      result = await onDelete(activeInfo.name, activeInfo.targetId);
    } catch (error) {
      setSubmitError(parseInvokeError(error).code || "UNKNOWN");
      return;
    } finally {
      pending.current = false;
      setSubmitting(false);
    }
    onClose();
    onDeleted(result);
  };

  return (
    <BottomSheet
      open={open && Boolean(database)}
      title={title}
      dismissible={!submitting}
      onClose={onClose}
    >
      <form
        onSubmit={event => void handleSubmit(event)}
        className="pt-0.5 [overflow-wrap:anywhere]"
      >
        <p className="text-ink-1 text-[15px] font-semibold whitespace-pre-wrap">{displayName}</p>
        <p className="text-ink-2 mb-3 text-[13px] leading-relaxed">
          {infoLoading
            ? t("database.delete.checking")
            : activeInfo && databaseSyncLabel(activeInfo, language)}
        </p>

        {errorMessage ? (
          <div
            role="alert"
            className="bg-danger-soft border-danger/25 text-danger mb-3 flex items-start gap-2.5 rounded-[14px] border px-3 py-2.5 text-[12.5px] leading-relaxed"
          >
            <TriangleAlert
              size={16}
              strokeWidth={2}
              className="mt-0.5 shrink-0"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <div className="font-semibold">
                {inspectError
                  ? t("database.delete.inspectFailed")
                  : t("database.delete.failedTitle")}
              </div>
              <div className="mt-0.5">{errorMessage}</div>
            </div>
          </div>
        ) : activeInfo && !isSynced ? (
          <div className="bg-danger-soft border-danger/25 text-danger mb-3 flex items-start gap-2.5 rounded-[14px] border px-3 py-2.5 text-[12.5px] leading-relaxed">
            <TriangleAlert
              size={16}
              strokeWidth={2}
              className="mt-0.5 shrink-0"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <div className="font-semibold">{t("database.delete.localWarnTitle")}</div>
              <div className="mt-0.5">{t("database.delete.localWarnBody")}</div>
            </div>
          </div>
        ) : activeInfo && isSynced ? (
          <div className="bg-info-soft border-info/25 text-ink-1 mb-3 flex items-start gap-2.5 rounded-[14px] border px-3 py-2.5 text-[12.5px] leading-relaxed">
            <Cloud
              size={16}
              strokeWidth={2}
              className="text-info mt-0.5 shrink-0"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <div className="text-info font-semibold">{t("database.delete.syncedInfoTitle")}</div>
              <div className="text-ink-2 mt-0.5">{t("database.delete.syncedInfoBody")}</div>
            </div>
          </div>
        ) : null}

        {activeInfo && !blocked && (
          <div className="bg-surface border-line-1 divide-line-2 mb-3 divide-y rounded-[14px] border">
            <div className="flex items-start gap-2.5 px-3 py-2.5 text-[12.5px] leading-relaxed">
              <Trash2
                size={14}
                strokeWidth={2}
                className="text-danger mt-1 shrink-0"
                aria-hidden="true"
              />
              <span className="text-ink-2 min-w-0">
                <span className="text-ink-1 font-semibold">
                  {t("database.delete.impactRemoveLabel")}
                </span>
                {removeBody}
              </span>
            </div>
            <div className="flex items-start gap-2.5 px-3 py-2.5 text-[12.5px] leading-relaxed">
              <CircleCheck
                size={14}
                strokeWidth={2}
                className="text-ok mt-1 shrink-0"
                aria-hidden="true"
              />
              <span className="text-ink-2 min-w-0">
                <span className="text-ink-1 font-semibold">
                  {t("database.delete.impactKeepLabel")}
                </span>
                {isSynced
                  ? t("database.delete.impactKeepSynced")
                  : t("database.delete.impactKeepLocal")}
              </span>
            </div>
          </div>
        )}

        {requiresNameConfirm && (
          <div className="mt-3">
            <label
              htmlFor="delete-database-confirm-name"
              className="text-ink-2 mb-1.5 block text-[12.5px] font-semibold"
            >
              {t("database.delete.confirmInputLabel")}
            </label>
            <input
              id="delete-database-confirm-name"
              type="text"
              value={confirmInput}
              disabled={submitting}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder={displayName}
              onChange={event => {
                setConfirmInput(event.currentTarget.value);
                if (submitError) setSubmitError(null);
              }}
              className="bg-surface text-ink-1 placeholder:text-ink-3 border-line-1 focus:border-accent h-12 w-full rounded-[14px] border-[1.5px] px-3.5 text-[16px] transition-[border-color,box-shadow] outline-none focus:shadow-[var(--tau-focus-ring)] disabled:opacity-60"
            />
          </div>
        )}

        {blocked ? (
          <button
            type="button"
            onClick={onClose}
            className="text-ink-2 active:bg-hover mt-4 h-11 w-full rounded-[12px] text-[14px] font-medium"
          >
            {t("database.delete.cancel")}
          </button>
        ) : retryable ? (
          <div className="mt-4 grid grid-cols-2 gap-2.5">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="border-line-1 bg-surface text-ink-1 active:bg-hover h-11 rounded-[13px] border text-[14.5px] font-semibold transition-colors disabled:opacity-45"
            >
              {t("database.delete.cancel")}
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className="bg-danger text-ink-inverse inline-flex h-11 items-center justify-center gap-1.5 rounded-[13px] text-[14.5px] font-semibold transition-opacity active:opacity-90 disabled:opacity-45"
            >
              {submitting ? (
                <>
                  <LoaderCircle size={15} className="animate-spin" aria-hidden="true" />
                  <span>{t("database.delete.deleting")}</span>
                </>
              ) : (
                <span>{t("database.delete.retry")}</span>
              )}
            </button>
          </div>
        ) : (
          <div className="mt-4 space-y-1.5">
            <button
              type="submit"
              disabled={!canSubmit}
              className="bg-danger text-ink-inverse inline-flex h-12 w-full items-center justify-center gap-1.5 rounded-[14px] text-[15px] font-semibold transition-opacity active:opacity-90 disabled:opacity-45"
            >
              {submitting ? (
                <>
                  <LoaderCircle size={16} className="animate-spin" aria-hidden="true" />
                  <span>{t("database.delete.deleting")}</span>
                </>
              ) : isSynced ? (
                <span>{t("database.delete.confirmSynced")}</span>
              ) : (
                <span>{t("database.delete.confirmLocal")}</span>
              )}
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="text-ink-2 active:bg-hover h-10 w-full rounded-[12px] text-[14px] font-medium transition-colors disabled:opacity-45"
            >
              {t("database.delete.cancel")}
            </button>
          </div>
        )}
      </form>
    </BottomSheet>
  );
}

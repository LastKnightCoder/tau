import { useEffect, useState, type ReactNode } from "react";
import {
  AlertCircle,
  BookOpen,
  ChevronRight,
  CloudDownload,
  Copy,
  Database,
  History,
  PauseCircle,
  Plus,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { Button, cn } from "@tau/ui";
import { useQuery } from "@tanstack/react-query";
import { GroupLabel } from "../components/GroupLabel";
import { MobileConfirmDialog } from "../components/MobileConfirmDialog";
import { PageHeader } from "../components/PageHeader";
import { SearchField } from "../components/SearchField";
import { databaseDisplayName, validateDatabaseName } from "../services/database-name";
import { recoveryLibraries, recoveryCards, rememberUpgradeFailure } from "../services/tauri";
import { UploadStartupFeedback } from "./StartupFailure";
import { useShellI18n } from "./shell.i18n";

import type { RecoveryPairing, previewRecovery } from "../services/replica-recovery";
import { RepairPanel } from "../features/settings/sync/CaptureRepair";
import { PairLibraryForm } from "../features/settings/sync/PairLibrarySection";

function RowIcon({ tone = "muted", children }: { tone?: "accent" | "muted"; children: ReactNode }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "grid h-8 w-8 shrink-0 place-items-center rounded-[10px]",
        tone === "accent" ? "bg-accent-soft text-accent-text" : "bg-hover text-ink-2"
      )}
    >
      {children}
    </span>
  );
}

function Reader({ database }: { database: string }) {
  const { t } = useShellI18n();
  const [query, setQuery] = useState("");
  const [term, setTerm] = useState("");
  const [offset, setOffset] = useState(0);
  const page = useQuery({
    queryKey: ["recovery", database, term, offset],
    queryFn: () => recoveryCards(database, term, offset),
    retry: false,
    gcTime: 0,
  });
  return (
    <section className="space-y-3.5">
      <form
        className="flex items-center gap-2"
        onSubmit={e => {
          e.preventDefault();
          setOffset(0);
          setTerm(query);
        }}
      >
        <SearchField
          tone="surface"
          className="shadow-card min-w-0 flex-1"
          placeholder={t("recovery.search")}
          value={query}
          onValueChange={value => {
            setQuery(value);
            if (!value && term) {
              setOffset(0);
              setTerm("");
            }
          }}
        />
        <Button type="submit" variant="primary" className="h-10 shrink-0 rounded-full px-4">
          {t("recovery.search")}
        </Button>
      </form>
      {page.isError && (
        <div
          role="alert"
          className="bg-danger-soft text-danger flex items-start gap-2.5 rounded-2xl px-4 py-3 text-[13.5px] leading-relaxed"
        >
          <AlertCircle size={16} strokeWidth={2} className="mt-[2px] shrink-0" aria-hidden="true" />
          <span>{t("recovery.unavailable")}</span>
        </div>
      )}
      {page.isPending && (
        <p role="status" className="text-ink-3 py-8 text-center text-[13.5px]">
          {t("startup.working")}
        </p>
      )}
      {page.data?.items.length === 0 && (
        <p className="text-ink-3 py-10 text-center text-[14px]">{t("recovery.empty")}</p>
      )}
      <div className="space-y-3">
        {page.data?.items.map(item => (
          <article
            key={item.id}
            className="bg-surface shadow-card rounded-[18px] p-4 text-[15px] leading-[1.65] break-words whitespace-pre-wrap select-text"
          >
            {item.text || t("recovery.media")}
          </article>
        ))}
      </div>
      {(offset > 0 || page.data?.more) && (
        <div className="flex items-center justify-between pt-1">
          <Button
            variant="ghost"
            className="h-10 rounded-xl px-4"
            disabled={!offset}
            onClick={() => setOffset(offset - 20)}
          >
            {t("recovery.previous")}
          </Button>
          <Button
            variant="secondary"
            className="h-10 rounded-xl px-4"
            disabled={!page.data?.more}
            onClick={() => setOffset(offset + 20)}
          >
            {t("recovery.next")}
          </Button>
        </div>
      )}
    </section>
  );
}

export function LibraryRecovery({
  detail,
  onRetry,
  onOpen,
  onCreate,
  onRecovered,
  onLoadSettings,
}: {
  detail: string;
  onRetry(): void;
  onOpen(database: string, name: string, timestamp?: number): Promise<void>;
  onCreate(name: string): Promise<void>;
  onLoadSettings(): Promise<unknown>;
  onRecovered(name: string, paired: boolean): Promise<void>;
}) {
  const { t } = useShellI18n();
  const [view, setView] = useState<"libraries" | "read">("libraries");
  const [dialog, setDialog] = useState<"restore" | "create" | "copy">();
  const [name, setName] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const untracked = detail.includes("REPLICA_UNTRACKED_WRITE:");
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof previewRecovery>>>();
  const [pairing, setPairing] = useState<RecoveryPairing>();
  const [scanner, setScanner] = useState(false);
  const list = useQuery({
    queryKey: ["recovery-libraries"],
    queryFn: recoveryLibraries,
    retry: false,
    gcTime: 0,
  });
  const info = list.data;
  useEffect(() => {
    if (info) rememberUpgradeFailure(info.database, detail);
  }, [info, detail]);
  const submit = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setFailure("");
    try {
      await action();
    } catch (error) {
      const reason = String(error);
      setFailure(
        reason.includes("REPLICA_BACKUP_FAILED")
          ? t("recover.backupFailed")
          : reason.includes("REPLICA_PLAN_STALE")
            ? t("recover.stale")
            : reason.includes("DB_ALREADY_EXISTS")
              ? t("recovery.invalid")
              : untracked
                ? t("recover.failed")
                : t("recovery.unavailable")
      );
      setPreview(undefined);
      setDialog(undefined);
    } finally {
      setBusy(false);
    }
  };
  const choice = validateDatabaseName(name, info ? [info.database, ...info.names] : []);
  const backup = info?.backup;
  const currentName = databaseDisplayName(info?.database) || t("recovery.current");

  if (pairing)
    return (
      <main className="mobile-kb-screen bg-page text-ink-1 flex flex-col">
        <PageHeader
          onBack={() => {
            if (!busy && !scanner) setPairing(undefined);
          }}
          backLabel={t("recovery.libraries")}
        />
        <div className="mobile-page-scroll flex-1 overflow-y-auto px-4">
          <div className="mx-auto max-w-lg">
            <PairLibraryForm
              providerId={pairing.registration.providerId}
              scannerOpen={scanner}
              setScannerOpen={setScanner}
              adopt={name => onRecovered(name, true)}
              recovery={{ ...pairing, setBusy }}
            />
          </div>
        </div>
      </main>
    );
  if (view === "read") {
    return (
      <div className="mobile-kb-screen bg-page text-ink-1 flex flex-col">
        <PageHeader
          onBack={() => setView("libraries")}
          backLabel={t("recovery.libraries")}
          center={
            info ? (
              <div className="text-center">
                <div className="text-ink-1 truncate text-[15.5px] leading-tight font-bold">
                  {databaseDisplayName(info.database)}
                </div>
                <div className="text-ink-2 mt-0.5 text-[12px] leading-tight">
                  {t("recovery.read")}
                </div>
              </div>
            ) : undefined
          }
        />
        <div className="mobile-page-scroll flex-1 overflow-y-auto px-4 pt-2">
          <div className="mx-auto max-w-lg">{info && <Reader database={info.database} />}</div>
        </div>
      </div>
    );
  }

  return (
    <main className="mobile-kb-screen bg-page text-ink-1 flex flex-col">
      <div className="mobile-page-scroll flex-1 overflow-y-auto px-4 pt-[calc(var(--mobile-safe-top)+16px)]">
        <div className="mx-auto max-w-lg space-y-5 pb-4">
          <header className="px-1">
            <h1 className="text-ink-1 text-[25px] font-extrabold tracking-tight">
              {t("recovery.libraries")}
            </h1>
          </header>

          <section
            role="status"
            aria-label={t("recovery.paused", { name: currentName })}
            className="bg-surface shadow-card overflow-hidden rounded-[20px]"
          >
            <div className="space-y-3.5 p-4">
              <div className="flex items-center gap-3">
                <span
                  aria-hidden="true"
                  className="bg-warn-soft text-warn grid h-10 w-10 shrink-0 place-items-center rounded-[12px]"
                >
                  <PauseCircle size={20} strokeWidth={2} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-ink-1 text-[17px] font-bold break-all">{currentName}</h2>
                    <span className="bg-warn-soft text-warn inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[12px] font-medium">
                      <span
                        aria-hidden="true"
                        className="bg-warn h-1.5 w-1.5 shrink-0 rounded-full"
                      />
                      {t("recovery.syncPaused")}
                    </span>
                  </div>
                </div>
              </div>

              <p className="text-ink-2 text-[14px] leading-[1.6]">
                {t(untracked ? "recover.reason" : "recovery.reason")}
              </p>

              <div className="text-ok flex items-start gap-1.5 text-[13px] leading-snug font-medium">
                <ShieldCheck
                  size={15}
                  strokeWidth={2}
                  className="mt-[2px] shrink-0"
                  aria-hidden="true"
                />
                <span>{t(untracked ? "recover.safe" : "recovery.safe")}</span>
              </div>

              {info && (
                <RepairPanel
                  key={info.database}
                  database={info.database}
                  syncing={busy}
                  retry={onRetry}
                />
              )}
              <div className="flex flex-wrap gap-2.5 pt-1">
                <button
                  type="button"
                  disabled={busy}
                  onClick={onRetry}
                  className="bg-accent text-ink-inverse active:bg-accent-hover shadow-lift inline-flex h-11 min-w-0 flex-1 basis-[132px] items-center justify-center gap-1.5 rounded-[13px] px-3 text-[14.5px] font-semibold transition-opacity disabled:opacity-50"
                >
                  <RefreshCw size={16} strokeWidth={2.1} className="shrink-0" aria-hidden="true" />
                  <span className="truncate">{t("recovery.retry")}</span>
                </button>
                {info && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setView("read")}
                    className="bg-hover active:bg-press text-ink-1 inline-flex h-11 min-w-0 flex-1 basis-[132px] items-center justify-center gap-1.5 rounded-[13px] px-3 text-[14.5px] font-medium transition-colors disabled:opacity-50"
                  >
                    <BookOpen size={16} strokeWidth={2} className="shrink-0" aria-hidden="true" />
                    <span className="truncate">{t("recovery.read")}</span>
                  </button>
                )}
              </div>
            </div>

            {detail && (
              <div className="border-line-2 border-t">
                <button
                  type="button"
                  aria-expanded={detailsOpen}
                  onClick={() => setDetailsOpen(open => !open)}
                  className="text-ink-2 active:bg-hover flex w-full items-center justify-between px-4 py-2.5 text-[12.5px] transition-colors"
                >
                  <span>{t("recovery.details")}</span>
                  <ChevronRight
                    size={15}
                    strokeWidth={2}
                    aria-hidden="true"
                    className={cn(
                      "text-ink-3 shrink-0 transition-transform duration-150",
                      detailsOpen && "rotate-90"
                    )}
                  />
                </button>
                {detailsOpen && (
                  <div className="px-4 pb-3.5">
                    <pre className="bg-surface border-line-1 text-ink-2 font-tau-mono m-0 max-h-48 overflow-auto rounded-[12px] border p-3 text-[12px] leading-relaxed break-all whitespace-pre-wrap select-text">
                      {detail}
                    </pre>
                  </div>
                )}
              </div>
            )}
          </section>

          {list.isPending && (
            <p role="status" className="text-ink-3 px-1 text-[13px]">
              {t("startup.working")}
            </p>
          )}

          {untracked && info && (
            <section>
              <GroupLabel inset="settings" className="mt-0">
                {t("recover.open")}
              </GroupLabel>
              <div className="setting-group">
                {[
                  {
                    icon: History,
                    title: t("recover.repair"),
                    body: t("recover.repairBody"),
                    run: () =>
                      submit(async () => {
                        const service = await import("../services/replica-recovery");
                        setPreview(await service.previewRecovery(info.database));
                      }),
                  },
                  {
                    icon: CloudDownload,
                    title: t("recover.pair"),
                    body: t("recover.remoteBody"),
                    run: () =>
                      submit(async () => {
                        await onLoadSettings();
                        const service = await import("../services/replica-recovery");
                        setPairing(await service.prepareRecoveryPairing(info.database));
                      }),
                  },
                  {
                    icon: Copy,
                    title: t("recover.local"),
                    body: t("recover.localBody"),
                    run: () => {
                      setName(t("recover.newName", { name: currentName }));
                      setDialog("copy");
                    },
                  },
                ].map(({ icon: Icon, title, body, run }) => (
                  <button
                    key={title}
                    className="setting-row disabled:opacity-50"
                    type="button"
                    disabled={busy}
                    onClick={() => void run()}
                  >
                    <RowIcon>
                      <Icon size={16} />
                    </RowIcon>
                    <span className="min-w-0 flex-1 text-left">
                      <span className="block text-[15px] font-medium">{title}</span>
                      <span className="text-ink-2 mt-1 block text-[13px] leading-relaxed">
                        {body}
                      </span>
                    </span>
                    <ChevronRight size={15} className="text-ink-3 shrink-0" />
                  </button>
                ))}
              </div>
            </section>
          )}
          {(list.isError || failure) && (
            <div
              role="alert"
              className="bg-danger-soft text-danger flex items-start gap-2.5 rounded-2xl px-4 py-3 text-[13.5px] leading-relaxed"
            >
              <AlertCircle
                size={16}
                strokeWidth={2}
                className="mt-[2px] shrink-0"
                aria-hidden="true"
              />
              <span>{failure || t("recovery.unavailable")}</span>
            </div>
          )}

          {info && (
            <section>
              <GroupLabel inset="settings" className="mt-0">
                {info.names.length > 0 ? t("recovery.switch") : t("recovery.libraries")}
              </GroupLabel>
              <div className="setting-group">
                {info.names.map(target => (
                  <button
                    key={target}
                    type="button"
                    disabled={busy}
                    className="setting-row disabled:opacity-50"
                    onClick={() => void submit(() => onOpen(info.database, target))}
                  >
                    <RowIcon tone="accent">
                      <Database size={16} strokeWidth={1.95} />
                    </RowIcon>
                    <span className="text-ink-1 min-w-0 flex-1 text-[15px] font-medium break-all">
                      {databaseDisplayName(target)}
                    </span>
                    <ChevronRight
                      size={15}
                      strokeWidth={2}
                      className="text-ink-3 shrink-0"
                      aria-hidden="true"
                    />
                  </button>
                ))}
                {backup != null && (
                  <button
                    type="button"
                    disabled={busy}
                    className="setting-row disabled:opacity-50"
                    onClick={() => {
                      setName("");
                      setDialog("restore");
                    }}
                  >
                    <RowIcon>
                      <History size={16} strokeWidth={1.95} />
                    </RowIcon>
                    <span className="min-w-0 flex-1">
                      <span className="text-ink-1 block text-[15px] font-medium">
                        {t("recovery.restore")}
                      </span>
                      <span className="text-ink-3 mt-0.5 block text-[12px] tabular-nums">
                        {new Date(backup).toLocaleDateString()}
                      </span>
                    </span>
                    <ChevronRight
                      size={15}
                      strokeWidth={2}
                      className="text-ink-3 shrink-0"
                      aria-hidden="true"
                    />
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  className="setting-row disabled:opacity-50"
                  onClick={() => {
                    setName("");
                    setDialog("create");
                  }}
                >
                  <span
                    aria-hidden="true"
                    className="bg-hover text-accent-text grid h-8 w-8 shrink-0 place-items-center rounded-[10px]"
                  >
                    <Plus size={16} strokeWidth={2.2} />
                  </span>
                  <span className="text-accent-text min-w-0 flex-1 text-[15px] font-medium">
                    {t("database.onboarding.title")}
                  </span>
                  <ChevronRight
                    size={15}
                    strokeWidth={2}
                    className="text-ink-3 shrink-0"
                    aria-hidden="true"
                  />
                </button>
              </div>
            </section>
          )}

          <section>
            <GroupLabel inset="settings" className="mt-0">
              {t("recovery.help")}
            </GroupLabel>
            <div className="setting-group">
              <UploadStartupFeedback detail={detail} variant="row" />
            </div>
          </section>

          {busy && (
            <p role="status" className="text-ink-3 text-center text-[13px]">
              {t("startup.working")}
            </p>
          )}
        </div>
      </div>

      <MobileConfirmDialog
        open={!!preview}
        loading={busy}
        title={t("recover.repair")}
        description={
          preview
            ? t("recover.impact", {
                count: preview.affected.length,
                tables: [...new Set(preview.affected)].join(" · "),
              })
            : ""
        }
        confirmText={t("recover.confirm")}
        onCancel={() => setPreview(undefined)}
        onConfirm={() => {
          if (preview)
            void submit(async () => {
              await preview.apply();
              onRetry();
            });
        }}
      />
      <MobileConfirmDialog
        open={!!dialog}
        loading={busy}
        title={
          dialog === "copy"
            ? t("recover.copy")
            : dialog === "restore"
              ? t("recovery.restore")
              : t("database.onboarding.title")
        }
        description={
          <>
            <span>
              {dialog === "copy"
                ? t("recover.localImpact")
                : dialog === "restore" && backup != null
                  ? t("recovery.snapshot", { time: new Date(backup).toLocaleString() })
                  : t("database.onboarding.subtitle")}
            </span>
            <input
              type="text"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              className="bg-surface border-line-1 text-ink-1 placeholder:text-ink-3 focus:border-accent mt-3 h-11 w-full rounded-[12px] border-[1.5px] px-3 text-left text-[16px] outline-none focus:shadow-[var(--tau-focus-ring)]"
              placeholder={t("database.name.label")}
              value={name}
              onChange={e => setName(e.target.value)}
            />
            {!choice.ok && name && (
              <span role="alert" className="text-danger mt-2 block text-left text-[12.5px]">
                {t("recovery.invalid")}
              </span>
            )}
          </>
        }
        confirmText={t("recovery.open")}
        onCancel={() => setDialog(undefined)}
        onConfirm={() => {
          if (!choice.ok || !info) return;
          if (dialog === "copy") {
            void submit(async () => {
              const service = await import("../services/replica-recovery");
              await onRecovered(
                await service.copyRecoveryLibrary(info.database, choice.normalized),
                false
              );
            });
            return;
          }
          void submit(() =>
            dialog === "restore" && backup != null
              ? onOpen(info.database, choice.normalized, backup)
              : onCreate(choice.normalized)
          );
        }}
      />
    </main>
  );
}

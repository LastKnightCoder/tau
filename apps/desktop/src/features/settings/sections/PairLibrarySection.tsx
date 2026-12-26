import type { ReplicaSyncProgress } from "@tau/database-replication/progress";
import { on } from "@/electron";
import { ReplicaProgress } from "./ReplicaProgress";
import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useMemoizedFn } from "ahooks";
import { QrCode } from "lucide-react";
import { Button, ConfirmDialog, Input, Panel, toast } from "@tau/ui";
import type { ReplicaLibraryPairingOperation } from "@tau/database-replication/main/library-pairing";
import { readReplicaPairing } from "@tau/database-replication/registration";
import { decodeQrFromImageFile } from "@tau/shared/qr-code";
import {
  beginReplicaLibraryPairing,
  continueReplicaLibraryPairing,
  finishReplicaLibraryPairing,
  readLibraryCatalog,
  readReplicaLibraryPairing,
  retainReplicaLibraryPairing,
} from "@/commands/library-storage";
import { connectDatabaseByName } from "@/commands/database";
import { activateLibrary, LIBRARY_CATALOG_QUERY } from "@/features/library-storage/catalog";
import { selectSyncProvider } from "@/services/storage-providers";
import { SettingsGroup } from "../components/SettingsGroup";
import { useSyncI18n } from "../sync/i18n";

export function PairLibrarySection({
  providerId,
  onRejoin,
  ready,
  startup,
}: {
  providerId: string;
  onRejoin?: (pairing: string) => Promise<unknown>;
  ready: boolean;
  startup?: { parent: string; name: string; onBusyChange(busy: boolean): void };
}) {
  const { t } = useSyncI18n();
  const queries = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [operation, setOperation] = useState<ReplicaLibraryPairingOperation>();
  const [loaded, setLoaded] = useState(Boolean(onRejoin));
  const [expanded, setExpanded] = useState(Boolean(onRejoin));
  const [name, setName] = useState(startup?.name ?? "");
  const [confirming, setConfirming] = useState(false);
  const [pairing, setPairing] = useState("");
  const [progress, setProgress] = useState<ReplicaSyncProgress | "opening">();
  const [busy, setBusyState] = useState(false);
  const setBusy = (value: boolean) => {
    setBusyState(value);
    startup?.onBusyChange(value);
  };
  const [decodingQr, setDecodingQr] = useState(false);
  const [error, setError] = useState("");
  const live = useRef({ active: true });
  const pending =
    operation && operation.phase !== "complete" && !operation.retained ? operation : undefined;
  const pendingId = pending?.request.id;
  const wrongProvider = startup && pending && pending.request.providerId !== providerId;
  const isOpen = Boolean(startup) || expanded || Boolean(pending) || Boolean(operation?.retained);

  const retain = async (retained: boolean) => {
    if (!operation || busy) return;
    setBusy(true);
    setError("");
    try {
      const value = await retainReplicaLibraryPairing(operation.request.id, retained);
      if (live.current.active) setOperation(value);
    } catch (failure) {
      if (live.current.active)
        setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (live.current.active) setBusy(false);
    }
  };

  const read = useMemoizedFn(async () => {
    if (onRejoin) return;
    const owner = live.current;
    try {
      const value = await readReplicaLibraryPairing();
      if (owner.active && live.current === owner) {
        setOperation(value);
        setLoaded(true);
      }
    } catch (failure) {
      if (owner.active && live.current === owner)
        setError(failure instanceof Error ? failure.message : String(failure));
    }
  });

  const importQrImage = async (file: File | undefined) => {
    if (!file) return;
    setDecodingQr(true);
    setError("");
    try {
      const decoded = await decodeQrFromImageFile(file);
      if (!decoded) {
        setError(t("pair.qrNotFound"));
        return;
      }
      readReplicaPairing(decoded.trim());
      setPairing(decoded.trim());
      toast.success(t("pair.qrLoaded"));
    } catch {
      setError(t("pair.qrInvalid"));
    } finally {
      setDecodingQr(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  useEffect(() => {
    const current = { active: true };
    live.current = current;
    void read();
    return () => {
      current.active = false;
    };
  }, [read]);

  useEffect(() => {
    if (!pendingId) return;
    const timer = setInterval(() => void read(), 1000);
    return () => clearInterval(timer);
  }, [pendingId, read]);

  const run = async () => {
    if (busy || !loaded || !ready || wrongProvider) return;
    setBusy(true);
    setProgress({ stage: "preparing" });
    setError("");
    const current = live.current;
    try {
      if (onRejoin) {
        await onRejoin(pairing.trim());
        return;
      }
      const request =
        pending ??
        (await beginReplicaLibraryPairing({
          id: crypto.randomUUID(),
          name: name.trim(),
          ...(startup ? { parent: startup.parent } : {}),
          providerId,
          pairing,
        }));
      if (!current.active) return;
      const unsubscribe = on(
        "database:pair-progress",
        (_event, value: { id: string; progress: ReplicaSyncProgress }) => {
          if (current.active && value.id === request.request.id) setProgress(value.progress);
        }
      );
      const published = await continueReplicaLibraryPairing(request.request.id).finally(
        unsubscribe
      );
      if (!current.active || !published.location) return;
      setProgress("opening");
      const catalog = await readLibraryCatalog();
      if (!current.active) return;
      if (startup) selectSyncProvider(providerId);
      queries.setQueryData(LIBRARY_CATALOG_QUERY, catalog);
      activateLibrary(published.location, catalog);
      await connectDatabaseByName(published.location.name);
      await finishReplicaLibraryPairing(request.request.id);
    } catch (failure) {
      if (current.active) {
        const message = failure instanceof Error ? failure.message : String(failure);
        setError(
          message.includes("REPLICA_PAIRING_MISMATCH")
            ? t("pair.wrongLibrary")
            : message.includes("REPLICA_PAIRING_INVALID")
              ? t("pair.qrInvalid")
              : message
        );
      }
    } finally {
      if (current.active) {
        setProgress(undefined);
        setBusy(false);
        await read();
      }
    }
  };

  return (
    <SettingsGroup bare>
      <Panel pad="none" className="rounded-[14px] px-4 py-3.5">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-tau-body text-ink-1 font-medium">
              {t(onRejoin ? "pair.removed" : "pair.title")}
            </div>
            <p className="text-tau-sm text-ink-2 mt-0.5">
              {t(
                onRejoin ? "pair.rejoinDescription" : pending ? "pair.retained" : "pair.description"
              )}
            </p>
          </div>
          {!onRejoin && !startup && !pending && !operation?.retained && (
            <Button size="sm" variant="secondary" onClick={() => setExpanded(value => !value)}>
              {isOpen ? t("pair.collapse") : t("pair.expand")}
            </Button>
          )}
        </div>

        {isOpen && (
          <div className="border-line-2 mt-3.5 space-y-3 border-t pt-3.5">
            {pending ? (
              <p className="text-tau-body text-ink-1 font-medium">{pending.request.name}</p>
            ) : (
              <>
                {!onRejoin && (
                  <label className="text-tau-meta text-ink-2 block space-y-1.5">
                    <span>{t("pair.name")}</span>
                    <Input
                      value={name}
                      disabled={busy || !loaded}
                      onChange={event => setName(event.target.value)}
                    />
                  </label>
                )}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="desktop-pair-code-input" className="text-tau-meta text-ink-2">
                      {t("pair.code")}
                    </label>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={event => void importQrImage(event.currentTarget.files?.[0])}
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={QrCode}
                      loading={decodingQr}
                      disabled={busy || !loaded}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      {t("pair.importQrImage")}
                    </Button>
                  </div>
                  <textarea
                    id="desktop-pair-code-input"
                    className="border-line-1 bg-surface text-ink-1 font-tau-mono text-tau-sm w-full rounded-[10px] border px-3 py-2 outline-none focus:border-[var(--tau-accent)]"
                    rows={3}
                    value={pairing}
                    disabled={busy || !loaded}
                    onChange={event => setPairing(event.target.value)}
                  />
                </div>
              </>
            )}

            {progress === "opening" ? (
              <p role="status" className="text-tau-sm text-ink-2">
                {t("pair.opening")}
              </p>
            ) : (
              <ReplicaProgress progress={progress} />
            )}
            {wrongProvider && <p role="alert">{t("automatic.providerFixed")}</p>}
            {error && (
              <p role="alert" className="text-danger text-tau-meta">
                {error}
              </p>
            )}

            <div className="flex flex-wrap gap-2">
              {(pending || operation?.retained) && (
                <Button size="sm" disabled={busy} onClick={() => void retain(Boolean(pending))}>
                  {t(pending ? "pair.retain" : "pair.resumeRetained")}
                </Button>
              )}
              {!loaded && (
                <Button size="sm" onClick={() => void read()}>
                  {t("action.retry")}
                </Button>
              )}
              <Button
                variant="primary"
                size="sm"
                loading={busy}
                disabled={
                  !ready ||
                  !loaded ||
                  busy ||
                  wrongProvider ||
                  (!pending && ((!onRejoin && !name.trim()) || !pairing.trim()))
                }
                onClick={() => (onRejoin ? setConfirming(true) : void run())}
              >
                {t(onRejoin ? "pair.rejoin" : pending ? "pair.continue" : "pair.add")}
              </Button>
            </div>
          </div>
        )}
      </Panel>
      {onRejoin && (
        <ConfirmDialog
          open={confirming}
          onOpenChange={setConfirming}
          title={t("pair.rejoin")}
          description={t("pair.replaceWarning")}
          confirmText={t("pair.replace")}
          confirmDisabled={!ready || busy || wrongProvider || !pairing.trim()}
          onConfirm={() => {
            setConfirming(false);
            void run();
          }}
        />
      )}
    </SettingsGroup>
  );
}

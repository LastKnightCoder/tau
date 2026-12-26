import { bundledPlugins } from "@/config/bundledPlugins";
import { pluginTranslator } from "../../plugins/i18n";
import { readMobilePlugins, setMobilePluginEnabled } from "../../../services/plugins";
import type { ReplicaSyncProgress } from "@tau/database-replication/progress";
import { ReplicaProgress } from "./ReplicaProgress";
import { useEffect, useRef, useState } from "react";
import { useMemoizedFn } from "ahooks";
import { QrCode } from "lucide-react";
import type { ReplicaLibraryPairingOperation } from "@tau/database-replication/main/library-pairing";
import { readReplicaPairing } from "@tau/database-replication/registration";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { useMobilePlugins } from "../../../app/plugins/context";
import { useAppContext } from "../../../app/AppContext";
import { captureContentWriteContext } from "../../../services/content-write-context";
import { validateDatabaseName } from "../../../services/database-name";
import { listDatabases } from "../../../services/tauri";
import { useDatabaseNameErrorText } from "../../../components/DatabaseNameInput";
import { mobileReplicaPairings } from "../../../services/replica-registration-storage";
import { pairMobileReplicaLibrary } from "../../../services/replica-pairing";
import { toast } from "../../../components/toast";
import { MobileConfirmDialog } from "../../../components/MobileConfirmDialog";
import { GroupLabel } from "../../../components/GroupLabel";
import { ActionButton } from "../storage/fields";
import type { RecoveryPairing } from "../../../services/replica-recovery";
import { usePageLifecycle } from "../../../router";
import { PairQrScannerSheet } from "./PairQrScannerSheet";
import { syncTranslator, useSyncI18n } from "./i18n";

export function PairLibrarySection({
  providerId,
  onRejoin,
}: {
  providerId: string;
  onRejoin?: (pairing: string) => Promise<unknown>;
}) {
  const app = useAppContext();
  const [scannerOpen, setScannerOpen] = useState(false);
  usePageLifecycle({ onPause: () => setScannerOpen(false), onLeave: () => setScannerOpen(false) });
  return (
    <PairLibraryForm
      adopt={name => app.handleSwitchDatabase(name, { report: false })}
      providerId={providerId}
      onRejoin={onRejoin}
      scannerOpen={scannerOpen}
      setScannerOpen={setScannerOpen}
    />
  );
}

export function PairLibraryForm({
  providerId,
  onRejoin,
  scannerOpen,
  setScannerOpen,
  recovery,
  adopt,
}: {
  providerId: string;
  onRejoin?: (pairing: string) => Promise<unknown>;
  scannerOpen: boolean;
  setScannerOpen: (value: boolean) => void;
  adopt: (name: string) => Promise<void>;
  recovery?: RecoveryPairing & { setBusy: (value: boolean) => void };
}) {
  useSyncI18n();
  const nameError = useDatabaseNameErrorText();
  const plugins = useMobilePlugins();
  const [operation, setOperation] = useState<ReplicaLibraryPairingOperation>();
  const [loaded, setLoaded] = useState(Boolean(onRejoin));
  const [expanded, setExpanded] = useState(Boolean(onRejoin));
  const [name, setName] = useState("");
  const [pairing, setPairing] = useState("");
  const [progress, setProgress] = useState<ReplicaSyncProgress>();
  const [busy, setBusy] = useState(false);
  const [confirmRejoin, setConfirmRejoin] = useState(false);
  const [error, setError] = useState("");
  const life = useRef({ active: true });
  const pending =
    operation && operation.phase !== "complete" && !operation.retained ? operation : undefined;
  const pendingId = pending?.request.id;
  const [restorePlugin, setRestorePlugin] = useState<string | null>();
  const needsPlugin = !!recovery && !!bundledPlugins;
  useEffect(() => {
    if (!needsPlugin) return;
    let active = true;
    setRestorePlugin(undefined);
    void readMobilePlugins()
      .then(inventory => {
        if (!active) return;
        const item = inventory.packages.find(p => p.id === providerId);
        if (!item || inventory.preferencesFailed) setRestorePlugin(null);
        else setRestorePlugin(item.enabled ? "" : (item.name ?? item.id));
      })
      .catch(error => {
        if (active) {
          setError(String(error));
          setRestorePlugin(null);
        }
      });
    return () => {
      active = false;
    };
  }, [needsPlugin, providerId]);
  const isOpen = !!recovery || expanded || Boolean(pending) || Boolean(operation?.retained);

  const retain = async (retained: boolean) => {
    if (!operation || busy) return;
    setBusy(true);
    setError("");
    try {
      const value = await mobileReplicaPairings.setRetained(operation.request.id, retained);
      if (life.current.active) setOperation(value);
    } catch (failure) {
      if (life.current.active)
        setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (life.current.active) setBusy(false);
    }
  };

  const read = useMemoizedFn(async () => {
    if (onRejoin) return;
    const owner = life.current;
    try {
      const value = await mobileReplicaPairings.read();
      if (owner.active && life.current === owner) {
        setOperation(value);
        setLoaded(true);
      }
    } catch (failure) {
      if (owner.active && life.current === owner)
        setError(failure instanceof Error ? failure.message : String(failure));
    }
  });

  useEffect(() => {
    const current = { active: true };
    life.current = current;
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
    if (busy || !loaded || (!recovery && !plugins)) return;
    recovery?.setBusy(true);
    setBusy(true);
    setError("");
    const current = life.current;
    const check = () => {
      if (!current.active) throw new Error("REPLICA_CLOSED: 配对页面已离开，原请求保留");
    };
    try {
      const context = recovery ? undefined : await captureContentWriteContext();
      check();
      if (context && plugins?.workspaceId !== context.database)
        throw new Error("DATABASE_REPLACED: 原同步服务所属资料库已变化");
      if (onRejoin) {
        await onRejoin(pairing.trim());
        return;
      }
      if (recovery) {
        await recovery.check();
        check();
        const remote = readReplicaPairing(pending?.request.pairing ?? pairing);
        if (
          remote.sourceId !== recovery.registration.sourceId ||
          remote.epoch !== recovery.registration.epoch ||
          (pending && pending.request.providerId !== providerId)
        )
          throw new Error(syncTranslator.t("pair.wrongLibrary"));
      }
      let request = pending;
      if (!request) {
        const { databases } = await listDatabases();
        check();
        const choice = validateDatabaseName(
          name,
          databases.map(item => item.name)
        );
        if (!choice.ok) throw new Error(nameError(choice.error));
        if (!/^[A-Za-z\d_.-]+$/.test(choice.normalized) || choice.normalized.includes(".."))
          throw new Error(syncTranslator.t("pair.nameInvalid"));
        request = await mobileReplicaPairings.begin({
          id: crypto.randomUUID(),
          name: choice.normalized,
          providerId,
          pairing,
        });
      }
      if (
        request.phase === "requested" &&
        readReplicaPairing(request.request.pairing).schemaRevision > SCHEMA_REVISION
      )
        throw new Error(syncTranslator.t("pair.updateRequired"));
      const id = request.request.id;
      const onProgress = (value: ReplicaSyncProgress) => {
        if (current.active) setProgress(value);
      };
      if (recovery) {
        const { withRecoveryProvider } = await import("../../../app/plugins/recovery-provider");
        check();
        await withRecoveryProvider(recovery.database, providerId, async registry => {
          check();
          await pairMobileReplicaLibrary({
            id,
            onProgress,
            check,
            registry,
            recovery: recovery.registration,
            adopt: async next => {
              await recovery.check();
              check();
              await adopt(next);
            },
          });
        });
      } else if (context && plugins) {
        await pairMobileReplicaLibrary({
          id,
          onProgress,
          check,
          context,
          registry: plugins.sync,
          adopt,
        });
      }
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      if (
        onRejoin &&
        /REPLICA_ACTOR_REPLACEMENT_(WAITING|INVALID)|REPLICA_REJOIN_RECOVERY_REQUIRED/.test(message)
      ) {
        const reason = syncTranslator.t(
          message.includes("REPLICA_REJOIN_RECOVERY_REQUIRED")
            ? "pair.rejoinRecovery"
            : "pair.rejoinBlocked"
        );
        if (current.active) setError(reason);
        else toast.error(reason);
      } else if (current.active) {
        setError(
          message.includes("REPLICA_PAIRING_MISMATCH")
            ? syncTranslator.t("pair.wrongLibrary")
            : message.includes("REPLICA_PAIRING_INVALID")
              ? syncTranslator.t("pair.qrInvalid")
              : message.includes("REPLICA_PUBLICATION_CONFLICT: 已有同名资料库登记")
                ? syncTranslator.t("pair.nameTaken")
                : message
        );
      }
    } finally {
      recovery?.setBusy(false);
      if (current.active) {
        setProgress(undefined);
        setBusy(false);
        await read();
      }
    }
  };

  if (needsPlugin && restorePlugin !== "") {
    return (
      <section className="setting-group space-y-3 px-[18px] py-4">
        {restorePlugin ? (
          <ActionButton
            emphasis
            busy={busy}
            label={pluginTranslator.t("bundled.enableRecovery", { name: restorePlugin })}
            onClick={() => {
              setBusy(true);
              setError("");
              void setMobilePluginEnabled(providerId, true)
                .then(() => setRestorePlugin(""))
                .catch(error => setError(String(error)))
                .finally(() => setBusy(false));
            }}
          />
        ) : (
          <p>{pluginTranslator.t(restorePlugin === null ? "bundled.missing" : "center.loading")}</p>
        )}
        {error && <p role="alert">{error}</p>}
      </section>
    );
  }

  const field = "bg-page text-ink-1 text-tau-body w-full rounded-xl px-3 py-2";
  return (
    <>
      <GroupLabel>{syncTranslator.t(onRejoin ? "pair.removed" : "pair.title")}</GroupLabel>
      <section className="setting-group space-y-3 px-[18px] py-4">
        <div className="flex items-center justify-between gap-3">
          <p className="text-ink-2 text-tau-sm min-w-0 flex-1">
            {syncTranslator.t(
              onRejoin ? "pair.rejoinDescription" : pending ? "pair.retained" : "pair.description"
            )}
          </p>
          {!onRejoin && !recovery && !pending && !operation?.retained && (
            <button
              type="button"
              onClick={() => setExpanded(value => !value)}
              className="bg-page text-ink-1 text-tau-sm h-8 shrink-0 rounded-full px-3 font-medium"
            >
              {syncTranslator.t(isOpen ? "pair.collapse" : "pair.expand")}
            </button>
          )}
        </div>

        {isOpen && (
          <div className="border-line-2 space-y-3 border-t pt-3">
            {pending ? (
              <p className="text-ink-1 text-tau-body font-medium">{pending.request.name}</p>
            ) : (
              <>
                <button
                  type="button"
                  disabled={busy || !loaded}
                  onClick={() => setScannerOpen(true)}
                  className="border-line-1 bg-page text-ink-1 text-tau-body flex h-11 w-full items-center justify-center gap-2 rounded-[14px] border font-semibold disabled:opacity-50"
                >
                  <QrCode size={17} aria-hidden="true" />
                  {syncTranslator.t("pair.scanQr")}
                </button>
                {!onRejoin && (
                  <label className="text-ink-2 text-tau-sm block space-y-1">
                    <span>{syncTranslator.t("pair.name")}</span>
                    <input
                      className={field}
                      value={name}
                      disabled={busy || !loaded}
                      onChange={event => setName(event.target.value)}
                    />
                  </label>
                )}
                <label className="text-ink-2 text-tau-sm block space-y-1">
                  <span>{syncTranslator.t("pair.code")}</span>
                  <textarea
                    className={`${field} font-tau-mono text-tau-sm`}
                    rows={3}
                    value={pairing}
                    disabled={busy || !loaded}
                    onChange={event => setPairing(event.target.value)}
                  />
                </label>
              </>
            )}

            <ReplicaProgress progress={progress} />
            {error && (
              <p role="alert" className="text-danger text-tau-sm">
                {error}
              </p>
            )}

            <div className="space-y-2">
              <ActionButton
                emphasis
                label={syncTranslator.t(
                  onRejoin ? "pair.rejoin" : pending ? "pair.continue" : "pair.add"
                )}
                busy={busy}
                disabled={
                  busy ||
                  !loaded ||
                  (!plugins && !recovery) ||
                  (!pending && ((!onRejoin && !name.trim()) || !pairing.trim()))
                }
                onClick={() => (onRejoin ? setConfirmRejoin(true) : void run())}
              />
              {(pending || operation?.retained) && (
                <ActionButton
                  emphasis={false}
                  disabled={busy}
                  label={syncTranslator.t(pending ? "pair.retain" : "pair.resumeRetained")}
                  onClick={() => void retain(Boolean(pending))}
                />
              )}
              {!loaded && (
                <ActionButton
                  emphasis={false}
                  label={syncTranslator.t("action.retry")}
                  onClick={() => void read()}
                />
              )}
            </div>
          </div>
        )}
      </section>

      {onRejoin && (
        <MobileConfirmDialog
          danger
          open={confirmRejoin}
          title={syncTranslator.t("pair.rejoin")}
          description={syncTranslator.t("pair.rejoinImpact")}
          confirmText={syncTranslator.t("pair.replaceLocal")}
          loading={busy}
          onCancel={() => setConfirmRejoin(false)}
          onConfirm={() => {
            setConfirmRejoin(false);
            void run();
          }}
        />
      )}
      <PairQrScannerSheet
        open={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onDetected={value => {
          setPairing(value);
          toast.success(syncTranslator.t("pair.qrLoaded"));
        }}
      />
    </>
  );
}

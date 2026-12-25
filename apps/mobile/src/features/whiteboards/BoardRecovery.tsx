import { useEffect, useState } from "react";
import { GroupLabel } from "../../components/GroupLabel";
import { MobileConfirmDialog } from "../../components/MobileConfirmDialog";
import { toast } from "../../components/toast";
import { useNavigator } from "../../router";
import { useMobileI18n } from "../../services/i18n-react";
import {
  discardUnavailableBoard,
  recoverUnavailableBoard,
  unavailableBoards,
} from "./roomRecovery";

export default function BoardRecovery({ active }: { active: readonly { id: string }[] }) {
  const [items, setItems] = useState<Awaited<ReturnType<typeof unavailableBoards>>>([]);
  const [confirm, setConfirm] = useState<{ id: string; receiptId: string }>();
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const nav = useNavigator(),
    { t } = useMobileI18n();
  const membership = JSON.stringify(active.map(room => room.id).sort());
  useEffect(() => {
    let live = true;
    void unavailableBoards()
      .then(rows => {
        if (live) setItems(rows);
      })
      .catch(() => {
        if (live) setItems([]);
      });
    return () => {
      live = false;
    };
  }, [membership, refresh]);
  if (!items.length) return null;
  const recover = async (id: string) => {
    setBusy(true);
    try {
      const result = await recoverUnavailableBoard(id);
      if (result.missing) toast.warning(t("whiteboard.missingFiles"));
      if (result.id) {
        setItems(rows =>
          result.missing
            ? rows.map(row => (row.id === id ? { ...row, receiptId: result.receiptId } : row))
            : rows.filter(row => row.id !== id)
        );
        nav.push("whiteboard", { kind: "document", id: result.id });
      }
    } catch {
      toast.warning(t("whiteboard.recoveryFailed"));
    } finally {
      setBusy(false);
    }
  };
  const discard = async () => {
    if (!confirm || busy) return;
    const { id, receiptId } = confirm;
    setBusy(true);
    try {
      await discardUnavailableBoard(id, receiptId);
      setItems(rows => rows.filter(row => row.id !== id));
    } catch {
      toast.warning(t("whiteboard.discardFailed"));
      setRefresh(v => v + 1);
    } finally {
      setConfirm(undefined);
      setBusy(false);
    }
  };
  return (
    <div className="mt-4">
      <GroupLabel>{t("whiteboard.offlineDrafts")}</GroupLabel>
      <p className="text-ink-2 text-sm">{t("whiteboard.offlineRecoveryHint")}</p>
      {items.map(item => (
        <div key={item.id} className="flex min-h-11 w-full items-center justify-between gap-2">
          <button
            className="flex min-h-11 min-w-0 flex-1 items-center justify-between gap-2 text-left"
            disabled={busy}
            onClick={() => void recover(item.id)}
          >
            <span className="truncate">{item.title || t("whiteboard.title")}</span>
            <span className="text-accent-text shrink-0">
              {t(item.receiptId ? "whiteboard.openRecoveredBoard" : "whiteboard.recoverToLibrary")}
            </span>
          </button>
          {item.receiptId && (
            <button
              className="text-ink-2 shrink-0 px-2 py-1 text-sm"
              disabled={busy}
              onClick={() => {
                if (item.receiptId) setConfirm({ id: item.id, receiptId: item.receiptId });
              }}
            >
              {t("whiteboard.discardOfflineDraft")}
            </button>
          )}
        </div>
      ))}
      <MobileConfirmDialog
        open={!!confirm}
        title={t("whiteboard.discardOfflineDraft")}
        description={t("whiteboard.discardHint")}
        confirmText={t("whiteboard.discardOfflineDraft")}
        danger
        loading={busy}
        onCancel={() => setConfirm(undefined)}
        onConfirm={() => void discard()}
      />
    </div>
  );
}

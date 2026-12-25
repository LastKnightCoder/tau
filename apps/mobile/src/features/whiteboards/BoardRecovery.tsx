import { useEffect, useState } from "react";
import { GroupLabel } from "../../components/GroupLabel";
import { toast } from "../../components/toast";
import { useNavigator } from "../../router";
import { useMobileI18n } from "../../services/i18n-react";
import { recoverUnavailableBoard, unavailableBoards } from "./roomRecovery";

export default function BoardRecovery({ active }: { active: readonly { id: string }[] }) {
  const [items, setItems] = useState<Awaited<ReturnType<typeof unavailableBoards>>>([]);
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
  }, [membership]);
  if (!items.length) return null;
  const recover = async (id: string) => {
    setBusy(true);
    try {
      const result = await recoverUnavailableBoard(id);
      if (result.missing) toast.warning(t("whiteboard.missingFiles"));
      if (result.id) {
        setItems(rows => rows.filter(row => row.id !== id));
        nav.push("whiteboard", { kind: "document", id: result.id });
      }
    } catch {
      toast.warning(t("whiteboard.recoveryFailed"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-4">
      <GroupLabel>{t("whiteboard.offlineDrafts")}</GroupLabel>
      <p className="text-ink-2 text-sm">{t("whiteboard.offlineRecoveryHint")}</p>
      {items.map(item => (
        <button
          key={item.id}
          className="flex min-h-11 w-full items-center justify-between gap-2"
          disabled={busy}
          onClick={() => void recover(item.id)}
        >
          <span className="truncate">{item.title || t("whiteboard.title")}</span>
          <span className="text-accent-text shrink-0">{t("whiteboard.recoverToLibrary")}</span>
        </button>
      ))}
    </div>
  );
}

import { DEVICE_NAME_MAX_LENGTH } from "@tau/shared/device-name";
import { useRef, useState } from "react";
import { PenLine } from "lucide-react";
import { Input, Tooltip, toast } from "@tau/ui";
import { setCollaborationNickname } from "@/commands";
import { syncTranslator, useSyncI18n } from "../sync/i18n";

export function DeviceNameEditor({ name }: { name: string }) {
  const { t } = useSyncI18n();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const [saving, setSaving] = useState(false);
  // Esc 取消后输入框卸载可能再触发 blur，不能把草稿当作保存
  const settled = useRef(false);

  const commit = async () => {
    if (settled.current) return;
    settled.current = true;
    const value = draft.trim();
    setEditing(false);
    if (!value || value === name) return;
    setSaving(true);
    try {
      await setCollaborationNickname(value);
      toast.success(syncTranslator.t("deviceName.saved"));
    } catch {
      toast.error(syncTranslator.t("deviceName.failed"));
    } finally {
      setSaving(false);
    }
  };

  if (editing)
    return (
      <span className="flex items-center gap-2 px-1">
        <Input
          size="sm"
          autoFocus
          aria-label={t("deviceName.label")}
          maxLength={DEVICE_NAME_MAX_LENGTH}
          value={draft}
          wrapperClassName="w-[200px]"
          onChange={event => setDraft(event.target.value)}
          onFocus={event => event.target.select()}
          onBlur={() => void commit()}
          onKeyDown={event => {
            if (event.key === "Enter") void commit();
            if (event.key === "Escape") {
              event.stopPropagation();
              settled.current = true;
              setEditing(false);
            }
          }}
        />
      </span>
    );

  return (
    <Tooltip content={t("deviceName.edit")}>
      <button
        type="button"
        disabled={saving || !name}
        onClick={() => {
          settled.current = false;
          setDraft(name);
          setEditing(true);
        }}
        className="rounded-tau-sm text-ink-2 hover:bg-hover hover:text-ink-1 text-tau-meta flex h-7 cursor-pointer items-center gap-2 pr-0.5 pl-1 disabled:opacity-60"
      >
        <span className="max-w-[10em] truncate">{name}</span>
        <span className="grid w-4 place-items-center">
          <PenLine className="text-ink-3 size-3" strokeWidth={1.75} />
        </span>
      </button>
    </Tooltip>
  );
}

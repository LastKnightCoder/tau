import { useState } from "react";

type Identity = string | number | boolean | null | undefined;

/** 外部值刷新时保留未确认的本机编辑，直到收到相同值或切换记录。 */
export function useDraftValue<T>(value: T, identity?: Identity) {
  const [draft, setDraft] = useState<{ identity: Identity; value: T } | null>(null);
  const active = draft && draft.identity === identity && !Object.is(value, draft.value);
  if (draft && !active) setDraft(null);
  return [active ? draft.value : value, (next: T) => setDraft({ identity, value: next })] as const;
}

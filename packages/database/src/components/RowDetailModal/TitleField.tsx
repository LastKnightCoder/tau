import { Textarea, useDraftValue } from "@tau/ui";
import { useEffect, useRef } from "react";

interface TitleFieldProps {
  /** 所属行：卸载时补存要写回这一行，而不是切换后的新行 */
  rowId: string;
  value: string;
  placeholder: string;
  readonly: boolean;
  onCommit: (rowId: string, value: string) => void;
}

/** 主列标题：本地草稿，失焦 / 回车 / 卸载（关闭或切换行）时提交，避免逐字写库 */
const TitleField = ({ rowId, value, placeholder, readonly, onCommit }: TitleFieldProps) => {
  const [draft, setDraft] = useDraftValue(value, rowId);
  const latest = useRef({ draft, value, onCommit });
  latest.current = { draft, value, onCommit };

  const commit = () => {
    const { draft: next, value: saved, onCommit: save } = latest.current;
    if (next !== saved) save(rowId, next);
  };

  useEffect(() => () => commit(), []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <Textarea
      data-unstyled
      rows={1}
      value={draft}
      disabled={readonly}
      aria-label={placeholder}
      placeholder={placeholder}
      onChange={e => setDraft(e.target.value.replace(/\n/g, ""))}
      onBlur={commit}
      onKeyDown={e => {
        if (e.key === "Enter") {
          e.preventDefault();
          e.currentTarget.blur();
        }
      }}
      className="text-ink-1 text-tau-hero placeholder:text-ink-3 block field-sizing-content w-full resize-none bg-transparent leading-[1.3] font-semibold tracking-[-0.01em] outline-none disabled:cursor-default"
    />
  );
};

export default TitleField;

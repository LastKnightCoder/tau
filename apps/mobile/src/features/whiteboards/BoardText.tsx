import { useEffect, useState } from "react";
import { Bold, Italic, Strikethrough } from "lucide-react";
import type { EditorRef } from "@tau/editor";
import { PageHeaderButton } from "../../components/PageHeader";
import {
  getSelectionMarks,
  TEXT_STYLE_ACTIONS,
  toggleMark,
} from "../cards/editorToolbar/toolbarActions";

const formats = { bold: Bold, italic: Italic, strikethrough: Strikethrough };
export function TextActions({ editor }: { editor: EditorRef }) {
  const [marks, setMarks] = useState(() => getSelectionMarks(editor.getEditor()));
  useEffect(() => {
    const refresh = () => setMarks(getSelectionMarks(editor.getEditor()));
    document.addEventListener("selectionchange", refresh);
    return () => document.removeEventListener("selectionchange", refresh);
  }, [editor]);
  return (
    <div className="flex" role="toolbar">
      {TEXT_STYLE_ACTIONS.map(({ id, label }) => {
        if (id !== "bold" && id !== "italic" && id !== "strikethrough") return null;
        const Icon = formats[id];
        return (
          <PageHeaderButton
            key={id}
            aria-label={label}
            aria-pressed={!!marks?.[id]}
            className="aria-pressed:bg-accent-soft aria-pressed:text-accent-text"
            icon={<Icon size={18} />}
            onPointerDown={e => e.preventDefault()}
            onMouseDown={e => e.preventDefault()}
            onClick={() => {
              const value = editor.getEditor();
              if (!value.selection) return;
              toggleMark(value, id);
              setMarks(getSelectionMarks(value));
            }}
          />
        );
      })}
    </div>
  );
}

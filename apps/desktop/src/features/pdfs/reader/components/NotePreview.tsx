/**
 * 电子书和 PDF 的批注预览与编辑卡共用 getDescriptionKit()。
 */

import { memo } from "react";
import type { Descendant } from "slate";
import { Editor, EditorThemeOverride, type EditorThemeMode } from "@tau/editor";
import { cn } from "@tau/ui";
import { getDescriptionKit } from "@/services/editorKit";
import type { Note } from "@/types";

// Editor 仅在挂载时读取 initValue；按数组身份递增版本键，笔记保存更新时重建实例、滚动重渲染不重建。
const contentIds = new WeakMap<Descendant[], number>();
let nextContentId = 0;

function contentKey(value: Descendant[]): number {
  let id = contentIds.get(value);
  if (id === undefined) {
    id = ++nextContentId;
    contentIds.set(value, id);
  }
  return id;
}

interface NotePreviewProps {
  notes: readonly Note[];
  editingId?: string;
  /** 页边随 PDF 纸色着色时强制对应明暗；缺省跟随宿主主题 */
  themeMode?: EditorThemeMode;
  className?: string;
}

export const NotePreview = memo(function NotePreview({
  notes,
  editingId,
  themeMode,
  className,
}: NotePreviewProps) {
  const editors = notes.map(({ id, note }) =>
    id !== editingId && note.length ? (
      <Editor
        key={contentKey(note)}
        kit={getDescriptionKit()}
        initValue={note}
        readonly
        showDragHandle={false}
        className={cn("min-w-0 break-words", className)}
      />
    ) : null
  );

  return themeMode ? (
    <EditorThemeOverride mode={themeMode}>{editors}</EditorThemeOverride>
  ) : (
    editors
  );
});

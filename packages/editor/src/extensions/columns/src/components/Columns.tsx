import { useCallback } from "react";
import { Path, type Editor } from "slate";
import { useFocused, useReadOnly, useSlateSelector, useSlateStatic } from "slate-react";
import {
  AddParagraph,
  findPathSafely,
  useTouchInteraction,
  type ElementRenderProps,
} from "@tau/editor/api";

import { insertParagraphAfterColumns, isColumnEmpty } from "../operations";
import type { ColumnsElement } from "../types";

export default function Columns({
  attributes,
  element,
  children,
}: ElementRenderProps<ColumnsElement>) {
  const editor = useSlateStatic();
  const readOnly = useReadOnly();
  const touch = useTouchInteraction();
  const editorFocused = useFocused();

  const isLast = useSlateSelector(
    useCallback((current: Editor) => current.children.at(-1) === element, [element]),
    undefined,
    { deferred: true }
  );

  const isGroupSelected = useSlateSelector(
    useCallback(
      (current: Editor) => {
        const selection = current.selection;
        if (!selection) return false;
        const path = findPathSafely(current, element);
        if (!path) return false;
        return (
          Path.equals(path, selection.anchor.path) || Path.isAncestor(path, selection.anchor.path)
        );
      },
      [element]
    ),
    undefined,
    { deferred: true }
  );

  const isGroupFocused = !readOnly && editorFocused && isGroupSelected;
  const hasEmptyColumn = !readOnly && element.children.some(col => isColumnEmpty(editor, col));

  const handleAddParagraphBelow = useCallback(() => {
    if (readOnly) return false;
    const columnsPath = findPathSafely(editor, element);
    if (!columnsPath) return false;
    return Boolean(insertParagraphAfterColumns(editor, columnsPath));
  }, [editor, element, readOnly]);

  return (
    <div
      {...attributes}
      className="ed-columns-block"
      data-columns-focused={isGroupFocused ? "true" : undefined}
      data-columns-empty={hasEmptyColumn ? "true" : undefined}
    >
      <div className="ed-columns" data-columns="" data-touch={touch ? "true" : undefined}>
        {children}
      </div>
      {!(readOnly && isLast) && (
        <AddParagraph element={element} onTrigger={handleAddParagraphBelow} />
      )}
    </div>
  );
}

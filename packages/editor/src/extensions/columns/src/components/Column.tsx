import {
  useCallback,
  useLayoutEffect,
  useRef,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Editor, Node, Path, Transforms } from "slate";
import {
  ReactEditor,
  useComposing,
  useFocused,
  useReadOnly,
  useSlateSelector,
  useSlateStatic,
} from "slate-react";
import { findPathSafely, useTouchInteraction, type ElementRenderProps } from "@tau/editor/api";

import { useEditorI18n } from "../../../../i18n";
import {
  equalizeColumns,
  isColumnEmpty,
  isColumnsElement,
  resizeAdjacentColumns,
} from "../operations";
import {
  COLUMN_SNAP_POINTS,
  COLUMN_SNAP_TOLERANCE,
  MIN_COLUMN_RATIO,
  normalizeColumnWeight,
  type ColumnElement,
} from "../types";

export default function Column({
  attributes,
  element,
  children,
}: ElementRenderProps<ColumnElement>) {
  const { t } = useEditorI18n();
  const editor = useSlateStatic();
  const readOnly = useReadOnly();
  const touch = useTouchInteraction();
  const editorFocused = useFocused();
  const composing = useComposing();
  const cancelDrag = useRef<(() => void) | null>(null);
  const ratioRef = useRef<HTMLSpanElement | null>(null);
  useLayoutEffect(() => () => cancelDrag.current?.(), [editor, element, readOnly, touch]);
  const weight = normalizeColumnWeight(element.weight);

  const isColumnSelected = useSlateSelector(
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

  const isFocused = !readOnly && editorFocused && isColumnSelected;
  const isEmpty = !readOnly && isColumnEmpty(editor, element);
  const showPlaceholder = isEmpty && !(isFocused && composing);

  const handleColumnMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (readOnly || event.button !== 0 || event.target !== event.currentTarget) return;
      const colPath = findPathSafely(editor, element);
      if (!colPath) return;
      event.preventDefault();
      Transforms.select(editor, Editor.end(editor, colPath));
      try {
        ReactEditor.focus(editor);
      } catch {
        // 忽略 DOM 映射尚未就绪
      }
    },
    [editor, element, readOnly]
  );

  const handleEqualize = useCallback(() => {
    if (readOnly) return;
    const colPath = findPathSafely(editor, element);
    if (!colPath || colPath.length < 2) return;
    equalizeColumns(editor, Path.parent(colPath));
  }, [editor, element, readOnly]);

  const handleResizeStart = useCallback(
    (startEvent: ReactPointerEvent<HTMLDivElement>) => {
      if (readOnly || touch || startEvent.button !== 0 || cancelDrag.current) return;
      const colPath = findPathSafely(editor, element);
      if (!colPath || colPath.length < 2) return;
      const rightIndex = colPath[colPath.length - 1];
      if (rightIndex <= 0) return;

      const columnsPath = Path.parent(colPath);
      if (!Node.has(editor, columnsPath)) return;
      const columnsNode = Node.get(editor, columnsPath);
      if (!isColumnsElement(columnsNode) || rightIndex >= columnsNode.children.length) return;

      const gutter = startEvent.currentTarget;
      const rightEl = gutter.parentElement;
      const columnsEl = rightEl?.parentElement;
      const leftEl = rightEl?.previousElementSibling as HTMLElement | null;
      if (!rightEl || !columnsEl || !leftEl) return;

      startEvent.preventDefault();
      startEvent.stopPropagation();

      const leftIndex = rightIndex - 1;
      const weights = columnsNode.children.map(col => normalizeColumnWeight(col.weight));
      const totalWeight = weights.reduce((sum, w) => sum + w, 0);
      const initialLeftWeight = weights[leftIndex];
      const pairWeight = initialLeftWeight + weights[rightIndex];
      const gap = rightEl.getBoundingClientRect().left - leftEl.getBoundingClientRect().right;
      const contentWidth =
        columnsEl.getBoundingClientRect().width - Math.max(0, gap) * (weights.length - 1);
      if (contentWidth <= 0) return;
      const startX = startEvent.clientX;
      let nextLeft = initialLeftWeight;
      let nextRight = weights[rightIndex];

      const pointerId = startEvent.pointerId;
      if (startEvent.nativeEvent.isTrusted) gutter.setPointerCapture?.(pointerId);
      const leftRef = Editor.pathRef(editor, [...columnsPath, leftIndex]);
      const rightRef = Editor.pathRef(editor, colPath);
      gutter.dataset.resizing = "true";
      const updateRatio = (leftWeight: number, rightWeight: number) => {
        if (!ratioRef.current) return;
        const leftPct = Math.round((leftWeight / totalWeight) * 100);
        const rightPct = Math.round((rightWeight / totalWeight) * 100);
        ratioRef.current.dataset.ratio = `${leftPct} : ${rightPct}`;
      };
      updateRatio(nextLeft, nextRight);

      const onMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        const dx = moveEvent.clientX - startX;
        const deltaWeight = (dx / contentWidth) * totalWeight;
        const minWeight = Math.min(pairWeight / 2, totalWeight * MIN_COLUMN_RATIO);
        let candidateLeft = Math.max(
          minWeight,
          Math.min(pairWeight - minWeight, initialLeftWeight + deltaWeight)
        );

        let snapped = false;
        const ratio = candidateLeft / totalWeight;
        for (const target of COLUMN_SNAP_POINTS) {
          if (Math.abs(ratio - target) < COLUMN_SNAP_TOLERANCE) {
            const snappedWeight = target * totalWeight;
            if (snappedWeight >= minWeight && pairWeight - snappedWeight >= minWeight) {
              candidateLeft = snappedWeight;
              snapped = true;
              break;
            }
          }
        }

        nextLeft = candidateLeft;
        nextRight = pairWeight - candidateLeft;
        // 拖拽中直接改 DOM flex 避免逐帧刷写 Yjs/撤销栈，松手一次提交
        leftEl.style.setProperty("--ed-column-preview", String(nextLeft));
        rightEl.style.setProperty("--ed-column-preview", String(nextRight));
        updateRatio(nextLeft, nextRight);
        if (snapped) gutter.dataset.snapped = "true";
        else delete gutter.dataset.snapped;
      };

      const cleanup = (commit: boolean) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", cancelPointer);
        window.removeEventListener("blur", cancel);
        gutter.removeEventListener("lostpointercapture", cancelPointer);
        if (gutter.hasPointerCapture?.(pointerId)) gutter.releasePointerCapture(pointerId);
        cancelDrag.current = null;
        delete gutter.dataset.resizing;
        delete gutter.dataset.snapped;
        if (ratioRef.current) delete ratioRef.current.dataset.ratio;

        const left = leftRef.unref(),
          right = rightRef.unref();
        const leftNode = left && Node.getIf(editor, left);
        const rightNode = right && Node.getIf(editor, right);
        // 预览独占临时 CSS 变量，清理后直接使用 React 最近一次渲染的模型权重。
        leftEl.style.removeProperty("--ed-column-preview");
        rightEl.style.removeProperty("--ed-column-preview");
        if (
          !commit ||
          !left ||
          !right ||
          ReactEditor.isReadOnly(editor) ||
          !Path.equals(Path.next(left), right) ||
          leftNode !== columnsNode.children[leftIndex] ||
          rightNode !== element ||
          Math.abs(nextLeft - initialLeftWeight) <= 0.005
        )
          return;
        resizeAdjacentColumns(editor, Path.parent(right), left.at(-1)!, nextLeft, nextRight);
      };
      const cancel = () => cleanup(false);
      const cancelPointer = (event: PointerEvent) => {
        if (event.pointerId === pointerId) cancel();
      };
      const finish = (event: PointerEvent) => {
        if (event.pointerId === pointerId) cleanup(true);
      };
      cancelDrag.current = cancel;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", cancelPointer);
      window.addEventListener("blur", cancel);
      gutter.addEventListener("lostpointercapture", cancelPointer);
    },
    [editor, element, readOnly, touch]
  );

  return (
    <div
      {...attributes}
      className="ed-column"
      style={{ flex: `var(--ed-column-preview, ${weight}) 1 0%` }}
      data-column=""
      data-empty={isEmpty ? "true" : undefined}
      data-focused={isFocused ? "true" : undefined}
      onMouseDown={handleColumnMouseDown}
    >
      {!readOnly && !touch && (
        <div
          contentEditable={false}
          suppressContentEditableWarning
          aria-hidden
          className="ed-column-gutter"
          onPointerDown={handleResizeStart}
          onDoubleClick={handleEqualize}
        >
          <span ref={ratioRef} className="ed-column-ratio" />
        </div>
      )}
      {showPlaceholder && (
        <span
          contentEditable={false}
          suppressContentEditableWarning
          aria-hidden
          className="ed-column-placeholder"
          data-placeholder={t("columns.placeholder")}
        />
      )}
      {children}
    </div>
  );
}

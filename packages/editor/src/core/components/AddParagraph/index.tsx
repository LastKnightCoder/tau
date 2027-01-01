import { useEditorI18n } from "../../../i18n";
import React, { forwardRef, useImperativeHandle } from "react";
import type { Element } from "slate";
import { useSlateStatic, useReadOnly } from "slate-react";

import { insertParagraphAndFocus } from "../../utils/editor";
import { useMemoizedFn } from "ahooks";

interface IAddParagraphProps {
  element: Element;
  onAddParagraph?: () => void;
  /** 可选自定义触发逻辑（如分栏复用紧邻空段）；返回 false 时不触发 onAddParagraph */
  onTrigger?: () => boolean | void;
}

export interface AddParagraphRef {
  addParagraph: () => void;
}

const AddParagraph = forwardRef<AddParagraphRef, IAddParagraphProps>((props, ref) => {
  const { element, onAddParagraph, onTrigger } = props;
  const { t } = useEditorI18n();
  const editor = useSlateStatic();
  const readOnly = useReadOnly();

  const addParagraph = useMemoizedFn(() => {
    if (readOnly) return;
    if (onTrigger) {
      if (onTrigger() !== false) onAddParagraph?.();
      return;
    }
    if (insertParagraphAndFocus(editor, element)) onAddParagraph?.();
  });

  useImperativeHandle(ref, () => ({
    addParagraph,
  }));

  const handleAddParagraph = useMemoizedFn((e: React.MouseEvent) => {
    if (readOnly) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    addParagraph();
  });

  if (readOnly) {
    return (
      <div
        contentEditable={false}
        aria-hidden
        className="ed-add-paragraph ed-add-paragraph-spacer h-(--block-distance) cursor-default select-none"
      >
        {/* 导出的时候无法导出，设置一个零宽字符就可以导出了 */}
        <span className="pointer-events-none absolute opacity-0">{"\uFEFF"}</span>
      </div>
    );
  }

  return (
    <div
      contentEditable={false}
      suppressContentEditableWarning
      role="button"
      tabIndex={-1}
      title={t("core.addParagraph")}
      aria-label={t("core.addParagraph")}
      onMouseDown={e => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onClick={handleAddParagraph}
      className="ed-add-paragraph h-(--block-distance) select-none"
    >
      <span className="ed-add-paragraph-line" aria-hidden />
      <span className="ed-add-paragraph-label" aria-hidden data-label={t("core.addParagraph")} />
      <span className="ed-add-paragraph-line" aria-hidden />
      {/* 导出的时候无法导出，设置一个零宽字符就可以导出了 */}
      <span className="pointer-events-none absolute opacity-0" aria-hidden>
        {"\uFEFF"}
      </span>
    </div>
  );
});

export default AddParagraph;

import React, { useContext } from "react";
import type { RenderElementProps } from "slate-react";
import { inlineRowTint } from "@tau/editor/extensions/text-formatting/palette";

import type { TableCellElement } from "../../types";
import { cellSpan, regionOfOrigin } from "../../span";
import {
  TableAlignContext,
  TableCoverContext,
  TableRowContext,
  TableTintPreviewContext,
} from "../context";

interface ITableCellProps {
  attributes: RenderElementProps["attributes"];
  element: TableCellElement;
}

const TableCell: React.FC<React.PropsWithChildren<ITableCellProps>> = ({
  attributes,
  element,
  children,
}) => {
  const align = useContext(TableAlignContext);
  const row = useContext(TableRowContext);
  const cover = useContext(TableCoverContext);
  const preview = useContext(TableTintPreviewContext);
  const col = row?.children.indexOf(element) ?? -1;
  const rowIndex = row ? cover?.rowIndex.get(row) : undefined;
  const textAlign = align?.[col] ?? undefined;

  if (cover && rowIndex !== undefined && col >= 0) {
    const [originRow, originCol] = cover.map[rowIndex]?.[col] ?? [rowIndex, col];
    // 被覆盖格保留 Slate 节点与路径，只是不显示、不可编辑
    if (originRow !== rowIndex || originCol !== col) {
      return (
        <td {...attributes} hidden contentEditable={false}>
          {children}
        </td>
      );
    }
    const region = regionOfOrigin(cover.map, rowIndex, col);
    const [rowSpan, colSpan] = [
      region.rowEnd - region.rowStart + 1,
      region.colEnd - region.colStart + 1,
    ];
    const isHeader =
      (cover.headerRow && region.rowStart === 0) || (cover.headerCol && region.colStart === 0);
    const rowColor =
      preview?.axis === "row" && rowIndex >= preview.from && rowIndex <= preview.to
        ? preview.color
        : (row?.color ?? null);
    const colColor =
      preview?.axis === "col" && region.colStart >= preview.from && region.colStart <= preview.to
        ? preview.color
        : (cover.colColors?.[region.colStart] ?? null);
    // 交叉格规则：行色优先于列色
    const effectiveColor = rowColor ?? colColor;
    const tint = inlineRowTint(effectiveColor);
    const style =
      textAlign || tint
        ? ({
            ...(textAlign ? { textAlign } : {}),
            ...(tint ? { "--ed-table-cell-tint": tint } : {}),
          } as React.CSSProperties)
        : undefined;
    return (
      <td
        {...attributes}
        rowSpan={rowSpan > 1 ? rowSpan : undefined}
        colSpan={colSpan > 1 ? colSpan : undefined}
        data-header={isHeader || undefined}
        data-color={tint ? (effectiveColor ?? undefined) : undefined}
        data-edge-right={region.colEnd === cover.cols - 1 || undefined}
        data-edge-bottom={region.rowEnd === cover.rows - 1 || undefined}
        style={style}
      >
        {children}
      </td>
    );
  }

  const [rowSpan, colSpan] = cellSpan(element);
  return (
    <td
      {...attributes}
      rowSpan={rowSpan > 1 ? rowSpan : undefined}
      colSpan={colSpan > 1 ? colSpan : undefined}
      style={textAlign ? { textAlign } : undefined}
    >
      {children}
    </td>
  );
};

export default TableCell;

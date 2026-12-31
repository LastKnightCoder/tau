import React, { useContext } from "react";
import type { RenderElementProps } from "slate-react";

import type { TableRowElement } from "../../types";
import { TableCoverContext, TableRowContext, TableTintPreviewContext } from "../context";

interface ITableRowProps {
  attributes: RenderElementProps["attributes"];
  element: TableRowElement;
}

const TableRow: React.FC<React.PropsWithChildren<ITableRowProps>> = ({
  attributes,
  element,
  children,
}) => {
  const preview = useContext(TableTintPreviewContext);
  const cover = useContext(TableCoverContext);
  const index = cover?.rowIndex.get(element);
  const previewing =
    preview?.axis === "row" && index !== undefined && index >= preview.from && index <= preview.to;
  const color = previewing ? preview.color : element.color;
  return (
    // 实际底色统一由单元格绘制，以保证行色 > 列色 > 标题灰底优先级
    <tr {...attributes} data-color={color ?? undefined}>
      <TableRowContext.Provider value={element}>{children}</TableRowContext.Provider>
    </tr>
  );
};

export default TableRow;

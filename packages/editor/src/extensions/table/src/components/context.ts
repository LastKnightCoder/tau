import { createContext } from "react";
import type { TableColor, TableElement, TableRowElement } from "../types";
import type { CoverMap } from "../span";

/** 表格把列对齐下发给单元格；行把自身下发给单元格以求列下标 */
export const TableAlignContext = createContext<TableElement["align"]>(undefined);
export const TableRowContext = createContext<TableRowElement | null>(null);

/** 表格的合并覆盖图、行列数、标题开关与列底色；单元格据此判断是否被覆盖、标题样式与底色 */
export interface TableCoverInfo {
  map: CoverMap;
  rows: number;
  cols: number;
  headerRow: boolean;
  headerCol: boolean;
  colColors?: TableElement["colColors"];
  /** 行元素 → 行下标 */
  rowIndex: Map<TableRowElement, number>;
}
export const TableCoverContext = createContext<TableCoverInfo | null>(null);

/** 手柄菜单悬停色块时的行 / 列底色预览：只影响渲染，不写入文档；color 为 null 表示预览「无色」 */
export interface TableTintPreview {
  axis: "row" | "col";
  from: number;
  to: number;
  color: TableColor | null;
}
export const TableTintPreviewContext = createContext<TableTintPreview | null>(null);

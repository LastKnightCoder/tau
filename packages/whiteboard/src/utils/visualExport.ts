import type Board from "../Board";
import type { BoardElement } from "../types/element";

/** 取景、资源准备和绘制共用同一棵树，保留原始层序与坐标。 */
export function visibleExportElements(elements: BoardElement[]): BoardElement[] {
  const visible: BoardElement[] = [];
  for (const element of elements) {
    if (element.hidden === true) continue;
    const children = element.children?.length
      ? visibleExportElements(element.children)
      : element.children;
    visible.push(children === element.children ? element : { ...element, children });
  }
  return visible.length === elements.length && visible.every((node, i) => node === elements[i])
    ? elements
    : visible;
}

export function missingExportElements(board: Board, elements: readonly BoardElement[]): string[] {
  return elements.flatMap(element => [
    ...(board.extensions?.unknownElementReason(element) ? [element.id] : []),
    ...missingExportElements(board, element.children ?? []),
  ]);
}
export function assertVisualExport(
  board: Board,
  elements: readonly BoardElement[],
  allowPlaceholders = false
): void {
  if (!allowPlaceholders && missingExportElements(board, elements).length)
    throw new Error("部分元素缺少匹配的插件，无法完整导出；可选择保留占位标记的导出");
}

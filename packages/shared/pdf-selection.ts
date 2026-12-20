/** EmbedPDF 使用左闭右开的字符坐标。下一页的第 0 个字符即为本页终点。 */
export function pageSelectionRange<T extends { objectNumber: number }>(
  range: { start: { page: T; index: number }; end: { page: T; index: number } },
  page: T,
  pages: readonly { ref: T }[]
) {
  const index = pages.findIndex(entry => entry.ref.objectNumber === page.objectNumber);
  if (index < 0) throw new Error("PDF_SELECTION_PAGE");
  const start =
    range.start.page.objectNumber === page.objectNumber ? range.start : { page, index: 0 };
  const end =
    range.end.page.objectNumber === page.objectNumber
      ? range.end
      : { page: pages[index + 1]?.ref, index: 0 };
  if (!end.page) throw new Error("PDF_SELECTION_END");
  return { start, end };
}

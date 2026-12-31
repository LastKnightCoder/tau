import { createEditor } from "slate";
import { describe, expect, it } from "vitest";
import { splitCells, type TableElement } from "@tau/editor/extensions/table";

import { HtmlSerializerRegistry } from "../htmlSerializerRegistry";
import { blockSerializers } from "../html-serializers/block-serializers";

function setup() {
  const editor = createEditor();
  const table: TableElement = {
    type: "table",
    children: [
      ["a", "", "c"],
      ["d", "e", "f"],
    ].map((row, r) => ({
      type: "table-row",
      children: row.map((text, c) => ({
        type: "table-cell",
        ...(r === 0 && c === 0 ? { colSpan: 2 } : {}),
        children: [{ type: "formatted", text }],
      })),
    })),
  };
  editor.children = [table];
  const registry = new HtmlSerializerRegistry();
  registry.registerMany(blockSerializers);
  const serialize = (value: TableElement) => registry.serializeElementAsync(value, null);
  const split = () => {
    splitCells(editor, [0], { rowStart: 0, rowEnd: 0, colStart: 0, colEnd: 1 });
    return editor.children[0] as TableElement;
  };
  return { table, serialize, split };
}

describe("表格 HTML 导出", () => {
  it("拆分后再次导出保留复用的空占位格", async () => {
    const { table, serialize, split } = setup();
    expect((await serialize(table)).match(/<(?:td|th)\b/g)).toHaveLength(5);
    const splitTable = split();
    expect(splitTable.children[0].children[1]).toBe(table.children[0].children[1]);
    const html = await serialize(splitTable);
    expect(html.match(/<(?:td|th)\b/g)).toHaveLength(6);
    const doc = new DOMParser().parseFromString(html, "text/html");
    const headers = Array.from(doc.querySelectorAll('th[scope="col"]'));
    expect(headers.map(cell => cell.textContent)).toEqual(["a", "", "c"]);
  });

  it("共享子节点的新旧快照并发导出时覆盖信息彼此隔离", async () => {
    const { table, serialize, split } = setup();
    const splitTable = split();
    const [mergedHtml, splitHtml] = await Promise.all([serialize(table), serialize(splitTable)]);
    expect(mergedHtml.match(/<(?:td|th)\b/g)).toHaveLength(5);
    expect(mergedHtml).toContain('colspan="2"');
    expect(splitHtml.match(/<(?:td|th)\b/g)).toHaveLength(6);
    expect(splitHtml).not.toContain("colspan");
  });

  it("关闭标题行、开启标题列时输出语义 th、对齐与行色优先底色", async () => {
    const registry = new HtmlSerializerRegistry();
    registry.registerMany(blockSerializers);
    const value: TableElement = {
      type: "table",
      headerRow: false,
      headerCol: true,
      align: [null, "center"],
      colColors: [null, "blue"],
      children: [
        {
          type: "table-row",
          children: [
            { type: "table-cell", children: [{ type: "formatted", text: "键" }] },
            { type: "table-cell", children: [{ type: "formatted", text: "值" }] },
          ],
        },
        {
          type: "table-row",
          color: "red",
          children: [
            { type: "table-cell", children: [{ type: "formatted", text: "警告" }] },
            { type: "table-cell", children: [{ type: "formatted", text: "覆盖" }] },
          ],
        },
      ],
    };
    const html = await registry.serializeElementAsync(value, null);
    const doc = new DOMParser().parseFromString(html, "text/html");
    const headers = Array.from(doc.querySelectorAll<HTMLElement>('th[scope="row"]'));
    expect(headers.map(cell => cell.textContent)).toEqual(["键", "警告"]);
    expect(headers.map(cell => cell.style.textAlign)).toEqual(["left", "left"]);
    const values = Array.from(doc.querySelectorAll("td"));
    expect(values.map(cell => cell.style.textAlign)).toEqual(["center", "center"]);
    expect(values[0].style.backgroundColor).toBe("rgb(233, 239, 251)");
    expect(headers[1].style.backgroundColor).toBe("rgb(252, 235, 235)");
    expect(values[1].style.backgroundColor).toBe(headers[1].style.backgroundColor);
  });
});

# 表格扩展

`@tau/editor/extensions/table` 拥有表格、行、单元格及其完整行为：结构不变式、按下标的行列变换、合并单元格、格选区、行列手柄、导航热键、复制与编解码。

```ts
import { createEditorKit } from "@tau/editor";
import { tableExtensions } from "@tau/editor/extensions/table";
import { tableMarkdownCodecs } from "@tau/editor/extensions/table/markdown";

export const kit = createEditorKit({ extensions: tableExtensions });
```

- tableExtensions 保持 tableExtension/tableRowExtension/tableCellExtension 的组合顺序，三个节点不拆为不同包。
- /markdown 提供 tableMarkdownCodecs 与三个独立 codec，显式加入 processor.codecs；纯入口不加载 React 或 DOM。导出保留 GFM 列对齐（`:---:`），格内竖线转义为 `\|`、软换行写成 `<br>`，导入还原。GFM 没有合并语法：被覆盖格导出为空，Markdown 往返不保留合并。
- 模型：`TableElement.align` 每列一项，全部未指定时省略，左对齐按未指定存储。`TableElement.colColors` 为每列底色，全部无色时省略；`TableRowElement.color` 为整行底色，无色时省略。底色均取行内着色色板（`text-formatting/palette`）的色相 id，normalize 去掉未知色相与多余项。`TableElement.headerRow` 默认为 true（仅关闭时写 `false`）；`TableElement.headerCol` 默认为 false（仅开启时写 `true`）。行色随行移动/删除，列色与对齐随列移动/删除，插入的新行或新列不继承相邻颜色。
- 渲染：`TableCell` 保持 DOM 为 `<td>`，按合并原点格判定 `data-header`（首行且 `headerRow` 或首列且 `headerCol`）与底色（**行色 > 列色 > 标题灰底**，有色标题格保留加粗）。`TableTintPreviewContext` 承载行/列手柄菜单悬停色块时的实时预览（只渲染不落文档）。复制片段以 `copiedWholeRows` / `copiedWholeCols` 标记整行 / 整列（插入新表时移除）；整行从首列覆盖目标整行同步行色，整列从首行覆盖目标整列同步列色和对齐。复制为新表时仅保留选区中原有的标题行和标题列。HTML 剪贴板与导出输出语义化 `<th scope="col|row">`、`text-align` 与浅色档具体色值（`exportRowTint`）；GFM 仅保留列对齐（`:---:`），其余样式丢弃。
- 变换（`transforms.ts`）：`insertRows / insertColumns / deleteRows / deleteColumns / moveRow / moveColumn / setColumnAlign / setColumnColor / setRowColor / setTableHeaderRow / setTableHeaderCol / clearCells / removeTable / selectCell` 均按「表格路径 + 下标」寻址，只用细粒度 Slate 变换；只读或路径失效时不写入并返回 false。删光行或列时整表回到空段落。`mergeCells` 先把矩形扩到包住碰到的区域，再把非空内容按阅读顺序以软换行拼进左上格；`splitCells` 拆开与矩形相交的区域，内容留在左上格。行列变换感知合并：插入点落在区域内部时跨度增长；删除区域一部分时跨度收缩，原点行 / 列被删时内容与剩余跨度移到区域剩下的第一行 / 列；移动会切开区域时 `moveRow / moveColumn` 返回 false（`moveSplitsMerge` 可预判）；`fillCells` 写入前拆开目标区域内的合并；`selectCell` 落到被覆盖格时改为原点格。
- 格选区（`selection.ts`）：选区两端落在同表不同格即按矩形理解，普通格选区扩到包住碰到的合并区域，端点落在原点格；`selectRows / selectColumns` 保存类型与原始逻辑矩形，端点映射到合并原点不改变所选行列范围。删除：整行 / 整列删行列，其余清空内容；输入覆盖所选格；文本格式只作用于矩形内；复制写入子表片段（跨度截到矩形内）、TSV 与 HTML 表格（`rowspan` / `colspan`、语义 `<th>`、`text-align` 与底色）。由受信任层插件 `withTableCellSelection` 承载（ER-005）。
- 交互：悬停格子时该列顶边、该行左边出现手柄，点击选中并弹出行 / 列菜单（行 / 列菜单顶部均为颜色色板，复用 Menu.RadioGroup / RadioItem 的方向键导航与确认；列菜单对齐收拢为单行三段式图标按钮；首行 / 首列单选菜单提供标题行 / 标题列开关，表格块手柄 `⋮⋮` 菜单同步提供这两个开关；菜单打开时 ⌫ 删除所选行列），拖动排序（会切开合并区域时放置线变红、松手不移动并提示先拆分）；右侧 / 底部「+」追加列与行。格选区覆盖 ≥2 格时右下角出现「合并 n 格」角标，恰好选中一个合并格时变为「拆分单元格」；手柄菜单所选行列含合并格时提供「拆分合并单元格」。列边界取每列任意一个不跨列的格，整列被跨列格占据时按跨列格均分。菜单接宿主返回仲裁。
- 粘贴（`paste.ts`，插件 `withTablePaste`）：格内粘贴 HTML 表格 / TSV / 编辑器子表从光标格起填充并扩行扩列（HTML 的 `rowspan` / `colspan` 与子表的跨度一并还原，完全被覆盖的空行保留），普通多行文本保留为软换行；正文粘贴主体为表格的 HTML 生成新表。粘贴与拆分只拆开直接接触原始目标矩形的合并区域，菜单计数使用同一口径，不递归扩大拆分范围。
- 热键：`Tab`/`⇧Tab` 按阅读顺序跳到下一个 / 上一个原点格（末格 Tab 新增行）、`Enter` 从当前合并格底边的下一行同列（末行新增）、`⇧Enter` 格内软换行、`↑`/`↓` 越过当前合并格的上 / 下边（格内有软换行时交给原生行内移动，首末行跳出表格）、合并格内 `Esc` 选中整格。

样式由宿主扫描 src；不另设 CSS 文件，只消费 `--ed-*` token。

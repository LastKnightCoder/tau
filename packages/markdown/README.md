# Markdown 无界面处理器

`createMarkdownProcessor({ codecs, textCodecs })` 创建显式组合的处理器。元素语法由 codec 提供；未知节点与未知文本字段走保真载体。默认 `getMarkdown()` 完整转换正文，`getMarkdownWithPositions()` 完整生成转换结果与位置映射，两者不使用跨次缓存。

directive 解析器的可选第二参数 `context.source` 提供该指令未经 Markdown 解码的源码，供需要保留标签转义的 codec 使用；嵌套导入的源码上下文彼此隔离。

## 只读正文的增量导出

`createIncrementalSerializer({ codecs, textCodecs })` 返回会话独有的序列化函数，接收只读正文数组。策略中的 codec 必须是创建处理器时传入的同一对象，且由调用方保证不依赖节点/父节点以外的可变业务状态；脚注状态由框架单独维护。

- 只缓存深冻结、全部转换器均被明确声明的顶层块。顶层数组可以重建、插入、删除或重排，分隔符与末尾换行每次重新组装。
- 未声明的插件、文本 codec 或可变属性使相应块回退为完整转换；转换前克隆整个块，保留块内父子关系和插件内部操作独立副本的能力，不把冻结节点交给这些插件写入。
- 包含脚注副作用的块不保存输出缓存；每次重新分配整篇脚注编号与定义，不缓存带旧编号的字符串。
- 缓存属于单个增量函数，不跨文档共享；不得通过修改节点或其子数组/属性原地更新正文，必须替换变化节点。
- `@tau/plugins/content` 的处理器包装会在插件快照换代时重建增量函数，使处理器与缓存一起失效。

Markdown 文件窗口以本地 Yjs 的独立只读快照调用该入口，只声明桌面自带的确定性 codec。其他消费者继续使用原有完整转换 API；新增缓存不改变导入、位置映射、保真语法或默认转换行为。

## Tau Markdown v1

Tau Markdown 是原生正文的可逆文本协议。`encodeTauMarkdown` / `decodeTauMarkdown` 负责全部持久化节点数据；既有 `getMarkdown()` 仍输出普通 Markdown，适合明确接受格式降级的对外导出。处理器的导入方法识别 Tau 文档和节点片段，不把损坏的原生数据降级为普通正文。

<!-- tau-markdown-skill:start -->

### 原生正文的读写

先用 `get_content_markdown` 读取目标。只改文字时，用同一快照查找并替换目标片段。改节点属性时，取包含目标的完整顶层块，用原文的 `collabId` 作 `block-id`，提交带完整容器的替换片段。不要手算行号。区分同文块时以 ID 为准。

- **全文与片段**。全文保留首行 `<!-- tau-markdown:1 -->`。完整块片段省略文档头和 `tau-meta`。全文的 `tau-meta` 是可选的 JSON 围栏，包含 `contracts` 契约字典。回写可沿用已有契约，不改写其内容。仅空白正文允许直接用普通 Markdown 全文替换。
- **节点**。一行 `:::tau {JSON 属性}` 开始一个元素，独立一行 `:::` 结束它。子节点和文本围栏写在中间，不在属性里写 `children`。只修改目标字段，保留现有的 `collabId`、`tauContract`、未知字段、子树和顺序。移动时带上整个容器，新增节点不要复制旧身份。不要把已有原生块转成普通 Markdown 再写回。
- **行内格式**。用 `tau-inline` 围栏表示单段行内 Markdown，例如加粗。保留空文本围栏。普通 Markdown 的扩展指令见 `markdown` Skill。遇到查询块，先读 `query-database` Skill。
- **块级内容**。新增或重写标题、列表、多段内容时，可在顶层或允许块的容器内使用 `tau-md` 围栏。只在写入时展开，不带属性头，内容不能为空，不能放进 `paragraph` 或 `header`，不能嵌套 Tau 语法或指定节点身份。
- **原文与属性**。`tau-text {JSON marks}` 保留文字与格式属性，`tau-field {"key":"字段名"}` 承载长字符串或多行属性。两者都不解析 Markdown。保留原有字面量，不把需要渲染的 Markdown 写进这里。属性头和围栏不能重复定义同一字段。
- **转义**。反引号围栏须长于内容中最长的连续反引号串，围栏内部的容器标记只表示文本。`tau-text-json` 和 `tau-field-json` 的内容是 JSON 字符串，保留引号和转义。

以下为单段原生片段示例。实际替换时保留原块的全部其他属性。

````markdown
:::tau {"type":"paragraph","collabId":"p-1"}
```tau-inline
**任务 A** 已完成
```
:::
````

<!-- tau-markdown-skill:end -->

### 节点参考与生成

节点的原生属性和编辑示例由各扩展的 `packages/editor/src/extensions/<目录名>/tau-markdown.md` 维护，首行用一级标题说明主题。运行 `pnpm docs:skill:build` 从本篇的标记区间和各扩展生成内置 `tau-markdown` Skill。运行 `pnpm docs:skill:check` 核对产物。生成的主文仅列出参考资料的相对路径，按需读取具体节点说明。

### 编码

编码器只在用处理器往返后与原文本节点完全一致时选择紧凑行内形式，不合并相邻同格式叶子，不丢弃显式 false、未知 marks 或零宽字符。无语法的非空行内字面量子集直接还原为 formatted 文本（不含 ASCII 标点、控制字符、换行、首尾空白和零宽分隔符）。此子集由协议规定，不接受插件重新解释，与普通 Markdown 处理器进行 parity 验证。

编码器永不输出 `tau-md`，解码仅在显式开启 `allowBlockMarkdown: true` 时展开，展开节点计入整篇 `maxNodes` 和 `maxDepth` 预算。字面量包含孤立代理字符时选用对应的 JSON 围栏。属性键和文档元信息按有限、无循环 JSON 处理，拒绝重复 JSON 键和重复字符串字段，使用自有键赋值避免原型污染。对象中的 undefined 按 JSON 存储语义省略。

### API 与边界

```ts
const options = { processor, metadata: { contracts } };
const source = encodeTauMarkdown(content, options);
const { content: restored, metadata } = decodeTauMarkdown(source, { processor });
const { markdown, positionMap, blockRanges } = getTauMarkdownWithPositions(content, options);
```

编码不修改输入。解码保留 type、collabId、tauContract、领域属性、未知节点/字段/marks 和文本边界；对象键顺序不属于语义。节点、字面量文本和字符串字段生成双向位置映射，顶层范围不含文档元信息及块间空行。

默认限制：32 Mi UTF-16 码元、150000 个节点、64 层节点、64 层属性 JSON。未知协议版本、无效结构、超限或未闭合围栏明确失败。`fragment: true` 允许解析读取工具返回的完整节点片段；普通全文必须有版本头。

契约恢复与写入权限不在纯编解码器里处理。`@tau/plugins/content` 的契约处理器验证文档字典及节点归属，已有版本不被当前 codec 重解释。已有正文回写仍走带修订/范围校验的宿主入口。

测试采用严格往返和修改局部性断言；真实资料库与压力命令见 [正文验证手册](/docs/guides/dev-content-verification.md#tau-markdown)。

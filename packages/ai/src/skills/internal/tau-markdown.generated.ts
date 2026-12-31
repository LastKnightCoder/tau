// 由 scripts/build-tau-markdown-skill.mjs 自动生成，请勿手工修改。

export const TAU_MARKDOWN_README = "# Tau Markdown\n\n### 原生正文的读写\n\n先用 `get_content_markdown` 读取目标。只改文字时，用同一快照查找并替换目标片段。改节点属性时，取包含目标的完整顶层块，用原文的 `collabId` 作 `block-id`，提交带完整容器的替换片段。不要手算行号。区分同文块时以 ID 为准。\n\n- **全文与片段**。全文保留首行 `<!-- tau-markdown:1 -->`。完整块片段省略文档头和 `tau-meta`。全文的 `tau-meta` 是可选的 JSON 围栏，包含 `contracts` 契约字典。回写可沿用已有契约，不改写其内容。仅空白正文允许直接用普通 Markdown 全文替换。\n- **节点**。一行 `:::tau {JSON 属性}` 开始一个元素，独立一行 `:::` 结束它。子节点和文本围栏写在中间，不在属性里写 `children`。只修改目标字段，保留现有的 `collabId`、`tauContract`、未知字段、子树和顺序。移动时带上整个容器，新增节点不要复制旧身份。不要把已有原生块转成普通 Markdown 再写回。\n- **行内格式**。用 `tau-inline` 围栏表示单段行内 Markdown，例如加粗。保留空文本围栏。普通 Markdown 的扩展指令见 `markdown` Skill。遇到查询块，先读 `query-database` Skill。\n- **块级内容**。新增或重写标题、列表、多段内容时，可在顶层或允许块的容器内使用 `tau-md` 围栏。只在写入时展开，不带属性头，内容不能为空，不能放进 `paragraph` 或 `header`，不能嵌套 Tau 语法或指定节点身份。\n- **原文与属性**。`tau-text {JSON marks}` 保留文字与格式属性，`tau-field {\"key\":\"字段名\"}` 承载长字符串或多行属性。两者都不解析 Markdown。保留原有字面量，不把需要渲染的 Markdown 写进这里。属性头和围栏不能重复定义同一字段。\n- **转义**。反引号围栏须长于内容中最长的连续反引号串，围栏内部的容器标记只表示文本。`tau-text-json` 和 `tau-field-json` 的内容是 JSON 字符串，保留引号和转义。\n\n以下为单段原生片段示例。实际替换时保留原块的全部其他属性。\n\n````markdown\n:::tau {\"type\":\"paragraph\",\"collabId\":\"p-1\"}\n```tau-inline\n**任务 A** 已完成\n```\n:::\n````\n\n## 节点参考\n\n按需读取与当前编辑有关的文件。桌面用 `read_skill_file`，手机用 `read_skill_resource`。未列出的节点保留原有结构，避免猜测属性。\n\n- [文档分栏与栏宽](references/columns.md)\n- [有序、无序和任务列表](references/list.md)\n- [图片、音频与视频](references/media.md)\n- [表格、标题行列、底色、对齐与合并](references/table.md)\n";

export const TAU_MARKDOWN_PATHS = [
  "references/columns.md",
  "references/list.md",
  "references/media.md",
  "references/table.md"
] as const;

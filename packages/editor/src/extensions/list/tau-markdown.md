# 有序、无序和任务列表

- `numbered-list` 和 `bulleted-list` 的每个直接子节点都是 `list-item`，项内放段落等块，子列表放在所属项内。调整顺序时连同子列表移动完整项。
- `list-item` 的 `iconType` 为 `emoji` 时用 `icon`，为 `image` 时用 `iconUrl`。保留折叠状态 `isFold` 和原有 `allContent`，避免丢失隐藏内容。
- `check-list` 包含 `check-list-item`。每项以一个 `paragraph` 开始，可以再接一个嵌套的 `check-list`。保留任务身份 `taskId`、日期锚点 `taskDateAnchor`、项目归属 `taskGroup` 和已有任务属性。新增任务不能复用其他项的 `taskId`。
- 完成或取消完成任务时，使用当前可用的待办工具。普通任务还记录完成时间，重复任务按具体日期记录状态，单改 `checked` 无法正确更新。编辑正文时保留 `checked`、`taskCompletedAt`、`taskRecurrence` 和 `taskOccurrenceState`。

例如把第二项的「发送会议记录」改为「发送会议纪要」，只替换该项段落内的文字，保留原有格式、任务身份、状态和子任务。

# 图片、音频与视频

媒体节点即使没有可见正文也要保留原有子节点、资源地址、稳定身份和插件属性。不要从文件名推测资源地址，或把本机临时路径当作已导入的资源。

- 块图片 `image` 用 `url` 指向原图。`alt` 是替代文本，`description` 是图片说明。修改说明时保留裁剪参数 `cropTransform`、显示图 `previewUrl`、尺寸与 `uuid`。
- 行内图片 `inline-image` 位于段落等行内容器中。保留 `url`、`uuid` 与原有宽高。
- 音频 `audio` 和视频 `video` 使用 `src`。音频标题为 `title`，转写为 `audioText`。视频播放速度为 `playbackRate`。保留提供方的 `metaInfo`。
- 块图片和视频的 `align` 是单个字符串，可选 `left`、`center`、`right`，缺省居中。

例如左对齐一张块图片，只在对应 `image` 的属性头设置 `"align":"left"`。若修改多行图片说明，沿用原来的 `tau-field` 字段围栏，避免在属性头重复定义。

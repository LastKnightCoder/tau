/* 白板详情页设计稿 · 画布页面、元素、笔迹、演示帧与协作成员数据 */
window.WbdData = (function () {
  const INK_COLORS = [
    { id: "ink", label: "可可墨", css: "var(--tau-ink-1)" },
    { id: "accent", label: "陶土橙", css: "var(--tau-accent)" },
    { id: "sage", label: "鼠尾草", css: "var(--tau-tag-1)" },
    { id: "sky", label: "海盐蓝", css: "var(--tau-tag-2)" },
    { id: "lilac", label: "紫藤紫", css: "var(--tau-tag-3)" },
    { id: "butter", label: "奶油黄", css: "var(--tau-tag-4)" },
  ];

  const INSERT_GROUPS = [
    {
      title: "思考与文档",
      items: [
        {
          id: "text",
          label: "文字便签",
          icon: "type",
          tone: "var(--tau-accent-text)",
          soft: "var(--tau-accent-soft)",
        },
        {
          id: "mind",
          label: "思维导图",
          icon: "mind",
          tone: "var(--tau-tag-1)",
          soft: "var(--tau-tag-1-soft)",
        },
        {
          id: "doc",
          label: "文档卡",
          icon: "book",
          tone: "var(--tau-tag-2)",
          soft: "var(--tau-tag-2-soft)",
        },
        {
          id: "ref",
          label: "白板引用",
          icon: "board",
          tone: "var(--tau-tag-3)",
          soft: "var(--tau-tag-3-soft)",
        },
        {
          id: "column",
          label: "分栏整理",
          icon: "columns",
          tone: "var(--tau-tag-4)",
          soft: "var(--tau-tag-4-soft)",
        },
        {
          id: "frame",
          label: "演示画框",
          icon: "frame",
          tone: "var(--tau-tag-5)",
          soft: "var(--tau-tag-5-soft)",
        },
      ],
    },
    {
      title: "图形与媒体",
      items: [
        {
          id: "shape",
          label: "几何图形",
          icon: "shape",
          tone: "var(--tau-ink-1)",
          soft: "var(--tau-bg-hover)",
        },
        {
          id: "arrow",
          label: "连线箭头",
          icon: "arrow",
          tone: "var(--tau-ink-1)",
          soft: "var(--tau-bg-hover)",
        },
        {
          id: "image",
          label: "本地图片",
          icon: "image",
          tone: "var(--tau-tag-1)",
          soft: "var(--tau-tag-1-soft)",
        },
        {
          id: "link",
          label: "网页链接",
          icon: "link",
          tone: "var(--tau-tag-2)",
          soft: "var(--tau-tag-2-soft)",
        },
        {
          id: "video",
          label: "插入视频",
          icon: "video",
          tone: "var(--tau-tag-3)",
          soft: "var(--tau-tag-3-soft)",
        },
        {
          id: "audio",
          label: "插入音频",
          icon: "audio",
          tone: "var(--tau-tag-4)",
          soft: "var(--tau-tag-4-soft)",
        },
      ],
    },
  ];

  function createPages() {
    return [
      {
        id: "p1",
        title: "总览拓扑",
        elementsCount: 24,
        slides: ["帧 1 · 同步边界", "帧 2 · 冲突收口", "帧 3 · 移动端离线稿"],
      },
      {
        id: "p2",
        title: "水位状态机",
        elementsCount: 18,
        slides: ["帧 1 · 状态流转"],
      },
      {
        id: "p3",
        title: "手写评审草稿",
        elementsCount: 92,
        slides: [],
      },
      {
        id: "p4",
        title: "交互对照表",
        elementsCount: 14,
        slides: [],
      },
    ];
  }

  const OUTLINE_ITEMS = [
    {
      id: "frame-1",
      kind: "frame",
      icon: "frame",
      title: "画框 1 · 核心同步边界",
      meta: "含 4 个对象",
    },
    { id: "doc-1", kind: "doc", icon: "book", title: "文档卡 · 增量复制架构", meta: "可跳转原文" },
    { id: "mind-1", kind: "mind", icon: "mind", title: "思维导图 · 设备水位确认", meta: "3 分支" },
    {
      id: "note-1",
      kind: "note",
      icon: "type",
      title: "文字便签 · iPad 触控手势要点",
      meta: "可就地编辑",
    },
    { id: "ink-1", kind: "ink", icon: "pen", title: "手写批注 · Apple Pencil 笔迹", meta: "12 笔" },
  ];

  const COLLAB_MEMBERS = [
    { name: "你（本机 iPad）", role: "发起人 · 编辑中", color: "var(--tau-accent)", online: true },
    { name: "林致远 · Mac", role: "协作成员 · 第 1 页", color: "var(--tau-tag-1)", online: true },
    { name: "陈屿 · iPhone", role: "协作成员 · 查看中", color: "var(--tau-tag-2)", online: true },
  ];

  function colorCss(id) {
    const found = INK_COLORS.find(c => c.id === id);
    return found ? found.css : "var(--tau-ink-1)";
  }

  return { INK_COLORS, INSERT_GROUPS, createPages, OUTLINE_ITEMS, COLLAB_MEMBERS, colorCss };
})();

/* 移动端白板列表页 · 真实领域数据模型与演示样本
 * 字段对齐 packages/db-schema white_boards + whiteboard_documents + Desktop WhiteboardItem：
 *   boardId, documentId(null=旧版需升级), title, description, tags, snapshot(自定义封面),
 *   createTime, updateTime, pages[{id, name, elementCount, schematic}], sequences, activePageIndex,
 *   collab({members, state}), linkedProjects(删除影响核验)
 */
window.WbMockData = (function () {
  const NOW = Date.now();
  const MIN = 60 * 1000;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;

  const TAG_PALETTE = {
    架构思考: "var(--tau-tag-2)",
    手写笔记: "var(--tau-accent)",
    读书导图: "var(--tau-tag-1)",
    产品规划: "var(--tau-tag-3)",
  };

  function tagColor(tag) {
    return TAG_PALETTE[tag] || "var(--tau-tag-4)";
  }

  function formatRelativeTime(ts) {
    const diff = Math.max(0, NOW - ts);
    if (diff < 5 * MIN) return "刚刚";
    if (diff < HOUR) return `${Math.floor(diff / MIN)} 分钟前`;
    if (diff < DAY) return `${Math.floor(diff / HOUR)} 小时前`;
    const days = Math.floor(diff / DAY);
    if (days === 1) return "昨天";
    if (days < 7) return `${days} 天前`;
    const d = new Date(ts);
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  }

  function createInitialBoards() {
    return [
      {
        boardId: 101,
        documentId: "doc-arch-sync-01",
        title: "增量同步协议与状态机推演",
        description: "设备水位确认、断点快照复用与冲突合并边界草图",
        tags: ["架构思考", "产品规划"],
        snapshot: "",
        createTime: NOW - 14 * DAY,
        updateTime: NOW - 12 * MIN,
        activePageIndex: 0,
        sequences: 2,
        collab: null,
        linkedProjects: ["增量数据库同步 v1"],
        pages: [
          { id: "p1", name: "总览拓扑", elementCount: 24, schematic: "architecture" },
          { id: "p2", name: "水位状态机", elementCount: 18, schematic: "mindmap" },
          { id: "p3", name: "离线冲突用例", elementCount: 15, schematic: "columns" },
          { id: "p4", name: "评审演示帧", elementCount: 11, schematic: "slides" },
        ],
      },
      {
        boardId: 102,
        documentId: "doc-ink-paper-02",
        title: "Apple Pencil 压感曲线与纸面手写笔记",
        description: "论文精读批注与自由草图，含 2 份嵌入 PDF 摘页",
        tags: ["手写笔记"],
        snapshot: "",
        createTime: NOW - 6 * DAY,
        updateTime: NOW - 2 * HOUR,
        activePageIndex: 0,
        sequences: 0,
        collab: null,
        linkedProjects: [],
        pages: [
          { id: "p1", name: "压感采样手稿", elementCount: 146, schematic: "ink" },
          { id: "p2", name: "PDF 旁注整理", elementCount: 64, schematic: "pdfInk" },
        ],
      },
      {
        boardId: 103,
        documentId: "doc-collab-q1-03",
        title: "移动端白板体验共创",
        description: "手机与 iPad 触控工具条、手势导航与多页切换走查",
        tags: ["产品规划"],
        snapshot: "",
        createTime: NOW - 9 * DAY,
        updateTime: NOW - 35 * MIN,
        activePageIndex: 0,
        sequences: 1,
        collab: { members: 3, state: "connected" },
        linkedProjects: ["移动端体验打磨", "平板自适应"],
        pages: [
          { id: "p1", name: "交互原型讨论", elementCount: 38, schematic: "collab" },
          { id: "p2", name: "问题清单", elementCount: 21, schematic: "notes" },
        ],
      },
      {
        boardId: 104,
        documentId: "doc-book-map-04",
        title: "《设计心理学》全书概念导图",
        description: "示能、意符、反馈与概念模型七章脉络图谱",
        tags: ["读书导图"],
        snapshot: "linear-gradient(135deg, #5a6d58 0%, #3d4d3c 55%, #2e3a2d 100%)",
        coverKicker: "CUSTOM COVER · 读书图谱",
        createTime: NOW - 21 * DAY,
        updateTime: NOW - 1 * DAY,
        activePageIndex: 0,
        sequences: 0,
        collab: null,
        linkedProjects: [],
        pages: [
          { id: "p1", name: "核心概念树", elementCount: 42, schematic: "mindmap" },
          { id: "p2", name: "日常错例收集", elementCount: 19, schematic: "notes" },
          { id: "p3", name: "案例对照", elementCount: 14, schematic: "columns" },
        ],
      },
      {
        boardId: 105,
        documentId: "doc-pdf-notes-05",
        title: "CRDT 论文拆解 · Yjs 与树结构合并",
        description: "原文节选 + 手写推导公式 + 边界反例",
        tags: ["架构思考", "手写笔记"],
        snapshot: "",
        createTime: NOW - 18 * DAY,
        updateTime: NOW - 3 * DAY,
        activePageIndex: 0,
        sequences: 0,
        collab: null,
        linkedProjects: ["协同编辑内核"],
        pages: [{ id: "p1", name: "第 1 页", elementCount: 88, schematic: "pdfInk" }],
      },
      {
        boardId: 106,
        documentId: "doc-sprint-06",
        title: "周度复盘与下周排期",
        description: "",
        tags: [],
        snapshot: "",
        createTime: NOW - 4 * DAY,
        updateTime: NOW - 4 * DAY,
        activePageIndex: 0,
        sequences: 0,
        collab: null,
        linkedProjects: [],
        pages: [{ id: "p1", name: "看板", elementCount: 16, schematic: "columns" }],
      },
      {
        boardId: 107,
        documentId: "doc-blank-07",
        title: "随手草稿",
        description: "",
        tags: [],
        snapshot: "",
        createTime: NOW - 5 * DAY,
        updateTime: NOW - 5 * DAY,
        activePageIndex: 0,
        sequences: 0,
        collab: null,
        linkedProjects: [],
        pages: [{ id: "p1", name: "第 1 页", elementCount: 0, schematic: "" }],
      },
      {
        boardId: 108,
        documentId: null,
        title: "旧版知识体系总图（2025）",
        description: "尚未迁移到新白板文档格式",
        tags: ["读书导图"],
        snapshot: "",
        createTime: NOW - 90 * DAY,
        updateTime: NOW - 45 * DAY,
        activePageIndex: 0,
        sequences: 0,
        collab: null,
        linkedProjects: [],
        pages: [{ id: "p1", name: "第 1 页", elementCount: 31, schematic: "mindmap" }],
      },
    ];
  }

  function createInitialOfflineDrafts() {
    return [
      {
        id: "draft-room-91",
        title: "跨端笔迹评审会议白板",
        updated: NOW - 48 * MIN,
        pages: 2,
        missingAttachments: false,
        receiptId: null,
      },
      {
        id: "draft-room-92",
        title: "季度设计系统走查",
        updated: NOW - 6 * HOUR,
        pages: 3,
        missingAttachments: true,
        receiptId: "recovered-copy-92",
      },
    ];
  }

  function elementTotal(board) {
    return (board.pages || []).reduce((sum, p) => sum + (p.elementCount || 0), 0);
  }

  function rankTags(boards) {
    const map = new Map();
    for (const b of boards) {
      for (const t of b.tags || []) {
        map.set(t, (map.get(t) || 0) + 1);
      }
    }
    return [...map.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "zh-CN"));
  }

  return {
    tagColor,
    formatRelativeTime,
    createInitialBoards,
    createInitialOfflineDrafts,
    elementTotal,
    rankTags,
  };
})();

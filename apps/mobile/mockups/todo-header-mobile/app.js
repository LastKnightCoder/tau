/* 移动端任务中心顶部重构 v2 · 解决「搜索与 + 一小一大不搭」的三种方案同台交互 */
(function () {
  const ICONS = {
    back: '<svg class="ic" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>',
    // 统一成对图标尺寸：18.5px / stroke 2.2，使放大镜与加号在同尺寸方块中视觉体量一致
    search:
      '<svg class="ic" width="18.5" height="18.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7.5"/><path d="m20.5 20.5-4.2-4.2"/></svg>',
    searchSm:
      '<svg class="ic" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7.5"/><path d="m20.5 20.5-4.2-4.2"/></svg>',
    plus: '<svg class="ic" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>',
    plusPill:
      '<svg class="ic" width="15.5" height="15.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>',
    plusSm:
      '<svg class="ic" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>',
    batchSm:
      '<svg class="ic" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="3"/><path d="m9 12 2 2 4-4"/></svg>',
    chevDown:
      '<svg class="ic" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
    fileText:
      '<svg class="ic" width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/></svg>',
    filter:
      '<svg class="ic" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M7 12h10"/><path d="M10 18h4"/></svg>',
    clock:
      '<svg class="ic type-ic warn" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
    calendar:
      '<svg class="ic type-ic info" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M16 2v4"/><path d="M8 2v4"/><path d="M3 10h18"/></svg>',
    repeat:
      '<svg class="ic type-ic ok" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/><path d="M3 21v-5h5"/></svg>',
    check:
      '<svg class="ic" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
    more: '<svg class="ic" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>',
    folderPlus:
      '<svg class="ic" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 10v6"/><path d="M9 13h6"/><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>',
  };

  const GROUPS = [
    { id: "all", name: "全部任务", system: true },
    { id: "inbox", name: "收件箱", system: true },
    { id: "deadline", name: "截止任务", system: true },
    { id: "recurring", name: "周期打卡", system: true },
    { id: "work", name: "产品与研发", system: false },
    { id: "reading", name: "阅读与写作", system: false },
    { id: "life", name: "生活日常", system: false },
  ];

  const INITIAL_TASKS = [
    {
      id: 1,
      title: "核对 0.14.1 发布说明与使用文档",
      group: "work",
      type: "deadline",
      dueLabel: "今天 18:00",
      overdue: false,
      priority: "high",
      tags: ["发版", "文档"],
      depth: 0,
      done: false,
    },
    {
      id: 2,
      title: "真机检查长按拖拽排序与左右缩进",
      group: "work",
      type: "normal",
      dueLabel: "",
      overdue: false,
      priority: "medium",
      tags: ["交互"],
      depth: 1,
      done: false,
    },
    {
      id: 3,
      title: "评审移动端任务中心顶栏设计稿",
      group: "work",
      type: "deadline",
      dueLabel: "昨天 20:00 · 逾期",
      overdue: true,
      priority: "high",
      tags: ["设计"],
      depth: 0,
      done: false,
    },
    {
      id: 4,
      title: "整理《深度工作》第三章读书卡片",
      group: "reading",
      type: "planned",
      dueLabel: "周日 15:00",
      overdue: false,
      priority: "medium",
      tags: ["读书"],
      depth: 0,
      done: false,
    },
    {
      id: 5,
      title: "摘录注意力残留实验的两段论据",
      group: "reading",
      type: "normal",
      dueLabel: "",
      overdue: false,
      priority: "none",
      tags: [],
      depth: 1,
      done: false,
    },
    {
      id: 6,
      title: "每天晨读 30 分钟",
      group: "reading",
      type: "recurring",
      dueLabel: "连续 14 天",
      overdue: false,
      priority: "low",
      tags: ["习惯"],
      depth: 0,
      done: false,
    },
    {
      id: 7,
      title: "补充家里咖啡豆与滤纸",
      group: "inbox",
      type: "normal",
      dueLabel: "",
      overdue: false,
      priority: "none",
      tags: ["采购"],
      depth: 0,
      done: false,
    },
    {
      id: 8,
      title: "预约下周三年度体检",
      group: "life",
      type: "deadline",
      dueLabel: "明天 12:00",
      overdue: false,
      priority: "low",
      tags: ["健康"],
      depth: 0,
      done: false,
    },
    {
      id: 9,
      title: "修复增量同步后台归档核对耗时显示",
      group: "work",
      type: "normal",
      dueLabel: "完成于 11:40",
      overdue: false,
      priority: "medium",
      tags: ["同步"],
      depth: 0,
      done: true,
    },
    {
      id: 10,
      title: "备份书架 EPUB 批注快照",
      group: "reading",
      type: "normal",
      dueLabel: "完成于 昨天",
      overdue: false,
      priority: "none",
      tags: [],
      depth: 0,
      done: true,
    },
  ];

  const DOC_GROUPS = [
    {
      docTitle: "《深度工作》阅读笔记",
      items: [
        { id: "d1", title: "把第四章「摒弃浮浅」的时间记录法整理成模板", done: false },
        { id: "d2", title: "关联「番茄专注」近两周统计截图", done: false },
        { id: "d3", title: "核对引言译名与页码批注", done: true },
      ],
    },
    {
      docTitle: "12 月产品打磨周记",
      items: [{ id: "d4", title: "复盘手机端长按手势与菜单层级冲突", done: false }],
    },
  ];

  const PLANS = [
    {
      key: "mismatch",
      badge: "负样本对照",
      badgeTone: "muted",
      title: "之前的问题：裸小图标 + 大实心块",
      sub: "19px 无底线标 vs 40×40 橙色大块，面积差 4.4 倍",
      recommended: false,
    },
    {
      key: "pairBox",
      badge: "方案 1 · 等大双块",
      badgeTone: "accent",
      title: "方案 1：38×38 暖纸块 + 38×38 新建块",
      sub: "同尺寸同圆角成对（可切上方「同质暖纸块」对比）",
      recommended: true,
    },
    {
      key: "twoRowSearch",
      badge: "方案 2 · 紧凑两行",
      badgeTone: "info",
      title: "方案 2：顶栏仅单钮 + 二行内嵌搜索",
      sub: "顶栏无第二按钮比大小 · 搜索一步输入 · 仍仅 2 行",
      recommended: true,
    },
    {
      key: "threeRowSym",
      badge: "方案 3 · 左右对称",
      badgeTone: "ok",
      title: "方案 3：左返回 + 中标题 + 右单 ＋（三行）",
      sub: "顶栏左右各 1 钮严格对称 · 搜索与切分组全展开",
      recommended: false,
    },
  ];

  const SCENE_INFO = {
    normal: {
      text: "<strong>重点看右上角配对：</strong>对比第 1 台（裸放大镜 vs 40px 大橙块）与方案 1（38×38 等大双块）、方案 2/3（顶栏右边只留唯一一枚新建按钮，搜索下沉）。还可点顶栏「橙色主钮 / 同质暖纸块 / 柔底胶囊」切换质感！",
      pills: ["右上角可切 3 种按钮质感", "两行 vs 三行同屏对照"],
    },
    filtered: {
      text: "<strong>已开启筛选态：</strong>对比筛选激活色（柔底陶土色，不与顶栏新建抢实心主按钮）与逾期一键顺延条。",
      pills: ["单屏至多一枚实心主按钮"],
    },
    docs: {
      text: "<strong>「文档中」视图：</strong>各方案在查看笔记内勾选项时的顶栏与返回路径。",
      pills: ["点击文档中胶囊可来回切换"],
    },
    search: {
      text: "<strong>搜索输入态：</strong>方案 1 原位展开顶栏搜索框；方案 2 与方案 3 直接在第二行常驻搜索框输入，零展开跳转。",
      pills: ["输入文字实时过滤"],
    },
    batch: {
      text: "<strong>批量管理态：</strong>进入多选后统一收口为「取消 / 已选 N 项 / 全选」顶栏与底部操作栏。",
      pills: ["点任务行切换勾选"],
    },
    groupSheet: {
      text: "<strong>切换与新建分组：</strong>低频「新建分组」归入分组选择面板底部，顶栏新建按钮一键直达新建任务。",
      pills: ["新建任务少点一步"],
    },
  };

  function makeFrameState() {
    return {
      group: "all",
      docsView: false,
      searchOpen: false,
      query: "",
      batchMode: false,
      selectedIds: new Set([1, 3]),
      statusFilter: "all",
      prioFilter: [],
      sheet: null,
      tasks: INITIAL_TASKS.map(t => ({ ...t })),
    };
  }

  const state = {
    view: "compare",
    btnStyle: "accent", // accent | paper | softPill
    width: 375,
    scene: "normal",
    frames: {
      mismatch: makeFrameState(),
      pairBox: makeFrameState(),
      twoRowSearch: makeFrameState(),
      threeRowSym: makeFrameState(),
    },
  };

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function openDocCount() {
    let n = 0;
    DOC_GROUPS.forEach(g =>
      g.items.forEach(i => {
        if (!i.done) n++;
      })
    );
    return n;
  }

  function countGroupUncompleted(fs, groupId) {
    return fs.tasks.filter(t => {
      if (t.done) return false;
      if (groupId === "all") return true;
      if (groupId === "deadline") return t.type === "deadline";
      if (groupId === "recurring") return t.type === "recurring";
      return t.group === groupId;
    }).length;
  }

  function getFilteredTasks(fs) {
    const q = fs.query.trim().toLowerCase();
    return fs.tasks
      .filter(t => {
        if (fs.group === "deadline" && t.type !== "deadline") return false;
        if (fs.group === "recurring" && t.type !== "recurring") return false;
        if (
          fs.group !== "all" &&
          fs.group !== "deadline" &&
          fs.group !== "recurring" &&
          t.group !== fs.group
        ) {
          return false;
        }
        if (fs.statusFilter === "open" && t.done) return false;
        if (fs.statusFilter === "overdue" && (!t.overdue || t.done)) return false;
        if (fs.prioFilter.length > 0 && !fs.prioFilter.includes(t.priority)) return false;
        if (q && !t.title.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => Number(a.done) - Number(b.done));
  }

  function hasActiveFilter(fs) {
    return fs.statusFilter !== "all" || fs.prioFilter.length > 0;
  }

  function groupName(id) {
    const g = GROUPS.find(x => x.id === id);
    return g ? g.name : "全部任务";
  }

  function applyScene(scene) {
    state.scene = scene;
    Object.keys(state.frames).forEach(planKey => {
      const fs = state.frames[planKey];
      fs.docsView = false;
      fs.searchOpen = false;
      fs.query = "";
      fs.batchMode = false;
      fs.statusFilter = "all";
      fs.prioFilter = [];
      fs.sheet = null;

      if (scene === "filtered") {
        fs.statusFilter = "open";
        fs.prioFilter = ["high"];
      } else if (scene === "docs") {
        fs.docsView = true;
      } else if (scene === "search") {
        fs.searchOpen = planKey === "mismatch" || planKey === "pairBox";
        fs.query = "深度工作";
      } else if (scene === "batch") {
        fs.batchMode = true;
      } else if (scene === "groupSheet") {
        fs.sheet = "group";
      }
    });
    renderAll();
  }

  function renderBatchHeader(planKey, fs, visibleTasks) {
    const allSel = visibleTasks.length > 0 && visibleTasks.every(t => fs.selectedIds.has(t.id));
    return `
      <header class="todo-header">
        <button type="button" class="hdr-text-btn muted" data-act="exit-batch" data-plan="${planKey}">取消</button>
        <h1 class="hdr-center-title">已选 ${fs.selectedIds.size} 项</h1>
        <div class="hdr-actions">
          <button type="button" class="hdr-text-btn" data-act="select-all" data-plan="${planKey}">${allSel ? "全不选" : "全选"}</button>
        </div>
      </header>
    `;
  }

  function renderSearchHeader(planKey, fs) {
    return `
      <header class="todo-header">
        <div class="hdr-search-box">
          ${ICONS.searchSm}
          <input type="text" value="${escapeHtml(fs.query)}" placeholder="搜索任务" data-act="search-input" data-plan="${planKey}" />
        </div>
        <button type="button" class="hdr-text-btn" data-act="close-search" data-plan="${planKey}">取消</button>
      </header>
    `;
  }

  // 根据顶部「新建按钮质感」渲染单枚新建按钮（用于方案 2 / 方案 3）
  function renderSingleCreateBtn(planKey, preferPill) {
    if (state.btnStyle === "softPill" || preferPill) {
      const pillTone =
        state.btnStyle === "paper"
          ? "paper"
          : state.btnStyle === "softPill"
            ? "softPill"
            : "accent";
      return `
        <button type="button" class="hdr-create-pill ${pillTone}" data-act="open-create" data-plan="${planKey}">
          ${ICONS.plusPill}
          <span>新建</span>
        </button>
      `;
    }
    const boxTone = state.btnStyle === "paper" ? "paper" : "accent";
    return `
      <button type="button" class="hdr-sq-btn ${boxTone}" title="新建任务" data-act="open-create" data-plan="${planKey}">
        ${ICONS.plus}
      </button>
    `;
  }

  // 渲染成对的「搜索 + 新建」双按钮（用于方案 1）
  function renderPairedRightBtns(planKey) {
    if (state.btnStyle === "softPill") {
      return `
        <button type="button" class="hdr-sq-btn paper" style="border-radius:999px;width:35px;height:35px" title="搜索" data-act="open-search" data-plan="${planKey}">
          ${ICONS.searchSm}
        </button>
        <button type="button" class="hdr-create-pill softPill" data-act="open-create" data-plan="${planKey}">
          ${ICONS.plusPill}
          <span>新建</span>
        </button>
      `;
    }
    const plusTone = state.btnStyle === "paper" ? "paper" : "accent";
    return `
      <button type="button" class="hdr-sq-btn paper" title="搜索" data-act="open-search" data-plan="${planKey}">
        ${ICONS.search}
      </button>
      <button type="button" class="hdr-sq-btn ${plusTone}" title="新建任务" data-act="open-create" data-plan="${planKey}">
        ${ICONS.plus}
      </button>
    `;
  }

  function renderTopArea(planKey, fs, visibleTasks) {
    const uncompleted = countGroupUncompleted(fs, fs.group);
    const docCount = openDocCount();
    const filterOn = hasActiveFilter(fs);
    const filterCount = (fs.statusFilter !== "all" ? 1 : 0) + fs.prioFilter.length;

    if (fs.batchMode) {
      return renderBatchHeader(planKey, fs, visibleTasks);
    }

    // 0. 负样本对照：裸 19px 搜索图标 vs 40×40 实心大橙块
    if (planKey === "mismatch") {
      const hdr = fs.searchOpen
        ? renderSearchHeader(planKey, fs)
        : `
          <header class="todo-header">
            <button type="button" class="hdr-back-btn" aria-label="返回">${ICONS.back}</button>
            <button type="button" class="hdr-group-trigger" data-act="open-group" data-plan="${planKey}">
              <span class="hdr-group-name">${escapeHtml(fs.docsView ? "文档中的待办" : groupName(fs.group))}</span>
              <span class="hdr-group-count">${fs.docsView ? docCount : uncompleted}</span>
              <span class="hdr-group-chev">${ICONS.chevDown}</span>
            </button>
            <div class="hdr-actions">
              <button type="button" class="hdr-ghost-icon" title="无框裸图标" data-act="open-search" data-plan="${planKey}">
                ${ICONS.search}
              </button>
              <button type="button" class="hdr-legacy-big-plus" title="40x40 实心大块" data-act="open-create" data-plan="${planKey}">
                ${ICONS.plus}
              </button>
            </div>
            <span class="mismatch-callout">↑ 无框 19px vs 实心 40px（一大一小）</span>
          </header>
        `;
      const tool = `
        <div class="tool-row" style="padding-top:8px">
          <button type="button" class="pill-btn ${fs.docsView ? "soft-active" : ""}" data-act="toggle-docs" data-plan="${planKey}">
            ${ICONS.fileText}
            <span>文档中</span>
            <span class="pill-count">${docCount}</span>
          </button>
          ${
            !fs.docsView
              ? `
            <button type="button" class="pill-btn ${filterOn ? "soft-active" : ""}" data-act="open-filter" data-plan="${planKey}">
              ${ICONS.filter}
              <span>筛选${filterCount > 0 ? ` · ${filterCount}` : ""}</span>
            </button>
            <button type="button" class="pill-btn ghost-end" data-act="enter-batch" data-plan="${planKey}">
              ${ICONS.batchSm}
              <span>批量</span>
            </button>
          `
              : ""
          }
        </div>
      `;
      return hdr + tool;
    }

    // 1. 方案 1：等大 38×38 双圆角块配对（左暖纸面搜索块 + 右同尺新建块，对齐卡片库）
    if (planKey === "pairBox") {
      const hdr = fs.searchOpen
        ? renderSearchHeader(planKey, fs)
        : `
          <header class="todo-header">
            <button type="button" class="hdr-back-btn" aria-label="返回">${ICONS.back}</button>
            <button type="button" class="hdr-group-trigger" data-act="open-group" data-plan="${planKey}">
              <span class="hdr-group-name">${escapeHtml(fs.docsView ? "文档中的待办" : groupName(fs.group))}</span>
              <span class="hdr-group-count">${fs.docsView ? docCount : uncompleted}</span>
              <span class="hdr-group-chev">${ICONS.chevDown}</span>
            </button>
            <div class="hdr-actions">
              ${renderPairedRightBtns(planKey)}
            </div>
          </header>
        `;
      const tool = `
        <div class="tool-row">
          <button type="button" class="pill-btn ${fs.docsView ? "soft-active" : ""}" data-act="toggle-docs" data-plan="${planKey}">
            ${ICONS.fileText}
            <span>文档中</span>
            <span class="pill-count">${docCount}</span>
          </button>
          ${
            !fs.docsView
              ? `
            <button type="button" class="pill-btn ${filterOn ? "soft-active" : ""}" data-act="open-filter" data-plan="${planKey}">
              ${ICONS.filter}
              <span>筛选${filterCount > 0 ? ` · ${filterCount}` : ""}</span>
            </button>
            <button type="button" class="pill-btn ghost-end" data-act="enter-batch" data-plan="${planKey}">
              ${ICONS.batchSm}
              <span>批量</span>
            </button>
          `
              : `
            <button type="button" class="pill-btn ghost-end" data-act="toggle-docs" data-plan="${planKey}">
              <span>返回任务</span>
            </button>
          `
          }
        </div>
      `;
      return hdr + tool;
    }

    // 2. 方案 2：顶栏右侧只留唯一一枚新建按钮 + 搜索直接落入第二行自适应框（仍然仅 2 行！）
    if (planKey === "twoRowSearch") {
      const hdr = `
        <header class="todo-header">
          <button type="button" class="hdr-back-btn" aria-label="返回">${ICONS.back}</button>
          <button type="button" class="hdr-group-trigger" data-act="open-group" data-plan="${planKey}">
            <span class="hdr-group-name">${escapeHtml(fs.docsView ? "文档中的待办" : groupName(fs.group))}</span>
            <span class="hdr-group-count">${fs.docsView ? docCount : uncompleted}</span>
            <span class="hdr-group-chev">${ICONS.chevDown}</span>
          </button>
          <div class="hdr-actions">
            ${renderSingleCreateBtn(planKey, true)}
          </div>
        </header>
      `;
      const tool = `
        <div class="tool-row">
          ${
            !fs.docsView
              ? `
            <label class="inline-search-pill">
              ${ICONS.searchSm}
              <input type="text" value="${escapeHtml(fs.query)}" placeholder="搜索任务…" data-act="search-input" data-plan="${planKey}" />
            </label>
          `
              : ""
          }
          <button type="button" class="tool-mini-btn ${fs.docsView ? "on" : ""}" title="文档中的待办" data-act="toggle-docs" data-plan="${planKey}">
            ${ICONS.fileText}
            <span>${fs.docsView ? `文档中 · ${docCount}` : docCount}</span>
          </button>
          ${
            !fs.docsView
              ? `
            <button type="button" class="tool-mini-btn icon-only ${filterOn ? "on" : ""}" title="筛选" data-act="open-filter" data-plan="${planKey}">
              ${ICONS.filter}
              ${filterOn ? '<span class="filter-dot"></span>' : ""}
            </button>
            <button type="button" class="tool-mini-btn icon-only" title="批量管理" data-act="enter-batch" data-plan="${planKey}">
              ${ICONS.batchSm}
            </button>
          `
              : `
            <button type="button" class="tool-mini-btn" style="margin-left:auto" data-act="toggle-docs" data-plan="${planKey}">
              <span>返回任务列表</span>
            </button>
          `
          }
        </div>
      `;
      return hdr + tool;
    }

    // 3. 方案 3：左 1 返回 + 居中「任务中心」 + 右 1 新建（严格左右对称） + 第二行搜索/筛选/批量 + 第三行分组 Chips
    const chips = [
      { id: "all", label: "全部", count: countGroupUncompleted(fs, "all"), isDocs: false },
      { id: "inbox", label: "收件箱", count: countGroupUncompleted(fs, "inbox"), isDocs: false },
      { id: "work", label: "产品与研发", count: countGroupUncompleted(fs, "work"), isDocs: false },
      {
        id: "reading",
        label: "阅读与写作",
        count: countGroupUncompleted(fs, "reading"),
        isDocs: false,
      },
      { id: "docs", label: "文档中", count: docCount, isDocs: true },
    ];
    return `
      <header class="todo-header">
        <button type="button" class="hdr-back-btn" aria-label="返回">${ICONS.back}</button>
        <h1 class="hdr-center-title">任务中心</h1>
        <div class="hdr-actions">
          ${renderSingleCreateBtn(planKey, false)}
        </div>
      </header>
      ${
        !fs.docsView
          ? `
        <div class="tool-row" style="padding-bottom:8px">
          <label class="inline-search-pill">
            ${ICONS.searchSm}
            <input type="text" value="${escapeHtml(fs.query)}" placeholder="搜索任务…" data-act="search-input" data-plan="${planKey}" />
          </label>
          <button type="button" class="tool-mini-btn ${filterOn ? "on" : ""}" data-act="open-filter" data-plan="${planKey}">
            ${ICONS.filter}
            <span>筛选${filterCount > 0 ? ` ${filterCount}` : ""}</span>
          </button>
          <button type="button" class="tool-mini-btn icon-only" title="批量管理" data-act="enter-batch" data-plan="${planKey}">
            ${ICONS.batchSm}
          </button>
        </div>
      `
          : ""
      }
      <div class="c-chips-row">
        ${chips
          .map(c => {
            const active = c.isDocs ? fs.docsView : !fs.docsView && fs.group === c.id;
            return `
              <button type="button" class="c-chip ${active ? "on" : ""}" data-act="${c.isDocs ? "set-docs-on" : "pick-group"}" data-group="${c.id}" data-plan="${planKey}">
                ${c.isDocs ? ICONS.fileText : ""}
                <span>${escapeHtml(c.label)}</span>
                <span class="num">${c.count}</span>
              </button>
            `;
          })
          .join("")}
        <button type="button" class="c-chip" data-act="open-group" data-plan="${planKey}">
          ${ICONS.plusSm}
          <span>分组</span>
        </button>
      </div>
    `;
  }

  function renderActiveFilterStrip(planKey, fs) {
    if (fs.docsView || fs.batchMode || !hasActiveFilter(fs)) return "";
    const overdueCount = fs.tasks.filter(t => !t.done && t.overdue).length;
    const prioNames = { high: "高优先级", medium: "中优先级", low: "低优先级" };
    return `
      <div class="active-filter-strip">
        ${fs.statusFilter === "open" ? `<button type="button" class="f-chip" data-act="clear-status" data-plan="${planKey}">未完成 ×</button>` : ""}
        ${fs.statusFilter === "overdue" ? `<button type="button" class="f-chip" data-act="clear-status" data-plan="${planKey}">逾期 ×</button>` : ""}
        ${fs.prioFilter
          .map(
            p =>
              `<button type="button" class="f-chip" data-act="toggle-prio" data-prio="${p}" data-plan="${planKey}">${prioNames[p] || p} ×</button>`
          )
          .join("")}
        ${overdueCount > 0 ? `<button type="button" class="f-chip danger" data-act="reschedule-overdue" data-plan="${planKey}">全部顺延 (${overdueCount})</button>` : ""}
        <button type="button" class="f-clear" data-act="reset-filters" data-plan="${planKey}">清除</button>
      </div>
    `;
  }

  function renderTaskRow(planKey, fs, task) {
    const typeIcon =
      task.type === "deadline"
        ? ICONS.clock
        : task.type === "planned"
          ? ICONS.calendar
          : task.type === "recurring"
            ? ICONS.repeat
            : "";
    const prioLabels = { high: "高", medium: "中", low: "低" };
    const prioBadge =
      task.priority && task.priority !== "none"
        ? `<span class="prio-pill ${task.priority}">${prioLabels[task.priority]}</span>`
        : "";

    const isSelected = fs.selectedIds.has(task.id);
    const checkCls = fs.batchMode
      ? `todo-check ${isSelected ? "sel-on" : ""}`
      : `todo-check ${task.done ? "done" : task.overdue ? "overdue" : task.type === "recurring" ? "recurring" : ""}`;

    const hasMeta = Boolean(task.dueLabel || (task.tags && task.tags.length > 0));

    return `
      <div class="todo-row ${task.depth > 0 ? "depth-1" : ""}" data-act="${fs.batchMode ? "toggle-sel" : "toggle-done"}" data-id="${task.id}" data-plan="${planKey}">
        <button type="button" class="${checkCls}" aria-label="勾选">
          ${(fs.batchMode ? isSelected : task.done) ? ICONS.check : ""}
        </button>
        <div class="todo-main">
          <div class="todo-title-line">
            ${typeIcon}
            <span class="todo-title ${task.done ? "done" : ""}">${escapeHtml(task.title)}</span>
            ${prioBadge}
          </div>
          ${
            hasMeta
              ? `
            <div class="todo-meta-line">
              ${
                task.dueLabel
                  ? `<span class="meta-date ${!task.done && task.overdue ? "overdue" : task.type === "recurring" && !task.done ? "ok" : ""}">${escapeHtml(task.dueLabel)}</span>`
                  : ""
              }
              ${(task.tags || []).map(tag => `<span class="tag-pill">#${escapeHtml(tag)}</span>`).join("")}
            </div>
          `
              : ""
          }
        </div>
        ${
          !fs.batchMode
            ? `<button type="button" class="row-more" aria-label="更多操作" data-act="enter-batch" data-plan="${planKey}">${ICONS.more}</button>`
            : ""
        }
      </div>
    `;
  }

  function renderDocsView() {
    return `
      <div class="doc-group-list">
        ${DOC_GROUPS.map(
          g => `
          <div class="doc-card">
            <div class="doc-card-head">
              <span class="doc-card-title">${escapeHtml(g.docTitle)}</span>
              <span class="doc-mini-btn">本文不收集</span>
            </div>
            ${g.items
              .map(
                item => `
              <div class="doc-item">
                <span class="doc-sq-check ${item.done ? "done" : ""}">${item.done ? ICONS.check : ""}</span>
                <div style="min-width:0;flex:1">
                  <div class="todo-title ${item.done ? "done" : ""}" style="white-space:normal">${escapeHtml(item.title)}</div>
                  ${!item.done ? '<span class="doc-mini-btn" style="display:inline-block;margin-top:5px">转为独立待办</span>' : ""}
                </div>
              </div>
            `
              )
              .join("")}
          </div>
        `
        ).join("")}
      </div>
    `;
  }

  function renderSheet(planKey, fs) {
    if (!fs.sheet) return "";

    if (fs.sheet === "create") {
      return `
        <div class="sheet-scrim" data-act="close-sheet" data-plan="${planKey}">
          <div class="sheet-box" onclick="event.stopPropagation()">
            <div class="sheet-grab"></div>
            <div class="sheet-title-row">
              <span class="sheet-title">新建任务（一步直达）</span>
            </div>
            <input class="create-input" type="text" placeholder="请输入任务标题，如：周五前完成设计走查" />
            <div class="create-chips">
              <span class="pill-btn" style="height:29px;font-size:11.5px;box-shadow:none">普通任务</span>
              <span class="pill-btn" style="height:29px;font-size:11.5px;box-shadow:none">${escapeHtml(groupName(fs.group === "all" ? "inbox" : fs.group))}</span>
              <span class="pill-btn" style="height:29px;font-size:11.5px;box-shadow:none">设置截止</span>
              <span class="pill-btn" style="height:29px;font-size:11.5px;box-shadow:none">优先级</span>
            </div>
            <button type="button" class="create-submit" data-act="close-sheet" data-plan="${planKey}">创建任务</button>
          </div>
        </div>
      `;
    }

    if (fs.sheet === "group") {
      const sys = GROUPS.filter(g => g.system);
      const custom = GROUPS.filter(g => !g.system);
      return `
        <div class="sheet-scrim" data-act="close-sheet" data-plan="${planKey}">
          <div class="sheet-box" onclick="event.stopPropagation()">
            <div class="sheet-grab"></div>
            <div class="sheet-title-row">
              <span class="sheet-title">选择分组</span>
            </div>
            <div class="sheet-sec">系统分组</div>
            ${sys
              .map(
                g => `
              <button type="button" class="group-opt ${!fs.docsView && fs.group === g.id ? "on" : ""}" data-act="pick-group" data-group="${g.id}" data-plan="${planKey}">
                <span>${escapeHtml(g.name)}</span>
                <span style="font-size:12px;opacity:.75">${countGroupUncompleted(fs, g.id)}</span>
              </button>
            `
              )
              .join("")}
            <div class="sheet-sec">自定义分组</div>
            ${custom
              .map(
                g => `
              <button type="button" class="group-opt ${!fs.docsView && fs.group === g.id ? "on" : ""}" data-act="pick-group" data-group="${g.id}" data-plan="${planKey}">
                <span>${escapeHtml(g.name)}</span>
                <span style="font-size:12px;opacity:.75">${countGroupUncompleted(fs, g.id)}</span>
              </button>
            `
              )
              .join("")}
            <button type="button" class="sheet-new-group-btn" data-act="close-sheet" data-plan="${planKey}">
              ${ICONS.folderPlus}
              <span>新建分组</span>
            </button>
          </div>
        </div>
      `;
    }

    if (fs.sheet === "filter") {
      return `
        <div class="sheet-scrim" data-act="close-sheet" data-plan="${planKey}">
          <div class="sheet-box" onclick="event.stopPropagation()">
            <div class="sheet-grab"></div>
            <div class="sheet-title-row">
              <span class="sheet-title">筛选任务</span>
              <button type="button" class="f-clear" data-act="reset-filters" data-plan="${planKey}">重置</button>
            </div>
            <div class="sheet-sec">状态</div>
            <div class="filter-grid-4">
              <button type="button" class="f-opt-btn ${fs.statusFilter === "all" ? "on" : ""}" data-act="set-status" data-status="all" data-plan="${planKey}">全部</button>
              <button type="button" class="f-opt-btn ${fs.statusFilter === "open" ? "on" : ""}" data-act="set-status" data-status="open" data-plan="${planKey}">未完成</button>
              <button type="button" class="f-opt-btn ${fs.statusFilter === "overdue" ? "on" : ""}" data-act="set-status" data-status="overdue" data-plan="${planKey}">逾期</button>
            </div>
            <div class="sheet-sec">优先级</div>
            <div class="filter-grid-4">
              ${[
                { k: "high", l: "高" },
                { k: "medium", l: "中" },
                { k: "low", l: "低" },
              ]
                .map(
                  p => `
                <button type="button" class="f-opt-btn ${fs.prioFilter.includes(p.k) ? "on" : ""}" data-act="toggle-prio" data-prio="${p.k}" data-plan="${planKey}">${p.l}</button>
              `
                )
                .join("")}
            </div>
          </div>
        </div>
      `;
    }

    return "";
  }

  function renderFrame(plan) {
    const fs = state.frames[plan.key];
    const visibleTasks = getFilteredTasks(fs);

    return `
      <div class="device-col">
        <div class="device-label">
          <span class="plan-badge ${plan.badgeTone}">${escapeHtml(plan.badge)}</span>
          <span>${escapeHtml(plan.title)}</span>
        </div>
        <div class="device-sub">${escapeHtml(plan.sub)}</div>
        <div class="dev-box">
          <div class="device ${plan.recommended ? "recommended-ring" : ""}">
            <div class="sys-status">
              <span>15:48</span>
              <div class="sys-notch"></div>
              <div class="sys-icons"><span>5G</span><span>100%</span></div>
            </div>

            ${renderTopArea(plan.key, fs, visibleTasks)}
            ${renderActiveFilterStrip(plan.key, fs)}

            <div class="todo-scroll">
              ${
                fs.docsView
                  ? renderDocsView()
                  : visibleTasks.length > 0
                    ? `<div class="list-group">${visibleTasks.map(t => renderTaskRow(plan.key, fs, t)).join("")}</div>`
                    : `<div style="padding:48px 16px;text-align:center;color:var(--tau-ink-3);font-size:13px">没有匹配的任务</div>`
              }
            </div>

            ${
              fs.batchMode
                ? `
              <div class="batch-bar">
                <button type="button" class="batch-act">改期</button>
                <button type="button" class="batch-act">优先级</button>
                <button type="button" class="batch-act">加标签</button>
                <button type="button" class="batch-act">移至项目</button>
                <button type="button" class="batch-act danger">删除</button>
              </div>
            `
                : ""
            }

            ${renderSheet(plan.key, fs)}
            <div class="home-bar"></div>
          </div>
        </div>
      </div>
    `;
  }

  function renderAll() {
    document.documentElement.style.setProperty("--phone-w", `${state.width}px`);
    document.body.classList.toggle("single-view", state.view !== "compare");

    const banner = document.getElementById("stage-banner");
    const info = SCENE_INFO[state.scene] || SCENE_INFO.normal;
    banner.innerHTML = `
      <div>${info.text}</div>
      <div class="banner-pills">
        ${info.pills.map(p => `<span class="hint-pill">${escapeHtml(p)}</span>`).join("")}
      </div>
    `;

    const visiblePlans = state.view === "compare" ? PLANS : PLANS.filter(p => p.key === state.view);
    document.getElementById("frames-row").innerHTML = visiblePlans.map(renderFrame).join("");
  }

  document.getElementById("frames-row").addEventListener("click", function (e) {
    const target = e.target.closest("[data-act]");
    if (!target) return;
    const act = target.getAttribute("data-act");
    const planKey = target.getAttribute("data-plan");
    const fs = state.frames[planKey];
    if (!fs) return;

    if (act === "open-group") {
      fs.sheet = "group";
    } else if (act === "open-filter") {
      fs.sheet = "filter";
    } else if (act === "open-create") {
      fs.sheet = "create";
    } else if (act === "close-sheet") {
      fs.sheet = null;
    } else if (act === "pick-group") {
      fs.group = target.getAttribute("data-group") || "all";
      fs.docsView = false;
      fs.sheet = null;
    } else if (act === "toggle-docs") {
      fs.docsView = !fs.docsView;
    } else if (act === "set-docs-on") {
      fs.docsView = true;
    } else if (act === "open-search") {
      fs.searchOpen = true;
    } else if (act === "close-search") {
      fs.searchOpen = false;
      fs.query = "";
    } else if (act === "enter-batch") {
      e.stopPropagation();
      fs.batchMode = true;
      fs.docsView = false;
    } else if (act === "exit-batch") {
      fs.batchMode = false;
    } else if (act === "select-all") {
      const vis = getFilteredTasks(fs);
      const allSel = vis.length > 0 && vis.every(t => fs.selectedIds.has(t.id));
      if (allSel) fs.selectedIds.clear();
      else vis.forEach(t => fs.selectedIds.add(t.id));
    } else if (act === "toggle-sel") {
      const id = Number(target.getAttribute("data-id"));
      if (fs.selectedIds.has(id)) fs.selectedIds.delete(id);
      else fs.selectedIds.add(id);
    } else if (act === "toggle-done") {
      const id = Number(target.getAttribute("data-id"));
      const item = fs.tasks.find(t => t.id === id);
      if (item) item.done = !item.done;
    } else if (act === "set-status") {
      fs.statusFilter = target.getAttribute("data-status") || "all";
    } else if (act === "clear-status") {
      fs.statusFilter = "all";
    } else if (act === "toggle-prio") {
      const p = target.getAttribute("data-prio");
      const idx = fs.prioFilter.indexOf(p);
      if (idx >= 0) fs.prioFilter.splice(idx, 1);
      else fs.prioFilter.push(p);
    } else if (act === "reset-filters") {
      fs.statusFilter = "all";
      fs.prioFilter = [];
      fs.sheet = null;
    } else if (act === "reschedule-overdue") {
      fs.tasks.forEach(t => {
        if (!t.done && t.overdue) {
          t.overdue = false;
          t.dueLabel = "今天 20:00";
        }
      });
    } else {
      return;
    }
    renderAll();
  });

  document.getElementById("frames-row").addEventListener("input", function (e) {
    const input = e.target.closest('[data-act="search-input"]');
    if (!input) return;
    const planKey = input.getAttribute("data-plan");
    const fs = state.frames[planKey];
    if (!fs) return;
    const pos = input.selectionStart;
    fs.query = input.value;
    renderAll();
    const nextInput = document.querySelector(`[data-act="search-input"][data-plan="${planKey}"]`);
    if (nextInput) {
      nextInput.focus();
      try {
        nextInput.setSelectionRange(pos, pos);
      } catch {}
    }
  });

  document.getElementById("view-switch").addEventListener("click", function (e) {
    const btn = e.target.closest("[data-view]");
    if (!btn) return;
    state.view = btn.getAttribute("data-view");
    this.querySelectorAll(".seg-btn").forEach(b => b.classList.toggle("on", b === btn));
    renderAll();
  });

  document.getElementById("btn-style-switch").addEventListener("click", function (e) {
    const btn = e.target.closest("[data-bstyle]");
    if (!btn) return;
    state.btnStyle = btn.getAttribute("data-bstyle");
    this.querySelectorAll(".seg-btn").forEach(b => b.classList.toggle("on", b === btn));
    renderAll();
  });

  document.getElementById("width-switch").addEventListener("click", function (e) {
    const btn = e.target.closest("[data-width]");
    if (!btn) return;
    state.width = Number(btn.getAttribute("data-width"));
    this.querySelectorAll(".seg-btn").forEach(b => b.classList.toggle("on", b === btn));
    renderAll();
  });

  document.getElementById("scene-bar").addEventListener("click", function (e) {
    const pill = e.target.closest("[data-scene]");
    if (!pill) return;
    this.querySelectorAll(".scene-pill").forEach(p => p.classList.toggle("on", p === pill));
    applyScene(pill.getAttribute("data-scene"));
  });

  document.getElementById("theme-family").addEventListener("change", function () {
    document.documentElement.setAttribute("data-theme", this.value);
  });

  document.getElementById("theme-mode").addEventListener("click", function () {
    const cur = document.documentElement.getAttribute("data-mode") || "light";
    const next = cur === "light" ? "dark" : "light";
    document.documentElement.setAttribute("data-mode", next);
    this.textContent = next === "light" ? "浅色" : "深色";
  });

  renderAll();
})();

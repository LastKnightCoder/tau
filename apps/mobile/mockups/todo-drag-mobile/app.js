/* 移动端任务中心 · 长按重排与层级缩进可交互原型
 * 同时支持：
 * 1) 自由试玩模式：真实长按（380ms / 450ms / 即按即拖）上下重排 + 左右滑动（±28px）缩进/提升父子层级，
 *    原 DOM 节点全程保活不卸载（彻底验证 TouchEvent 不断链、不抢滚、松手稳态归槽）；
 * 2) 关键帧联动对比模式：一键定格对比「现状 Bug vs 方案 A vs 方案 B vs 方案 C」的每一处视觉细节。
 */
(function () {
  const DEPTH_INDENT_PX = 18;
  const INDENT_STEP_PX = 28;
  const MAX_DEPTH = 3;
  const PRESS_VISUAL_DELAY_MS = 130;
  const MOVE_CANCEL_PX = 8;

  const ICONS = {
    back: '<svg class="ic" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>',
    chevDown:
      '<svg class="ic" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
    plus: '<svg class="ic" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>',
    searchSm:
      '<svg class="ic" width="14.5" height="14.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7.5"/><path d="m20.5 20.5-4.2-4.2"/></svg>',
    fileText:
      '<svg class="ic" width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/></svg>',
    filter:
      '<svg class="ic" width="14.5" height="14.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M7 12h10"/><path d="M10 18h4"/></svg>',
    batchSm:
      '<svg class="ic" width="14.5" height="14.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="3"/><path d="m9 12 2 2 4-4"/></svg>',
    sortMode:
      '<svg class="ic" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.15" stroke-linecap="round" stroke-linejoin="round"><path d="m3 16 4 4 4-4"/><path d="M7 20V4"/><path d="m21 8-4-4-4 4"/><path d="M17 4v16"/></svg>',
    grip: '<svg class="ic" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="5" x2="19" y1="9" y2="9"/><line x1="5" x2="19" y1="15" y2="15"/></svg>',
    clock:
      '<svg class="ic type-ic warn" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
    calendar:
      '<svg class="ic type-ic info" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M16 2v4"/><path d="M8 2v4"/><path d="M3 10h18"/></svg>',
    repeat:
      '<svg class="ic type-ic ok" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/><path d="M3 21v-5h5"/></svg>',
    check:
      '<svg class="ic" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
    more: '<svg class="ic" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>',
    cornerDown:
      '<svg class="ic" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="color:var(--tau-accent)"><polyline points="15 10 20 15 15 20"/><path d="M4 4v7a4 4 0 0 0 4 4h12"/></svg>',
  };

  const PLANS = [
    {
      key: "legacy",
      badge: "现状复盘",
      badgeTone: "danger",
      title: "现网 Bug 形态对照",
      sub: "卸载原行断事件链 · 两行缩成一行 · 橙色双虚线框越界",
      recommended: false,
    },
    {
      key: "planA",
      badge: "方案 A · 推荐",
      badgeTone: "accent",
      title: "等高暖纸浮卡 + 圆点导引尺",
      sub: "Things 3 / iOS 提醒事项风：1:1 保真不跳变，X 轴不越界，纯净导引尺",
      recommended: true,
    },
    {
      key: "planB",
      badge: "方案 B",
      badgeTone: "info",
      title: "缩进窄卡 + 柔底卡槽",
      sub: "滴答清单 / Bear 风：卡片宽度随层级收窄，极淡 hover 卡槽配左挡板",
      recommended: false,
    },
    {
      key: "planC",
      badge: "方案 C",
      badgeTone: "ok",
      title: "长按直拖 + 可选快排把手",
      sub: "常态 380ms 长按同方案 A；点工具行「快排」露 ≡ 把手 0ms 连拖",
      recommended: false,
    },
  ];

  const INITIAL_TREE = [
    {
      id: 1,
      title: "核对 0.14.2 发布说明与同步文档",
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
      title: "真机回归 iOS / Android 长按重排手势",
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
      title: "补齐子树跨层级乐观重排边界用例",
      type: "normal",
      dueLabel: "",
      overdue: false,
      priority: "none",
      tags: ["单测"],
      depth: 1,
      done: false,
    },
    {
      id: 4,
      title: "修复移动端长按移动变滚列表的问题",
      type: "deadline",
      dueLabel: "昨天 20:00 · 逾期",
      overdue: true,
      priority: "high",
      tags: ["任务中心", "体验"],
      depth: 0,
      done: false,
    },
    {
      id: 5,
      title: "整理《深度工作》第三章读书卡片",
      type: "planned",
      dueLabel: "周日 15:00",
      overdue: false,
      priority: "medium",
      tags: ["阅读"],
      depth: 0,
      done: false,
    },
    {
      id: 6,
      title: "每天晨读 30 分钟",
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
      title: "补充家里手冲咖啡豆与滤纸",
      type: "normal",
      dueLabel: "",
      overdue: false,
      priority: "none",
      tags: ["日常"],
      depth: 0,
      done: false,
    },
    {
      id: 8,
      title: "重构任务中心两行顶栏按钮配对",
      type: "normal",
      dueLabel: "完成于 14:20",
      overdue: false,
      priority: "medium",
      tags: ["顶栏"],
      depth: 0,
      done: true,
    },
    {
      id: 9,
      title: "备份书架 EPUB 批注快照",
      type: "normal",
      dueLabel: "完成于 昨天",
      overdue: false,
      priority: "none",
      tags: [],
      depth: 0,
      done: true,
    },
  ];

  const SCENE_INFO = {
    live: {
      text: "<strong>自由试玩态：</strong>在方案 A / B / C 任意未完成任务上<b>按住不放（380ms）</b>即可提起；<b>上下拖动</b>实时让位调顺序，<b>左右拖动（±28px）</b>缩进为子任务或提升层级，松手丝滑归槽；快速上下划动则正常滚动列表。",
      pills: ["原行 DOM 保活不断链", "上下重排", "左右滑改父子层级", "方案 C 可点工具栏⇅快排"],
    },
    pressing: {
      text: "<strong>按压蓄力态（150～380ms）：</strong>手指按下满 130ms 且位移 &lt; 10px 时，行底色渐入 <code>--tau-bg-press</code> 给拇指明确的蓄力响应；若在 380ms 内快速滑动，立即取消蓄力并无缝交给原生列表滚动。",
      pills: ["380ms 黄金阈值", "10px 滚动分流容差", "蓄力压感反馈"],
    },
    lift2line: {
      text: "<strong>起拖浮起对比（两行任务 1:1 保真）：</strong>注意看第 4 项「修复移动端长按…」——左一现状把日期和标签全砍了，卡片突然从 68px 塌缩到 46px 并留下橙色双虚线框；方案 A / B / C 保持 <b>1:1 原高度与完整元信息</b>，零跳变。",
      pills: ["拒绝高度塌缩", "100% 不透明暖纸实底", "去双虚线工程框"],
    },
    indentRight: {
      text: "<strong>右滑缩进为子任务（调层级对比）：</strong>手指往右滑 <code>+36px</code> 时——现状整张宽卡飞出列表右边界且画两个 <code>↳</code>；<b>方案 A</b> 卡片锁在纸面内，靠<b>陶土圆点导引尺右移 + 父项名轻提示</b>表意；<b>方案 B</b> 卡片左缘直接缩进变窄落入柔底卡槽。",
      pills: ["X 轴防越界", "方案 A 圆点导引+父任务提示", "方案 B 窄卡+柔底挡板槽"],
    },
    subtreeStack: {
      text: "<strong>父项携子任务起拖（叠纸隐喻）：</strong>按住含 2 条子任务的第 1 项起拖时，子任务平滑收拢，在浮卡下沿微露<b>两层错位暖纸底边（Stacked Paper）</b>并配 <code>+2 子任务</code> 胶囊，松手后整棵子树在目标位置自然展开。",
      pills: ["整棵子树连带迁移", "双层暖纸叠卡隐喻", "松手原结构展开"],
    },
  };

  function cloneTasks() {
    return INITIAL_TREE.map(item => ({ ...item, tags: [...item.tags] }));
  }

  const state = {
    view: "compare",
    width: 375,
    holdMs: 380,
    scene: "live",
    frames: {
      legacy: { tasks: cloneTasks(), quickSort: false, toast: "" },
      planA: { tasks: cloneTasks(), quickSort: false, toast: "" },
      planB: { tasks: cloneTasks(), quickSort: false, toast: "" },
      planC: { tasks: cloneTasks(), quickSort: false, toast: "" },
    },
  };

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function haptic(ms) {
    try {
      if (navigator.vibrate) navigator.vibrate(ms);
    } catch {}
  }

  /* ── 树形拖拽纯模型（与生产 todoDragModel 同构） ── */
  function prepareSession(tasks, draggedId) {
    const startIdx = tasks.findIndex(t => t.id === draggedId);
    if (startIdx < 0 || tasks[startIdx].done) return null;
    const dragged = tasks[startIdx];
    const baseDepth = dragged.depth;
    let endIdx = startIdx + 1;
    while (endIdx < tasks.length && !tasks[endIdx].done && tasks[endIdx].depth > baseDepth) {
      endIdx += 1;
    }
    const subtree = tasks.slice(startIdx, endIdx);
    const remaining = [...tasks.slice(0, startIdx), ...tasks.slice(endIdx)];
    const firstDoneIdx = remaining.findIndex(t => t.depth === 0 && t.done);
    const maxInsertIndex = firstDoneIdx >= 0 ? firstDoneIdx : remaining.length;
    return {
      dragged,
      subtree,
      subtreeChildCount: subtree.length - 1,
      remaining,
      maxInsertIndex,
      initialInsertIndex: Math.min(startIdx, maxInsertIndex),
      initialDepth: baseDepth,
    };
  }

  function findParentRow(remaining, insertIndex, targetDepth) {
    if (targetDepth <= 0) return null;
    for (let i = insertIndex - 1; i >= 0; i -= 1) {
      if (remaining[i].depth === targetDepth - 1) return remaining[i];
    }
    return null;
  }

  function computeTargetDepth(remaining, insertIndex, initialDepth, deltaX) {
    const prev = insertIndex > 0 ? remaining[insertIndex - 1] : null;
    const next = insertIndex < remaining.length ? remaining[insertIndex] : null;
    const minDepth = next && !next.done ? next.depth : 0;
    let maxDepth = prev && !prev.done ? Math.min(prev.depth + 1, MAX_DEPTH) : 0;
    maxDepth = Math.max(minDepth, maxDepth);
    const desired = initialDepth + Math.trunc(deltaX / INDENT_STEP_PX);
    return Math.max(minDepth, Math.min(maxDepth, desired));
  }

  function commitDropToTasks(session, insertIndex, targetDepth) {
    const clamped = Math.max(0, Math.min(session.maxInsertIndex, insertIndex));
    const depthDelta = targetDepth - session.initialDepth;
    const movedSubtree = session.subtree.map((node, idx) => ({
      ...node,
      depth: idx === 0 ? targetDepth : Math.max(targetDepth + 1, node.depth + depthDelta),
    }));
    return [
      ...session.remaining.slice(0, clamped),
      ...movedSubtree,
      ...session.remaining.slice(clamped),
    ];
  }

  /* ── 渲染组件片段 ── */
  function renderTypeIcon(type, done) {
    const style = done ? 'style="opacity:0.45"' : "";
    if (type === "deadline") return `<span ${style}>${ICONS.clock}</span>`;
    if (type === "planned") return `<span ${style}>${ICONS.calendar}</span>`;
    if (type === "recurring") return `<span ${style}>${ICONS.repeat}</span>`;
    return "";
  }

  function renderPrioBadge(priority, done) {
    if (!priority || priority === "none") return "";
    const labels = { high: "高", medium: "中", low: "低" };
    return `<span class="prio-pill ${priority} ${done ? "dim" : ""}">${labels[priority]}</span>`;
  }

  function renderMetaLine(task) {
    const hasMeta = Boolean(task.dueLabel) || (task.tags && task.tags.length > 0);
    if (!hasMeta) return "";
    const indentCls = task.type !== "normal" ? "with-type-indent" : "";
    const dueCls = task.overdue ? "overdue" : task.type === "recurring" ? "ok" : "";
    return `
      <div class="todo-meta-line ${indentCls}" ${task.done ? 'style="opacity:0.72"' : ""}>
        ${task.dueLabel ? `<span class="todo-due ${dueCls}">${escapeHtml(task.dueLabel)}</span>` : ""}
        ${(task.tags || []).map(tag => `<span class="todo-tag">#${escapeHtml(tag)}</span>`).join("")}
      </div>
    `;
  }

  function renderGuides(depth, highlightParentLevel) {
    if (depth <= 0) return "";
    let html = "";
    for (let lvl = 0; lvl < depth; lvl += 1) {
      const active = highlightParentLevel === lvl ? "active-parent-guide" : "";
      const leftPx = 16 + lvl * DEPTH_INDENT_PX + 7;
      html += `<span class="guide-line ${active}" style="left:${leftPx}px"></span>`;
    }
    return html;
  }

  function renderTaskRowHTML(planKey, fs, task, opts) {
    const {
      isFirst = false,
      isLast = false,
      isPressing = false,
      isSourceHidden = false,
      highlightGuideLevel = -1,
    } = opts || {};
    const padLeft = 16 + task.depth * DEPTH_INDENT_PX;
    const checkCls = [
      "todo-check",
      task.done ? "done" : "",
      !task.done && task.overdue ? "overdue" : "",
      !task.done && task.type === "recurring" ? "recurring" : "",
    ]
      .filter(Boolean)
      .join(" ");

    const showGrip = planKey === "planC" && fs.quickSort && !task.done;

    return `
      <div
        class="todo-row-wrap ${isSourceHidden ? "is-source-hidden" : ""}"
        data-row-id="${task.id}"
        data-plan="${planKey}"
        data-done="${task.done ? "1" : "0"}"
      >
        <div
          class="todo-row ${isFirst ? "first-row" : ""} ${isLast ? "last-row" : ""} ${isPressing ? "is-pressing" : ""}"
          style="padding-left:${padLeft}px"
        >
          ${renderGuides(task.depth, highlightGuideLevel)}
          <button
            type="button"
            class="${checkCls}"
            data-no-drag="1"
            data-act="toggle-done"
            data-plan="${planKey}"
            data-id="${task.id}"
            aria-label="切换完成"
          >
            ${task.done ? ICONS.check : ""}
          </button>
          <div class="todo-main">
            <div class="todo-title-line">
              ${renderTypeIcon(task.type, task.done)}
              <span class="todo-title ${task.done ? "done" : ""}">${escapeHtml(task.title)}</span>
              ${renderPrioBadge(task.priority, task.done)}
            </div>
            ${renderMetaLine(task)}
          </div>
          ${
            showGrip
              ? `<span class="todo-grip-btn" data-quick-grip="1" title="按住 0ms 即刻拖动">${ICONS.grip}</span>`
              : `<button type="button" class="todo-more-btn" data-no-drag="1" aria-label="更多">${ICONS.more}</button>`
          }
        </div>
      </div>
    `;
  }

  function renderDropSlotHTML(planKey, slotHeight, targetDepth, parentTask, isLast) {
    if (planKey === "legacy") {
      const padLeft = 12 + targetDepth * DEPTH_INDENT_PX;
      return `
        <div class="drop-slot-legacy" data-drop-slot="1" style="height:${slotHeight}px;padding-left:${padLeft}px">
          ${renderGuides(targetDepth, -1)}
          ${targetDepth > 0 ? ICONS.cornerDown : ""}
          <div class="drop-slot-legacy-box"></div>
        </div>
      `;
    }

    if (planKey === "planB") {
      const padLeft = 14 + targetDepth * DEPTH_INDENT_PX;
      const hint =
        targetDepth > 0 && parentTask
          ? `作为「${clampTitle(parentTask.title, 13)}」的子任务`
          : "松手落入此卡槽";
      return `
        <div class="drop-slot-planB ${isLast ? "last-row" : ""}" data-drop-slot="1" style="height:${slotHeight}px;padding-left:${padLeft}px">
          ${renderGuides(targetDepth, targetDepth - 1)}
          <div class="planB-recessed-well">
            <span class="planB-indent-bar"></span>
            <span class="planB-well-hint">${escapeHtml(hint)}</span>
          </div>
        </div>
      `;
    }

    // 方案 A & 方案 C：纯净留白呼吸槽 + 陶土空心圆点导引尺 + 父任务轻提示
    const padLeft = 16 + targetDepth * DEPTH_INDENT_PX;
    const hint =
      targetDepth > 0 && parentTask ? `归入「${clampTitle(parentTask.title, 14)}」子任务` : "";
    return `
      <div class="drop-slot-planA ${isLast ? "last-row" : ""}" data-drop-slot="1" style="height:${slotHeight}px;padding-left:${padLeft}px">
        ${renderGuides(targetDepth, targetDepth - 1)}
        <div class="planA-guide-rail">
          <span class="planA-guide-dot"></span>
          <span class="planA-guide-line"></span>
        </div>
        ${hint ? `<div class="planA-parent-hint">${escapeHtml(hint)}</div>` : ""}
      </div>
    `;
  }

  function renderFloatingCardHTML(planKey, task, targetDepth, subtreeChildCount, cardGeometry) {
    const { leftPx, topPx, widthPx, dxPx, dyPx, scale = 1.016 } = cardGeometry;

    if (planKey === "legacy") {
      // 还原现网 TodoDragGhostCard 的视觉失真：删除第二行元信息、强行单行、双 ↳ 箭头、整卡外移越界
      const padLeft = 14 + targetDepth * DEPTH_INDENT_PX;
      return `
        <div
          class="drag-float-layer"
          data-float-card="1"
          style="left:${leftPx}px;top:${topPx}px;width:${widthPx}px;transform:translate3d(${dxPx}px,${dyPx}px,0) scale(1.018)"
        >
          <div class="drag-card-legacy" style="padding-left:${padLeft}px">
            ${targetDepth > 0 ? ICONS.cornerDown : ""}
            <span class="todo-check ${task.overdue ? "overdue" : ""}"></span>
            ${renderTypeIcon(task.type, false)}
            <span class="todo-title" style="flex:1">${escapeHtml(task.title)}</span>
            ${renderPrioBadge(task.priority, false)}
            ${
              subtreeChildCount > 0
                ? `<span class="subtree-count-chip">+${subtreeChildCount}</span>`
                : ""
            }
          </div>
        </div>
      `;
    }

    // 方案 B：卡片左缘本身随 depth 缩进收窄（内部固定 14px 左距）
    // 方案 A / C：卡片保持纸面等宽锁在列表边界内，内部左内边距随目标层级平滑过渡
    const innerPadLeft = planKey === "planB" ? 14 : 16 + targetDepth * DEPTH_INDENT_PX;
    const checkCls = [
      "todo-check",
      task.overdue ? "overdue" : "",
      task.type === "recurring" ? "recurring" : "",
    ]
      .filter(Boolean)
      .join(" ");

    return `
      <div
        class="drag-float-layer"
        data-float-card="1"
        style="left:${leftPx}px;top:${topPx}px;width:${widthPx}px;transform:translate3d(${dxPx}px,${dyPx}px,0) scale(${scale})"
      >
        ${subtreeChildCount >= 1 ? '<div class="stack-paper-back"></div>' : ""}
        ${subtreeChildCount >= 2 ? '<div class="stack-paper-back layer-2"></div>' : ""}
        <div class="drag-card-modern" style="padding-left:${innerPadLeft}px">
          <span class="${checkCls}"></span>
          <div class="todo-main">
            <div class="todo-title-line">
              ${renderTypeIcon(task.type, false)}
              <span class="todo-title">${escapeHtml(task.title)}</span>
              ${renderPrioBadge(task.priority, false)}
            </div>
            ${renderMetaLine(task)}
          </div>
          ${
            subtreeChildCount > 0
              ? `<span class="subtree-count-chip">+${subtreeChildCount} 子任务</span>`
              : ""
          }
        </div>
      </div>
    `;
  }

  function clampTitle(title, maxLen) {
    return title.length > maxLen ? title.slice(0, maxLen) + "…" : title;
  }

  /* ── 静态联动关键帧快照渲染（Scene 2 ~ 5） ── */
  function resolveSceneSnapshot(planKey, tasks) {
    if (state.scene === "live") return null;

    if (state.scene === "pressing") {
      return { type: "pressing", pressTaskId: 4 };
    }

    if (state.scene === "lift2line") {
      const session = prepareSession(tasks, 4);
      if (!session) return null;
      return {
        type: "dragging",
        session,
        insertIndex: session.initialInsertIndex,
        targetDepth: 0,
        slotHeight: 68,
        floatTopInList: 162,
        rawDx: 0,
        callout:
          planKey === "legacy"
            ? { bad: true, text: "第二行日期/标签丢失，高度骤缩 22px + 双虚线框", top: 132 }
            : { bad: false, text: "1:1 完整保留两行高度与元信息，零跳变", top: 132 },
      };
    }

    if (state.scene === "indentRight") {
      const session = prepareSession(tasks, 5);
      if (!session) return null;
      // 将 #5 拖到 #4 下方并向右滑 +38px 缩进为 #4 的子任务
      const insertIdx = Math.min(4, session.maxInsertIndex);
      return {
        type: "dragging",
        session,
        insertIndex: insertIdx,
        targetDepth: 1,
        slotHeight: 68,
        floatTopInList: 222,
        rawDx: 42,
        callout:
          planKey === "legacy"
            ? { bad: true, text: "整卡向右飞出列表右缘 + 双重 ↳ 箭头", top: 192 }
            : planKey === "planB"
              ? { bad: false, text: "卡片左缘随层级收窄 + 极淡卡槽挡板", top: 192 }
              : { bad: false, text: "X 轴不越界 · 圆点导轨对齐子级并提示父任务", top: 192 },
      };
    }

    if (state.scene === "subtreeStack") {
      const session = prepareSession(tasks, 1);
      if (!session) return null;
      return {
        type: "dragging",
        session,
        insertIndex: 1,
        targetDepth: 0,
        slotHeight: 68,
        floatTopInList: 64,
        rawDx: 0,
        callout:
          planKey === "legacy"
            ? { bad: true, text: "2 条子任务凭空消失，无任何叠纸层次", top: 34 }
            : { bad: false, text: "双层暖纸叠边 + 子任务计数，整棵子树同迁", top: 34 },
      };
    }

    return null;
  }

  function renderTopBar(planKey, fs) {
    const openCount = fs.tasks.filter(t => !t.done).length;
    const isPlanC = planKey === "planC";
    return `
      <div class="todo-header">
        <button type="button" class="hdr-back-btn" aria-label="返回">${ICONS.back}</button>
        <div class="hdr-group-trigger">
          <h2 class="hdr-group-title">全部任务</h2>
          <span class="hdr-count-pill">${openCount}</span>
          <span style="color:var(--tau-ink-3)">${ICONS.chevDown}</span>
        </div>
        ${
          isPlanC && fs.quickSort
            ? `<button type="button" class="hdr-done-pill" data-act="toggle-quicksort" data-plan="${planKey}">完成排序</button>`
            : `<button type="button" class="hdr-plus-btn" aria-label="新建任务">${ICONS.plus}</button>`
        }
      </div>
      <div class="todo-tool-row">
        <div class="tool-search">
          ${ICONS.searchSm}
          <span>搜索任务或标签…</span>
        </div>
        <button type="button" class="tool-chip">
          ${ICONS.fileText}
          <span>文档中</span>
          <span class="tool-chip-badge">3</span>
        </button>
        <button type="button" class="tool-ic-btn" aria-label="筛选">${ICONS.filter}</button>
        ${
          isPlanC
            ? `<button
                type="button"
                class="tool-ic-btn ${fs.quickSort ? "on" : ""}"
                data-act="toggle-quicksort"
                data-plan="${planKey}"
                title="切换快排把手模式"
                aria-label="快速排序"
              >${ICONS.sortMode}</button>`
            : `<button type="button" class="tool-ic-btn" aria-label="批量管理">${ICONS.batchSm}</button>`
        }
      </div>
      ${
        isPlanC && fs.quickSort
          ? `
        <div class="quick-sort-strip">
          <span>按住右侧 <b>≡ 把手</b> 0ms 连续拖排，左右滑动改层级</span>
          <span>已折叠已完成</span>
        </div>
      `
          : ""
      }
    `;
  }

  function renderListBody(planKey, fs) {
    const foldCompleted = planKey === "planC" && fs.quickSort;
    const visibleTasks = foldCompleted ? fs.tasks.filter(t => !t.done) : fs.tasks;
    const doneCount = fs.tasks.length - visibleTasks.length;
    const snapshot = resolveSceneSnapshot(planKey, visibleTasks);

    if (snapshot && snapshot.type === "dragging") {
      const { session, insertIndex, targetDepth, slotHeight, floatTopInList, rawDx, callout } =
        snapshot;
      const parentTask = findParentRow(session.remaining, insertIndex, targetDepth);
      const listWidth = state.width - 32;

      const entries = [];
      for (let i = 0; i <= session.remaining.length; i += 1) {
        if (i === insertIndex) {
          entries.push({ kind: "slot" });
        }
        if (i < session.remaining.length) {
          entries.push({ kind: "row", task: session.remaining[i] });
        }
      }

      const listHtml = entries
        .map((entry, idx) => {
          const isFirst = idx === 0;
          const isLast = idx === entries.length - 1;
          if (entry.kind === "slot") {
            return renderDropSlotHTML(planKey, slotHeight, targetDepth, parentTask, isLast);
          }
          const highlightParent =
            parentTask && entry.task.id === parentTask.id ? targetDepth - 1 : -1;
          return renderTaskRowHTML(planKey, fs, entry.task, {
            isFirst,
            isLast,
            highlightGuideLevel: highlightParent,
          });
        })
        .join("");

      const indentOffset = planKey === "planB" ? targetDepth * DEPTH_INDENT_PX : 0;
      const cardGeometry = {
        leftPx: indentOffset,
        topPx: floatTopInList,
        widthPx: listWidth - indentOffset,
        dxPx:
          planKey === "legacy"
            ? Math.min(24, rawDx * 0.45)
            : Math.max(-5, Math.min(6, rawDx * 0.12)),
        dyPx: 0,
      };

      return `
        <div class="list-group" data-list-group="${planKey}">
          ${listHtml}
          ${renderFloatingCardHTML(
            planKey,
            session.dragged,
            targetDepth,
            session.subtreeChildCount,
            cardGeometry
          )}
          ${
            callout
              ? `<div class="${callout.bad ? "bug-callout" : "good-callout"}" style="right:8px;top:${callout.top}px">${escapeHtml(callout.text)}</div>`
              : ""
          }
        </div>
      `;
    }

    const pressingId = snapshot && snapshot.type === "pressing" ? snapshot.pressTaskId : null;
    const rowsHtml = visibleTasks
      .map((task, idx) =>
        renderTaskRowHTML(planKey, fs, task, {
          isFirst: idx === 0,
          isLast: idx === visibleTasks.length - 1,
          isPressing: task.id === pressingId,
        })
      )
      .join("");

    return `
      <div class="list-group" data-list-group="${planKey}">
        ${rowsHtml}
        ${
          pressingId
            ? `<div class="good-callout" style="right:10px;top:156px">按住 130ms 底色微敛蓄力 · 满 ${state.holdMs}ms 震动提起</div>`
            : ""
        }
      </div>
      ${
        foldCompleted && doneCount > 0
          ? `<div class="completed-fold-bar"><span>已完成任务已自动收起，避免拖入底部冲突</span><span>${doneCount} 项</span></div>`
          : ""
      }
    `;
  }

  function renderFrame(plan) {
    const fs = state.frames[plan.key];
    return `
      <div class="device-col">
        <div class="device-label">
          <span class="plan-badge ${plan.badgeTone}">${escapeHtml(plan.badge)}</span>
          <span>${escapeHtml(plan.title)}</span>
        </div>
        <div class="device-sub">${escapeHtml(plan.sub)}</div>
        <div class="dev-box">
          <div class="device ${plan.recommended ? "recommended-ring" : ""}" data-device="${plan.key}">
            <div class="sys-status">
              <span>20:24</span>
              <div class="sys-notch"></div>
              <div class="sys-icons"><span>5G</span><span>100%</span></div>
            </div>
            ${renderTopBar(plan.key, fs)}
            <div class="todo-scroll" data-scroll="${plan.key}">
              ${renderListBody(plan.key, fs)}
            </div>
            <div class="frame-toast ${fs.toast ? "show" : ""}" data-toast="${plan.key}">${escapeHtml(fs.toast)}</div>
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
    const info = SCENE_INFO[state.scene] || SCENE_INFO.live;
    banner.innerHTML = `
      <div>${info.text}</div>
      <div class="banner-pills">
        ${info.pills.map(p => `<span class="hint-pill">${escapeHtml(p)}</span>`).join("")}
      </div>
    `;

    const visiblePlans = state.view === "compare" ? PLANS : PLANS.filter(p => p.key === state.view);
    document.getElementById("frames-row").innerHTML = visiblePlans.map(renderFrame).join("");
  }

  let toastTimers = {};
  function showFrameToast(planKey, message) {
    const fs = state.frames[planKey];
    if (!fs) return;
    fs.toast = message;
    const el = document.querySelector(`[data-toast="${planKey}"]`);
    if (el) {
      el.textContent = message;
      el.classList.add("show");
    }
    if (toastTimers[planKey]) clearTimeout(toastTimers[planKey]);
    toastTimers[planKey] = setTimeout(() => {
      fs.toast = "";
      const cur = document.querySelector(`[data-toast="${planKey}"]`);
      if (cur) cur.classList.remove("show");
    }, 1800);
  }

  /* ══════════════════════════════════════════════════════════════
     真实手势引擎（Pointer + 非被动 Touch 拦截，原 DOM 节点全程保活不卸载！）
     ══════════════════════════════════════════════════════════════ */
  let pendingHold = null;
  let activeDrag = null;
  let suppressClickUntil = 0;

  function clearPendingHold() {
    if (!pendingHold) return;
    if (pendingHold.visualTimer) clearTimeout(pendingHold.visualTimer);
    if (pendingHold.liftTimer) clearTimeout(pendingHold.liftTimer);
    if (pendingHold.rowInnerEl) pendingHold.rowInnerEl.classList.remove("is-pressing");
    pendingHold = null;
  }

  // 全局非被动 touchmove：仅在进入 activeDrag 后阻断滚动；蓄力期不拦，保证正常滑动滚屏零卡顿
  window.addEventListener(
    "touchmove",
    function (e) {
      if (activeDrag) {
        e.preventDefault();
      }
    },
    { passive: false }
  );

  function startLiveDrag(holdInfo) {
    const { planKey, taskId, pointerId, startX, startY, latestX, latestY, rowWrapEl } = holdInfo;
    const fs = state.frames[planKey];
    if (!fs) return;

    if (planKey === "legacy") {
      showFrameToast("legacy", "左屏为旧 Bug 对照，请在右侧方案 A / B / C 试玩新拖拽");
      return;
    }

    const scrollEl = document.querySelector(`[data-scroll="${planKey}"]`);
    const listEl = document.querySelector(`[data-list-group="${planKey}"]`);
    if (!scrollEl || !listEl || !rowWrapEl.isConnected) return;

    const foldCompleted = planKey === "planC" && fs.quickSort;
    const workingTasks = foldCompleted ? fs.tasks.filter(t => !t.done) : fs.tasks;
    const hiddenCompleted = foldCompleted ? fs.tasks.filter(t => t.done) : [];

    const session = prepareSession(workingTasks, taskId);
    if (!session) return;

    // 测量当前列表内每一行真实高度与位置（缩放坐标系还原为手机内部 CSS 像素）
    const listRect = listEl.getBoundingClientRect();
    const scale = listRect.width / listEl.offsetWidth || 1;

    const rowElsById = new Map();
    listEl.querySelectorAll("[data-row-id]").forEach(el => {
      rowElsById.set(Number(el.getAttribute("data-row-id")), el);
    });

    const draggedEl = rowElsById.get(taskId);
    if (!draggedEl) return;

    const draggedHeight = draggedEl.offsetHeight || 64;
    const initialTopInList = draggedEl.offsetTop;

    // 关键：绝不卸载被拖节点（包含子树节点），仅隐藏视觉并让其余兄弟节点通过 translateY 丝滑重排！
    session.subtree.forEach(sub => {
      const subEl = rowElsById.get(sub.id);
      if (subEl) subEl.classList.add("is-source-hidden");
    });

    const remainingMeta = session.remaining.map(t => {
      const el = rowElsById.get(t.id);
      return {
        task: t,
        el,
        origTop: el ? el.offsetTop : 0,
        height: el ? el.offsetHeight : 64,
      };
    });

    // 插入槽位层与浮起卡片层追加到 listEl 尾部（不破坏已有子节点引用与触点绑定）
    const slotHost = document.createElement("div");
    slotHost.style.position = "absolute";
    slotHost.style.left = "0";
    slotHost.style.right = "0";
    slotHost.style.top = "0";
    slotHost.style.pointerEvents = "none";
    listEl.appendChild(slotHost);

    const floatHost = document.createElement("div");
    listEl.appendChild(floatHost);

    // 锁住列表总高（抽离多条子任务时列表平滑收拢至剩余高度 + 1 个槽位高）
    const totalRemainingHeight = remainingMeta.reduce((acc, m) => acc + m.height, 0);
    listEl.style.height = `${totalRemainingHeight + draggedHeight}px`;
    scrollEl.classList.add("drag-locked");

    haptic(12);
    suppressClickUntil = Date.now() + 360;

    activeDrag = {
      planKey,
      pointerId,
      scale,
      scrollEl,
      listEl,
      slotHost,
      floatHost,
      session,
      hiddenCompleted,
      remainingMeta,
      draggedHeight,
      initialTopInList,
      listWidth: listEl.offsetWidth,
      startX,
      startY,
      lastX: latestX,
      lastY: latestY,
      startScrollTop: scrollEl.scrollTop,
      insertIndex: session.initialInsertIndex,
      targetDepth: session.initialDepth,
      autoScrollRaf: null,
      autoScrollSpeed: 0,
    };

    layoutLiveDrag();
  }

  function layoutLiveDrag() {
    if (!activeDrag) return;
    const d = activeDrag;
    const rawDx = (d.lastX - d.startX) / d.scale;
    const rawDy = (d.lastY - d.startY) / d.scale;
    const scrollDelta = d.scrollEl.scrollTop - d.startScrollTop;
    const currentTop = d.initialTopInList + rawDy + scrollDelta;
    const draggedCenter = currentTop + d.draggedHeight / 2;

    // 计算插入槽位（仅限未完成区 <= maxInsertIndex）
    let accY = 0;
    let nextInsert = 0;
    for (let i = 0; i < d.remainingMeta.length && i < d.session.maxInsertIndex; i += 1) {
      const m = d.remainingMeta[i];
      const mid = accY + m.height / 2;
      if (draggedCenter > mid) {
        nextInsert = i + 1;
      }
      accY += m.height;
    }

    const nextDepth = computeTargetDepth(
      d.session.remaining,
      nextInsert,
      d.session.initialDepth,
      rawDx
    );

    if (nextInsert !== d.insertIndex || nextDepth !== d.targetDepth) {
      d.insertIndex = nextInsert;
      d.targetDepth = nextDepth;
      haptic(6);
    }

    // 1) 平滑排版剩余行：槽位之前的排在顶部，槽位之后的下移 draggedHeight
    let cursorY = 0;
    let slotTop = 0;
    for (let i = 0; i <= d.remainingMeta.length; i += 1) {
      if (i === d.insertIndex) {
        slotTop = cursorY;
        cursorY += d.draggedHeight;
      }
      if (i < d.remainingMeta.length) {
        const m = d.remainingMeta[i];
        if (m.el) {
          const delta = cursorY - m.origTop;
          m.el.style.transform = `translateY(${delta}px)`;
        }
        cursorY += m.height;
      }
    }

    // 2) 更新槽位导引层
    const parentTask = findParentRow(d.session.remaining, d.insertIndex, d.targetDepth);
    const isLastSlot = d.insertIndex === d.remainingMeta.length;
    d.slotHost.style.transform = `translateY(${slotTop}px)`;
    d.slotHost.innerHTML = renderDropSlotHTML(
      d.planKey,
      d.draggedHeight,
      d.targetDepth,
      parentTask,
      isLastSlot
    );
    d.slotTop = slotTop;

    // 3) 更新浮起卡片位置（X 轴严格防越界阻尼，方案 B 左缘随缩进变窄）
    const indentOffset = d.planKey === "planB" ? d.targetDepth * DEPTH_INDENT_PX : 0;
    const dampedDx = Math.max(-5, Math.min(6, rawDx * 0.1));
    const clampedTop = Math.max(
      -8,
      Math.min(d.listEl.offsetHeight - d.draggedHeight + 8, currentTop)
    );
    d.floatHost.innerHTML = renderFloatingCardHTML(
      d.planKey,
      d.session.dragged,
      d.targetDepth,
      d.session.subtreeChildCount,
      {
        leftPx: indentOffset,
        topPx: clampedTop,
        widthPx: d.listWidth - indentOffset,
        dxPx: dampedDx,
        dyPx: 0,
        scale: 1.016,
      }
    );
  }

  function tickAutoScroll() {
    if (!activeDrag) return;
    activeDrag.autoScrollRaf = null;
    if (activeDrag.autoScrollSpeed === 0) return;
    const el = activeDrag.scrollEl;
    const before = el.scrollTop;
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    el.scrollTop = Math.max(0, Math.min(maxScroll, before + activeDrag.autoScrollSpeed));
    if (el.scrollTop !== before) {
      layoutLiveDrag();
    }
    if (activeDrag && activeDrag.autoScrollSpeed !== 0) {
      activeDrag.autoScrollRaf = requestAnimationFrame(tickAutoScroll);
    }
  }

  function updateEdgeAutoScroll(clientY) {
    if (!activeDrag) return;
    const box = activeDrag.scrollEl.getBoundingClientRect();
    const edge = 58 * activeDrag.scale;
    let speed = 0;
    if (clientY < box.top + edge) {
      speed = -10 * Math.min(1, (box.top + edge - clientY) / edge);
    } else if (clientY > box.bottom - edge) {
      speed = 10 * Math.min(1, (clientY - (box.bottom - edge)) / edge);
    }
    activeDrag.autoScrollSpeed = speed;
    if (speed !== 0 && activeDrag.autoScrollRaf == null) {
      activeDrag.autoScrollRaf = requestAnimationFrame(tickAutoScroll);
    }
  }

  function finishLiveDrag(commit) {
    if (!activeDrag) return;
    const d = activeDrag;
    activeDrag = null;
    if (d.autoScrollRaf != null) cancelAnimationFrame(d.autoScrollRaf);
    d.scrollEl.classList.remove("drag-locked");
    suppressClickUntil = Date.now() + 260;

    const changed =
      commit &&
      (d.insertIndex !== d.session.initialInsertIndex || d.targetDepth !== d.session.initialDepth);

    // 松手丝滑落入目标槽位（165ms 归位过渡），结束后落盘重绘
    const floatLayer = d.floatHost.querySelector("[data-float-card]");
    if (floatLayer) {
      const indentOffset = d.planKey === "planB" ? d.targetDepth * DEPTH_INDENT_PX : 0;
      floatLayer.classList.add("settling");
      floatLayer.style.left = `${indentOffset}px`;
      floatLayer.style.width = `${d.listWidth - indentOffset}px`;
      floatLayer.style.top = `${d.slotTop ?? d.initialTopInList}px`;
      floatLayer.style.transform = "translate3d(0, 0, 0) scale(1)";
    }

    setTimeout(() => {
      if (changed) {
        const nextOpenAndAll = commitDropToTasks(d.session, d.insertIndex, d.targetDepth);
        state.frames[d.planKey].tasks = [...nextOpenAndAll, ...d.hiddenCompleted];
        const parentTask = findParentRow(d.session.remaining, d.insertIndex, d.targetDepth);
        if (d.targetDepth > d.session.initialDepth && parentTask) {
          showFrameToast(d.planKey, `已缩进为「${clampTitle(parentTask.title, 9)}」的子任务`);
        } else if (d.targetDepth < d.session.initialDepth) {
          showFrameToast(d.planKey, "已提升任务层级");
        } else {
          showFrameToast(d.planKey, "顺序已更新");
        }
      }
      renderAll();
    }, 165);
  }

  /* ── 绑定舞台指针与点击事件 ── */
  const stageEl = document.getElementById("frames-row");

  stageEl.addEventListener("pointerdown", function (e) {
    if (state.scene !== "live" || activeDrag) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (e.target.closest("[data-no-drag]")) return;

    const rowWrapEl = e.target.closest("[data-row-id]");
    if (!rowWrapEl || rowWrapEl.getAttribute("data-done") === "1") return;

    const planKey = rowWrapEl.getAttribute("data-plan");
    const taskId = Number(rowWrapEl.getAttribute("data-row-id"));
    const isQuickGrip = Boolean(e.target.closest("[data-quick-grip]"));

    clearPendingHold();
    const rowInnerEl = rowWrapEl.querySelector(".todo-row");

    const holdInfo = {
      planKey,
      taskId,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      latestX: e.clientX,
      latestY: e.clientY,
      rowWrapEl,
      rowInnerEl,
      visualTimer: null,
      liftTimer: null,
    };

    // 方案 C 按住右侧快排把手：0ms 零延迟立即起拖！
    if (isQuickGrip) {
      e.preventDefault();
      startLiveDrag(holdInfo);
      return;
    }

    const delay = state.holdMs;
    if (delay >= 200) {
      holdInfo.visualTimer = setTimeout(() => {
        if (rowInnerEl) rowInnerEl.classList.add("is-pressing");
      }, PRESS_VISUAL_DELAY_MS);
    }

    holdInfo.liftTimer = setTimeout(() => {
      pendingHold = null;
      if (rowInnerEl) rowInnerEl.classList.remove("is-pressing");
      startLiveDrag(holdInfo);
    }, delay);

    pendingHold = holdInfo;
  });

  window.addEventListener("pointermove", function (e) {
    if (activeDrag && e.pointerId === activeDrag.pointerId) {
      activeDrag.lastX = e.clientX;
      activeDrag.lastY = e.clientY;
      layoutLiveDrag();
      updateEdgeAutoScroll(e.clientY);
      return;
    }
    if (pendingHold && e.pointerId === pendingHold.pointerId) {
      pendingHold.latestX = e.clientX;
      pendingHold.latestY = e.clientY;
      const dist = Math.hypot(e.clientX - pendingHold.startX, e.clientY - pendingHold.startY);
      if (dist > MOVE_CANCEL_PX) {
        clearPendingHold();
      }
    }
  });

  window.addEventListener("pointerup", function (e) {
    if (activeDrag && e.pointerId === activeDrag.pointerId) {
      finishLiveDrag(true);
      return;
    }
    if (pendingHold && e.pointerId === pendingHold.pointerId) {
      clearPendingHold();
    }
  });

  window.addEventListener("pointercancel", function (e) {
    if (activeDrag && e.pointerId === activeDrag.pointerId) {
      finishLiveDrag(false);
      return;
    }
    if (pendingHold && e.pointerId === pendingHold.pointerId) {
      clearPendingHold();
    }
  });

  stageEl.addEventListener("contextmenu", function (e) {
    if (e.target.closest("[data-row-id]")) {
      e.preventDefault();
    }
  });

  stageEl.addEventListener("click", function (e) {
    if (Date.now() < suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const actEl = e.target.closest("[data-act]");
    if (!actEl) return;
    const act = actEl.getAttribute("data-act");
    const planKey = actEl.getAttribute("data-plan");
    const fs = state.frames[planKey];
    if (!fs) return;

    if (act === "toggle-done") {
      const id = Number(actEl.getAttribute("data-id"));
      const item = fs.tasks.find(t => t.id === id);
      if (!item) return;
      item.done = !item.done;
      // 保持「未完成在前、已完成沉底」契约
      const open = fs.tasks.filter(t => !t.done);
      const done = fs.tasks.filter(t => t.done);
      fs.tasks = [...open, ...done];
      renderAll();
    } else if (act === "toggle-quicksort") {
      fs.quickSort = !fs.quickSort;
      if (state.scene !== "live") {
        state.scene = "live";
        syncSceneButtons();
      }
      renderAll();
    }
  });

  function syncSceneButtons() {
    document
      .querySelectorAll("#scene-bar .scene-pill")
      .forEach(btn => btn.classList.toggle("on", btn.getAttribute("data-scene") === state.scene));
  }

  /* ── 顶部控制台交互 ── */
  document.getElementById("view-switch").addEventListener("click", function (e) {
    const btn = e.target.closest("[data-view]");
    if (!btn) return;
    clearPendingHold();
    if (activeDrag) finishLiveDrag(false);
    state.view = btn.getAttribute("data-view");
    this.querySelectorAll(".seg-btn").forEach(b => b.classList.toggle("on", b === btn));
    renderAll();
  });

  document.getElementById("hold-switch").addEventListener("click", function (e) {
    const btn = e.target.closest("[data-hold]");
    if (!btn) return;
    state.holdMs = Number(btn.getAttribute("data-hold"));
    this.querySelectorAll(".seg-btn").forEach(b => b.classList.toggle("on", b === btn));
    if (state.scene !== "live") {
      state.scene = "live";
      syncSceneButtons();
    }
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
    clearPendingHold();
    if (activeDrag) finishLiveDrag(false);
    state.scene = pill.getAttribute("data-scene");
    syncSceneButtons();
    renderAll();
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

  document.getElementById("reset-tasks").addEventListener("click", function () {
    clearPendingHold();
    if (activeDrag) finishLiveDrag(false);
    Object.keys(state.frames).forEach(k => {
      state.frames[k].tasks = cloneTasks();
      state.frames[k].toast = "";
    });
    renderAll();
  });

  renderAll();
})();

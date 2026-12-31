/* 移动端白板选区与工具栏设计稿 · 元素语义动作表、配色与 8 大场景配置 */
window.WbTbData = (function () {
  const TONES = [
    {
      id: "accent",
      label: "陶土橙",
      solid: "var(--tau-accent)",
      soft: "var(--tau-accent-soft)",
      text: "var(--tau-accent-text)",
    },
    {
      id: "sage",
      label: "鼠尾草",
      solid: "var(--tau-tag-1)",
      soft: "var(--tau-tag-1-soft)",
      text: "var(--tau-tag-1)",
    },
    {
      id: "sky",
      label: "海盐蓝",
      solid: "var(--tau-tag-2)",
      soft: "var(--tau-tag-2-soft)",
      text: "var(--tau-tag-2)",
    },
    {
      id: "lilac",
      label: "紫藤紫",
      solid: "var(--tau-tag-3)",
      soft: "var(--tau-tag-3-soft)",
      text: "var(--tau-tag-3)",
    },
    {
      id: "butter",
      label: "奶油黄",
      solid: "var(--tau-tag-4)",
      soft: "var(--tau-tag-4-soft)",
      text: "var(--tau-tag-4)",
    },
    {
      id: "ink",
      label: "可可墨",
      solid: "var(--tau-ink-1)",
      soft: "var(--tau-bg-hover)",
      text: "var(--tau-ink-1)",
    },
  ];

  function toneOf(id) {
    return TONES.find(t => t.id === id) || TONES[0];
  }

  /* 每种元素的一级直达动作（严格 ≤ 5 项，全部带中文名，零盲猜） */
  function actionsFor(state) {
    const ids = state.selectedIds;
    if (!ids.length) return null;

    if (ids.length > 1) {
      const allMindBranches = ids.every(id => id.startsWith("mind-b"));
      if (allMindBranches) {
        return {
          badge: `同级导图节点 · ${ids.length} 项`,
          items: [
            {
              act: "mind-toggle-summary",
              icon: "childNode",
              label: state.mind.hasSummary ? "移除概要" : "概要",
              primary: true,
            },
            {
              act: "mind-toggle-boundary",
              icon: "fitBox",
              label: state.mind.hasBoundary ? "移除外框" : "外框",
            },
            { act: "delete-sel", icon: "trash", label: "删除", danger: true },
            {
              act: "toggle-subpanel",
              panel: "more",
              icon: "more",
              label: "更多",
              on: state.subPanel === "more",
            },
          ],
        };
      }
      return {
        badge: `已选 ${ids.length} 项`,
        items: [
          {
            act: "toggle-subpanel",
            panel: "align",
            icon: "alignLeft",
            label: "对齐排列",
            on: state.subPanel === "align",
          },
          {
            act: "toggle-group",
            icon: state.grouped ? "ungroup" : "group",
            label: state.grouped ? "取消组合" : "组合",
            primary: !state.grouped,
          },
          {
            act: "toggle-subpanel",
            panel: "style",
            icon: "palette",
            label: "批量样式",
            on: state.subPanel === "style",
          },
          { act: "delete-sel", icon: "trash", label: "删除", danger: true },
          {
            act: "toggle-subpanel",
            panel: "more",
            icon: "more",
            label: "更多",
            on: state.subPanel === "more",
          },
        ],
      };
    }

    if (ids[0] === "mind-root") {
      return {
        badge: "导图 · 中心主题",
        items: [
          { act: "mind-add-child", icon: "childNode", label: "子节点", primary: true },
          {
            act: "toggle-subpanel",
            panel: "mind-layout",
            icon: "mind",
            label: "结构布局",
            on: state.subPanel === "mind-layout",
          },
          {
            act: "toggle-subpanel",
            panel: "mind-theme",
            icon: "palette",
            label: "风格配色",
            on: state.subPanel === "mind-theme",
          },
          { act: "start-typing", icon: "pencil", label: "改字" },
          {
            act: "toggle-subpanel",
            panel: "more",
            icon: "more",
            label: "更多",
            on: state.subPanel === "more",
          },
        ],
      };
    }

    if (ids[0].startsWith("mind-b")) {
      const bNode = state.mind.nodes.find(n => n.id === ids[0]);
      return {
        badge: "导图 · 分支节点",
        items: [
          { act: "mind-add-child", icon: "childNode", label: "子节点", primary: true },
          { act: "mind-add-sibling", icon: "plus", label: "同级" },
          { act: "start-typing", icon: "pencil", label: "改字" },
          {
            act: "mind-toggle-note",
            icon: "book",
            label: bNode?.hasNote ? "打开笔记" : "关联笔记",
            on: bNode?.hasNote,
          },
          {
            act: "toggle-subpanel",
            panel: "more",
            icon: "more",
            label: "更多",
            on: state.subPanel === "more",
          },
        ],
      };
    }

    const id = ids[0];
    const el = state.elements[id];
    if (!el) return null;

    if (el.locked) {
      return {
        badge: `${el.typeLabel} · 已锁定`,
        locked: true,
        items: [
          { act: "toggle-lock", icon: "unlock", label: "解锁编辑", primary: true },
          { act: "duplicate-sel", icon: "copy", label: "复制副本" },
          { act: "clear-sel", icon: "check", label: "完成" },
        ],
      };
    }

    switch (el.kind) {
      case "shape":
        return {
          badge: "形状 · 矩形",
          swatch: toneOf(el.tone).solid,
          items: [
            {
              act: "toggle-subpanel",
              panel: "style",
              swatch: toneOf(el.tone).solid,
              label: "样式",
              on: state.subPanel === "style",
            },
            { act: "start-typing", icon: "pencil", label: "改字" },
            { act: "duplicate-sel", icon: "copy", label: "复制" },
            { act: "delete-sel", icon: "trash", label: "删除", danger: true },
            {
              act: "toggle-subpanel",
              panel: "more",
              icon: "more",
              label: "更多",
              on: state.subPanel === "more",
            },
          ],
        };
      case "mind":
        return {
          badge: el.isRoot ? "导图 · 中心主题" : "导图 · 分支节点",
          swatch: toneOf(el.tone).solid,
          items: [
            { act: "mind-add-child", icon: "childNode", label: "子节点", primary: true },
            { act: "mind-add-sibling", icon: "plus", label: el.isRoot ? "折叠分支" : "同级" },
            { act: "start-typing", icon: "pencil", label: "改字" },
            {
              act: "toggle-subpanel",
              panel: "style",
              swatch: toneOf(el.tone).solid,
              label: "导图样式",
              on: state.subPanel === "style",
            },
            {
              act: "toggle-subpanel",
              panel: "more",
              icon: "more",
              label: "更多",
              on: state.subPanel === "more",
            },
          ],
        };
      case "note":
        return {
          badge: "内容框 · 便签",
          swatch: toneOf(el.tone).solid,
          items: [
            {
              act: "toggle-subpanel",
              panel: "style",
              swatch: toneOf(el.tone).solid,
              label: "底板样式",
              on: state.subPanel === "style",
            },
            { act: "start-typing", icon: "pencil", label: "编辑", primary: true },
            { act: "duplicate-sel", icon: "copy", label: "复制" },
            { act: "delete-sel", icon: "trash", label: "删除", danger: true },
            {
              act: "toggle-subpanel",
              panel: "more",
              icon: "more",
              label: "更多",
              on: state.subPanel === "more",
            },
          ],
        };
      case "doc":
        return {
          badge: "PDF 摘录卡 · P.12",
          items: [
            { act: "open-source", icon: "open", label: "打开原文", primary: true },
            { act: "pdf-prev", icon: "chevronLeft", label: "上一页" },
            { act: "pdf-next", icon: "chevronRight", label: "下一页" },
            { act: "duplicate-sel", icon: "copy", label: "复制" },
            {
              act: "toggle-subpanel",
              panel: "more",
              icon: "more",
              label: "更多",
              on: state.subPanel === "more",
            },
          ],
        };
      case "arrow":
        return {
          badge: "连线 · 正交避障",
          swatch: toneOf(el.tone).solid,
          items: [
            {
              act: "toggle-subpanel",
              panel: "style",
              swatch: toneOf(el.tone).solid,
              label: "线条样式",
              on: state.subPanel === "style",
            },
            {
              act: "cycle-route",
              icon: "route",
              label: el.route === "ortho" ? "正交线" : el.route === "curve" ? "曲线" : "直线",
            },
            { act: "start-typing", icon: "type", label: "标签" },
            { act: "delete-sel", icon: "trash", label: "删除", danger: true },
            {
              act: "toggle-subpanel",
              panel: "more",
              icon: "more",
              label: "更多",
              on: state.subPanel === "more",
            },
          ],
        };
      case "ink":
        return {
          badge: "手写笔迹 · 12 笔",
          swatch: toneOf(el.tone).solid,
          items: [
            {
              act: "toggle-subpanel",
              panel: "style",
              swatch: toneOf(el.tone).solid,
              label: `${el.width || 3.5}px 墨色`,
              on: state.subPanel === "style",
            },
            { act: "cycle-ink-alpha", icon: "sparkles", label: el.faded ? "半透明" : "实墨" },
            { act: "duplicate-sel", icon: "copy", label: "复制" },
            { act: "delete-sel", icon: "trash", label: "删除", danger: true },
            {
              act: "toggle-subpanel",
              panel: "more",
              icon: "more",
              label: "更多",
              on: state.subPanel === "more",
            },
          ],
        };
      default:
        return {
          badge: "画框 · 帧 1",
          swatch: toneOf(el.tone).solid,
          items: [
            {
              act: "toggle-subpanel",
              panel: "style",
              swatch: toneOf(el.tone).solid,
              label: "画框样式",
              on: state.subPanel === "style",
            },
            {
              act: "toast",
              msg: "画框已自适应包裹内部 5 个元素",
              icon: "fitBox",
              label: "适应内容",
            },
            { act: "toast", msg: "已从帧 1 开始全屏演示", icon: "play", label: "演示此帧" },
            {
              act: "toggle-subpanel",
              panel: "more",
              icon: "more",
              label: "更多",
              on: state.subPanel === "more",
            },
          ],
        };
    }
  }

  const SCENES = {
    shape: {
      banner:
        "<strong>场景 1 · 选中形状（可点右上「现状痛点」一键对比）：</strong>手机底部主工具岛原位变身「选区操作坞」，每个按钮都有中文名、拇指一步点到且不挡画布；iPad 在对象正上方出带字胶囊条，顶栏主工具岛常驻不消失。",
      pills: [
        "点顶部「现状痛点」直观对比旧版 9 个无字盲盒图标",
        "点画布任意其他元素切换专属操作条",
      ],
    },
    mind: {
      banner:
        "<strong>场景 2 · 思维导图完整对齐桌面端（结构布局 × 风格配色 × 画布避让实时预览）：</strong>不再把导图当单色块！选中<b>中心主题</b>直出「子节点 / 结构布局（4 种缩略图）/ 风格配色（实心·浅底·线框 × 8 套多分支色板）/ 改字」；选中<b>分支节点</b>直出「子节点 / 同级 / 改字 / 关联笔记」；多选同级分支出「概要 / 外框」。点选任意结构或色板缩略图，画布自动避让并<b>实时预览整树变形变色</b>，支持一键「还原」或「确定」单步提交！",
      pills: [
        "切换「结构布局」实时预览 4 种树形",
        "切换「风格配色」预览 8 套多分支色板",
        "分别点中心主题 vs 右侧分支节点看不同工具条",
      ],
    },
    style: {
      banner:
        "<strong>场景 3 · 样式调整不迷路（手机无遮罩半屏卡 / iPad 浮卡与右侧停靠）：</strong>废除旧版点属性切去桌面幽灵浮条的设计。手机立起紧凑暖纸半屏卡，画布对象不被遮挡、实时变色变圆角；iPad 横屏支持一键停靠进右侧纸面。",
      pills: ["切换浅底/实心/线框与圆角实时生效", "iPad 可点面板右上角「停靠右侧」"],
    },
    "doc-arrow": {
      banner:
        "<strong>场景 4 · 文档摘录卡与连线：</strong>选中 PDF/文档卡首要突出陶土橙「打开原文」与「上一页/下一页」；选中画布连线可直接切换「正交线 / 曲线 / 直线」与起止箭头样式。",
      pills: ["点画布中间连线切换为连线操作栏", "点「上一页/下一页」实时翻阅 PDF 卡页码"],
    },
    multi: {
      banner:
        "<strong>场景 5 · 白话「+ 加选」与多选对齐组合：</strong>把神秘的首位多选图标改为明确的「+ 加选」胶囊；开启后画布所有元素右上角浮现 ○ / ● 勾选圆环，点谁加谁，满 2 项立即切出 6 向对齐与组合。",
      pills: ["点击画布上带 ○ 圆环的元素加入或移出多选", "点「对齐排列」查看可视化 6 向对齐网格"],
    },
    "more-lock": {
      banner:
        "<strong>场景 6 · 分组「更多」面板与防误触锁定态：</strong>低频动作收进「更多」，层级（置顶/上移/下移/置底）与翻转做成一目了然的带字方格；锁定元素后工具栏只剩干净的「解锁编辑 + 复制」，不再摆一排失效按钮。",
      pills: ["点「解锁编辑」恢复完整操作条", "查看「更多」面板中的四格层级与翻转"],
    },
    ink: {
      banner:
        "<strong>场景 7 · 带字手写笔盒 & 统一笔迹选区：</strong>笔盒 6 槽全部补上短标签（压感笔 / 等宽笔 / 荧光笔 / 局部擦 / 整笔擦 / 套索），一眼分清两个橡皮；无论用选择工具点选还是套索圈中笔迹，统一出现同一套改色改粗细操作栏。",
      pills: ["切换手写笔盒中的「局部擦 / 整笔擦」", "点击画布右下笔迹块体验统一笔迹选区栏"],
    },
    typing: {
      banner:
        "<strong>场景 8 · 文字编辑键盘暖纸浮岛：</strong>点「改字 / 编辑」进入输入态时，选区条自动收起不挡字，手机键盘上方浮起暖纸格式浮岛（加粗 / 斜体 / 列表 / 待办 + 右端醒目「完成」）。",
      pills: ["点键盘浮岛右端「完成」回到选区浏览态"],
    },
  };

  return { TONES, toneOf, actionsFor, SCENES };
})();

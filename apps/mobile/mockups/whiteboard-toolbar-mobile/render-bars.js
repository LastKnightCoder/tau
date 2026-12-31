/* 顶栏 HUD、手机原位选区坞、带字手写笔盒、非遮罩属性半屏卡/停靠栏与分组「更多」面板 */
window.WbTbBars = (function () {
  const { icon } = window.WbTbIcons;
  const { TONES, toneOf, actionsFor } = window.WbTbData;
  const { renderMindPreviewPanel } = window.WbTbMind;

  function renderStatusBar(isPhone) {
    return `
      <div class="sys-status">
        <span>9:41</span>
        ${isPhone ? '<div class="sys-notch" aria-hidden="true"></div>' : ""}
        <div style="display:flex;gap:6px;font-size:11.5px;"><span>Wi-Fi</span><span>96%</span></div>
      </div>
    `;
  }

  function renderTopHud(state, kind) {
    const isPhone = kind === "phone";
    const isWide = kind === "tablet-land";

    if (isPhone) {
      if (state.typing) {
        return `
          <div class="top-hud">
            <div class="chrome-pill" style="padding:4px 10px;font-size:13px;font-weight:700;">正在编辑文字</div>
            <div class="chrome-pill">
              <button class="chrome-btn" data-act="toast" data-msg="已撤销输入">${icon("undo", 17)}</button>
              <button class="chrome-btn" style="flex-direction:row;gap:4px;width:auto;padding:0 11px;height:32px;background:var(--tau-accent);color:var(--tau-ink-inverse);font-size:12.5px;font-weight:700;" data-act="stop-typing">${icon("check", 15, 2.4)}<span>完成</span></button>
            </div>
          </div>
        `;
      }
      return `
        <div class="top-hud">
          <div class="chrome-pill">
            <button class="chrome-btn" data-act="toast" data-msg="返回白板列表">${icon("back", 19, 2.2)}</button>
            <button class="crumb-btn" data-act="toast" data-msg="打开多页缩略图管理">
              <span>增量同步推演</span><span style="font-size:11px;color:var(--tau-ink-3);font-family:var(--mono);">1/3</span>${icon("chevronDown", 13)}
            </button>
          </div>
          <div class="chrome-pill">
            <button class="chrome-btn" data-act="toast" data-msg="已撤销">${icon("undo", 17)}</button>
            <button class="chrome-btn" data-act="toast" data-msg="已重做">${icon("redo", 17)}</button>
            <button class="chrome-btn" data-act="toast" data-msg="打开画布级菜单（查找/导出/共享）">${icon("more", 18)}</button>
          </div>
        </div>
      `;
    }

    /* iPad 顶栏：即便打开选区样式/右侧属性栏，主工具岛依然常驻不消失！（仅在 legacy 模式复现消失痛点） */
    const legacyHideMain = state.uiMode === "legacy" && state.subPanel === "style";
    const tools = [
      { id: "select", ic: "pointer", label: "选择" },
      { id: "ink", ic: "pen", label: "手写" },
      { id: "note", ic: "type", label: "便签" },
      { id: "shape", ic: "shape", label: "形状" },
      { id: "arrow", ic: "arrow", label: "连线" },
      { id: "mind", ic: "mind", label: "导图" },
    ];

    return `
      <div class="top-hud">
        <div class="chrome-pill">
          <button class="ipad-tool-btn" data-act="toast" data-msg="返回白板列表">${icon("back", 18, 2.2)}<span>返回</span></button>
          <button class="ipad-tool-btn" data-act="toast" data-msg="展开左侧元素大纲">${icon("outline", 17)}<span>大纲</span></button>
          <div class="chrome-sep" style="height:26px;"></div>
          <button class="crumb-btn" data-act="toast" data-msg="切换白板页"><span>增量同步推演</span>${icon("chevronDown", 13)}</button>
        </div>

        ${
          legacyHideMain
            ? `<div class="chrome-pill" style="border-color:var(--tau-danger);color:var(--tau-danger);font-size:12px;font-weight:700;padding:10px 14px;">⚠ 现状：开启属性后顶栏主工具岛被整条隐藏！</div>`
            : `<div class="chrome-pill" role="toolbar" aria-label="画布主工具栏">
              <button class="ipad-tool-btn" data-act="toast" data-msg="已撤销">${icon("undo", 17)}<span>撤销</span></button>
              <button class="ipad-tool-btn" data-act="toast" data-msg="已重做">${icon("redo", 17)}<span>重做</span></button>
              <div class="chrome-sep" style="height:26px;"></div>
              ${tools
                .map(
                  t => `
                <button class="ipad-tool-btn ${state.tool === t.id ? "on" : ""}" data-act="set-tool" data-tool="${t.id}">
                  ${icon(t.ic, 17)}<span>${t.label}</span>
                </button>
              `
                )
                .join("")}
              <button class="ipad-tool-btn insert" data-act="toast" data-msg="打开统一插入面板（文档卡/图片/画框/媒体）">
                ${icon("plus", 18, 2.4)}<span>插入</span>
              </button>
            </div>`
        }

        <div class="chrome-pill">
          <button class="ipad-tool-btn ${state.rightDocked ? "on" : ""}" data-act="toggle-right-dock" title="停靠右侧属性栏">
            ${icon("dockRight", 17)}<span>属性</span>
          </button>
          <button class="ipad-tool-btn" data-act="toast" data-msg="开始画框演示">${icon("play", 16)}<span>演示</span></button>
          <button class="ipad-tool-btn" data-act="toast" data-msg="打开画布级菜单">${icon("more", 17)}<span>菜单</span></button>
        </div>
      </div>
      ${
        !["select", "ink"].includes(state.tool)
          ? `
        <div class="chrome-pill create-hint-pill">
          <span>正在创建「${tools.find(t => t.id === state.tool)?.label || "元素"}」· 点击或拖拽画布放置</span>
          <button class="mini-chip-btn on" data-act="set-tool" data-tool="select">退出</button>
        </div>
      `
          : ""
      }
    `;
  }

  /* 手机底部栏：未选中 = 5 槽主工具岛；选中元素（方案 A）= 原位变身「带中文名的拇指选区坞」 */
  function renderPhoneBottomDock(state) {
    if (state.typing) return "";
    const spec = actionsFor(state);

    if (state.uiMode === "dock" && spec && state.tool === "select") {
      return `
        <div class="phone-bottom-dock" role="toolbar" aria-label="选中元素操作坞">
          <div class="sel-dock-head">
            <span class="sel-kind-badge">
              <i class="sel-kind-dot" style="background:${spec.swatch || "var(--tau-accent)"};"></i>
              <span>${spec.badge}</span>
            </span>
            <div class="sel-head-actions">
              ${
                !spec.locked
                  ? `
                <button class="mini-chip-btn ${state.additiveMode ? "on" : ""}" data-act="toggle-additive">
                  ${icon("multiAdd", 12)}<span>${state.additiveMode ? "加选中" : "+ 加选"}</span>
                </button>
              `
                  : ""
              }
              <button class="mini-chip-btn" data-act="clear-sel">完成</button>
            </div>
          </div>
          <div class="dock-main-row" style="grid-template-columns:repeat(${spec.items.length},minmax(0,1fr));">
            ${spec.items
              .map(
                it => `
              <button class="dock-slot ${it.on ? "on" : ""} ${it.primary ? "primary" : ""} ${it.danger ? "danger" : ""}"
                data-act="${it.act}" ${it.panel ? `data-panel="${it.panel}"` : ""} ${it.msg ? `data-msg="${it.msg}"` : ""}>
                ${it.swatch ? `<span class="swatch-ring" style="width:18px;height:18px;background:${it.swatch};"></span>` : icon(it.icon, 18)}
                <span>${it.label}</span>
              </button>
            `
              )
              .join("")}
          </div>
        </div>
      `;
    }

    return `
      <div class="phone-bottom-dock" role="toolbar" aria-label="移动端主工具岛">
        <div class="dock-main-row">
          <button class="dock-slot ${state.tool === "select" ? "on" : ""}" data-act="set-tool" data-tool="select">${icon("pointer", 18)}<span>选择</span></button>
          <button class="dock-slot ${state.tool === "ink" ? "on" : ""}" data-act="set-tool" data-tool="${state.tool === "ink" ? "select" : "ink"}">${icon("pen", 18)}<span>手写</span></button>
          <button class="dock-slot insert-slot" data-act="toast" data-msg="打开统一插入面板（+）" aria-label="插入元素">${icon("plus", 21, 2.5)}</button>
          <button class="dock-slot" data-act="toast" data-msg="打开元素大纲抽屉">${icon("outline", 18)}<span>大纲</span></button>
          <button class="dock-slot" data-act="toast" data-msg="已适配全貌 100%"><span style="font-size:11.5px;font-weight:700;">100%</span><span>适配</span></button>
        </div>
      </div>
    `;
  }

  /* 带短标签的手写笔盒：一眼分清压感笔/等宽笔/荧光笔/局部擦/整笔擦/套索 */
  function renderInkTray(state) {
    if (state.tool !== "ink" || state.typing) return "";
    const slots = [
      { id: "pen", ic: "pen", label: "压感笔" },
      { id: "mono", ic: "pencil", label: "等宽笔" },
      { id: "high", ic: "highlighter", label: "荧光笔" },
      { id: "partial", ic: "eraser", label: "局部擦" },
      { id: "whole", ic: "eraser", label: "整笔擦" },
      { id: "lasso", ic: "lasso", label: "套索" },
    ];
    return `
      <div class="ink-tray" role="toolbar" aria-label="手写笔盒">
        <div class="ink-slot-row">
          ${slots
            .map(
              s => `
            <button class="ink-slot-btn ${state.inkTool === s.id ? "on" : ""}" data-act="set-ink-tool" data-ink="${s.id}">
              ${icon(s.ic, 17)}<span>${s.label}</span>
            </button>
          `
            )
            .join("")}
        </div>
        <div class="ink-slot-row" style="padding:2px 4px;gap:8px;">
          <div style="display:flex;gap:7px;align-items:center;">
            ${TONES.slice(0, 5)
              .map(
                c => `
              <button class="swatch-dot ${state.elements["ink-1"].tone === c.id ? "on" : ""}"
                style="background:${c.solid};" data-act="set-ink-tone" data-tone="${c.id}" title="${c.label}"></button>
            `
              )
              .join("")}
          </div>
          <div class="chrome-sep"></div>
          <button class="mini-chip-btn" data-act="set-tool" data-tool="select">收起手写</button>
        </div>
      </div>
    `;
  }

  function inspectorBody(state) {
    if (!state.selectedIds.length) {
      return `<div style="font-size:12px;color:var(--tau-ink-3);padding:12px 0;">点击画布任意元素即可调整其专属外观与层级。</div>`;
    }
    if (state.subPanel === "mind-layout" || state.subPanel === "mind-theme") {
      return renderMindPreviewPanel(state, state.subPanel);
    }
    const firstId = state.selectedIds[0];
    const isMindSel = firstId.startsWith("mind-");
    if (isMindSel && state.subPanel === "more") {
      const bNode = state.mind.nodes.find(n => n.id === firstId);
      return `
        ${
          firstId !== "mind-root"
            ? `
          <div class="field-block">
            <div class="field-label"><span>整棵导图结构与主题（子节点也可直达）</span></div>
            <div class="grid-2">
              <button class="tile-btn" data-act="toggle-subpanel" data-panel="mind-layout">${icon("mind", 16)}<span>结构布局</span></button>
              <button class="tile-btn" data-act="toggle-subpanel" data-panel="mind-theme">${icon("palette", 16)}<span>风格配色</span></button>
            </div>
          </div>
        `
            : ""
        }
        <div class="field-block">
          <div class="field-label"><span>导图结构与关系（对齐桌面端右键菜单）</span></div>
          <div class="grid-3">
            ${bNode ? `<button class="tile-btn ${bNode.collapsed ? "on" : ""}" data-act="mind-toggle-fold">${icon("collapse", 16)}<span>${bNode.collapsed ? "展开子级" : "收起子级"}</span></button>` : `<button class="tile-btn" data-act="toast" data-msg="已展开全部层级">${icon("collapse", 16)}<span>全部展开</span></button>`}
            <button class="tile-btn" data-act="toast" data-msg="点击目标节点建立跨分支联系线">${icon("link", 16)}<span>添加联系线</span></button>
            <button class="tile-btn ${state.mind.hasSummary ? "on" : ""}" data-act="mind-toggle-summary">${icon("childNode", 16)}<span>概要</span></button>
            <button class="tile-btn ${state.mind.hasBoundary ? "on" : ""}" data-act="mind-toggle-boundary">${icon("fitBox", 16)}<span>外框</span></button>
            <button class="tile-btn" data-act="toggle-sketch">${icon("sparkles", 16)}<span>画风·${state.sketch ? "手绘" : "普通"}</span></button>
            <button class="tile-btn" data-act="toast" data-msg="已按当前结构重新紧凑排版">${icon("rotate", 16)}<span>重新布局</span></button>
          </div>
        </div>
        <button class="menu-row-btn danger" data-act="delete-sel">${icon("trash", 16)}<span>${firstId === "mind-root" ? "删除整张导图" : "删除此分支节点"}</span></button>
      `;
    }
    if (isMindSel && !state.subPanel) {
      return renderMindPreviewPanel(state, "mind-theme");
    }
    if (state.subPanel === "align" || (state.selectedIds.length > 1 && !isMindSel)) {
      const aligns = [
        ["alignLeft", "左对齐"],
        ["alignCenterH", "水平居中"],
        ["alignRight", "右对齐"],
        ["alignTop", "顶对齐"],
        ["alignCenterV", "垂直居中"],
        ["alignBottom", "底对齐"],
      ];
      return `
        <div class="field-block">
          <div class="field-label"><span>6 向对齐（已选 ${state.selectedIds.length} 项）</span></div>
          <div class="grid-3">
            ${aligns.map(([ic, lb]) => `<button class="tile-btn" data-act="toast" data-msg="已执行「${lb}」">${icon(ic, 17)}<span>${lb}</span></button>`).join("")}
          </div>
        </div>
        <div class="field-block">
          <div class="field-label"><span>等距分布与尺寸匹配</span></div>
          <div class="grid-2">
            <button class="tile-btn" data-act="toast" data-msg="已横向等距分布">${icon("distributeH", 17)}<span>横向均分</span></button>
            <button class="tile-btn" data-act="toast" data-msg="已纵向等距分布">${icon("distributeV", 17)}<span>纵向均分</span></button>
          </div>
        </div>
      `;
    }

    const first = state.elements[state.selectedIds[0]];
    if (state.subPanel === "more") {
      return `
        <div class="field-block">
          <div class="field-label"><span>层级顺序（告别猜两个叠方框图标）</span></div>
          <div class="grid-4">
            <button class="tile-btn" data-act="toast" data-msg="已移到最前">${icon("toFront", 16)}<span>置顶</span></button>
            <button class="tile-btn" data-act="toast" data-msg="已上移一层">${icon("layerUp", 16)}<span>上移</span></button>
            <button class="tile-btn" data-act="toast" data-msg="已下移一层">${icon("layerDown", 16)}<span>下移</span></button>
            <button class="tile-btn" data-act="toast" data-msg="已移到最后">${icon("toBack", 16)}<span>置底</span></button>
          </div>
        </div>
        <div class="field-block">
          <div class="field-label"><span>翻转与编辑</span></div>
          <div class="grid-2">
            <button class="tile-btn" data-act="toast" data-msg="已水平翻转">${icon("flipH", 16)}<span>水平翻转</span></button>
            <button class="tile-btn" data-act="toast" data-msg="已垂直翻转">${icon("flipV", 16)}<span>垂直翻转</span></button>
          </div>
          <button class="menu-row-btn" data-act="toggle-lock">${icon("lock", 16)}<span>锁定位置与文字（防误触）</span></button>
          <button class="menu-row-btn" data-act="toast" data-msg="已复制当前对象样式">${icon("palette", 16)}<span>复制样式 / 粘贴样式</span></button>
          ${first.kind === "frame" ? `<button class="menu-row-btn" data-act="toast" data-msg="已解散画框并保留内部元素">${icon("ungroup", 16)}<span>解散画框（保留内部对象）</span></button>` : ""}
          <button class="menu-row-btn danger" data-act="delete-sel">${icon("trash", 16)}<span>删除此对象</span></button>
        </div>
      `;
    }

    /* 默认「样式」面板：色板 + 填充模式 + 圆角/粗细 + 手绘风开关 */
    return `
      <div class="field-block">
        <div class="field-label"><span>主题配色</span><span>${toneOf(first.tone).label}</span></div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;padding:2px 0;">
          ${TONES.map(
            c => `
            <button class="swatch-dot ${first.tone === c.id ? "on" : ""}" style="width:26px;height:26px;background:${c.solid};"
              data-act="set-el-tone" data-tone="${c.id}"></button>
          `
          ).join("")}
        </div>
      </div>
      ${
        first.kind === "shape"
          ? `
        <div class="field-block">
          <div class="field-label"><span>填充方式</span></div>
          <div class="seg-row">
            ${[
              ["soft", "浅底"],
              ["solid", "实心"],
              ["outline", "线框"],
            ]
              .map(
                ([v, lb]) => `
              <button class="seg-opt ${first.fillMode === v ? "on" : ""}" data-act="set-fill-mode" data-val="${v}">${lb}</button>
            `
              )
              .join("")}
          </div>
        </div>
        <div class="field-block">
          <div class="field-label"><span>圆角弧度</span><span>${first.radius}px</span></div>
          <div class="seg-row">
            ${[
              [2, "直角"],
              [12, "圆角"],
              [24, "胶囊"],
            ]
              .map(
                ([v, lb]) => `
              <button class="seg-opt ${first.radius === v ? "on" : ""}" data-act="set-radius" data-val="${v}">${lb}</button>
            `
              )
              .join("")}
          </div>
        </div>
      `
          : ""
      }
      ${
        first.kind === "note"
          ? `
        <div class="field-block">
          <div class="field-label"><span>便签底板形态</span></div>
          <div class="seg-row">
            ${[
              ["tinted", "柔色卡"],
              ["band", "顶部色带"],
              ["plain", "纯白纸"],
            ]
              .map(
                ([v, lb]) => `
              <button class="seg-opt ${first.variant === v ? "on" : ""}" data-act="set-note-var" data-val="${v}">${lb}</button>
            `
              )
              .join("")}
          </div>
        </div>
      `
          : ""
      }
      <button class="menu-row-btn" data-act="toggle-sketch" style="justify-content:space-between;">
        <span style="display:inline-flex;align-items:center;gap:7px;">${icon("sparkles", 15)}手绘线条风格</span>
        <span style="font-size:11.5px;color:var(--tau-accent-text);">${state.sketch ? "已开启" : "标准"}</span>
      </button>
    `;
  }

  function renderSubPanel(state, kind) {
    const isWide = kind === "tablet-land";
    if (isWide && state.rightDocked) return "";
    if (!state.subPanel || !state.selectedIds.length || state.uiMode === "legacy") return "";
    const isMindPreview = state.subPanel === "mind-layout" || state.subPanel === "mind-theme";
    const title =
      state.subPanel === "mind-layout"
        ? "导图结构布局 · 实时预览"
        : state.subPanel === "mind-theme"
          ? "导图风格与多分支配色 · 实时预览"
          : state.subPanel === "more"
            ? "更多操作"
            : state.subPanel === "align"
              ? "多选对齐与分布"
              : "对象样式（实时预览）";
    return `
      <div class="half-sheet" role="dialog" aria-label="${title}">
        <div class="panel-head">
          <div style="display:flex;gap:4px;align-items:center;">
            <h4>${title}</h4>
            ${
              isMindPreview
                ? `
              <div style="display:inline-flex;gap:3px;margin-left:4px;">
                <button class="mini-chip-btn ${state.subPanel === "mind-layout" ? "on" : ""}" data-act="switch-mind-tab" data-panel="mind-layout">结构</button>
                <button class="mini-chip-btn ${state.subPanel === "mind-theme" ? "on" : ""}" data-act="switch-mind-tab" data-panel="mind-theme">配色</button>
              </div>
            `
                : ""
            }
          </div>
          <div style="display:flex;gap:4px;align-items:center;">
            ${isMindPreview && state.mind.preview ? `<button class="mini-chip-btn on" data-act="mind-apply-preview">确定应用</button>` : ""}
            ${isWide ? `<button class="mini-chip-btn" data-act="toggle-right-dock">${icon("dockRight", 12)}停靠右侧</button>` : ""}
            <button class="chrome-btn" style="width:28px;height:28px;" data-act="close-subpanel">${icon("x", 16)}</button>
          </div>
        </div>
        <div class="panel-body">${inspectorBody(state)}</div>
      </div>
    `;
  }

  function renderDockedInspector(state) {
    return `
      <aside class="dock-inspector" aria-label="停靠属性栏">
        <div class="panel-head">
          <h4>选区属性 · 纸内停靠</h4>
          <button class="chrome-btn" style="width:28px;height:28px;" data-act="toggle-right-dock">${icon("x", 16)}</button>
        </div>
        <div class="panel-body">${inspectorBody(state)}</div>
      </aside>
    `;
  }

  function renderPhoneKeyboard(state) {
    if (!state.typing) return "";
    return `
      <div class="kb-wrap">
        <div class="kb-float-island">
          <button class="chrome-btn" style="width:34px;height:34px;" data-act="toast" data-msg="切换加粗">${icon("bold", 16)}</button>
          <button class="chrome-btn" style="width:34px;height:34px;" data-act="toast" data-msg="切换斜体">${icon("italic", 16)}</button>
          <button class="chrome-btn" style="width:34px;height:34px;" data-act="toast" data-msg="无序列表">${icon("list", 16)}</button>
          <button class="chrome-btn" style="width:34px;height:34px;" data-act="toast" data-msg="待办清单">${icon("todo", 16)}</button>
          <div style="flex:1;"></div>
          <button class="chrome-btn" style="flex-direction:row;gap:4px;width:auto;height:30px;padding:0 11px;background:var(--tau-accent);color:var(--tau-ink-inverse);font-size:12px;font-weight:700;" data-act="stop-typing">${icon("check", 14, 2.5)}<span>完成</span></button>
        </div>
        <div class="kb-grid" aria-hidden="true">
          <div class="kb-row">${"QWERTYUIOP"
            .split("")
            .map(k => `<span class="kb-key">${k}</span>`)
            .join("")}</div>
          <div class="kb-row">${"ASDFGHJKL"
            .split("")
            .map(k => `<span class="kb-key">${k}</span>`)
            .join("")}</div>
          <div class="kb-row">${"ZXCVBNM"
            .split("")
            .map(k => `<span class="kb-key">${k}</span>`)
            .join("")}</div>
        </div>
      </div>
    `;
  }

  return {
    renderStatusBar,
    renderTopHud,
    renderPhoneBottomDock,
    renderInkTray,
    renderSubPanel,
    renderDockedInspector,
    renderPhoneKeyboard,
  };
})();

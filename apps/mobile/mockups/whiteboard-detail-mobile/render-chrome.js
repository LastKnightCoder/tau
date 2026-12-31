/* 白板详情页 Chrome 渲染器：
 * - 手机：极简单行顶栏 + 底部 5 槽悬浮工具岛 + 可展开手写笔托盘 + 文字键盘工具条
 * - iPad：单层三段式悬浮顶栏（永不双层堆叠）+ 纸内停靠大纲/属性栏 + 左下浮条 SheetBar + 右下缩放条
 * - 通用：查找浮条、演示 HUD、专注模式退出胶囊
 */
window.WbdChrome = (function () {
  const { icon } = window.WbdIcons;
  const { INK_COLORS, OUTLINE_ITEMS, colorCss } = window.WbdData;

  function renderStatusBar(kind) {
    const isPhone = kind === "phone";
    return `
      <div class="sys-status">
        <span>9:41</span>
        ${isPhone ? '<div class="sys-notch" aria-hidden="true"></div>' : ""}
        <div class="sys-icons"><span>5G</span><span>Wi-Fi</span><span>94%</span></div>
      </div>
    `;
  }

  function renderInkTray(state, kind) {
    if (state.tool !== "ink" || state.presenting || state.typing) return "";
    const isPhone = kind === "phone";
    const penButtons = [
      { id: "pen", ic: "pen", label: "钢笔" },
      { id: "pencil", ic: "pencil", label: "铅笔" },
      { id: "highlighter", ic: "highlighter", label: "荧光笔" },
      { id: "eraser-part", ic: "eraser", label: "局部擦" },
      { id: "eraser-whole", ic: "eraser", label: "整笔擦" },
      { id: "lasso", ic: "lasso", label: "套索" },
    ];
    const isDrawing = ["pen", "pencil", "highlighter"].includes(state.ink.mode);

    const penHtml = penButtons
      .map(
        p => `
      <button class="pen-btn ${state.ink.mode === p.id ? "on" : ""}"
        data-act="set-ink-mode" data-ink-mode="${p.id}" title="${p.label}">
        ${icon(p.ic, 17)}
        ${
          ["pen", "pencil", "highlighter"].includes(p.id)
            ? `<span class="pen-color-bar" style="background:${colorCss(state.ink.color)};opacity:${p.id === "highlighter" ? 0.55 : 1};"></span>`
            : p.id === "eraser-part"
              ? `<span class="pen-color-bar" style="background:linear-gradient(90deg,currentColor 35%,transparent 35% 65%,currentColor 65%);height:2px;"></span>`
              : p.id === "eraser-whole"
                ? `<span class="pen-color-bar" style="background:currentColor;height:2px;"></span>`
                : ""
        }
      </button>
    `
      )
      .join("");

    const swatchHtml = isDrawing
      ? INK_COLORS.slice(0, 4)
          .map(
            c => `
        <button class="swatch-btn ${state.ink.color === c.id ? "on" : ""}"
          style="background:${c.css};" title="${c.label}"
          data-act="set-ink-color" data-color="${c.id}"></button>
      `
          )
          .join("")
      : "";

    const widths = [2, 3.5, 6];
    const widthHtml = isDrawing
      ? widths
          .map(
            (w, idx) => `
        <button class="width-btn ${Math.abs(state.ink.width - w) < 0.6 ? "on" : ""}"
          data-act="set-ink-width" data-width="${w}" title="${w}px">
          <span style="width:${6 + idx * 3}px;height:${6 + idx * 3}px;border-radius:50%;background:currentColor;"></span>
        </button>
      `
          )
          .join("")
      : "";

    const settingsBtn = `
      <button class="chrome-btn" style="width:32px;height:32px;" data-act="open-panel" data-panel="brush" title="笔刷与防误触设置">
        ${icon("sliders", 15)}
      </button>
    `;

    if (isPhone) {
      return `
        <div class="chrome-pill ink-tray" role="toolbar" aria-label="手写笔工具">
          <div class="ink-tray-row">${penHtml}</div>
          <div class="ink-tray-row" style="gap:7px;padding:2px 4px;">
            ${swatchHtml}
            ${isDrawing ? '<div class="chrome-sep"></div>' : ""}
            ${widthHtml}
            <div style="flex:1;"></div>
            ${settingsBtn}
            <button class="chrome-btn" style="width:30px;height:30px;" data-act="set-tool" data-tool="select" title="退出手写">${icon("x", 15)}</button>
          </div>
        </div>
      `;
    }

    return `
      <div class="chrome-pill ink-tray" role="toolbar" aria-label="手写笔工具">
        ${penHtml}
        ${isDrawing ? `<div class="chrome-sep"></div><div class="ink-tray-row" style="gap:7px;padding:0 4px;">${swatchHtml}</div>` : ""}
        ${isDrawing ? `<div class="chrome-sep"></div><div class="ink-tray-row">${widthHtml}</div>` : ""}
        <div class="chrome-sep"></div>
        ${settingsBtn}
      </div>
    `;
  }

  function renderTopHud(state, kind) {
    if (state.presenting) return "";
    if (state.focusMode) {
      return `
        <button class="chrome-pill focus-exit-pill" data-act="toggle-focus">
          ${icon("minimize", 15)}
          <span>退出专注</span>
        </button>
      `;
    }

    const isPhone = kind === "phone";
    const activePageIdx = state.pages.findIndex(p => p.id === state.activePageId);
    const activePage = state.pages[activePageIdx] || state.pages[0];

    if (isPhone) {
      if (state.typing) {
        return `
          <div class="top-hud">
            <div class="chrome-pill" style="padding:4px 10px;">
              <span style="font-size:13.5px;font-weight:700;">编辑文字</span>
            </div>
            <div class="chrome-pill">
              <button class="chrome-btn" data-act="toast" data-msg="已撤销文字输入">${icon("undo", 17)}</button>
              <button class="chrome-btn accent-solid" style="width:auto;padding:0 12px;gap:4px;font-size:13px;font-weight:700;" data-act="finish-typing">
                ${icon("check", 16, 2.4)}<span>完成</span>
              </button>
            </div>
          </div>
        `;
      }

      return `
        <div class="top-hud">
          <div class="chrome-pill">
            <button class="chrome-btn" data-act="toast" data-msg="返回白板列表" aria-label="返回">${icon("back", 19, 2.2)}</button>
            <button class="crumb-btn" data-act="open-panel" data-panel="pages">
              <span class="crumb-name">${activePage.title}</span>
              ${state.pages.length > 1 ? `<span class="crumb-page-badge">${activePageIdx + 1}/${state.pages.length}</span>` : ""}
              ${icon("chevronDown", 14)}
            </button>
          </div>
          <div class="chrome-pill">
            ${
              state.collabActive
                ? `<button class="collab-pill-btn" data-act="open-panel" data-panel="collab"><i class="collab-dot"></i>3人</button>`
                : ""
            }
            <button class="chrome-btn" data-act="toast" data-msg="已撤销上一步" title="撤销">${icon("undo", 17)}</button>
            <button class="chrome-btn" data-act="toast" data-msg="已重做" title="重做">${icon("redo", 17)}</button>
            <button class="chrome-btn" data-act="open-panel" data-panel="menu" title="白板菜单">${icon("more", 18)}</button>
          </div>
        </div>
      `;
    }

    // iPad 竖屏 / 横屏：单层三段式悬浮顶栏（左面包屑+大纲开关 · 中工具岛 · 右协作/演示/专注/更多）
    const historyBtns = `
      <button class="chrome-btn" data-act="toast" data-msg="已撤销上一步" title="撤销">${icon("undo", 18)}</button>
      <button class="chrome-btn" data-act="toast" data-msg="已重做" title="重做">${icon("redo", 18)}</button>
    `;
    const coreTools = `
      <button class="chrome-btn ${state.tool === "select" ? "on" : ""}" data-act="set-tool" data-tool="select" title="选择（双指随时缩放平移）">${icon("pointer", 18)}</button>
      <button class="chrome-btn ${state.tool === "ink" ? "on" : ""}" data-act="toggle-ink" title="Apple Pencil 手写模式">
        ${icon("pen", 18)}
        <span class="pen-color-bar" style="background:${colorCss(state.ink.color)};bottom:4px;"></span>
      </button>
      <button class="chrome-btn ${state.tool === "text" ? "on" : ""}" data-act="set-tool" data-tool="text" title="文字">${icon("type", 18)}</button>
      <button class="chrome-btn ${state.tool === "shape" ? "on" : ""}" data-act="set-tool" data-tool="shape" title="形状">${icon("shape", 18)}</button>
      <button class="chrome-btn ${state.tool === "arrow" ? "on" : ""}" data-act="set-tool" data-tool="arrow" title="连线">${icon("arrow", 18)}</button>
      <button class="chrome-btn ${state.tool === "mind" ? "on" : ""}" data-act="set-tool" data-tool="mind" title="思维导图">${icon("mind", 18)}</button>
      <button class="chrome-btn accent-soft" data-act="open-panel" data-panel="insert" title="插入文档卡、图片、画框、媒体等">${icon("plus", 19, 2.3)}</button>
    `;

    return `
      <div class="top-hud">
        <div class="chrome-pill">
          <button class="chrome-btn" data-act="toast" data-msg="返回白板列表" title="返回">${icon("back", 19, 2.2)}</button>
          <button class="chrome-btn ${state.leftOutline ? "on" : ""}" data-act="toggle-outline" title="元素大纲（停靠侧栏）">${icon("outline", 18)}</button>
          <div class="chrome-sep"></div>
          <button class="crumb-btn" data-act="open-panel" data-panel="pages">
            <span class="crumb-name">增量同步协议推演</span>
            ${icon("chevronDown", 14)}
          </button>
        </div>

        <div class="chrome-pill" role="toolbar" aria-label="画布工具">
          ${state.ink.leftHanded ? `${coreTools}<div class="chrome-sep"></div>${historyBtns}` : `${historyBtns}<div class="chrome-sep"></div>${coreTools}`}
        </div>

        <div class="chrome-pill">
          ${
            state.collabActive
              ? `<button class="collab-pill-btn" data-act="open-panel" data-panel="collab"><i class="collab-dot"></i>协作 · 3人</button>`
              : `<button class="chrome-btn" data-act="open-panel" data-panel="collab" title="发起共享">${icon("users", 18)}</button>`
          }
          <button class="chrome-btn" data-act="toggle-present" title="开始演示">${icon("play", 17)}</button>
          <button class="chrome-btn" data-act="toggle-focus" title="专注画布模式">${icon("maximize", 17)}</button>
          <button class="chrome-btn" data-act="open-panel" data-panel="menu" title="更多设置与导出">${icon("more", 18)}</button>
        </div>
      </div>
    `;
  }

  function renderPhoneBottomDock(state) {
    if (state.focusMode || state.presenting || state.typing) return "";
    return `
      <div class="chrome-pill phone-bottom-dock" role="toolbar" aria-label="移动端主工具">
        <button class="dock-slot ${state.tool === "select" ? "on" : ""}" data-act="set-tool" data-tool="select">
          ${icon("pointer", 18)}<span>选择</span>
        </button>
        <button class="dock-slot ${state.tool === "ink" ? "on" : ""}" data-act="toggle-ink">
          ${icon("pen", 18)}<span>手写</span>
          <span class="pen-color-bar" style="background:${colorCss(state.ink.color)};bottom:2px;width:14px;"></span>
        </button>
        <button class="dock-slot insert-slot" data-act="open-panel" data-panel="insert" aria-label="插入元素">
          ${icon("plus", 21, 2.4)}
        </button>
        <button class="dock-slot ${state.overlay === "outline" ? "on" : ""}" data-act="toggle-outline">
          ${icon("outline", 18)}<span>大纲</span>
        </button>
        <button class="dock-slot" data-act="fit-zoom" title="适配全貌">
          <span style="font-size:12px;font-weight:700;font-variant-numeric:tabular-nums;">${state.zoom}%</span>
          <span>适配</span>
        </button>
      </div>
    `;
  }

  function renderIpadBottomChrome(state) {
    if (state.focusMode || state.presenting) return "";
    const sheetBar =
      state.pages.length > 1
        ? `
        <div class="chrome-pill ipad-sheet-bar scroll-x" role="tablist" aria-label="画布页签">
          ${state.pages
            .map(
              p => `
            <button class="sheet-tab-btn ${p.id === state.activePageId ? "on" : ""}"
              data-act="switch-page" data-page-id="${p.id}">
              ${p.title}
            </button>
          `
            )
            .join("")}
          <div class="chrome-sep"></div>
          <button class="chrome-btn" style="width:32px;height:32px;" data-act="add-page" title="新建页面">${icon("plus", 16)}</button>
          <button class="chrome-btn" style="width:32px;height:32px;" data-act="open-panel" data-panel="pages" title="管理全部页面">${icon("grid", 15)}</button>
        </div>
      `
        : "";

    const zoomBar = `
      <div class="chrome-pill ipad-zoom-bar">
        <button class="chrome-btn" style="width:32px;height:32px;" data-act="zoom-step" data-delta="-15" title="缩小">${icon("minus", 15)}</button>
        <button class="zoom-pct-btn" data-act="fit-zoom" title="适配全貌">${state.zoom}%</button>
        <button class="chrome-btn" style="width:32px;height:32px;" data-act="zoom-step" data-delta="15" title="放大">${icon("plus", 15)}</button>
        <div class="chrome-sep"></div>
        <button class="chrome-btn ${state.findOpen ? "on" : ""}" style="width:32px;height:32px;" data-act="toggle-find" title="查找本页文字">${icon("search", 15)}</button>
      </div>
    `;
    return sheetBar + zoomBar;
  }

  function renderDockedOutline(state) {
    return `
      <aside class="dock-panel left" aria-label="元素大纲">
        <div class="dock-panel-head">
          <h4>元素大纲</h4>
          <button class="icon-btn" data-act="toggle-outline" aria-label="收起">${icon("x", 16)}</button>
        </div>
        <div class="dock-panel-body scroll-y">
          ${OUTLINE_ITEMS.map(
            item => `
            <button class="outline-item ${state.selectedId === item.id ? "on" : ""}"
              data-act="select-el" data-el-id="${item.id}">
              ${icon(item.icon, 16)}
              <div style="flex:1;min-width:0;">
                <div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${item.title}</div>
                <div style="font-size:11px;color:var(--tau-ink-3);font-weight:500;">${item.meta}</div>
              </div>
            </button>
          `
          ).join("")}
        </div>
      </aside>
    `;
  }

  function renderDockedProperties(state) {
    const selected = OUTLINE_ITEMS.find(i => i.id === state.selectedId) || OUTLINE_ITEMS[1];
    return `
      <aside class="dock-panel right" aria-label="选区属性">
        <div class="dock-panel-head">
          <h4>选区属性</h4>
          <button class="icon-btn" data-act="toggle-properties" aria-label="关闭">${icon("x", 16)}</button>
        </div>
        <div class="dock-panel-body scroll-y">
          <div class="prop-card">
            <div style="font-size:13px;font-weight:700;">${selected.title}</div>
            <div class="prop-row"><span>类型</span><strong>${selected.meta}</strong></div>
          </div>

          <div class="prop-card">
            <div class="prop-row"><span>强调配色</span></div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              ${INK_COLORS.map(
                c => `
                <button class="swatch-btn ${state.elTone === c.id ? "on" : ""}"
                  style="background:${c.css};width:26px;height:26px;"
                  data-act="set-el-tone" data-tone="${c.id}" title="${c.label}"></button>
              `
              ).join("")}
            </div>
          </div>

          <div class="prop-card">
            <div class="prop-row">
              <span>手绘线条风格</span>
              <button class="switch-pill ${state.sketchMode ? "on" : ""}" data-act="toggle-sketch" aria-label="切换手绘风格"></button>
            </div>
            <div class="prop-row">
              <span>自动对齐参考线</span>
              <button class="switch-pill on" data-act="toast" data-msg="已开启智能对齐参考线"></button>
            </div>
          </div>

          <div class="prop-card">
            <button class="action-row" style="min-height:36px;" data-act="toast" data-msg="已移到最前">
              ${icon("copy", 15)}<span>复制一份</span>
            </button>
            <button class="action-row" style="min-height:36px;color:var(--tau-danger);" data-act="delete-selected">
              ${icon("trash", 15)}<span>删除对象</span>
            </button>
          </div>
        </div>
      </aside>
    `;
  }

  function renderFindBar(state) {
    if (!state.findOpen || state.presenting || state.focusMode) return "";
    return `
      <div class="chrome-pill find-pill" role="search">
        ${icon("search", 15)}
        <input type="search" data-role="find" value="${state.findQuery}" placeholder="查找本页文字" />
        <span style="font-size:12px;color:var(--tau-ink-3);font-variant-numeric:tabular-nums;">2/4</span>
        <button class="chrome-btn" style="width:28px;height:28px;" data-act="toast" data-msg="已定位上一处匹配">${icon("chevronLeft", 15)}</button>
        <button class="chrome-btn" style="width:28px;height:28px;" data-act="toast" data-msg="已定位下一处匹配">${icon("chevronRight", 15)}</button>
        <button class="chrome-btn" style="width:28px;height:28px;" data-act="toggle-find">${icon("x", 15)}</button>
      </div>
    `;
  }

  function renderPresentHud(state) {
    if (!state.presenting) return "";
    const slides = ["帧 1 · 核心同步边界", "帧 2 · 冲突收口", "帧 3 · 移动端离线稿"];
    const idx = Math.max(0, Math.min(slides.length - 1, state.slideIndex));
    return `
      <div class="chrome-pill present-hud" role="region" aria-label="演示控制">
        <button class="chrome-btn" style="width:34px;height:34px;" data-act="slide-step" data-delta="-1" ${idx === 0 ? "disabled" : ""}>${icon("chevronLeft", 18)}</button>
        <span class="present-label">${idx + 1} / ${slides.length} · ${slides[idx]}</span>
        <button class="chrome-btn" style="width:34px;height:34px;" data-act="slide-step" data-delta="1" ${idx === slides.length - 1 ? "disabled" : ""}>${icon("chevronRight", 18)}</button>
        <div class="chrome-sep"></div>
        <button class="sel-text-btn" style="color:var(--tau-accent-text);" data-act="toggle-present">退出演示</button>
      </div>
    `;
  }

  function renderPhoneKeyboard(state) {
    if (!state.typing) return "";
    return `
      <div class="kb-mock">
        <div class="kb-toolbar">
          <button class="chrome-btn" style="width:34px;height:34px;" data-act="toast" data-msg="切换加粗">${icon("bold", 16)}</button>
          <button class="chrome-btn" style="width:34px;height:34px;" data-act="toast" data-msg="切换斜体">${icon("italic", 16)}</button>
          <button class="chrome-btn" style="width:34px;height:34px;" data-act="toast" data-msg="切换列表">${icon("list", 16)}</button>
          <button class="chrome-btn" style="width:34px;height:34px;" data-act="toast" data-msg="行内代码">${icon("code", 16)}</button>
          <div style="flex:1;"></div>
          <button class="sel-text-btn" style="color:var(--tau-accent-text);" data-act="finish-typing">收起键盘</button>
        </div>
        <div class="kb-keys" aria-hidden="true">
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
    renderInkTray,
    renderPhoneBottomDock,
    renderIpadBottomChrome,
    renderDockedOutline,
    renderDockedProperties,
    renderFindBar,
    renderPresentHud,
    renderPhoneKeyboard,
  };
})();

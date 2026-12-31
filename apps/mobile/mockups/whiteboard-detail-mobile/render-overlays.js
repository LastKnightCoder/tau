/* 白板详情页浮层渲染器（手机 BottomSheet ↔ iPad 居中卡片）
 * 覆盖：统一插入面板 (+)、2 列可视化页面管理、笔刷与防误触设置、精简白板菜单 (⋯)、协作与共享、手机端大纲与属性
 */
window.WbdOverlays = (function () {
  const { icon } = window.WbdIcons;
  const { INK_COLORS, INSERT_GROUPS, OUTLINE_ITEMS, COLLAB_MEMBERS, colorCss } = window.WbdData;

  function wrap(title, subtitle, bodyHtml, extraClass = "") {
    return `
      <div class="overlay-root open">
        <div class="overlay-scrim" data-act="close-overlay"></div>
        <div class="sheet-panel ${extraClass}" role="dialog" aria-modal="true">
          <div class="sheet-handle"></div>
          <div class="sheet-head">
            <div class="sheet-head-title">
              <h3>${title}</h3>
              ${subtitle ? `<div class="sheet-head-sub">${subtitle}</div>` : ""}
            </div>
            <button class="icon-btn" data-act="close-overlay" aria-label="关闭">${icon("x", 18)}</button>
          </div>
          <div class="sheet-body scroll-y">${bodyHtml}</div>
        </div>
      </div>
    `;
  }

  function renderInsertSheet() {
    return wrap(
      "插入到画布",
      "所有创建与引用入口收敛于此，不再散落在两个 ⋯ 菜单里",
      INSERT_GROUPS.map(
        g => `
        <div>
          <div class="group-title">${g.title}</div>
          <div class="insert-grid">
            ${g.items
              .map(
                it => `
              <button class="insert-tile" data-act="insert-item" data-label="${it.label}">
                <span class="insert-tile-ic" style="background:${it.soft};color:${it.tone};">
                  ${icon(it.icon, 19)}
                </span>
                <span>${it.label}</span>
              </button>
            `
              )
              .join("")}
          </div>
        </div>
      `
      ).join(""),
      "mode-wide"
    );
  }

  function renderPagesSheet(state) {
    const miniSvg = idx => {
      if (idx === 0) {
        return `<svg viewBox="0 0 160 100" style="width:100%;height:100%;">
          <rect x="14" y="18" width="54" height="42" rx="6" fill="var(--tau-bg-surface)" stroke="var(--tau-line-1)" stroke-width="1.2"/>
          <rect x="86" y="16" width="58" height="26" rx="6" fill="var(--tau-tag-1-soft)" stroke="var(--tau-tag-1)" stroke-width="1.2"/>
          <rect x="86" y="54" width="58" height="26" rx="6" fill="var(--tau-accent-soft)" stroke="var(--tau-accent)" stroke-width="1.2"/>
          <path d="M 68 38 L 86 28 M 68 42 L 86 66" stroke="var(--tau-ink-2)" stroke-width="1.3"/>
        </svg>`;
      }
      if (idx === 1) {
        return `<svg viewBox="0 0 160 100" style="width:100%;height:100%;">
          <rect x="18" y="34" width="38" height="26" rx="6" fill="var(--tau-accent-soft)" stroke="var(--tau-accent)" stroke-width="1.2"/>
          <rect x="74" y="14" width="66" height="24" rx="6" fill="var(--tau-tag-2-soft)" stroke="var(--tau-tag-2)" stroke-width="1.2"/>
          <rect x="74" y="60" width="66" height="24" rx="6" fill="var(--tau-bg-surface)" stroke="var(--tau-line-1)" stroke-width="1.2"/>
          <path d="M 56 46 C 66 46, 66 26, 74 26 M 56 48 C 66 48, 66 72, 74 72" fill="none" stroke="var(--tau-ink-2)" stroke-width="1.3"/>
        </svg>`;
      }
      return `<svg viewBox="0 0 160 100" style="width:100%;height:100%;">
        <path d="M 20 34 C 46 20, 74 44, 108 30 C 124 24, 136 32, 142 36" fill="none" stroke="var(--tau-ink-1)" stroke-width="2" stroke-linecap="round"/>
        <path d="M 28 66 C 62 56, 98 76, 134 62" fill="none" stroke="var(--tau-accent)" stroke-width="4" stroke-linecap="round" opacity="0.3"/>
      </svg>`;
    };

    return wrap(
      "页面管理",
      `共 ${state.pages.length} 页 · 点画布卡切换页面，右上角 ⋯ 管理顺序与副本`,
      `
        <div class="page-grid">
          ${state.pages
            .map(
              (p, idx) => `
            <div class="page-card ${p.id === state.activePageId ? "on" : ""}">
              <button style="text-align:left;" data-act="switch-page-close" data-page-id="${p.id}">
                <div class="page-card-thumb">${miniSvg(idx)}</div>
              </button>
              <div style="display:flex;align-items:center;gap:4px;padding:0 3px;">
                <button style="flex:1;min-width:0;text-align:left;" data-act="switch-page-close" data-page-id="${p.id}">
                  <div style="font-size:12.5px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${idx + 1}. ${p.title}</div>
                  <div style="font-size:11px;color:var(--tau-ink-3);">${p.elementsCount} 元素</div>
                </button>
                <button class="icon-btn" style="width:28px;height:28px;" data-act="toast" data-msg="页面操作：重命名 / 复制 / 上下移动 / 删除" aria-label="页面操作">
                  ${icon("more", 15)}
                </button>
              </div>
            </div>
          `
            )
            .join("")}
        </div>
        <button class="action-row" style="justify-content:center;border:1px dashed var(--tau-line-1);color:var(--tau-accent-text);font-weight:700;" data-act="add-page">
          ${icon("plus", 16, 2.3)}<span>新增一页</span>
        </button>
      `,
      "mode-wide"
    );
  }

  function renderBrushSheet(state) {
    const color = colorCss(state.ink.color);
    return wrap(
      "笔刷与触控设置",
      "实时调整笔锋粗细、不透明度与手掌防误触",
      `
        <div class="stroke-preview">
          <svg viewBox="0 0 260 52" style="width:240px;height:44px;">
            <path d="M 14 30 C 66 8, 128 46, 184 22 C 210 12, 234 26, 246 24"
              fill="none" stroke="${color}" stroke-width="${state.ink.width * 1.4}"
              stroke-linecap="round" opacity="${state.ink.opacity / 100}"/>
          </svg>
        </div>

        <div class="prop-card">
          <div class="prop-row"><span>墨水色板</span></div>
          <div style="display:flex;gap:10px;flex-wrap:wrap;">
            ${INK_COLORS.map(
              c => `
              <button class="swatch-btn ${state.ink.color === c.id ? "on" : ""}"
                style="background:${c.css};width:28px;height:28px;"
                data-act="set-ink-color" data-color="${c.id}" title="${c.label}"></button>
            `
            ).join("")}
          </div>
        </div>

        <div class="prop-card">
          <div class="prop-row">
            <span>单指绘制（关闭即仅 Apple Pencil 落笔）</span>
            <button class="switch-pill ${state.ink.fingerDraw ? "on" : ""}" data-act="toggle-finger"></button>
          </div>
          <div class="prop-row">
            <span>左手模式（撤销与笔刷控件换侧防遮挡）</span>
            <button class="switch-pill ${state.ink.leftHanded ? "on" : ""}" data-act="toggle-left-hand"></button>
          </div>
        </div>
      `
    );
  }

  function renderMenuSheet(state) {
    return wrap(
      "白板菜单",
      "视图控制、协作共享与导出（创建元素请点底栏 / 顶栏 +）",
      `
        <div>
          <div class="group-title">画布视图</div>
          <button class="action-row" data-act="open-find-close">${icon("search", 17)}<span>查找本页文字</span></button>
          <button class="action-row" data-act="fit-zoom-close">${icon("maximize", 17)}<span>适配查看全貌</span><span class="hint">${state.zoom}%</span></button>
          <button class="action-row" data-act="toggle-sketch">${icon("sparkles", 17)}<span>手绘线条风格</span><span class="hint">${state.sketchMode ? "已开启" : "关闭"}</span></button>
          <button class="action-row" data-act="toggle-present-close">${icon("play", 17)}<span>开始画框演示</span><span class="hint">3 帧</span></button>
        </div>
        <div class="action-sep"></div>
        <div>
          <div class="group-title">协作与导出</div>
          <button class="action-row" data-act="open-panel" data-panel="collab">${icon("users", 17)}<span>${state.collabActive ? "协作成员与共享设置" : "发起共享协作"}</span><span class="hint">${state.collabActive ? "3人在线" : ""}</span></button>
          <button class="action-row" data-act="toast" data-msg="正在导出本页高清 PNG 图片">${icon("image", 17)}<span>导出本页图片 (PNG)</span></button>
          <button class="action-row" data-act="toast" data-msg="正在导出 .tau-board.zip 可编辑白板">${icon("download", 17)}<span>导出可编辑白板归档</span></button>
          <button class="action-row" data-act="toast" data-msg="选择 .tau-board.zip 导入为新页面">${icon("files", 17)}<span>从文件导入新页面</span></button>
        </div>
      `
    );
  }

  function renderCollabSheet(state) {
    return wrap(
      "共享白板 · 已同步",
      "共享期间直接打开原白板即可一起编辑；结束共享后自动合入原稿",
      `
        <div class="prop-card">
          ${COLLAB_MEMBERS.map(
            m => `
            <div style="display:flex;align-items:center;gap:10px;">
              <span style="width:30px;height:30px;border-radius:10px;background:${m.color};color:#fff;display:grid;place-items:center;font-size:12px;font-weight:700;">${m.name[0]}</span>
              <div style="flex:1;min-width:0;">
                <div style="font-size:13.5px;font-weight:700;">${m.name}</div>
                <div style="font-size:11.5px;color:var(--tau-ink-3);">${m.role}</div>
              </div>
              <span style="width:7px;height:7px;border-radius:50%;background:var(--tau-ok);"></span>
            </div>
          `
          ).join("")}
        </div>
        <div style="display:flex;flex-direction:column;gap:4px;">
          <button class="action-row" data-act="toast" data-msg="已将当前共享白板另存副本到资料库">${icon("files", 17)}<span>另存副本到资料库</span></button>
          <button class="action-row" style="color:var(--tau-danger);" data-act="toggle-collab-close">
            ${icon("x", 17)}<span>${state.collabActive ? "结束共享并合入原白板" : "重新发起共享"}</span>
          </button>
        </div>
      `
    );
  }

  function renderPhoneOutlineSheet(state) {
    return wrap(
      "元素大纲",
      "点击任意对象立即定位并选中",
      OUTLINE_ITEMS.map(
        item => `
        <button class="outline-item ${state.selectedId === item.id ? "on" : ""}"
          data-act="select-el-close" data-el-id="${item.id}">
          ${icon(item.icon, 16)}
          <div style="flex:1;min-width:0;">
            <div>${item.title}</div>
            <div style="font-size:11.5px;color:var(--tau-ink-3);">${item.meta}</div>
          </div>
        </button>
      `
      ).join("")
    );
  }

  function renderPhonePropsSheet(state) {
    return wrap(
      "选区属性",
      "不隐藏主画布，调整后即时生效",
      `
        <div class="prop-card">
          <div class="prop-row"><span>对象配色</span></div>
          <div style="display:flex;gap:10px;flex-wrap:wrap;">
            ${INK_COLORS.map(
              c => `
              <button class="swatch-btn ${state.elTone === c.id ? "on" : ""}"
                style="background:${c.css};width:28px;height:28px;"
                data-act="set-el-tone" data-tone="${c.id}"></button>
            `
            ).join("")}
          </div>
        </div>
        <div class="prop-card">
          <div class="prop-row">
            <span>手绘线条风格</span>
            <button class="switch-pill ${state.sketchMode ? "on" : ""}" data-act="toggle-sketch"></button>
          </div>
        </div>
      `
    );
  }

  function renderOverlay(state, kind) {
    const ov = state.overlay;
    if (!ov) return "";
    if (ov === "insert") return renderInsertSheet();
    if (ov === "pages") return renderPagesSheet(state);
    if (ov === "brush") return renderBrushSheet(state);
    if (ov === "menu") return renderMenuSheet(state);
    if (ov === "collab") return renderCollabSheet(state);
    if (ov === "outline" && kind !== "tablet-land") return renderPhoneOutlineSheet(state);
    if (ov === "properties" && kind !== "tablet-land") return renderPhonePropsSheet(state);
    return "";
  }

  return { renderOverlay };
})();

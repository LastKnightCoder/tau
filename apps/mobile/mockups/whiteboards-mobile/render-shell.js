/* 壳层渲染器：状态栏、平板 80px AppRail、手机 Dock 与「我的」入口定位页 */
window.WbMockShell = (function () {
  const { icon } = window.WbMockIcons;

  function renderStatusBar(kind) {
    const isPhone = kind === "phone";
    return `
      <div class="sys-status">
        <span>9:41</span>
        ${isPhone ? '<div class="sys-notch" aria-hidden="true"></div>' : ""}
        <div class="sys-icons">
          <span>5G</span>
          <span>Wi-Fi</span>
          <span>96%</span>
        </div>
      </div>
    `;
  }

  function renderRail(state) {
    const inMe = state.page === "me";
    return `
      <aside class="app-rail" aria-label="主导航">
        <button class="rail-new" data-act="open-create" title="新建白板">
          ${icon("plus", 22, 2.2)}
        </button>
        <button class="rail-item" data-act="toast" data-msg="当前设计稿聚焦白板列表页">
          <span class="rail-pill">${icon("home", 20)}</span>
          <span>今天</span>
        </button>
        <button class="rail-item" data-act="toast" data-msg="当前设计稿聚焦白板列表页">
          <span class="rail-pill">${icon("layers", 20)}</span>
          <span>卡片</span>
        </button>
        <button class="rail-item" data-act="toast" data-msg="当前设计稿聚焦白板列表页">
          <span class="rail-pill">${icon("notebook", 20)}</span>
          <span>日记</span>
        </button>
        <button class="rail-item ${inMe ? "on" : ""}" data-act="go-me">
          <span class="rail-pill">${icon("user", 20)}</span>
          <span>我的</span>
        </button>
        <div class="rail-div"></div>
        <button class="rail-item" data-act="toast" data-msg="已固定自选入口：待办">
          <span class="rail-pill">${icon("todo", 19)}</span>
          <span>待办</span>
        </button>
        <button class="rail-item" data-act="toast" data-msg="已固定自选入口：文章">
          <span class="rail-pill">${icon("article", 19)}</span>
          <span>文章</span>
        </button>
        <button class="rail-item ${!inMe ? "on" : ""}" data-act="go-list">
          <span class="rail-pill">${icon("board", 19)}</span>
          <span>白板</span>
        </button>
        <button class="rail-item" data-act="toast" data-msg="已固定自选入口：电子书">
          <span class="rail-pill">${icon("bookOpen", 19)}</span>
          <span>电子书</span>
        </button>
        <button class="rail-item" data-act="toast" data-msg="已固定自选入口：项目">
          <span class="rail-pill">${icon("folderTree", 19)}</span>
          <span>项目</span>
        </button>
        <div class="rail-sp"></div>
        <button class="rail-item" data-act="focus-search" title="搜索白板">
          <span class="rail-pill">${icon("search", 20)}</span>
        </button>
      </aside>
    `;
  }

  function renderDock() {
    return `
      <nav class="app-dock" aria-label="底部导航">
        <button class="dock-tab" data-act="toast" data-msg="白板入口位于「我的」功能宫格">${icon("home", 20)}<span>今天</span></button>
        <button class="dock-tab" data-act="toast" data-msg="白板入口位于「我的」功能宫格">${icon("layers", 20)}<span>卡片</span></button>
        <button class="dock-mid" data-act="open-create" title="新建白板">${icon("plus", 22, 2.2)}</button>
        <button class="dock-tab" data-act="toast" data-msg="白板入口位于「我的」功能宫格">${icon("notebook", 20)}<span>日记</span></button>
        <button class="dock-tab on">${icon("user", 20)}<span>我的</span></button>
      </nav>
    `;
  }

  function renderMeHub(state, isTablet) {
    const tiles = [
      {
        key: "todo",
        label: "待办",
        ic: "todo",
        tone: "var(--tau-tag-4)",
        soft: "var(--tau-tag-4-soft)",
      },
      {
        key: "article",
        label: "文章",
        ic: "article",
        tone: "var(--tau-tag-5)",
        soft: "var(--tau-tag-5-soft)",
      },
      {
        key: "whiteboards",
        label: "白板",
        ic: "board",
        tone: "var(--tau-accent-text)",
        soft: "var(--tau-accent-soft)",
        focus: true,
      },
      {
        key: "ebooks",
        label: "电子书",
        ic: "bookOpen",
        tone: "var(--tau-tag-1)",
        soft: "var(--tau-tag-1-soft)",
      },
      {
        key: "projects",
        label: "项目",
        ic: "folderTree",
        tone: "var(--tau-tag-3)",
        soft: "var(--tau-tag-3-soft)",
      },
      {
        key: "media",
        label: "音视频",
        ic: "film",
        tone: "var(--tau-tag-2)",
        soft: "var(--tau-tag-2-soft)",
      },
      {
        key: "cards",
        label: "闪卡",
        ic: "cards",
        tone: "var(--tau-tag-4)",
        soft: "var(--tau-tag-4-soft)",
      },
      {
        key: "collab",
        label: "协作",
        ic: "users",
        tone: "var(--tau-ok)",
        soft: "var(--tau-ok-soft)",
      },
    ];

    const body = `
      <div class="shell-main col">
        <header class="page-nav">
          <div class="page-nav-title">我的</div>
        </header>
        <div class="scroll-y" style="flex:1;min-height:0;">
          <div class="me-wrap">
            <div class="me-profile">
              <div class="me-avatar">T</div>
              <div style="flex:1;min-width:0;">
                <div style="font-size:15.5px;font-weight:700;">主资料库</div>
                <div style="font-size:12px;color:var(--tau-ink-2);margin-top:2px;">
                  ${state.boards.length} 块白板 · 增量同步已就绪
                </div>
              </div>
              <span class="filter-chip" style="pointer-events:none;">暖纸</span>
            </div>

            <section class="me-card">
              <div class="me-card-head">
                <h2>功能</h2>
                <span>${isTablet ? "与左侧导航条顺序同步" : "轻点进入 · 长按拖动排序"}</span>
              </div>
              <div class="me-grid">
                ${tiles
                  .map(
                    t => `
                  <button class="me-tile ${t.focus ? "focus-entry" : ""}"
                    data-act="${t.key === "whiteboards" ? "go-list" : "toast"}"
                    data-msg="${t.key === "whiteboards" ? "" : `点击「白板」进入列表页`}">
                    <span class="me-tile-icon" style="background:${t.soft};color:${t.tone};">
                      ${icon(t.ic, 21)}
                    </span>
                    <span class="me-tile-label">${t.label}</span>
                  </button>
                `
                  )
                  .join("")}
              </div>
            </section>
          </div>
        </div>
        ${isTablet ? "" : renderDock()}
      </div>
    `;

    return `
      <div class="app-body ${isTablet ? "with-rail" : ""}">
        ${isTablet ? renderRail(state) : ""}
        ${body}
      </div>
    `;
  }

  return { renderStatusBar, renderRail, renderMeHub };
})();

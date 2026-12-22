/* 渲染器：平板左导航条 AppRail、手机「我的」入口宫格、统一电子书库（封面墙 / 列表 / 宽屏标签树 / 批量整理） */
window.EbookMockLibrary = (function () {
  const { icon } = window.EbookMockIcons;
  const { TAG_TREE, statusLabel } = window.EbookMockData;

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function matchesTag(book, tag) {
    if (!tag) return true;
    return (book.tags || []).some(t => t === tag || t.startsWith(tag + "/"));
  }

  function filterBooks(state) {
    const q = state.filter.query.trim().toLowerCase();
    return state.books
      .filter(book => {
        if (state.filter.status === "all") {
          if (book.readingStatus === "archived") return false;
        } else if (book.readingStatus !== state.filter.status) {
          return false;
        }
        if (state.filter.format !== "all" && book.format !== state.filter.format) return false;
        if (!matchesTag(book, state.filter.tag)) return false;
        if (q) {
          const hay = [
            book.title,
            book.author,
            book.publisher,
            book.format,
            (book.tags || []).join(" "),
          ]
            .join(" ")
            .toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => (b.lastOpenTime || 0) - (a.lastOpenTime || 0));
  }

  function countStatuses(books) {
    const c = { all: 0, reading: 0, unread: 0, done: 0, archived: 0 };
    for (const b of books) {
      c[b.readingStatus] = (c[b.readingStatus] || 0) + 1;
      if (b.readingStatus !== "archived") c.all += 1;
    }
    return c;
  }

  function countTag(books, tagKey) {
    return books.filter(b => b.readingStatus !== "archived" && matchesTag(b, tagKey)).length;
  }

  function renderCoverArt(book, compact) {
    const pct = Math.round((book.progress || 0) * 100);
    if (book.format === "pdf") {
      return `
        <div class="cover-art pdf-paper">
          <div>
            <div class="cover-kicker">${esc(book.coverKicker || "PDF")}</div>
            <div class="cover-title" style="${compact ? "font-size:10px;-webkit-line-clamp:2;" : ""}">${esc(book.title)}</div>
            ${
              compact
                ? ""
                : `<div class="pdf-mini-lines">
                    <span style="width:92%"></span>
                    <span style="width:78%"></span>
                    <span style="width:86%"></span>
                    <span style="width:60%"></span>
                  </div>`
            }
          </div>
          <div class="cover-author">${esc(book.author)}</div>
          ${pct > 0 && pct < 100 ? `<div class="cover-prog-hairline"><i style="width:${pct}%"></i></div>` : ""}
        </div>
      `;
    }
    return `
      <div class="cover-art" style="background:${book.coverBg}">
        <div class="cover-kicker">${esc(book.coverKicker || book.format.toUpperCase())}</div>
        <div class="cover-title" style="${compact ? "font-size:10px;-webkit-line-clamp:2;" : ""}">${esc(book.title)}</div>
        <div class="cover-author">${esc(book.author)}</div>
        ${pct > 0 && pct < 100 ? `<div class="cover-prog-hairline"><i style="width:${pct}%"></i></div>` : ""}
      </div>
    `;
  }

  function renderRail(state) {
    const inMe = state.page === "me";
    return `
      <aside class="app-rail" aria-label="主导航">
        <button class="rail-new" data-act="open-overlay" data-overlay="import" title="导入电子书">
          ${icon("plus", 22)}
        </button>
        <button class="rail-item" data-act="toast" data-msg="当前设计稿聚焦电子书迁移">
          <span class="rail-pill">${icon("home", 20)}</span>
          <span>今天</span>
        </button>
        <button class="rail-item" data-act="toast" data-msg="当前设计稿聚焦电子书迁移">
          <span class="rail-pill">${icon("layers", 20)}</span>
          <span>卡片</span>
        </button>
        <button class="rail-item" data-act="toast" data-msg="当前设计稿聚焦电子书迁移">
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
        <button class="rail-item ${!inMe ? "on" : ""}" data-act="go-library">
          <span class="rail-pill">${icon("bookOpen", 19)}</span>
          <span>电子书</span>
        </button>
        <button class="rail-item" data-act="toast" data-msg="已固定自选入口：音视频">
          <span class="rail-pill">${icon("film", 19)}</span>
          <span>音视频</span>
        </button>
        <button class="rail-item" data-act="toast" data-msg="已固定自选入口：闪卡">
          <span class="rail-pill">${icon("cards", 19)}</span>
          <span>闪卡</span>
        </button>
        <div class="rail-sp"></div>
        <button class="rail-item" data-act="focus-search" title="搜索书库">
          <span class="rail-pill">${icon("search", 20)}</span>
        </button>
      </aside>
    `;
  }

  function renderDock() {
    return `
      <nav class="app-dock" aria-label="底部导航">
        <button class="dock-tab" data-act="toast" data-msg="电子书入口位于「我的」功能宫格">${icon("home", 20)}<span>今天</span></button>
        <button class="dock-tab" data-act="toast" data-msg="电子书入口位于「我的」功能宫格">${icon("layers", 20)}<span>卡片</span></button>
        <button class="dock-mid" data-act="open-overlay" data-overlay="import" title="导入电子书">${icon("plus", 22)}</button>
        <button class="dock-tab" data-act="toast" data-msg="电子书入口位于「我的」功能宫格">${icon("notebook", 20)}<span>日记</span></button>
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
        tone: "var(--tau-accent)",
        soft: "var(--tau-accent-soft)",
      },
      {
        key: "ebooks",
        label: "电子书",
        ic: "bookOpen",
        tone: "var(--tau-accent-text)",
        soft: "var(--tau-accent-soft)",
        focus: true,
      },
      {
        key: "media",
        label: "音视频",
        ic: "film",
        tone: "var(--tau-tag-2)",
        soft: "var(--tau-tag-2-soft)",
      },
      {
        key: "project",
        label: "项目",
        ic: "folder",
        tone: "var(--tau-tag-3)",
        soft: "var(--tau-tag-3-soft)",
      },
      {
        key: "flashcard",
        label: "闪卡",
        ic: "cards",
        tone: "var(--tau-tag-3)",
        soft: "var(--tau-tag-3-soft)",
      },
      {
        key: "pomodoro",
        label: "番茄",
        ic: "timer",
        tone: "var(--tau-tag-5)",
        soft: "var(--tau-tag-5-soft)",
      },
      {
        key: "walk",
        label: "漫步",
        ic: "walk",
        tone: "var(--tau-tag-1)",
        soft: "var(--tau-tag-1-soft)",
      },
    ];

    return `
      <div class="shell-main col">
        <header class="page-nav">
          <div class="page-nav-title">我的</div>
          <button class="icon-btn" data-act="toast" data-msg="设置页">${icon("more", 20)}</button>
        </header>
        <div class="me-wrap scroll-y" style="flex:1;min-height:0;">
          <div class="me-profile">
            <div class="me-avatar">T</div>
            <div class="me-profile-info">
              <div class="me-profile-name">个人知识库 · 主库</div>
              <div class="me-profile-sub">与桌面端增量同步正常 · 刚才更新</div>
            </div>
            <span class="status-pill">已同步</span>
          </div>

          <section class="me-card">
            <div class="me-card-head">
              <h2>功能</h2>
              <span>${isTablet ? "与左导航条自选入口同步 · 长按排序" : "长按拖动可调整顺序"}</span>
            </div>
            <div class="me-grid">
              ${tiles
                .map(
                  t => `
                <button class="me-tile ${t.focus ? "focus-entry" : ""}" data-act="${t.key === "ebooks" ? "go-library" : "toast"}" data-msg="点「电子书」进入统一书库">
                  <span class="me-tile-icon" style="background:${t.soft};color:${t.tone}">
                    ${icon(t.ic, 24)}
                  </span>
                  <span class="me-tile-label">${t.label}</span>
                </button>
              `
                )
                .join("")}
            </div>
          </section>

          <section class="me-card">
            <div class="me-card-head">
              <h2>空间与同步</h2>
            </div>
            <div class="me-setting-list">
              <div class="me-setting-row">
                <span class="me-setting-ic">${icon("cloud", 18)}</span>
                <div class="me-setting-main">
                  <div class="me-setting-label">原书按需下载</div>
                  <div class="me-setting-desc">Wi-Fi 下自动缓存 ≤ 10MB 电子书</div>
                </div>
                <span class="val">已开启</span>
              </div>
              <div class="me-setting-row">
                <span class="me-setting-ic">${icon("share", 18)}</span>
                <div class="me-setting-main">
                  <div class="me-setting-label">系统共享接收</div>
                  <div class="me-setting-desc">支持 EPUB / PDF / MOBI / TXT</div>
                </div>
                <span class="val">已开启</span>
              </div>
            </div>
          </section>
        </div>
        ${isTablet ? "" : renderDock()}
      </div>
    `;
  }

  function bookShortMeta(book) {
    const pct = Math.round((book.progress || 0) * 100);
    const prog =
      book.format === "pdf" && book.pageCount
        ? `第 ${book.lastPage || 1}/${book.pageCount} 页`
        : pct > 0
          ? `${pct}%`
          : "未读";
    const ann = book.annotations.length ? ` · ${book.annotations.length} 标` : "";
    return `${book.format.toUpperCase()} · ${prog}${ann}`;
  }

  function renderLibrary(state, deviceKind) {
    const isPhone = deviceKind === "phone";
    const isWide = deviceKind === "tablet-land";
    const filtered = filterBooks(state);
    const counts = countStatuses(state.books);
    const recentBooks = state.books
      .filter(b => b.readingStatus === "reading")
      .sort((a, b) => (b.lastOpenTime || 0) - (a.lastOpenTime || 0))
      .slice(0, 4);

    const formats = ["all", "epub", "pdf", "txt", "mobi"];
    const formatLabels = { all: "全部", epub: "EPUB", pdf: "PDF", txt: "TXT", mobi: "MOBI" };
    const statuses = [
      { key: "all", label: "全部", cnt: counts.all },
      { key: "reading", label: "在读", cnt: counts.reading },
      { key: "unread", label: "待读", cnt: counts.unread },
      { key: "done", label: "已读", cnt: counts.done },
      { key: "archived", label: "归档", cnt: counts.archived },
    ];

    const wideSideHtml = isWide
      ? `
        <aside class="lib-wide-side scroll-y" aria-label="电子书层级标签树">
          <div class="side-group-title">层级标签</div>
          ${TAG_TREE.map(node => {
            const cnt = countTag(state.books, node.key);
            const on = state.filter.tag === node.key;
            return `
              <button class="side-node ${node.level ? "child" : ""} ${on ? "on" : ""}" data-act="set-tag" data-tag="${esc(node.key)}">
                ${icon(node.key ? "tag" : "bookOpen", 15)}
                <span>${esc(node.label)}</span>
                <span class="cnt">${cnt}</span>
              </button>
            `;
          }).join("")}
        </aside>
      `
      : "";

    const hasExtraFilter = state.filter.format !== "all" || (!isWide && Boolean(state.filter.tag));

    const activeFilterChips =
      isPhone && hasExtraFilter
        ? `
          <div class="active-filter-row">
            ${
              state.filter.format !== "all"
                ? `<button class="active-filter-chip" data-act="set-format" data-format="all"><span>格式：${formatLabels[state.filter.format]}</span>${icon("close", 11)}</button>`
                : ""
            }
            ${
              state.filter.tag
                ? `<button class="active-filter-chip" data-act="set-tag" data-tag=""><span>标签：${esc(state.filter.tag)}</span>${icon("close", 11)}</button>`
                : ""
            }
          </div>
        `
        : "";

    const hasSelection = state.batch.selected.length > 0;
    const allSelected = filtered.length > 0 && state.batch.selected.length === filtered.length;

    const batchActionButtons = `
      <button class="batch-act-btn" ${hasSelection ? "" : "disabled"} data-act="batch-action" data-op="tag">${icon("tag", 13)}打标签</button>
      <button class="batch-act-btn" ${hasSelection ? "" : "disabled"} data-act="batch-action" data-op="done">${icon("check", 13)}标已读</button>
      <button class="batch-act-btn" ${hasSelection ? "" : "disabled"} data-act="batch-action" data-op="archive">${icon("archive", 13)}归档</button>
      <button class="batch-act-btn danger" ${hasSelection ? "" : "disabled"} data-act="batch-action" data-op="delete">${icon("trash", 13)}删除</button>
    `;

    const toolbarOrBatch = state.batch.active
      ? isPhone
        ? `
          <div class="batch-bar-phone">
            <div class="batch-actions-grid">${batchActionButtons}</div>
          </div>
        `
        : ""
      : `
        <div class="lib-toolbar">
          <div class="lib-search-row">
            <label class="search-box">
              ${icon("search", 16)}
              <input type="text" data-input="search" value="${esc(state.filter.query)}" placeholder="搜索书名、作者、标签…" />
            </label>
            ${
              isPhone
                ? `<button class="filter-trigger-btn ${hasExtraFilter ? "on" : ""}" data-act="open-overlay" data-overlay="tags">
                    ${icon("sliders", 15)}
                    <span>筛选</span>
                    ${hasExtraFilter ? '<span class="filter-dot"></span>' : ""}
                  </button>`
                : `<div class="seg-pills" role="group" aria-label="格式筛选">
                    ${formats
                      .map(
                        f => `
                      <button class="seg-pill ${state.filter.format === f ? "on" : ""}" data-act="set-format" data-format="${f}">${formatLabels[f]}</button>
                    `
                      )
                      .join("")}
                  </div>`
            }
          </div>
          ${activeFilterChips}
          <div class="status-tabs scroll-x">
            ${statuses
              .map(
                s => `
              <button class="status-tab ${state.filter.status === s.key ? "on" : ""}" data-act="set-status" data-status="${s.key}">
                <span>${s.label}</span>
                <span class="cnt">${s.cnt}</span>
              </button>
            `
              )
              .join("")}
            ${
              deviceKind === "tablet-port"
                ? `<button class="status-tab ${state.filter.tag ? "on" : ""}" style="margin-left:auto;" data-act="open-overlay" data-overlay="tags">
                    ${icon("tag", 13)}
                    <span>${state.filter.tag ? esc(state.filter.tag) : "标签"}</span>
                  </button>`
                : ""
            }
          </div>
        </div>
      `;

    const recentHtml =
      !state.batch.active &&
      state.filter.status === "all" &&
      state.filter.format === "all" &&
      !state.filter.tag &&
      !state.filter.query &&
      recentBooks.length
        ? `
        <section>
          <div class="sec-head">
            <h3>继续阅读</h3>
            <span>PDF · EPUB · TXT 混合按最近打开排序</span>
          </div>
          <div class="recent-strip scroll-x">
            ${recentBooks
              .map(b => {
                const pct = Math.round((b.progress || 0) * 100);
                return `
                  <button class="recent-card" data-act="open-book" data-key="${b.key}">
                    <div class="recent-cover">${renderCoverArt(b, true)}</div>
                    <div class="recent-info">
                      <div class="recent-title">${esc(b.title)}</div>
                      <div class="recent-sub">${esc(b.lastChapterTitle)}</div>
                      <div class="prog-track"><div class="prog-fill" style="width:${pct}%"></div></div>
                    </div>
                  </button>
                `;
              })
              .join("")}
          </div>
        </section>
      `
        : "";

    const booksHtml =
      state.viewMode === "grid"
        ? `
          <div class="shelf-grid">
            ${filtered
              .map(b => {
                const sel = state.batch.selected.includes(b.key);
                return `
                  <button class="book-tile ${sel ? "selected" : ""}" data-act="${state.batch.active ? "batch-toggle" : "open-book"}" data-key="${b.key}">
                    <div class="cover-frame">
                      ${renderCoverArt(b, false)}
                      ${
                        state.batch.active
                          ? `<span class="tile-sel-slot"><span class="sel-check ${sel ? "on" : ""}">${sel ? icon("check", 13) : ""}</span></span>`
                          : ""
                      }
                    </div>
                    <div class="book-tile-name">${esc(b.title)}</div>
                    <div class="book-tile-meta">${esc(b.author)} · ${bookShortMeta(b)}${b.filePending ? " · 待拉取" : ""}</div>
                  </button>
                `;
              })
              .join("")}
          </div>
        `
        : `
          <div class="book-list">
            ${filtered
              .map(b => {
                const sel = state.batch.selected.includes(b.key);
                return `
                  <button class="book-row ${sel ? "selected" : ""}" data-act="${state.batch.active ? "batch-toggle" : "open-book"}" data-key="${b.key}">
                    ${
                      state.batch.active
                        ? `<span class="sel-check list-mode ${sel ? "on" : ""}">${sel ? icon("check", 13) : ""}</span>`
                        : ""
                    }
                    <div class="row-cover">${renderCoverArt(b, true)}</div>
                    <div class="row-main">
                      <div class="row-title-line">
                        <span class="status-dot ${b.readingStatus}"></span>
                        <span class="row-title">${esc(b.title)}</span>
                        <span class="fmt-tag ${b.format}">${b.format.toUpperCase()}</span>
                        ${b.filePending ? `<span class="pending-pill">${icon("cloud", 11)}待拉取</span>` : ""}
                      </div>
                      <div class="row-sub">
                        <span>${esc(b.author)}</span>
                        <span>·</span>
                        <span>${esc(b.lastChapterTitle)}</span>
                      </div>
                      <div class="row-tags">
                        ${(b.tags || []).map(t => `<span class="mini-tag">${esc(t)}</span>`).join("")}
                        ${b.annotations.length ? `<span class="mini-tag">${b.annotations.length} 条标注</span>` : ""}
                      </div>
                    </div>
                  </button>
                `;
              })
              .join("")}
          </div>
        `;

    return `
      <div class="shell-main ${isWide ? "split" : "col"}">
        ${wideSideHtml}
        <div class="paper-plane ${isPhone ? "rounded-top" : ""}">
          ${
            state.batch.active
              ? isPhone
                ? `<header class="page-nav in-paper">
                    <button class="text-btn muted" data-act="batch-exit">完成</button>
                    <div class="batch-header-title">已选 ${state.batch.selected.length} 项</div>
                    <button class="text-btn" data-act="batch-select-all">${allSelected ? "取消全选" : "全选"}</button>
                  </header>`
                : `<header class="page-nav in-paper with-divider">
                    <div class="batch-head-left">
                      <button class="text-btn muted" data-act="batch-exit">完成</button>
                      <span class="batch-count-label"><span class="batch-dot"></span>已选 ${state.batch.selected.length} 项</span>
                      <button class="text-btn" data-act="batch-select-all">${allSelected ? "取消全选" : "全选"}</button>
                    </div>
                    <div class="batch-actions-inline">${batchActionButtons}</div>
                  </header>`
              : `<header class="page-nav in-paper">
                  ${isPhone ? `<button class="icon-btn" data-act="go-me" title="返回我的">${icon("back", 20)}</button>` : ""}
                  <div class="page-nav-title">
                    <span>电子书</span>
                    ${!isPhone ? `<span class="page-nav-count">${filtered.length} 本${state.filter.tag ? ` · ${esc(state.filter.tag)}` : ""}</span>` : ""}
                  </div>
                  <button class="icon-btn" data-act="toggle-view-mode" title="切换封面墙/列表">
                    ${icon(state.viewMode === "grid" ? "list" : "grid", 18)}
                  </button>
                  <button class="icon-btn" data-act="batch-enter" title="批量整理">
                    ${icon("checkSquare", 18)}
                  </button>
                  <button class="icon-btn accent" data-act="open-overlay" data-overlay="import" title="导入电子书">
                    ${icon("plus", 17)}
                  </button>
                </header>`
          }

          ${toolbarOrBatch}

          <div class="lib-scroll scroll-y">
            ${recentHtml}
            <section>
              <div class="sec-head">
                <h3>${state.filter.tag ? esc(state.filter.tag) : "全部书籍"}</h3>
                <span>按最近阅读 · ${filtered.length} 本</span>
              </div>
              ${
                filtered.length
                  ? booksHtml
                  : `<div style="padding:36px 12px;text-align:center;color:var(--tau-ink-3);font-size:13px;">没有匹配的书籍，试试清空筛选条件或点右上角「+」导入</div>`
              }
            </section>
          </div>
        </div>
      </div>
    `;
  }

  return {
    esc,
    filterBooks,
    renderCoverArt,
    renderRail,
    renderDock,
    renderMeHub,
    renderLibrary,
  };
})();

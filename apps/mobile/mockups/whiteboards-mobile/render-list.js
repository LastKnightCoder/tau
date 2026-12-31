/* 白板列表页主体渲染器：三档自适应（手机 375 / iPad 竖屏 820 / iPad 横屏 1180）
 * - 手机：PageHeader + 搜索/排序 + 横向标签芯片 + 1 列大画布画廊 / 紧凑列表
 * - iPad 竖屏：左 80px AppRail + 整张暖纸 + 工具栏（搜索/分段排序/视图/批量/新建）+ 标签芯片 + 2 列画廊
 * - iPad 横屏：左 80px AppRail + 左侧 214px 范围与标签栏 + 整张暖纸（无重复标签条）+ 3 列画廊
 */
window.WbMockList = (function () {
  const { icon } = window.WbMockIcons;
  const { renderSchematic } = window.WbMockSchematics;
  const { tagColor, formatRelativeTime, elementTotal, rankTags } = window.WbMockData;
  const { renderRail } = window.WbMockShell;

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function highlight(text, query) {
    const safe = esc(text);
    const q = (query || "").trim();
    if (!q) return safe;
    const idx = text.toLowerCase().indexOf(q.toLowerCase());
    if (idx < 0) return safe;
    return (
      esc(text.slice(0, idx)) +
      `<mark>${esc(text.slice(idx, idx + q.length))}</mark>` +
      esc(text.slice(idx + q.length))
    );
  }

  function inScope(board, scope) {
    if (scope === "all") return true;
    if (scope === "shared") return Boolean(board.collab);
    if (scope === "untagged") return (board.tags || []).length === 0;
    if (scope.startsWith("tag:")) return (board.tags || []).includes(scope.slice(4));
    return true;
  }

  function filterAndSort(state) {
    const q = state.query.trim().toLowerCase();
    const list = state.boards.filter(b => {
      if (!inScope(b, state.scope)) return false;
      if (!q) return true;
      const hay = [b.title || "未命名白板", b.description || "", (b.tags || []).join(" ")]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
    list.sort((a, b) => {
      if (state.sort === "created") return b.createTime - a.createTime;
      if (state.sort === "title")
        return (a.title || "未命名白板").localeCompare(b.title || "未命名白板", "zh-CN");
      return b.updateTime - a.updateTime;
    });
    return list;
  }

  function scopeLabel(scope) {
    if (scope === "all") return "白板";
    if (scope === "shared") return "共享中";
    if (scope === "untagged") return "未加标签";
    if (scope.startsWith("tag:")) return scope.slice(4);
    return "白板";
  }

  function sortLabel(sort) {
    if (sort === "created") return "创建时间";
    if (sort === "title") return "按名称";
    return "最近更新";
  }

  function renderThumbVisual(board, shownPage, showCover, compact) {
    if (showCover) {
      return `
        <div class="wb-cover-art" style="background:${board.snapshot}">
          ${
            compact
              ? ""
              : `<div style="font-size:10px;letter-spacing:.08em;opacity:.78;">${esc(board.coverKicker || "CUSTOM COVER")}</div>
                 <div style="font-size:13.5px;font-weight:700;margin-top:2px;font-family:var(--font-serif);">${esc(board.title)}</div>`
          }
        </div>
      `;
    }
    if (shownPage && shownPage.elementCount > 0 && shownPage.schematic) {
      return renderSchematic(shownPage.schematic);
    }
    if (compact) {
      return `<div class="wb-blank-thumb">${icon("board", 16, 1.6)}</div>`;
    }
    return `
      <div class="wb-blank-thumb">
        ${icon("board", 22, 1.5)}
        <span>空白画布</span>
      </div>
    `;
  }

  function renderLeftSidebar(state) {
    const tags = rankTags(state.boards);
    const sharedCount = state.boards.filter(b => b.collab).length;
    const untaggedCount = state.boards.filter(b => !(b.tags || []).length).length;
    return `
      <aside class="wb-wide-side scroll-y" aria-label="白板范围与标签">
        <div class="side-group-title">范围</div>
        <button class="side-node ${state.scope === "all" ? "on" : ""}" data-act="set-scope" data-scope="all">
          ${icon("board", 16)}
          <span>全部白板</span>
          <span class="cnt">${state.boards.length}</span>
        </button>
        <button class="side-node ${state.scope === "shared" ? "on" : ""}" data-act="set-scope" data-scope="shared">
          ${icon("users", 16)}
          <span>共享中</span>
          <span class="cnt">${sharedCount}</span>
        </button>
        <button class="side-node ${state.scope === "untagged" ? "on" : ""}" data-act="set-scope" data-scope="untagged">
          ${icon("hash", 15)}
          <span>未加标签</span>
          <span class="cnt">${untaggedCount}</span>
        </button>

        <div class="side-group-title">标签</div>
        ${tags
          .map(
            t => `
          <button class="side-node ${state.scope === `tag:${t.name}` ? "on" : ""}"
            data-act="set-scope" data-scope="tag:${esc(t.name)}">
            <span class="side-dot" style="background:${tagColor(t.name)}"></span>
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(t.name)}</span>
            <span class="cnt">${t.count}</span>
          </button>
        `
          )
          .join("")}
      </aside>
    `;
  }

  function renderChipRow(state) {
    const tags = rankTags(state.boards);
    const sharedCount = state.boards.filter(b => b.collab).length;
    const untaggedCount = state.boards.filter(b => !(b.tags || []).length).length;
    const items = [
      { id: "all", label: "全部", count: state.boards.length },
      ...(sharedCount > 0 ? [{ id: "shared", label: "共享中", count: sharedCount }] : []),
      ...tags.map(t => ({
        id: `tag:${t.name}`,
        label: t.name,
        count: t.count,
        dot: tagColor(t.name),
      })),
      ...(untaggedCount > 0 ? [{ id: "untagged", label: "未加标签", count: untaggedCount }] : []),
    ];
    return `
      <div class="chip-row scroll-x" role="tablist" aria-label="标签筛选">
        ${items
          .map(
            c => `
          <button class="filter-chip ${state.scope === c.id ? "on" : ""}"
            data-act="set-scope" data-scope="${esc(c.id)}">
            ${c.dot ? `<span class="side-dot" style="background:${c.dot}"></span>` : ""}
            <span>${esc(c.label)}</span>
            <span class="c-num">${c.count}</span>
          </button>
        `
          )
          .join("")}
      </div>
    `;
  }

  function renderRecoveryStrip(state) {
    if (!state.showRecoveryBanner || !state.offlineDrafts.length) return "";
    return `
      <div class="recovery-strip" role="status">
        <div class="recovery-icon">${icon("cloudOff", 17)}</div>
        <div class="recovery-text">
          <strong>${state.offlineDrafts.length} 份离线共享白板草稿待处理</strong>
          <span>原稿未受影响，可先恢复副本到白板列表或核对附件</span>
        </div>
        <button class="text-btn" data-act="open-recovery">查看与恢复</button>
      </div>
    `;
  }

  function renderBatchDock(state) {
    if (!state.batch.active) return "";
    const count = state.batch.selected.length;
    const disabled = count === 0 ? "disabled" : "";
    return `
      <div class="batch-dock-wrap" role="region" aria-label="批量操作">
        <div class="batch-dock">
          <button class="batch-dock-btn" data-act="open-batch-tag" ${disabled}>
            ${icon("tag", 18, 2)}
            <span>标签</span>
          </button>
          <button class="batch-dock-btn" data-act="batch-export" ${disabled}>
            ${icon("download", 18, 2)}
            <span>导出</span>
          </button>
          <button class="batch-dock-btn danger" data-act="batch-delete" ${disabled}>
            ${icon("trash", 18, 2)}
            <span>删除</span>
          </button>
        </div>
      </div>
    `;
  }

  function renderGalleryCard(board, state, kind) {
    const isLegacy = board.documentId === null;
    const multi = board.pages.length > 1;
    const isScrubbing =
      kind !== "phone" && !state.batch.active && multi && state.scrub.boardId === board.boardId;
    const shownIndex = isScrubbing ? state.scrub.pageIndex : board.activePageIndex || 0;
    const shownPage = board.pages[shownIndex] || board.pages[0];
    const showCover = Boolean(board.snapshot) && !isScrubbing;
    const selected = state.batch.active && state.batch.selected.includes(board.boardId);
    const totalEl = elementTotal(board);
    const title = board.title || "未命名白板";

    let statusPill = "";
    if (isLegacy) {
      statusPill = `<span class="meta-pill legacy">需桌面端升级</span>`;
    } else if (board.collab) {
      statusPill = `<span class="meta-pill shared"><i class="live-dot"></i>共享中 · ${board.collab.members}人</span>`;
    } else if (board.sequences > 0) {
      statusPill = `<span class="meta-pill present">${icon("play", 10, 2.2)}可演示</span>`;
    }

    return `
      <article class="wb-card ${selected ? "selected" : ""} ${isLegacy ? "legacy" : ""} ${isScrubbing ? "scrubbing" : ""}"
        data-act="card-tap" data-board-id="${board.boardId}" data-page-index="${shownIndex}">
        <div class="wb-thumb ${showCover ? "has-cover" : ""}"
          ${multi && kind !== "phone" && !state.batch.active ? `data-scrub-board="${board.boardId}" data-page-count="${board.pages.length}"` : ""}>
          ${renderThumbVisual(board, shownPage, showCover, false)}
          ${
            multi && kind !== "phone" && !state.batch.active
              ? `
            <div class="wb-scrub-pill">
              <b>${shownIndex + 1}/${board.pages.length}</b>
              <span>${esc(shownPage ? shownPage.name : "第 1 页")}</span>
            </div>
            <div class="wb-scrub-bars">
              ${board.pages.map((_, idx) => `<i class="${idx === shownIndex ? "on" : ""}"></i>`).join("")}
            </div>
          `
              : ""
          }
        </div>
        <div class="wb-card-body">
          <div class="wb-card-title-row">
            <h3 class="wb-card-title">${highlight(title, state.query)}</h3>
            ${
              state.batch.active
                ? isLegacy
                  ? ""
                  : `<span class="card-select-dot ${selected ? "on" : ""}" aria-hidden="true">${selected ? icon("check", 12, 2.7) : ""}</span>`
                : `<button class="wb-more-btn" data-act="open-actions" data-board-id="${board.boardId}" aria-label="更多操作">
                    ${icon("more", 16)}
                  </button>`
            }
          </div>
          ${board.description ? `<p class="wb-card-desc">${esc(board.description)}</p>` : ""}
          <div class="wb-card-meta">
            ${
              multi && !state.batch.active && !isLegacy
                ? `<button class="page-jump-btn" data-act="open-pages" data-board-id="${board.boardId}" title="选择要打开的页面">
                    ${board.pages.length} 页${icon("chevronDown", 12, 2.2)}
                  </button>`
                : `<span>${board.pages.length} 页</span>`
            }
            <i class="meta-dot"></i>
            <span>${totalEl} 元素</span>
            <i class="meta-dot"></i>
            <span>${formatRelativeTime(board.updateTime)}</span>
            ${statusPill}
          </div>
        </div>
      </article>
    `;
  }

  function renderListRow(board, state) {
    const isLegacy = board.documentId === null;
    const shownPage = board.pages[board.activePageIndex || 0] || board.pages[0];
    const showCover = Boolean(board.snapshot);
    const selected = state.batch.active && state.batch.selected.includes(board.boardId);
    const totalEl = elementTotal(board);
    const title = board.title || "未命名白板";

    return `
      <div class="wb-row ${selected ? "selected" : ""} ${isLegacy ? "legacy" : ""}"
        data-act="card-tap" data-board-id="${board.boardId}" data-page-index="${board.activePageIndex || 0}">
        ${
          state.batch.active
            ? `<span class="row-check ${selected ? "on" : ""}" style="${isLegacy ? "opacity:.25;" : ""}">${selected ? icon("check", 13, 2.6) : ""}</span>`
            : ""
        }
        <div class="wb-row-thumb ${showCover ? "has-cover" : ""}">
          ${renderThumbVisual(board, shownPage, showCover, true)}
        </div>
        <div class="wb-row-main">
          <div class="wb-row-head">
            <span class="wb-row-title">${highlight(title, state.query)}</span>
            ${board.collab ? `<span class="meta-pill shared" style="margin-left:4px;"><i class="live-dot"></i>共享中</span>` : ""}
            ${isLegacy ? `<span class="meta-pill legacy" style="margin-left:4px;">需桌面端升级</span>` : ""}
          </div>
          ${board.description ? `<div class="wb-row-sub">${esc(board.description)}</div>` : ""}
          <div class="wb-row-meta">
            <span>${board.pages.length} 页</span>
            <i class="meta-dot"></i>
            <span>${totalEl} 元素</span>
            <i class="meta-dot"></i>
            <span>${formatRelativeTime(board.updateTime)}</span>
            ${board.sequences > 0 ? `<i class="meta-dot"></i><span style="color:var(--tau-accent-text);">可演示</span>` : ""}
          </div>
        </div>
        <div class="wb-row-tags">
          ${(board.tags || [])
            .slice(0, 2)
            .map(t => `<span class="tiny-tag">${esc(t)}</span>`)
            .join("")}
        </div>
        ${
          state.batch.active
            ? ""
            : `<button class="wb-more-btn" data-act="open-actions" data-board-id="${board.boardId}" aria-label="更多操作">
                ${icon("more", 16)}
              </button>`
        }
      </div>
    `;
  }

  function renderEmptyState(state) {
    if (state.simulatedError) {
      return `
        <div class="wb-empty">
          <div class="wb-empty-icon" style="background:var(--tau-danger-soft);color:var(--tau-danger);">${icon("alert", 24)}</div>
          <h4>暂时无法读取白板列表</h4>
          <p>请确认本地资料库状态后重试，已有内容与离线草稿不会丢失。</p>
          <div class="wb-empty-act">
            <button class="btn-secondary" data-act="clear-error">重新加载</button>
          </div>
        </div>
      `;
    }
    if (state.boards.length === 0) {
      return `
        <div class="wb-empty">
          <div class="wb-empty-icon">${icon("board", 25)}</div>
          <h4>还没有白板</h4>
          <p>在这里用无限画布梳理思维导图、手写笔记、批注 PDF 或整理项目草图。</p>
          <div class="wb-empty-act">
            <button class="primary-pill-btn" data-act="open-create">${icon("plus", 16, 2.3)} 新建第一块白板</button>
          </div>
        </div>
      `;
    }
    const isQuery = state.query.trim().length > 0;
    return `
      <div class="wb-empty">
        <div class="wb-empty-icon">${icon(isQuery ? "searchX" : "board", 24)}</div>
        <h4>${isQuery ? "没有匹配的白板" : "当前分类下还没有白板"}</h4>
        <p>${isQuery ? `未找到与「${esc(state.query.trim())}」相关的标题、简介或标签。` : "你可以切换其他筛选范围，或直接在此新建一块白板。"}</p>
        <div class="wb-empty-act">
          ${
            isQuery
              ? `<button class="btn-secondary" data-act="clear-query">清空搜索</button>`
              : `<button class="btn-secondary" data-act="set-scope" data-scope="all">查看全部白板</button>`
          }
        </div>
      </div>
    `;
  }

  function renderHeaderAndToolbar(state, kind, visible) {
    const isPhone = kind === "phone";
    const isWide = kind === "tablet-land";

    if (state.batch.active) {
      const selectable = visible.filter(b => b.documentId !== null);
      const count = state.batch.selected.length;
      const allSelected = selectable.length > 0 && count === selectable.length;
      return `
        <header class="batch-header">
          <button class="batch-header-btn" data-act="batch-exit">完成</button>
          <span class="batch-header-title">已选 ${count} 块白板</span>
          <button class="batch-header-btn accent" data-act="batch-toggle-all">
            ${allSelected ? "取消全选" : "全选"}
          </button>
        </header>
        ${
          isWide
            ? ""
            : `<div class="wb-toolbar" style="padding-top:8px;padding-bottom:9px;">${renderChipRow(state)}</div>`
        }
      `;
    }

    const pageTotal = visible.reduce((sum, b) => sum + b.pages.length, 0);
    const summaryText = state.query.trim()
      ? `匹配 ${visible.length} 块`
      : `${visible.length} 块 · ${pageTotal} 页`;

    if (isPhone) {
      return `
        <header class="page-nav">
          <button class="icon-btn" data-act="go-me" aria-label="返回">${icon("back", 21, 2.2)}</button>
          <div class="page-nav-title">
            <span>白板</span>
            <span class="page-nav-count">${visible.length}</span>
          </div>
          <button class="icon-btn" data-act="toggle-view" title="切换画廊/列表">
            ${icon(state.viewMode === "gallery" ? "list" : "grid", 19)}
          </button>
          <button class="icon-btn" data-act="open-header-menu" title="更多操作">
            ${icon("more", 19)}
          </button>
          <button class="icon-btn accent" data-act="open-create" aria-label="新建白板">
            ${icon("plus", 20, 2.4)}
          </button>
        </header>
        <div class="wb-toolbar">
          <div class="wb-search-row">
            <label class="search-box">
              ${icon("search", 16)}
              <input type="search" data-role="search" value="${esc(state.query)}" placeholder="搜索白板名称、简介或标签" />
              ${state.query ? `<button type="button" data-act="clear-query" aria-label="清空">${icon("x", 15)}</button>` : ""}
            </label>
            <button class="filter-chip" style="height:38px;border-radius:12px;" data-act="open-sort">
              ${icon("sort", 14)}
              <span>${sortLabel(state.sort)}</span>
            </button>
          </div>
          ${renderChipRow(state)}
        </div>
      `;
    }

    // iPad 竖屏 / 横屏：暖纸内顶栏（AppRail 顶部 + 已承担主实心色，纸内「新建白板」用轻柔强调钮）
    return `
      <header class="page-nav in-paper">
        <div class="page-nav-title">
          <span>${esc(scopeLabel(state.scope))}</span>
          ${
            state.scope !== "all"
              ? `<button class="filter-chip on" style="height:24px;padding:0 8px;font-size:11px;" data-act="set-scope" data-scope="all">
                  <span>清除筛选</span>${icon("x", 11, 2.2)}
                </button>`
              : ""
          }
          <span class="page-nav-count">${summaryText}</span>
        </div>
        <label class="search-box" style="flex:0 1 220px;height:34px;border-radius:10px;">
          ${icon("search", 15)}
          <input type="search" data-role="search" value="${esc(state.query)}" placeholder="搜索白板" style="font-size:13px;" />
          ${state.query ? `<button type="button" data-act="clear-query" aria-label="清空">${icon("x", 14)}</button>` : ""}
        </label>
        <div class="seg-group" role="group" aria-label="排序">
          <button class="seg-btn ${state.sort === "updated" ? "on" : ""}" data-act="set-sort" data-sort="updated">最近更新</button>
          <button class="seg-btn ${state.sort === "created" ? "on" : ""}" data-act="set-sort" data-sort="created">创建时间</button>
          <button class="seg-btn ${state.sort === "title" ? "on" : ""}" data-act="set-sort" data-sort="title">名称</button>
        </div>
        <div class="seg-group" role="group" aria-label="视图模式">
          <button class="seg-btn icon-only ${state.viewMode === "gallery" ? "on" : ""}" data-act="set-view" data-view="gallery" title="画廊视图">${icon("grid", 15)}</button>
          <button class="seg-btn icon-only ${state.viewMode === "list" ? "on" : ""}" data-act="set-view" data-view="list" title="列表视图">${icon("list", 15)}</button>
        </div>
        <button class="icon-btn ${state.batch.active ? "soft" : ""}" data-act="batch-toggle" title="批量整理">
          ${icon("checkSquare", 18)}
        </button>
        <button class="text-btn" style="background:var(--tau-accent-soft);height:34px;padding:0 12px;border-radius:10px;" data-act="open-create">
          ${icon("plus", 15, 2.3)}
          <span>新建白板</span>
        </button>
      </header>
      ${
        isWide
          ? ""
          : `<div class="wb-toolbar" style="padding-top:2px;">${renderChipRow(state)}</div>`
      }
    `;
  }

  function renderWhiteboardList(state, kind) {
    const isPhone = kind === "phone";
    const isWide = kind === "tablet-land";
    const visible = filterAndSort(state);

    const content =
      state.simulatedError || visible.length === 0
        ? renderEmptyState(state)
        : state.viewMode === "gallery"
          ? `<div class="wb-gallery">${visible.map(b => renderGalleryCard(b, state, kind)).join("")}</div>`
          : `<div class="wb-list ${state.batch.active ? "batch-on" : ""}">${visible.map(b => renderListRow(b, state)).join("")}</div>`;

    const paper = `
      <div class="paper-plane ${isPhone ? "rounded-top" : ""}">
        ${renderHeaderAndToolbar(state, kind, visible)}
        ${state.batch.active ? "" : renderRecoveryStrip(state)}
        <div class="wb-scroll scroll-y ${state.batch.active ? "has-batch-dock" : ""}">
          ${content}
        </div>
        ${renderBatchDock(state)}
      </div>
    `;

    if (isPhone) {
      return `<div class="app-body"><div class="shell-main col">${paper}</div></div>`;
    }

    return `
      <div class="app-body with-rail">
        ${renderRail(state)}
        <div class="shell-main ${isWide ? "split" : "col"}">
          ${isWide ? renderLeftSidebar(state) : ""}
          ${paper}
        </div>
      </div>
    `;
  }

  return { renderWhiteboardList, filterAndSort };
})();

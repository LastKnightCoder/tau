/* 移动端白板列表页交互设计稿 · 多视口共享状态机（手机 375 / iPad 竖屏 820 / iPad 横屏 1180） */
(function () {
  const { createInitialBoards, createInitialOfflineDrafts } = window.WbMockData;
  const { renderStatusBar, renderMeHub } = window.WbMockShell;
  const { renderWhiteboardList, filterAndSort } = window.WbMockList;
  const { renderOverlay } = window.WbMockOverlays;
  const { renderSchematic } = window.WbMockSchematics;

  const SCENES = {
    entry: {
      banner:
        "<strong>场景 1 · 入口定位：</strong>手机端在「我的」4 列功能宫格进入白板；iPad 端左 80px AppRail 自选区常驻直达，与 8 列宫格排序保持一致。",
      pills: ["点击「白板」瓷砖或左栏入口直达列表", "手机 4 列 · iPad 8 列"],
    },
    gallery: {
      banner:
        "<strong>场景 2 · 画廊浏览（默认）：</strong>复用 <code>PageSchematic</code> 实时绘制画布结构与自定义封面。手机 1 列大画布看清导图与笔迹，iPad 竖屏 2 列，横屏左标签栏 + 3 列并支持悬停扫页。",
      pills: ["在 iPad 多页卡片缩略图上左右移动扫页", "点卡片「N 页 ▾」直达任意页"],
    },
    list: {
      banner:
        "<strong>场景 3 · 紧凑列表（检索）：</strong>同一批数据提供浏览（画廊）与检索（列表）两种形态。82×52 缩略图保留辨识度，宽屏右侧补充标签，适合几十块白板快速定位。",
      pills: ["输入关键词体验标题命中高亮", "点顶栏图标随时切回画廊"],
    },
    pages: {
      banner:
        "<strong>场景 4 · 多页直达与操作菜单：</strong>手机无悬停，点「4 页 ▾」或卡片「⋯」弹出可视化页面网格，直接预览并打开任意一页；删除前核验关联项目与页数元素数。",
      pills: ["点选任意页面缩略图立即打开", "试试点卡片「⋯ → 删除白板」看关联提示"],
    },
    create: {
      banner:
        "<strong>场景 5 · 新建与编辑浮层：</strong>告别旧版顶替搜索框的生硬内联表单；新建/编辑在手机用底部不透明 BottomSheet，iPad 自动升格为 500px 居中卡片。",
      pills: ["填写标题、简介并勾选标签后提交", "实时加入列表顶部"],
    },
    batch: {
      banner:
        "<strong>场景 6 · 零占位批量整理：</strong>对齐移动端 <code>BatchSelectionHeader</code> + <code>BatchActionBar</code>：顶栏原位切换为「完成 · 已选 N 块白板 · 全选」，搜索行自动收起；勾选圈落在标题右侧原 ⋯ 槽位不遮缩略图，底部浮出暖纸操作条（标签 / 导出 / 删除）。",
      pills: [
        "点选白板切换选中态，试试底部「标签 / 导出 / 删除」",
        "顶栏原地替换，零折行不挤占首屏",
      ],
    },
    recovery: {
      banner:
        "<strong>场景 7 · 离线草稿与异常/空态：</strong>仅当存在离线共享草稿时在纸顶呈现轻提醒条，直连恢复流程（对应 <code>BoardRecovery</code>）；同时演示旧版白板与清空筛选后的空态。",
      pills: ["点「查看与恢复」体验草稿另存与清理", "试试搜索不存在词观察无结果引导"],
    },
  };

  function createState() {
    return {
      viewport: "compare", // compare | phone | tablet-port | tablet-land
      scene: "gallery",
      page: "list", // me | list
      viewMode: "gallery", // gallery | list
      scope: "all", // all | shared | untagged | tag:<name>
      sort: "updated", // updated | created | title
      query: "",
      batch: { active: false, selected: [] },
      scrub: { boardId: null, pageIndex: 0 },
      showRecoveryBanner: false,
      simulatedError: false,
      overlay: null,
      toast: null,
      lastDeleted: null,
      boards: createInitialBoards(),
      offlineDrafts: createInitialOfflineDrafts(),
    };
  }

  let state = createState();
  let toastTimer = null;

  function showToast(text, extra = {}) {
    clearTimeout(toastTimer);
    state.toast = { text, ...extra };
    render();
    toastTimer = setTimeout(() => {
      state.toast = null;
      render();
    }, 3600);
  }

  function applyScene(scene) {
    state.scene = scene;
    state.overlay = null;
    state.batch = { active: false, selected: [] };
    state.scrub = { boardId: null, pageIndex: 0 };
    state.simulatedError = false;
    state.showRecoveryBanner = false;
    state.query = "";
    state.scope = "all";

    if (scene === "entry") {
      state.page = "me";
    } else if (scene === "gallery") {
      state.page = "list";
      state.viewMode = "gallery";
    } else if (scene === "list") {
      state.page = "list";
      state.viewMode = "list";
    } else if (scene === "pages") {
      state.page = "list";
      state.viewMode = "gallery";
      const target = state.boards.find(b => b.pages.length > 1) || state.boards[0];
      if (target) state.overlay = { type: "pages", boardId: target.boardId };
    } else if (scene === "create") {
      state.page = "list";
      state.viewMode = "gallery";
      state.overlay = { type: "create", title: "", description: "", tags: ["架构思考"] };
    } else if (scene === "batch") {
      state.page = "list";
      state.viewMode = "gallery";
      const ids = state.boards
        .filter(b => b.documentId !== null)
        .slice(0, 2)
        .map(b => b.boardId);
      state.batch = { active: true, selected: ids };
    } else if (scene === "recovery") {
      state.page = "list";
      state.viewMode = "gallery";
      state.showRecoveryBanner = true;
    }
    render();
  }

  function frameSpecs() {
    if (state.viewport === "phone") {
      return [{ kind: "phone", label: "手机 · 紧凑档（<600px）", size: "375 × 812" }];
    }
    if (state.viewport === "tablet-port") {
      return [
        { kind: "tablet-port", label: "iPad 竖屏 · 中等档（600–839px）", size: "820 × 1180" },
      ];
    }
    if (state.viewport === "tablet-land") {
      return [{ kind: "tablet-land", label: "iPad 横屏 · 宽档（≥840px）", size: "1180 × 820" }];
    }
    return [
      { kind: "phone", label: "手机 · 紧凑档（1 列大画布）", size: "375 × 812" },
      { kind: "tablet-land", label: "iPad 横屏 · 宽档（左标签栏 + 3 列）", size: "1180 × 820" },
    ];
  }

  function renderDevice(spec) {
    const isTablet = spec.kind !== "phone";
    const screenHtml =
      state.page === "me" ? renderMeHub(state, isTablet) : renderWhiteboardList(state, spec.kind);

    const toastHtml = state.toast
      ? `
        <div class="toast-slot">
          <div class="toast-bar">
            <span>${state.toast.text}</span>
            ${state.toast.undo ? `<button class="toast-undo" data-act="undo-delete">撤销</button>` : ""}
          </div>
        </div>
      `
      : "";

    return `
      <div class="device-wrap">
        <div class="device-cap">
          <span class="tag-no">${spec.size}</span>
          <span>${spec.label}</span>
        </div>
        <div class="dev-box ${spec.kind}">
          <div class="device ${spec.kind}" data-device-kind="${spec.kind}">
            ${renderStatusBar(spec.kind)}
            ${screenHtml}
            ${renderOverlay(state)}
            ${toastHtml}
            <div class="home-bar" aria-hidden="true"></div>
          </div>
        </div>
      </div>
    `;
  }

  function render(preserveSearchFocus) {
    const activeEl = document.activeElement;
    let searchSel = null;
    if (preserveSearchFocus && activeEl && activeEl.getAttribute("data-role") === "search") {
      const dev = activeEl.closest("[data-device-kind]");
      searchSel = {
        kind: dev ? dev.getAttribute("data-device-kind") : null,
        pos: activeEl.selectionStart || 0,
      };
    }

    document.querySelectorAll(".vp-btn").forEach(btn => {
      btn.classList.toggle("on", btn.dataset.vp === state.viewport);
    });
    document.querySelectorAll(".scene-pill").forEach(btn => {
      btn.classList.toggle("on", btn.dataset.scene === state.scene);
    });

    const meta = SCENES[state.scene] || SCENES.gallery;
    const bannerText = document.getElementById("stage-banner-text");
    const bannerPills = document.getElementById("stage-banner-pills");
    if (bannerText) bannerText.innerHTML = meta.banner;
    if (bannerPills) {
      bannerPills.innerHTML = meta.pills
        .map(p => `<span class="mini-hint-pill">${p}</span>`)
        .join("");
    }

    const row = document.getElementById("frames-row");
    if (row) {
      row.innerHTML = frameSpecs().map(renderDevice).join("");
    }

    if (searchSel && searchSel.kind) {
      const next = document.querySelector(
        `[data-device-kind="${searchSel.kind}"] input[data-role="search"]`
      );
      if (next) {
        next.focus();
        next.setSelectionRange(searchSel.pos, searchSel.pos);
      }
    }
  }

  function handleAction(el) {
    const act = el.dataset.act;
    if (!act) return;

    switch (act) {
      case "go-me":
        state.page = "me";
        state.overlay = null;
        render();
        break;
      case "go-list":
        state.page = "list";
        state.overlay = null;
        render();
        break;
      case "toast":
        showToast(el.dataset.msg || "演示提示");
        break;
      case "focus-search": {
        state.page = "list";
        render();
        const input = document.querySelector('input[data-role="search"]');
        if (input) input.focus();
        break;
      }
      case "toggle-view":
        state.viewMode = state.viewMode === "gallery" ? "list" : "gallery";
        render();
        break;
      case "set-view":
        state.viewMode = el.dataset.view;
        render();
        break;
      case "set-scope":
        state.scope = el.dataset.scope || "all";
        render();
        break;
      case "set-sort":
        state.sort = el.dataset.sort || "updated";
        render();
        break;
      case "set-sort-close":
        state.sort = el.dataset.sort || "updated";
        state.overlay = null;
        render();
        break;
      case "clear-query":
        state.query = "";
        render();
        break;
      case "clear-error":
        state.simulatedError = false;
        render();
        break;
      case "open-create": {
        const preset = state.scope.startsWith("tag:") ? [state.scope.slice(4)] : [];
        state.overlay = { type: "create", title: "", description: "", tags: preset };
        render();
        break;
      }
      case "open-edit": {
        const board = state.boards.find(b => b.boardId === Number(el.dataset.boardId));
        if (!board) return;
        state.overlay = {
          type: "edit",
          boardId: board.boardId,
          title: board.title,
          description: board.description,
          tags: [...(board.tags || [])],
        };
        render();
        break;
      }
      case "toggle-form-tag": {
        if (!state.overlay) return;
        const tag = el.dataset.tag;
        const list = state.overlay.tags || [];
        state.overlay.tags = list.includes(tag) ? list.filter(t => t !== tag) : [...list, tag];
        render();
        break;
      }
      case "open-actions":
        state.overlay = { type: "actions", boardId: Number(el.dataset.boardId) };
        render();
        break;
      case "open-pages":
        state.overlay = { type: "pages", boardId: Number(el.dataset.boardId) };
        render();
        break;
      case "open-delete":
        state.overlay = { type: "delete", boardId: Number(el.dataset.boardId) };
        render();
        break;
      case "open-recovery":
        state.overlay = { type: "recovery" };
        render();
        break;
      case "open-sort":
        state.overlay = { type: "sort" };
        render();
        break;
      case "open-header-menu":
        state.overlay = { type: "header-menu" };
        render();
        break;
      case "close-overlay":
        state.overlay = null;
        render();
        break;
      case "card-tap": {
        const id = Number(el.dataset.boardId);
        const board = state.boards.find(b => b.boardId === id);
        if (!board) return;
        if (board.documentId === null) {
          showToast("旧版白板需先在桌面端打开升级");
          return;
        }
        if (state.batch.active) {
          const has = state.batch.selected.includes(id);
          state.batch.selected = has
            ? state.batch.selected.filter(x => x !== id)
            : [...state.batch.selected, id];
          render();
          return;
        }
        const pageIdx = Number(el.dataset.pageIndex || 0);
        const page = board.pages[pageIdx] || board.pages[0];
        board.activePageIndex = pageIdx;
        showToast(`进入「${board.title || "未命名白板"}」· ${page ? page.name : "第 1 页"}`);
        break;
      }
      case "open-board": {
        const id = Number(el.dataset.boardId);
        const pageIdx = Number(el.dataset.pageIndex || 0);
        const board = state.boards.find(b => b.boardId === id);
        if (!board) return;
        board.activePageIndex = pageIdx;
        state.overlay = null;
        const page = board.pages[pageIdx] || board.pages[0];
        showToast(`已打开「${board.title || "未命名白板"}」· ${page ? page.name : "第 1 页"}`);
        break;
      }
      case "toggle-cover": {
        const id = Number(el.dataset.boardId);
        const board = state.boards.find(b => b.boardId === id);
        if (!board) return;
        if (board.snapshot) {
          board.snapshot = "";
          state.overlay = null;
          showToast("已移除自定义封面，恢复画布缩略图");
        } else {
          board.snapshot = "linear-gradient(135deg, #a86448 0%, #6d4637 100%)";
          board.coverKicker = "CUSTOM COVER";
          state.overlay = null;
          showToast("已设置自定义封面");
        }
        break;
      }
      case "confirm-delete": {
        const id = Number(el.dataset.boardId);
        const idx = state.boards.findIndex(b => b.boardId === id);
        if (idx < 0) return;
        const [removed] = state.boards.splice(idx, 1);
        state.lastDeleted = [{ board: removed, index: idx }];
        state.overlay = null;
        showToast(`已移入最近删除：${removed.title || "未命名白板"}`, { undo: true });
        break;
      }
      case "undo-delete": {
        if (!state.lastDeleted) return;
        for (const item of state.lastDeleted) {
          state.boards.splice(Math.min(item.index, state.boards.length), 0, item.board);
        }
        state.lastDeleted = null;
        state.toast = null;
        showToast("已恢复白板");
        break;
      }
      case "batch-toggle":
        state.batch = state.batch.active
          ? { active: false, selected: [] }
          : { active: true, selected: [] };
        render();
        break;
      case "batch-enter-close":
        state.overlay = null;
        state.batch = { active: true, selected: [] };
        render();
        break;
      case "start-batch-with": {
        const id = Number(el.dataset.boardId);
        state.overlay = null;
        state.batch = { active: true, selected: [id] };
        render();
        break;
      }
      case "batch-exit":
        state.batch = { active: false, selected: [] };
        render();
        break;
      case "batch-toggle-all": {
        const selectable = filterAndSort(state)
          .filter(b => b.documentId !== null)
          .map(b => b.boardId);
        const all = selectable.length > 0 && state.batch.selected.length === selectable.length;
        state.batch.selected = all ? [] : selectable;
        render();
        break;
      }
      case "open-batch-tag":
        state.overlay = { type: "batch-tag" };
        render();
        break;
      case "apply-batch-tag": {
        const tag = el.dataset.tag;
        for (const b of state.boards) {
          if (state.batch.selected.includes(b.boardId) && !(b.tags || []).includes(tag)) {
            b.tags = [...(b.tags || []), tag];
          }
        }
        const n = state.batch.selected.length;
        state.overlay = null;
        state.batch = { active: false, selected: [] };
        showToast(`已为 ${n} 块白板添加标签「${tag}」`);
        break;
      }
      case "batch-export": {
        const n = state.batch.selected.length;
        state.batch = { active: false, selected: [] };
        showToast(`已准备导出 ${n} 块可编辑白板归档`);
        break;
      }
      case "batch-delete": {
        const ids = new Set(state.batch.selected);
        const removed = [];
        state.boards = state.boards.filter((b, idx) => {
          if (ids.has(b.boardId)) {
            removed.push({ board: b, index: idx });
            return false;
          }
          return true;
        });
        state.lastDeleted = removed;
        state.batch = { active: false, selected: [] };
        showToast(`已将 ${removed.length} 块白板移入最近删除`, { undo: true });
        break;
      }
      case "recover-draft": {
        const id = el.dataset.draftId;
        const draft = state.offlineDrafts.find(d => d.id === id);
        if (!draft) return;
        if (draft.receiptId) {
          state.overlay = null;
          showToast(`已打开恢复副本「${draft.title}」`);
          return;
        }
        const newBoard = {
          boardId: Date.now(),
          documentId: `doc-rec-${Date.now()}`,
          title: `${draft.title}（恢复副本）`,
          description: "从离线共享草稿恢复到本地资料库",
          tags: [],
          snapshot: "",
          createTime: Date.now(),
          updateTime: Date.now(),
          activePageIndex: 0,
          sequences: 0,
          collab: null,
          linkedProjects: [],
          pages: [{ id: "p1", name: "第 1 页", elementCount: 22, schematic: "collab" }],
        };
        state.boards.unshift(newBoard);
        state.offlineDrafts = state.offlineDrafts.filter(d => d.id !== id);
        if (!state.offlineDrafts.length) state.overlay = null;
        showToast(`已恢复到白板列表：${newBoard.title}`);
        break;
      }
      case "discard-draft": {
        const id = el.dataset.draftId;
        state.offlineDrafts = state.offlineDrafts.filter(d => d.id !== id);
        if (!state.offlineDrafts.length) state.overlay = null;
        showToast("已清除本地离线草稿，恢复副本保留在列表中");
        break;
      }
    }
  }

  /* 全局事件委托 */
  document.addEventListener("click", e => {
    const vp = e.target.closest(".vp-btn");
    if (vp) {
      state.viewport = vp.dataset.vp;
      render();
      return;
    }
    const sc = e.target.closest(".scene-pill");
    if (sc) {
      applyScene(sc.dataset.scene);
      return;
    }
    const actEl = e.target.closest("[data-act]");
    if (actEl) {
      e.stopPropagation();
      handleAction(actEl);
    }
  });

  document.addEventListener("input", e => {
    const target = e.target;
    if (!target) return;
    if (target.getAttribute("data-role") === "search") {
      state.query = target.value;
      render(true);
      return;
    }
    if (state.overlay && (state.overlay.type === "create" || state.overlay.type === "edit")) {
      if (target.name === "title") state.overlay.title = target.value;
      if (target.name === "description") state.overlay.description = target.value;
    }
  });

  document.addEventListener("submit", e => {
    const form = e.target.closest('form[data-form="board-info"]');
    if (!form || !state.overlay) return;
    e.preventDefault();
    const fd = new FormData(form);
    const title = String(fd.get("title") || "").trim() || "未命名白板";
    const description = String(fd.get("description") || "").trim();
    const tags = [...(state.overlay.tags || [])];

    if (state.overlay.type === "edit") {
      const board = state.boards.find(b => b.boardId === state.overlay.boardId);
      if (board) {
        board.title = title;
        board.description = description;
        board.tags = tags;
      }
      state.overlay = null;
      showToast("已保存白板信息");
    } else {
      const now = Date.now();
      state.boards.unshift({
        boardId: now,
        documentId: `doc-new-${now}`,
        title,
        description,
        tags,
        snapshot: "",
        createTime: now,
        updateTime: now,
        activePageIndex: 0,
        sequences: 0,
        collab: null,
        linkedProjects: [],
        pages: [{ id: "p1", name: "第 1 页", elementCount: 0, schematic: "" }],
      });
      state.overlay = null;
      showToast(`已创建并准备进入「${title}」`);
    }
  });

  /* iPad 多页缩略图平滑扫页（局部 DOM 更新，不重绘整棵树） */
  document.addEventListener("mousemove", e => {
    const thumb = e.target.closest("[data-scrub-board]");
    if (!thumb) return;
    const boardId = Number(thumb.dataset.scrubBoard);
    const count = Number(thumb.dataset.pageCount || 1);
    if (count <= 1) return;
    const rect = thumb.getBoundingClientRect();
    const ratio = Math.min(0.999, Math.max(0, (e.clientX - rect.left) / rect.width));
    const idx = Math.floor(ratio * count);
    const card = thumb.closest(".wb-card");
    if (!card) return;
    const prevIdx = Number(card.dataset.pageIndex || 0);
    const wasScrubbing = card.classList.contains("scrubbing");
    if (wasScrubbing && prevIdx === idx) return;

    const board = state.boards.find(b => b.boardId === boardId);
    if (!board) return;
    const page = board.pages[idx];
    card.classList.add("scrubbing");
    card.dataset.pageIndex = String(idx);

    const existingSvg = thumb.querySelector("svg.schematic-svg, .wb-cover-art, .wb-blank-thumb");
    if (existingSvg && page) {
      thumb.classList.remove("has-cover");
      const html =
        page.elementCount > 0 && page.schematic
          ? renderSchematic(page.schematic)
          : '<div class="wb-blank-thumb"><span>空白画布</span></div>';
      existingSvg.outerHTML = html;
    }
    const pill = thumb.querySelector(".wb-scrub-pill");
    if (pill && page) {
      pill.innerHTML = `<b>${idx + 1}/${count}</b><span>${page.name}</span>`;
    }
    const bars = thumb.querySelectorAll(".wb-scrub-bars i");
    bars.forEach((bar, i) => bar.classList.toggle("on", i === idx));
  });

  document.addEventListener(
    "mouseleave",
    e => {
      const thumb = e.target && e.target.closest ? e.target.closest("[data-scrub-board]") : null;
      if (!thumb) return;
      const card = thumb.closest(".wb-card");
      if (!card || !card.classList.contains("scrubbing")) return;
      card.classList.remove("scrubbing");
      const boardId = Number(thumb.dataset.scrubBoard);
      const board = state.boards.find(b => b.boardId === boardId);
      if (!board) return;
      const idx = board.activePageIndex || 0;
      card.dataset.pageIndex = String(idx);
      const page = board.pages[idx] || board.pages[0];
      const existing = thumb.querySelector("svg.schematic-svg, .wb-cover-art, .wb-blank-thumb");
      if (existing) {
        if (board.snapshot) {
          thumb.classList.add("has-cover");
          existing.outerHTML = `<div class="wb-cover-art" style="background:${board.snapshot}"><div style="font-size:10px;letter-spacing:.08em;opacity:.78;">${board.coverKicker || "CUSTOM COVER"}</div><div style="font-size:13.5px;font-weight:700;margin-top:2px;font-family:var(--font-serif);">${board.title}</div></div>`;
        } else if (page && page.elementCount > 0 && page.schematic) {
          existing.outerHTML = renderSchematic(page.schematic);
        }
      }
    },
    true
  );

  /* 主题族 / 明暗 / 重置 */
  const familySel = document.getElementById("theme-family");
  const modeBtn = document.getElementById("theme-mode");
  const resetBtn = document.getElementById("btn-reset");

  if (familySel) {
    familySel.addEventListener("change", () => {
      document.documentElement.setAttribute("data-theme", familySel.value);
    });
  }
  if (modeBtn) {
    modeBtn.addEventListener("click", () => {
      const dark = document.documentElement.getAttribute("data-mode") === "dark";
      const next = dark ? "light" : "dark";
      document.documentElement.setAttribute("data-mode", next);
      document.documentElement.classList.toggle("dark", next === "dark");
      modeBtn.textContent = next === "dark" ? "深色" : "浅色";
    });
  }
  if (resetBtn) {
    resetBtn.addEventListener("click", () => {
      const vp = state.viewport;
      state = createState();
      state.viewport = vp;
      render();
      showToast("已重置演示数据");
    });
  }

  render();
})();

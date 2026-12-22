/* 移动端电子书交互设计稿 · 多视口共享状态机（手机 375 / iPad 竖屏 820 / iPad 横屏 1180） */
(function () {
  const { createInitialBooks, statusLabel } = window.EbookMockData;
  const { renderRail, renderMeHub, renderLibrary } = window.EbookMockLibrary;
  const { renderReader } = window.EbookMockReader;
  const { renderOverlay } = window.EbookMockOverlays;

  const SCENES = {
    entry: {
      banner:
        "<strong>场景 1 · 入口定位：</strong>手机端在「我的」功能宫格进入电子书；iPad 端左导航条 80px 自选区常驻直达，顺序与宫格双向同步。",
      pills: ["点「电子书」瓷砖或左栏入口直达书库", "iPad 宫格 8 列，手机 4 列"],
    },
    library: {
      banner:
        "<strong>场景 2 · 统一电子书库：</strong>同一张纸聚合 EPUB / PDF / TXT / MOBI，封面绝对干净零贴纸；iPad 横屏左栏展开层级标签树，手机与竖屏收进标签芯片。",
      pills: ["试试筛选格式/状态、切换封面墙/列表", "点任意书籍直接进入阅读器"],
    },
    reader: {
      banner:
        "<strong>场景 3 · EPUB 沉浸阅读与划线：</strong>iPad 横屏默认双栏对页（点底栏 Aa 可切单页/滚动），点击任意划线弹出 5 色 × 4 样式不透明浮条，支持连续划线模式。",
      pills: ["点黄色/蓝色划线实测换色与改样式", "轻点正文空白处切换沉浸/HUD"],
    },
    typography: {
      banner:
        "<strong>场景 4 · 排版 Aa · 脚注 · 插图灯箱 · 全书检索：</strong>原生注入暖纸 CSS，实时切换纸色、字体、字号与栏宽；支持脚注预读卡（带返回胶囊）与插图全屏灯箱。",
      pills: ["实时点选纸色/字体/字号观察重排", "点正文 [1] 看脚注 · 点图进灯箱"],
    },
    companion: {
      banner:
        "<strong>场景 5 · 关联笔记 & AI 伴读：</strong>停靠优先于遮挡 —— iPad 横屏右侧停靠 360px 栏位边读边写/问 AI；手机自动降级为可拖高 SnapSheet，摘录自带 CFI 回跳芯片。",
      pills: ["在 iPad 侧可切换「关联笔记 / AI 伴读」", "点划线「摘入笔记」实时写入右侧文档"],
    },
    pdf: {
      banner:
        "<strong>场景 6 · PDF 固定版式与框选摘图：</strong>纸白页面与暖纸舞台靠细描边与轻投影分层（无深凹槽）；支持公式区域框选摘图、AI 公式解读与顶栏学术元数据/BibTeX。",
      pills: ["点公式框「摘图入笔记」或「AI 解读公式」", "点顶栏书名查看 DOI / BibTeX"],
    },
    "sync-txt": {
      banner:
        "<strong>场景 7 · TXT AI 智能分章 & 同步原书按需拉取：</strong>桌面同步的大体积书在下载原文件前，全部划线批注立即可读；点「预览 TXT AI 分章」可体验移动端分章规则预览。",
      pills: ["点「立即拉取原书」模拟下载进度", "点「预览 TXT AI 分章」切换默认/AI 规则"],
    },
    batch: {
      banner:
        "<strong>场景 8 · 零占位批量整理：</strong>常态不留勾选列；进入批量态后纸顶原位滑出暖色批量条，封面右上角出现透明描边勾选圈，支持跨格式混合打标签、标已读与删除。",
      pills: ["点多本书籍切换选中态", "试着切到列表模式观察行间留白"],
    },
  };

  function createState() {
    return {
      viewport: "compare",
      scene: "reader",
      page: "reader", // me | library | reader
      viewMode: "grid", // grid | list
      activeBookKey: "ebook:1",
      filter: { format: "all", status: "all", tag: "", query: "" },
      batch: { active: false, selected: [] },
      typo: {
        flow: "spread", // single | spread | scrolled
        pageTheme: "paper", // paper | white | green | dark
        fontFamily: "serif", // default | serif | kai
        fontSize: 16,
        lineHeight: 1.75,
        columnWidth: "medium", // narrow | medium | wide
      },
      reader: {
        hudVisible: true,
        showTabletRail: false,
        leftDockOpen: false,
        leftTab: "toc",
        annFilter: "all",
        rightDockOpen: false,
        rightTab: "note",
        marginOpen: false,
        selectedAnnId: "ann-1",
        noteAnnId: null,
        continuousMode: false,
        contColor: "yellow",
        bookmarked: true,
        findOpen: false,
        findQuery: "设计",
        footnoteOpen: false,
        jumpBackLabel: "",
        quickAiOpen: false,
        quickAiTarget: "",
        aiIncludeAnns: true,
        aiDraft: "",
        noteDraft: "",
        pdfZoom: 100,
        pullingKey: null,
      },
      txtSplitMode: "default",
      overlay: null,
      toast: null,
      books: createInitialBooks(),
    };
  }

  let state = createState();
  let toastTimer = null;
  let pullTimer = null;

  function getActiveBook() {
    return state.books.find(b => b.key === state.activeBookKey) || state.books[0];
  }

  function showToast(text, extra = {}) {
    clearTimeout(toastTimer);
    state.toast = { text, ...extra };
    render();
    toastTimer = setTimeout(() => {
      state.toast = null;
      render();
    }, 3400);
  }

  function applyScene(scene) {
    clearInterval(pullTimer);
    pullTimer = null;
    state.scene = scene;
    state.overlay = null;
    state.batch = { active: false, selected: [] };
    state.reader.findOpen = false;
    state.reader.footnoteOpen = false;
    state.reader.quickAiOpen = false;
    state.reader.jumpBackLabel = "";
    state.reader.continuousMode = false;
    state.reader.selectedAnnId = null;
    state.reader.leftDockOpen = false;
    state.reader.rightDockOpen = false;
    state.reader.marginOpen = false;
    state.reader.hudVisible = true;
    state.reader.pullingKey = null;

    if (scene === "entry") {
      state.page = "me";
    } else if (scene === "library") {
      state.page = "library";
      state.viewMode = "grid";
      state.filter = { format: "all", status: "all", tag: "", query: "" };
    } else if (scene === "reader") {
      state.page = "reader";
      state.activeBookKey = "ebook:1";
      state.typo.flow = "spread";
      state.typo.pageTheme = "paper";
      state.reader.selectedAnnId = "ann-1";
    } else if (scene === "typography") {
      state.page = "reader";
      state.activeBookKey = "ebook:1";
      state.typo.flow = "single";
      state.reader.marginOpen = true;
      state.reader.footnoteOpen = true;
      state.reader.findOpen = true;
      state.overlay = "typo";
    } else if (scene === "companion") {
      state.page = "reader";
      state.activeBookKey = "ebook:1";
      state.reader.rightDockOpen = true;
      state.reader.rightTab = "note";
      state.reader.selectedAnnId = "ann-2";
      // 对比模式下手机同步展开 SnapSheet，与 iPad 横屏 360px 停靠栏直观对照
      state.overlay = "companion";
    } else if (scene === "pdf") {
      state.page = "reader";
      state.activeBookKey = "pdf:2";
      state.reader.rightDockOpen = false;
    } else if (scene === "sync-txt") {
      state.page = "reader";
      state.activeBookKey = "pdf:4";
      const csapp = state.books.find(b => b.key === "pdf:4");
      if (csapp) {
        csapp.filePending = true;
        csapp.downloadPct = 0;
      }
    } else if (scene === "batch") {
      state.page = "library";
      state.viewMode = "grid";
      state.filter = { format: "all", status: "all", tag: "", query: "" };
      state.batch = { active: true, selected: ["ebook:1", "pdf:2", "ebook:5"] };
    }
    render();
  }

  function renderDeviceFrame(deviceKind, label, tagNo) {
    const isPhone = deviceKind === "phone";
    const inReader = state.page === "reader";
    const showRail = !isPhone && (!inReader || state.reader.showTabletRail);
    const book = getActiveBook();
    const pageTheme = inReader && !book.filePending ? state.typo.pageTheme : "paper";

    let statusCls = "";
    let homeDark = false;
    if (inReader && !book.filePending) {
      if (pageTheme === "dark") {
        statusCls = "reader-dark";
        homeDark = true;
      } else if (pageTheme === "green") {
        statusCls = "reader-green";
      } else if (pageTheme === "white") {
        statusCls = "reader-white";
      }
    }

    let contentHtml = "";
    if (state.page === "me") {
      contentHtml = renderMeHub(state, !isPhone);
    } else if (state.page === "library") {
      contentHtml = renderLibrary(state, deviceKind);
    } else {
      contentHtml = renderReader(state, deviceKind);
    }

    const overlayHtml = renderOverlay(state, deviceKind);
    const toastHtml = state.toast
      ? `
        <div class="toast-slot">
          <div class="toast-bar">
            <span>${state.toast.text}</span>
            ${state.toast.undoAnn ? `<button class="toast-undo" data-act="undo-delete-ann">撤销</button>` : ""}
          </div>
        </div>
      `
      : "";

    return `
      <div class="device-wrap">
        <div class="device-cap">
          <span class="tag-no">${tagNo}</span>
          <span>${label}</span>
        </div>
        <div class="dev-box ${deviceKind}">
          <div class="device ${deviceKind}" data-device="${deviceKind}">
            <div class="sys-status ${statusCls}">
              <span>9:41</span>
              ${isPhone ? '<span class="sys-notch"></span>' : ""}
              <span class="sys-icons"><span>5G</span><span>100%</span></span>
            </div>
            <div class="app-body ${showRail ? "with-rail" : "immersive-body"}">
              ${showRail ? renderRail(state) : ""}
              ${contentHtml}
            </div>
            ${overlayHtml}
            ${toastHtml}
            <div class="home-bar ${homeDark ? "light-bar" : ""}"></div>
          </div>
        </div>
      </div>
    `;
  }

  function render() {
    // 顶部场景与视口按钮态
    document.querySelectorAll(".scene-pill").forEach(el => {
      el.classList.toggle("on", el.dataset.scene === state.scene);
    });
    document.querySelectorAll(".vp-btn").forEach(el => {
      el.classList.toggle("on", el.dataset.vp === state.viewport);
    });

    const meta = SCENES[state.scene] || SCENES.reader;
    document.getElementById("stage-banner-text").innerHTML = meta.banner;
    document.getElementById("stage-banner-pills").innerHTML = meta.pills
      .map((p, idx) => `<span class="mini-hint-pill ${idx > 0 ? "neutral" : ""}">${p}</span>`)
      .join("");

    const row = document.getElementById("frames-row");
    if (state.viewport === "compare") {
      row.innerHTML =
        renderDeviceFrame("phone", "手机 Compact · 375×812（底部抽屉）", "iPhone") +
        renderDeviceFrame(
          "tablet-land",
          "iPad 横屏 Wide · 1180×820（双栏对页 / 停靠分屏）",
          "iPad"
        );
    } else if (state.viewport === "phone") {
      row.innerHTML = renderDeviceFrame("phone", "手机 Compact · 375×812", "iPhone");
    } else if (state.viewport === "tablet-port") {
      row.innerHTML = renderDeviceFrame(
        "tablet-port",
        "iPad 竖屏 Medium · 820×1180（左导航条 + 居中浮卡）",
        "iPad 竖屏"
      );
    } else {
      row.innerHTML = renderDeviceFrame(
        "tablet-land",
        "iPad 横屏 Wide · 1180×820（宽屏双栏与停靠辅助栏）",
        "iPad 横屏"
      );
    }
  }

  // 全局事件委托
  document.addEventListener("click", e => {
    const vpBtn = e.target.closest(".vp-btn");
    if (vpBtn) {
      state.viewport = vpBtn.dataset.vp;
      if (state.scene === "companion" && state.viewport === "phone" && !state.overlay) {
        state.overlay = "companion";
      } else if (
        state.scene === "companion" &&
        state.viewport !== "phone" &&
        state.overlay === "companion"
      ) {
        state.overlay = null;
      }
      render();
      return;
    }

    const scBtn = e.target.closest(".scene-pill");
    if (scBtn) {
      applyScene(scBtn.dataset.scene);
      return;
    }

    const actEl = e.target.closest("[data-act]");
    if (actEl) {
      e.stopPropagation();
      const act = actEl.dataset.act;
      const devEl = actEl.closest("[data-device]");
      const deviceKind = devEl ? devEl.dataset.device : "phone";
      const isWide = deviceKind === "tablet-land";
      const book = getActiveBook();

      switch (act) {
        case "toast":
          showToast(actEl.dataset.msg || "已完成");
          break;
        case "toast-close":
          state.overlay = null;
          showToast(actEl.dataset.msg || "已完成");
          break;
        case "go-me":
          state.page = "me";
          state.overlay = null;
          render();
          break;
        case "go-library":
          state.page = "library";
          state.overlay = null;
          render();
          break;
        case "open-book":
          state.activeBookKey = actEl.dataset.key;
          state.page = "reader";
          state.overlay = null;
          state.reader.selectedAnnId = null;
          state.reader.hudVisible = true;
          render();
          break;
        case "toggle-view-mode":
          state.viewMode = state.viewMode === "grid" ? "list" : "grid";
          render();
          break;
        case "set-format":
          state.filter.format = actEl.dataset.format;
          render();
          break;
        case "set-status":
          state.filter.status = actEl.dataset.status;
          render();
          break;
        case "set-tag":
          state.filter.tag = actEl.dataset.tag;
          render();
          break;
        case "set-tag-close":
          state.filter.tag = actEl.dataset.tag;
          state.overlay = null;
          render();
          break;
        case "focus-search":
          state.page = "library";
          render();
          setTimeout(() => {
            const inp = document.querySelector('[data-input="search"]');
            if (inp) inp.focus();
          }, 30);
          break;
        case "batch-enter":
          state.batch = { active: true, selected: [] };
          render();
          break;
        case "batch-exit":
          state.batch = { active: false, selected: [] };
          render();
          break;
        case "batch-toggle": {
          const k = actEl.dataset.key;
          const idx = state.batch.selected.indexOf(k);
          if (idx >= 0) state.batch.selected.splice(idx, 1);
          else state.batch.selected.push(k);
          render();
          break;
        }
        case "batch-select-all": {
          const all = window.EbookMockLibrary.filterBooks(state).map(b => b.key);
          state.batch.selected = state.batch.selected.length === all.length ? [] : all;
          render();
          break;
        }
        case "batch-action": {
          const n = state.batch.selected.length;
          if (!n) {
            showToast("请先选择至少一本书");
            break;
          }
          const op = actEl.dataset.op;
          if (op === "done") {
            state.books.forEach(b => {
              if (state.batch.selected.includes(b.key)) b.readingStatus = "done";
            });
            state.batch = { active: false, selected: [] };
            showToast(`已将 ${n} 本书标为「已读」（不触碰原书重载键）`);
          } else if (op === "archive") {
            state.books.forEach(b => {
              if (state.batch.selected.includes(b.key)) b.readingStatus = "archived";
            });
            state.batch = { active: false, selected: [] };
            showToast(`已归档 ${n} 本书`);
          } else if (op === "delete") {
            const annTotal = state.books
              .filter(b => state.batch.selected.includes(b.key))
              .reduce((acc, b) => acc + b.annotations.length, 0);
            state.books = state.books.filter(b => !state.batch.selected.includes(b.key));
            state.batch = { active: false, selected: [] };
            showToast(`已删除 ${n} 本书（含 ${annTotal} 条批注）`);
          } else {
            showToast(`已为 ${n} 本书追加标签「精读」`);
          }
          break;
        }
        case "open-overlay":
          state.overlay = actEl.dataset.overlay;
          render();
          break;
        case "close-overlay":
          state.overlay = null;
          render();
          break;
        case "open-toc-or-dock":
          if (isWide) {
            state.reader.leftDockOpen = !state.reader.leftDockOpen;
            state.overlay = null;
          } else {
            state.overlay = "toc";
          }
          render();
          break;
        case "toggle-left-dock":
          state.reader.leftDockOpen = !state.reader.leftDockOpen;
          render();
          break;
        case "set-left-tab":
          state.reader.leftTab = actEl.dataset.tab;
          render();
          break;
        case "set-ann-filter":
          state.reader.annFilter = actEl.dataset.val;
          render();
          break;
        case "open-companion": {
          const tab = actEl.dataset.tab || "note";
          if (isWide) {
            if (state.reader.rightDockOpen && state.reader.rightTab === tab) {
              state.reader.rightDockOpen = false;
            } else {
              state.reader.rightDockOpen = true;
              state.reader.rightTab = tab;
              state.reader.marginOpen = false;
            }
            state.overlay = null;
          } else {
            state.reader.rightTab = tab;
            state.overlay = "companion";
          }
          render();
          break;
        }
        case "set-right-tab":
          state.reader.rightTab = actEl.dataset.tab;
          render();
          break;
        case "close-right-dock":
          state.reader.rightDockOpen = false;
          render();
          break;
        case "toggle-margin":
          state.reader.marginOpen = !state.reader.marginOpen;
          if (state.reader.marginOpen) {
            state.typo.flow = "single";
            state.reader.rightDockOpen = false;
          }
          render();
          break;
        case "toggle-bookmark":
          state.reader.bookmarked = !state.reader.bookmarked;
          showToast(state.reader.bookmarked ? "已添加当前页书签" : "已取消当前页书签");
          break;
        case "toggle-find":
          state.reader.findOpen = !state.reader.findOpen;
          render();
          break;
        case "toggle-continuous":
          state.reader.continuousMode = !state.reader.continuousMode;
          if (state.reader.continuousMode) state.reader.selectedAnnId = null;
          render();
          break;
        case "set-cont-color":
          state.reader.contColor = actEl.dataset.color;
          render();
          break;
        case "toggle-hud":
          state.overlay = null;
          state.reader.hudVisible = !state.reader.hudVisible;
          render();
          break;
        case "toggle-reader-rail":
          state.reader.showTabletRail = !state.reader.showTabletRail;
          state.overlay = null;
          render();
          break;
        case "select-ann":
          state.reader.selectedAnnId =
            state.reader.selectedAnnId === actEl.dataset.ann ? null : actEl.dataset.ann;
          if (state.overlay === "toc") state.overlay = null;
          render();
          break;
        case "ann-color": {
          const ann = book.annotations.find(a => a.id === actEl.dataset.ann);
          if (ann) ann.color = actEl.dataset.color;
          render();
          break;
        }
        case "ann-style": {
          const ann = book.annotations.find(a => a.id === actEl.dataset.ann);
          if (ann) ann.style = actEl.dataset.style;
          render();
          break;
        }
        case "ann-delete": {
          const idx = book.annotations.findIndex(a => a.id === actEl.dataset.ann);
          if (idx >= 0) {
            const [removed] = book.annotations.splice(idx, 1);
            state.reader.selectedAnnId = null;
            showToast("已删除该条划线", { undoAnn: { bookKey: book.key, ann: removed, idx } });
          }
          break;
        }
        case "undo-delete-ann": {
          const info = state.toast && state.toast.undoAnn;
          if (info) {
            const b = state.books.find(x => x.key === info.bookKey);
            if (b) b.annotations.splice(info.idx, 0, info.ann);
            state.toast = null;
            render();
          }
          break;
        }
        case "open-note":
          state.reader.noteAnnId = actEl.dataset.ann;
          state.overlay = "note";
          render();
          break;
        case "excerpt-to-doc": {
          const ann = book.annotations.find(a => a.id === actEl.dataset.ann);
          if (ann) {
            book.relatedDoc.blocks.push({
              type: "quote",
              text: ann.quote,
              refLabel: `《${book.title}》· ${Math.round(ann.progress * 100)}%`,
            });
            state.reader.selectedAnnId = null;
            state.overlay = null;
            if (isWide) {
              state.reader.rightDockOpen = true;
              state.reader.rightTab = "note";
            }
            showToast(`已摘入「${book.relatedDoc.title || "关联笔记"}」（含 CFI 回跳出处）`);
          }
          break;
        }
        case "excerpt-formula":
          book.relatedDoc.blocks.push({
            type: "quote",
            text: "[公式截选] Attention(Q, K, V) = softmax(QK^T / √d_k) V",
            refLabel: `《${book.title}》· 第 ${book.lastPage || 6} 页`,
          });
          showToast("已将公式框选摘图插入关联笔记");
          break;
        case "excerpt-figure":
          book.relatedDoc.blocks.push({
            type: "quote",
            text: "[插图摘录] 图 3-1 示能、自然映射与即时反馈闭环",
            refLabel: `《${book.title}》· 第 3 章 · 34%`,
          });
          state.overlay = null;
          showToast("已将插图摘入关联笔记");
          break;
        case "open-quick-ai":
          state.reader.quickAiTarget = actEl.dataset.ann || "";
          state.reader.quickAiOpen = true;
          state.reader.footnoteOpen = false;
          state.reader.selectedAnnId = null;
          render();
          break;
        case "ai-explain-figure":
          state.overlay = null;
          state.reader.quickAiTarget = "figure";
          state.reader.quickAiOpen = true;
          render();
          break;
        case "close-quick-ai":
          state.reader.quickAiOpen = false;
          render();
          break;
        case "save-quick-ai-note": {
          const target = book.annotations[0];
          if (target) {
            target.note =
              (target.note ? target.note + "\n" : "") +
              "AI 解读：通过清晰界面线索降低工作记忆负荷。";
          }
          state.reader.quickAiOpen = false;
          showToast("已保存为该段页边批注");
          break;
        }
        case "promote-ai-chat":
          state.reader.quickAiOpen = false;
          state.reader.rightTab = "ai";
          if (isWide) state.reader.rightDockOpen = true;
          else state.overlay = "companion";
          render();
          break;
        case "toggle-footnote":
          state.reader.footnoteOpen = !state.reader.footnoteOpen;
          state.reader.quickAiOpen = false;
          render();
          break;
        case "jump-footnote":
          state.reader.footnoteOpen = false;
          state.reader.jumpBackLabel = "第 3 章 · 34%";
          showToast("已跳转至文末注释，左下角可一键返回原位");
          break;
        case "jump-back":
          state.reader.jumpBackLabel = "";
          showToast("已回到 第 3 章 · 34%");
          break;
        case "open-lightbox":
          state.overlay = "lightbox";
          render();
          break;
        case "jump-toc": {
          const pct = Number(actEl.dataset.pct || 0) / 100;
          book.progress = pct;
          book.lastChapterTitle = actEl.dataset.title || book.lastChapterTitle;
          if (book.toc) {
            book.toc.forEach(item => {
              item.active = item.title === actEl.dataset.title;
            });
          }
          if (state.overlay === "toc") state.overlay = null;
          showToast(`已跳转至 ${book.lastChapterTitle}`);
          break;
        }
        case "step-progress": {
          const d = Number(actEl.dataset.delta || 0);
          book.progress = Math.max(0, Math.min(1, (book.progress || 0) + d));
          if (book.format === "pdf" && book.pageCount) {
            book.lastPage = Math.max(
              1,
              Math.min(book.pageCount, Math.round(book.progress * book.pageCount))
            );
          }
          render();
          break;
        }
        case "cycle-pdf-zoom": {
          const levels = [100, 125, 150, 85];
          const next = levels[(levels.indexOf(state.reader.pdfZoom) + 1) % levels.length];
          state.reader.pdfZoom = next;
          showToast(`PDF 缩放已切换至 ${next}%`);
          break;
        }
        case "typo-set":
          state.typo[actEl.dataset.k] = actEl.dataset.v;
          render();
          break;
        case "typo-step": {
          const k = actEl.dataset.k;
          const d = Number(actEl.dataset.d);
          if (k === "fontSize") {
            state.typo.fontSize = Math.max(13, Math.min(24, state.typo.fontSize + d));
          } else if (k === "lineHeight") {
            state.typo.lineHeight = Math.max(
              1.4,
              Math.min(2.2, Number((state.typo.lineHeight + d).toFixed(1)))
            );
          }
          render();
          break;
        }
        case "set-book-status":
          book.readingStatus = actEl.dataset.status;
          showToast(`阅读状态已更新为「${statusLabel(book.readingStatus)}」`);
          break;
        case "toggle-ai-anns":
          state.reader.aiIncludeAnns = !state.reader.aiIncludeAnns;
          render();
          break;
        case "ask-ai-preset": {
          const q = actEl.dataset.q;
          book.aiMessages.push({ role: "user", text: q });
          book.aiMessages.push({
            role: "assistant",
            thought: state.reader.aiIncludeAnns
              ? `已注入本书 ${book.annotations.length} 条标注与当前章节上下文`
              : "已读取当前章节正文",
            text: "已为你梳理完毕：\n• 核心观点围绕「外化认知」与「即时反馈」展开。\n• 你在 34% 与 36% 的两条批注形成呼应，建议合并进关联读书笔记。",
            refLabel: book.lastChapterTitle,
          });
          render();
          break;
        }
        case "send-ai-chat": {
          const q = (state.reader.aiDraft || "").trim();
          if (!q) break;
          state.reader.aiDraft = "";
          book.aiMessages.push({ role: "user", text: q });
          book.aiMessages.push({
            role: "assistant",
            thought: `已检索《${book.title}》章节索引与相关段落`,
            text: `针对「${q}」：本书在本章强调概念模型的一致性，手机与平板应复用同一套阅读术语与划线色板，仅按窗口宽度切换抽屉或停靠形态。`,
            refLabel: book.lastChapterTitle,
          });
          render();
          break;
        }
        case "append-note-line": {
          const txt = (state.reader.noteDraft || "").trim();
          if (!txt) break;
          state.reader.noteDraft = "";
          book.relatedDoc.blocks.push({ type: "p", text: txt });
          render();
          break;
        }
        case "pull-book": {
          const target = state.books.find(b => b.key === actEl.dataset.key);
          if (!target) break;
          clearInterval(pullTimer);
          state.reader.pullingKey = target.key;
          target.downloadPct = 14;
          render();
          pullTimer = setInterval(() => {
            target.downloadPct = Math.min(100, (target.downloadPct || 0) + 22);
            if (target.downloadPct >= 100) {
              clearInterval(pullTimer);
              pullTimer = null;
              state.reader.pullingKey = null;
              target.filePending = false;
              showToast(`《${target.title}》原书已下载并校验通过`);
            } else {
              render();
            }
          }, 320);
          break;
        }
        case "set-txt-split":
          state.txtSplitMode = actEl.dataset.mode;
          render();
          break;
        case "confirm-txt-import":
          state.overlay = null;
          state.activeBookKey = "ebook:5";
          state.page = "reader";
          showToast("TXT 已导入并固化 parse_options，跨端 CFI 永不漂移");
          break;
      }
      return;
    }

    // 轻点正文空白处切换沉浸 / HUD（不触发时说明点在交互元素上）
    const canvasTap = e.target.closest("[data-canvas-tap]");
    if (canvasTap && !e.target.closest("button,a,input,textarea")) {
      if (state.reader.selectedAnnId) {
        state.reader.selectedAnnId = null;
      } else {
        state.reader.hudVisible = !state.reader.hudVisible;
      }
      render();
    }
  });

  document.addEventListener("input", e => {
    const inp = e.target.closest("[data-input]");
    if (!inp) return;
    const k = inp.dataset.input;
    const book = getActiveBook();
    if (k === "search") {
      state.filter.query = inp.value;
      render();
      const restored = document.querySelector('[data-input="search"]');
      if (restored) {
        restored.focus();
        restored.setSelectionRange(restored.value.length, restored.value.length);
      }
    } else if (k === "find") {
      state.reader.findQuery = inp.value;
      render();
      const restored = document.querySelector('[data-input="find"]');
      if (restored) {
        restored.focus();
        restored.setSelectionRange(restored.value.length, restored.value.length);
      }
    } else if (k === "progress") {
      const pct = Number(inp.value) / 100;
      book.progress = pct;
      if (book.format === "pdf" && book.pageCount) {
        book.lastPage = Math.max(1, Math.round(pct * book.pageCount));
      }
      render();
    } else if (k === "edit-ann-note") {
      const ann = book.annotations.find(a => a.id === inp.dataset.ann);
      if (ann) ann.note = inp.value;
    } else if (k === "ai-prompt") {
      state.reader.aiDraft = inp.value;
    } else if (k === "note-append") {
      state.reader.noteDraft = inp.value;
    }
  });

  document.addEventListener("keydown", e => {
    if (e.key !== "Enter") return;
    const inp = e.target.closest("[data-input]");
    if (!inp) return;
    if (inp.dataset.input === "ai-prompt") {
      document.querySelector('[data-act="send-ai-chat"]')?.click();
    } else if (inp.dataset.input === "note-append") {
      document.querySelector('[data-act="append-note-line"]')?.click();
    }
  });

  // 主题族、明暗与重置
  document.getElementById("theme-family").addEventListener("change", e => {
    document.documentElement.setAttribute("data-theme", e.target.value);
  });

  document.getElementById("theme-mode").addEventListener("click", e => {
    const cur = document.documentElement.getAttribute("data-mode") === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-mode", cur);
    e.target.textContent = cur === "dark" ? "深色" : "浅色";
  });

  document.getElementById("btn-reset").addEventListener("click", () => {
    clearInterval(pullTimer);
    clearTimeout(toastTimer);
    state = createState();
    document.documentElement.setAttribute("data-theme", "paper");
    document.documentElement.setAttribute("data-mode", "light");
    document.getElementById("theme-family").value = "paper";
    document.getElementById("theme-mode").textContent = "浅色";
    render();
  });

  render();
})();

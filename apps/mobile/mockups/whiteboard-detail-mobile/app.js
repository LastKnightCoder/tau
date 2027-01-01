/* 移动端白板详情页交互设计稿 · 多视口共享状态机（手机 375 / iPad 竖屏 820 / iPad 横屏 1180） */
(function () {
  const { createPages } = window.WbdData;
  const { renderCanvas } = window.WbdCanvas;
  const {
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
  } = window.WbdChrome;
  const { renderOverlay } = window.WbdOverlays;

  const SCENES = {
    default: {
      banner:
        "<strong>场景 1 · 默认全画布：</strong>进入详情后平板自动收起左导航条释放整屏暖纸；iPad 顶部合并为单层三段式悬浮胶囊（告别 4 层堆叠），多页签浮于左下角、缩放适配浮于右下角；手机底部收敛为 5 枚克制高频槽位，不横向溢出。",
      pills: ["点画布任意元素选中并看上方属性浮条", "点底/顶栏「手写」「+」「大纲」实测切换"],
    },
    ink: {
      banner:
        "<strong>场景 2 · 手写笔模式：</strong>点「手写」展开紧凑一体托盘（钢笔 / 铅笔 / 荧光笔 / 局部擦 / 整笔擦 / 套索 + 快捷色板与线宽），不再拆分两个互相遮挡的浮条；点右侧调节图标可配置「仅用笔」与「左手模式」。",
      pills: ["切换墨水颜色观察画布笔迹实时变色", "点调参图标体验「左手模式」工具换侧"],
    },
    insert: {
      banner:
        "<strong>场景 3 · 统一插入入口（+）：</strong>彻底消除旧版顶栏 <code>⋯</code> 与画布 <code>⋯</code> 双重杂物抽屉。所有创建与引用（文字、导图、文档卡、白板引用、分栏、画框、图形、媒体）全部收敛到唯一的「+」分组面板。",
      pills: ["点任意卡片模拟插入到画布", "顶栏 ⋯ 只保留视图、协作与导出"],
    },
    selection: {
      banner:
        "<strong>场景 4 · 元素选中与停靠属性：</strong>属性浮条紧贴选中对象上方（文档卡带「打开原文」直达）；点「属性」在 iPad 横屏停靠 292px 右侧栏（无遮罩，边改边画），手机降级为不透明底部面板。",
      pills: ["点击画布上的手写笔迹块切换笔迹专属浮条", "切换配色实时更新便签与选中对象"],
    },
    outline: {
      banner:
        "<strong>场景 5 · 大纲停靠与本页查找：</strong>大纲开关钉在 iPad 左上面包屑旁，展开后以 276px 侧栏停靠进暖纸（不盖画布、不隐藏主工具条）；本页查找以紧凑浮条挂在右上角，实时定位命中对象。",
      pills: ["点击大纲项高亮对应画布对象", "随时收起或切换大纲/查找"],
    },
    pages: {
      banner:
        "<strong>场景 6 · 多页可视化管理：</strong>手机点顶栏页名、iPad 点左下 <code>SheetBar</code> 网格图标打开 2 列缩略图页面网格，取代旧版单行 4 个小按钮加凹槽展开条的拥挤列表；单页白板自动隐藏底部页签条。",
      pills: ["点页面卡片切换当前页", "点「新增一页」实时追加到 iPad 左下页签"],
    },
    collab: {
      banner:
        "<strong>场景 7 · 协作与画框演示：</strong>去掉旧版横切画布的 28px 协作状态条，改为顶栏克制的绿色「3人」状态胶囊 + 画布实时远程光标；演示模式收起全部编辑条，仅保留底部极简翻页控制胶囊。",
      pills: ["点顶栏绿色「3人」查看协作成员与结束共享", "点顶栏 ▶ 切换演示模式"],
    },
    focus: {
      banner:
        "<strong>场景 8 · 专注画布 & 手机文字编辑：</strong>iPad 点「专注」隐藏全部四周工具栏，留给 Apple Pencil 完整无干扰纸面；手机进入便签文字编辑时底栏平滑让位给富文本键盘条，顶栏切换为「编辑文字 · 完成」。",
      pills: ["在 iPad 侧点右上角「退出专注」恢复工具栏", "在手机侧点「完成」结束文字编辑"],
    },
  };

  function createState() {
    return {
      viewport: "compare",
      scene: "default",
      tool: "select", // select | ink | text | shape | arrow | mind
      ink: {
        mode: "pen", // pen | pencil | highlighter | eraser-part | eraser-whole | lasso
        color: "accent",
        width: 3.5,
        opacity: 100,
        fingerDraw: false,
        leftHanded: false,
      },
      pages: createPages(),
      activePageId: "p1",
      selectedId: null,
      elTone: "butter",
      sketchMode: false,
      zoom: 100,
      leftOutline: false,
      rightPanel: null, // null | properties
      findOpen: false,
      findQuery: "水位",
      collabActive: true,
      presenting: false,
      slideIndex: 0,
      focusMode: false,
      typing: false,
      overlay: null, // insert | pages | brush | menu | collab | outline | properties
      toast: null,
    };
  }

  let state = createState();
  let toastTimer = null;

  function showToast(msg) {
    clearTimeout(toastTimer);
    state.toast = msg;
    render();
    toastTimer = setTimeout(() => {
      state.toast = null;
      render();
    }, 2800);
  }

  function applyScene(scene) {
    state.scene = scene;
    state.overlay = null;
    state.focusMode = false;
    state.presenting = false;
    state.typing = false;
    state.findOpen = false;
    state.leftOutline = false;
    state.rightPanel = null;
    state.selectedId = null;
    state.tool = "select";

    if (scene === "ink") {
      state.tool = "ink";
      state.ink.mode = "pen";
    } else if (scene === "insert") {
      state.overlay = "insert";
    } else if (scene === "selection") {
      state.selectedId = "doc-1";
      state.rightPanel = "properties";
    } else if (scene === "outline") {
      state.leftOutline = true;
      state.findOpen = true;
      state.selectedId = "mind-1";
    } else if (scene === "pages") {
      state.overlay = "pages";
    } else if (scene === "collab") {
      state.collabActive = true;
      state.presenting = false;
      state.overlay = "collab";
    } else if (scene === "focus") {
      state.focusMode = true;
      state.typing = true;
      state.selectedId = "note-1";
    }
    render();
  }

  function frameSpecs() {
    if (state.viewport === "phone") {
      return [{ kind: "phone", label: "手机 · 紧凑档（底岛 + BottomSheet）", size: "375 × 812" }];
    }
    if (state.viewport === "tablet-port") {
      return [
        { kind: "tablet-port", label: "iPad 竖屏 · 中等档（全画布沉浸）", size: "820 × 1180" },
      ];
    }
    if (state.viewport === "tablet-land") {
      return [
        {
          kind: "tablet-land",
          label: "iPad 横屏 · 宽档（单层顶栏 + 停靠侧栏）",
          size: "1180 × 820",
        },
      ];
    }
    return [
      { kind: "phone", label: "手机 · 紧凑档（5 槽底岛）", size: "375 × 812" },
      { kind: "tablet-land", label: "iPad 横屏 · 宽档（全画布沉浸 + 停靠栏）", size: "1180 × 820" },
    ];
  }

  function renderDevice(spec) {
    const isPhone = spec.kind === "phone";
    const isWide = spec.kind === "tablet-land";

    // 场景 8 中手机端演示文字编辑键盘态，iPad 端同时演示专注无干扰态
    const devState =
      state.scene === "focus"
        ? { ...state, focusMode: !isPhone && state.focusMode, typing: isPhone && state.typing }
        : state;

    const showLeftDock =
      isWide && devState.leftOutline && !devState.focusMode && !devState.presenting;
    const showRightDock =
      isWide && devState.rightPanel === "properties" && !devState.focusMode && !devState.presenting;

    return `
      <div class="device-wrap">
        <div class="device-cap">
          <span class="tag-no">${spec.size}</span>
          <span>${spec.label}</span>
        </div>
        <div class="dev-box ${spec.kind}">
          <div class="device ${spec.kind}">
            ${renderStatusBar(spec.kind)}
            <div class="studio-shell">
              ${showLeftDock ? renderDockedOutline(devState) : ""}
              <div class="canvas-stage">
                ${renderCanvas(devState, spec.kind)}
                ${renderTopHud(devState, spec.kind)}
                ${renderInkTray(devState, spec.kind)}
                ${renderFindBar(devState)}
                ${renderPresentHud(devState)}
                ${isPhone ? renderPhoneBottomDock(devState) : renderIpadBottomChrome(devState)}
              </div>
              ${showRightDock ? renderDockedProperties(devState) : ""}
            </div>
            ${isPhone ? renderPhoneKeyboard(devState) : ""}
            ${renderOverlay(devState, spec.kind)}
            ${devState.toast ? `<div class="toast-slot"><div class="toast-bar">${devState.toast}</div></div>` : ""}
            <div class="home-bar" aria-hidden="true"></div>
          </div>
        </div>
      </div>
    `;
  }

  function render() {
    document.querySelectorAll(".vp-btn").forEach(b => {
      b.classList.toggle("on", b.dataset.vp === state.viewport);
    });
    document.querySelectorAll(".scene-pill").forEach(b => {
      b.classList.toggle("on", b.dataset.scene === state.scene);
    });

    const meta = SCENES[state.scene] || SCENES.default;
    const bannerText = document.getElementById("stage-banner-text");
    const bannerPills = document.getElementById("stage-banner-pills");
    if (bannerText) bannerText.innerHTML = meta.banner;
    if (bannerPills) {
      bannerPills.innerHTML = meta.pills
        .map(p => `<span class="mini-hint-pill">${p}</span>`)
        .join("");
    }

    const row = document.getElementById("frames-row");
    if (row) row.innerHTML = frameSpecs().map(renderDevice).join("");
  }

  function handleAction(el) {
    const act = el.dataset.act;
    switch (act) {
      case "toast":
        showToast(el.dataset.msg || "演示反馈");
        break;
      case "canvas-bg":
        if (state.selectedId) {
          state.selectedId = null;
          state.rightPanel = null;
          render();
        }
        break;
      case "select-el":
        state.selectedId = el.dataset.elId;
        render();
        break;
      case "select-el-close":
        state.selectedId = el.dataset.elId;
        state.overlay = null;
        render();
        break;
      case "delete-selected":
        state.selectedId = null;
        state.rightPanel = null;
        showToast("已删除选中对象（可撤销）");
        break;
      case "set-tool":
        state.tool = el.dataset.tool || "select";
        render();
        break;
      case "toggle-ink":
        state.tool = state.tool === "ink" ? "select" : "ink";
        render();
        break;
      case "set-ink-mode":
        state.ink.mode = el.dataset.inkMode;
        render();
        break;
      case "set-ink-color":
        state.ink.color = el.dataset.color;
        render();
        break;
      case "set-ink-width":
        state.ink.width = Number(el.dataset.width || 3.5);
        render();
        break;
      case "toggle-finger":
        state.ink.fingerDraw = !state.ink.fingerDraw;
        showToast(state.ink.fingerDraw ? "已开启单指绘制" : "已切换为仅 Apple Pencil 落笔");
        break;
      case "toggle-left-hand":
        state.ink.leftHanded = !state.ink.leftHanded;
        showToast(state.ink.leftHanded ? "已开启左手模式：撤销移至右侧" : "已恢复右手布局");
        break;
      case "open-panel":
        state.overlay = el.dataset.panel;
        render();
        break;
      case "close-overlay":
        state.overlay = null;
        render();
        break;
      case "insert-item":
        state.overlay = null;
        showToast(`已在画布中心插入「${el.dataset.label}」`);
        break;
      case "toggle-outline":
        if (state.viewport === "phone") {
          state.overlay = state.overlay === "outline" ? null : "outline";
        } else {
          state.leftOutline = !state.leftOutline;
          state.overlay = state.leftOutline ? "outline" : null;
        }
        render();
        break;
      case "toggle-properties":
        if (state.viewport === "phone") {
          state.overlay = state.overlay === "properties" ? null : "properties";
        } else {
          const next = state.rightPanel === "properties" ? null : "properties";
          state.rightPanel = next;
          state.overlay = next ? "properties" : null;
        }
        render();
        break;
      case "cycle-el-tone": {
        const order = ["butter", "accent", "sage", "sky"];
        const idx = order.indexOf(state.elTone);
        state.elTone = order[(idx + 1) % order.length];
        render();
        break;
      }
      case "set-el-tone":
        state.elTone = el.dataset.tone;
        render();
        break;
      case "toggle-sketch":
        state.sketchMode = !state.sketchMode;
        showToast(state.sketchMode ? "已开启手绘线条风格" : "已切回标准线条");
        break;
      case "fit-zoom":
        state.zoom = state.zoom === 100 ? 92 : 100;
        showToast(`画布已适配全貌（${state.zoom}%）`);
        break;
      case "fit-zoom-close":
        state.overlay = null;
        state.zoom = 100;
        showToast("画布已适配全貌（100%）");
        break;
      case "zoom-step": {
        const delta = Number(el.dataset.delta || 0);
        state.zoom = Math.max(60, Math.min(145, state.zoom + delta));
        render();
        break;
      }
      case "toggle-find":
        state.findOpen = !state.findOpen;
        render();
        break;
      case "open-find-close":
        state.overlay = null;
        state.findOpen = true;
        render();
        break;
      case "switch-page":
        state.activePageId = el.dataset.pageId;
        state.selectedId = null;
        render();
        break;
      case "switch-page-close":
        state.activePageId = el.dataset.pageId;
        state.overlay = null;
        state.selectedId = null;
        render();
        break;
      case "add-page": {
        const n = state.pages.length + 1;
        const id = `p${Date.now()}`;
        state.pages.push({ id, title: `第 ${n} 页`, elementsCount: 0, slides: [] });
        state.activePageId = id;
        state.overlay = null;
        showToast(`已新增并切换至「第 ${n} 页」`);
        break;
      }
      case "toggle-present":
        state.presenting = !state.presenting;
        state.slideIndex = 0;
        state.overlay = null;
        render();
        break;
      case "toggle-present-close":
        state.overlay = null;
        state.presenting = true;
        state.slideIndex = 0;
        render();
        break;
      case "slide-step":
        state.slideIndex = Math.max(
          0,
          Math.min(2, state.slideIndex + Number(el.dataset.delta || 0))
        );
        render();
        break;
      case "toggle-focus":
        state.focusMode = !state.focusMode;
        state.overlay = null;
        render();
        break;
      case "finish-typing":
        state.typing = false;
        showToast("已保存便签文字");
        break;
      case "toggle-collab-close":
        state.collabActive = !state.collabActive;
        state.overlay = null;
        showToast(state.collabActive ? "已发起共享协作" : "已结束共享并合入原白板");
        break;
    }
  }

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
      showToast("已重置演示画布");
    });
  }

  render();
})();

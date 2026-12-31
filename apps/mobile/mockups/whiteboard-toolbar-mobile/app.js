/* 移动端白板工具栏与选区重设计 · 状态机与交互响应（支持实时改样式、加选、长出导图节点、对比旧版痛点） */
(function () {
  const { SCENES } = window.WbTbData;
  const { renderCanvas } = window.WbTbCanvas;
  const {
    renderStatusBar,
    renderTopHud,
    renderPhoneBottomDock,
    renderInkTray,
    renderSubPanel,
    renderDockedInspector,
    renderPhoneKeyboard,
  } = window.WbTbBars;

  function initialMind() {
    return {
      rootText: "选区交互架构",
      layout: "logic", // mind | logic | org | tree
      palette: "classic", // classic | ink | mist | ocean | autumn | forest | berry | neon
      style: "solid", // solid | soft | outline
      preview: null, // null | { layout, palette, style }
      asDefault: false,
      hasSummary: false,
      hasBoundary: false,
      nodes: [
        { id: "mind-b1", text: "1. 按钮有名字", hasNote: true, collapsed: false },
        { id: "mind-b2", text: "2. 结构与配色", hasNote: false, collapsed: false },
        { id: "mind-b3", text: "3. 画布实时预览", hasNote: false, collapsed: true },
      ],
    };
  }

  function initialElements() {
    return {
      "frame-1": {
        kind: "frame",
        typeLabel: "画框",
        tone: "sage",
        locked: false,
        rotatable: false,
      },
      "doc-1": {
        kind: "doc",
        typeLabel: "PDF 摘录卡",
        tone: "sky",
        page: 12,
        locked: false,
        rotatable: true,
      },
      "arrow-1": {
        kind: "arrow",
        typeLabel: "连线",
        tone: "accent",
        route: "ortho",
        width: 2.2,
        locked: false,
        rotatable: false,
      },
      "shape-1": {
        kind: "shape",
        typeLabel: "形状",
        tone: "accent",
        fillMode: "soft",
        radius: 12,
        strokeWidth: 1.8,
        text: "断点快照校验",
        locked: false,
        rotatable: true,
      },
      "note-1": {
        kind: "note",
        typeLabel: "便签",
        tone: "butter",
        variant: "tinted",
        locked: false,
        rotatable: true,
      },
      "ink-1": {
        kind: "ink",
        typeLabel: "手写笔迹",
        tone: "accent",
        width: 3.5,
        faded: false,
        locked: false,
        rotatable: true,
      },
    };
  }

  function createState() {
    return {
      uiMode: "dock", // dock (推荐：手机底坞+iPad浮条) | float (双端浮条) | legacy (现状盲盒对照)
      viewport: "compare",
      scene: "shape",
      tool: "select",
      inkTool: "pen",
      selectedIds: ["shape-1"],
      additiveMode: false,
      grouped: false,
      subPanel: null, // null | style | more | align | mind-layout | mind-theme
      rightDocked: false,
      sketch: false,
      typing: false,
      mind: initialMind(),
      elements: initialElements(),
      toast: null,
    };
  }

  let state = createState();
  let timer = null;

  function notify(msg) {
    clearTimeout(timer);
    state.toast = msg;
    render();
    timer = setTimeout(() => {
      state.toast = null;
      render();
    }, 2400);
  }

  function applyScene(scene) {
    state.scene = scene;
    state.typing = false;
    state.tool = "select";
    state.additiveMode = false;
    state.subPanel = null;
    state.rightDocked = false;
    Object.values(state.elements).forEach(el => {
      el.locked = false;
    });

    if (scene === "shape") {
      state.selectedIds = ["shape-1"];
    } else if (scene === "mind") {
      state.selectedIds = ["mind-root"];
      state.subPanel = "mind-theme";
    } else if (scene === "style") {
      state.selectedIds = ["shape-1"];
      state.subPanel = "style";
      state.rightDocked = true;
    } else if (scene === "doc-arrow") {
      state.selectedIds = ["doc-1"];
    } else if (scene === "multi") {
      state.additiveMode = true;
      state.selectedIds = ["doc-1", "shape-1", "note-1"];
    } else if (scene === "more-lock") {
      state.selectedIds = ["shape-1"];
      state.subPanel = "more";
    } else if (scene === "ink") {
      state.tool = "ink";
      state.selectedIds = ["ink-1"];
    } else if (scene === "typing") {
      state.selectedIds = ["note-1"];
      state.typing = true;
    }
    render();
  }

  function specs() {
    if (state.viewport === "phone")
      return [{ kind: "phone", label: "手机 · 拇指单手热区（底岛原位选区坞）", size: "375 × 812" }];
    if (state.viewport === "tablet-port")
      return [{ kind: "tablet-port", label: "iPad 竖屏 · 近场带字胶囊浮条", size: "820 × 1180" }];
    if (state.viewport === "tablet-land")
      return [
        {
          kind: "tablet-land",
          label: "iPad 横屏 · 带字顶栏 + 近场浮条 + 纸内停靠",
          size: "1180 × 820",
        },
      ];
    return [
      { kind: "phone", label: "手机 · 底岛原位变身选区坞（零遮挡画布）", size: "375 × 812" },
      { kind: "tablet-land", label: "iPad 横屏 · 对象上方带字浮条 + 常驻顶栏", size: "1180 × 820" },
    ];
  }

  function renderFrame(spec) {
    const isPhone = spec.kind === "phone";
    const isWide = spec.kind === "tablet-land";
    const showRight = isWide && state.rightDocked && state.uiMode !== "legacy";
    return `
      <div class="device-wrap">
        <div class="device-cap"><span class="tag-no">${spec.size}</span><span>${spec.label}</span></div>
        <div class="dev-box ${spec.kind}">
          <div class="device ${spec.kind}">
            ${renderStatusBar(isPhone)}
            <div class="studio-shell">
              <div class="canvas-stage">
                ${renderCanvas(state, spec.kind)}
                ${renderTopHud(state, spec.kind)}
                ${renderInkTray(state)}
                ${renderSubPanel(state, spec.kind)}
                ${isPhone ? renderPhoneBottomDock(state) : ""}
                ${state.toast ? `<div class="toast-pill">${state.toast}</div>` : ""}
              </div>
              ${showRight ? renderDockedInspector(state) : ""}
            </div>
            ${isPhone ? renderPhoneKeyboard(state) : ""}
            <div class="home-bar" aria-hidden="true"></div>
          </div>
        </div>
      </div>
    `;
  }

  function render() {
    document
      .querySelectorAll("[data-mode-ui]")
      .forEach(b => b.classList.toggle("on", b.dataset.modeUi === state.uiMode));
    document
      .querySelectorAll(".vp-btn")
      .forEach(b => b.classList.toggle("on", b.dataset.vp === state.viewport));
    document
      .querySelectorAll(".scene-pill")
      .forEach(b => b.classList.toggle("on", b.dataset.scene === state.scene));

    const meta = SCENES[state.scene] || SCENES.shape;
    document.getElementById("stage-banner-text").innerHTML = meta.banner;
    document.getElementById("stage-banner-pills").innerHTML = meta.pills
      .map(p => `<span class="mini-hint-pill">${p}</span>`)
      .join("");
    document.getElementById("frames-row").innerHTML = specs().map(renderFrame).join("");
  }

  function firstEl() {
    return state.selectedIds.length ? state.elements[state.selectedIds[0]] : null;
  }

  function onAction(btn) {
    const act = btn.dataset.act;
    const el = firstEl();
    switch (act) {
      case "toast":
        notify(btn.dataset.msg || "操作已生效");
        break;
      case "canvas-bg":
        if (state.mind.preview) {
          Object.assign(state.mind, state.mind.preview);
          state.mind.preview = null;
        }
        state.selectedIds = [];
        state.additiveMode = false;
        state.subPanel = null;
        render();
        break;
      case "tap-el": {
        const id = btn.dataset.id;
        state.tool = "select";
        state.typing = false;
        if (state.additiveMode) {
          state.selectedIds = state.selectedIds.includes(id)
            ? state.selectedIds.filter(x => x !== id)
            : [...state.selectedIds, id];
        } else {
          state.selectedIds = [id];
          if (!id.startsWith("mind-") && ["mind-layout", "mind-theme"].includes(state.subPanel))
            state.subPanel = null;
          if (state.subPanel === "align") state.subPanel = null;
        }
        render();
        break;
      }
      case "clear-sel":
        state.selectedIds = [];
        state.additiveMode = false;
        state.subPanel = null;
        render();
        break;
      case "toggle-additive":
        state.additiveMode = !state.additiveMode;
        notify(state.additiveMode ? "已开启「加选」：点击画布任意元素累加选中" : "已退出加选模式");
        break;
      case "toggle-subpanel": {
        const p = btn.dataset.panel;
        state.subPanel = state.subPanel === p ? null : p;
        render();
        break;
      }
      case "close-subpanel":
        if (state.mind.preview) {
          Object.assign(state.mind, state.mind.preview);
          state.mind.preview = null;
        }
        state.subPanel = null;
        render();
        break;
      case "switch-mind-tab":
        state.subPanel = btn.dataset.panel;
        render();
        break;
      case "mind-preview-layout":
        state.mind.preview = {
          layout: btn.dataset.val,
          palette: state.mind.preview?.palette || state.mind.palette,
          style: state.mind.preview?.style || state.mind.style,
        };
        render();
        break;
      case "mind-preview-style":
        state.mind.preview = {
          layout: state.mind.preview?.layout || state.mind.layout,
          palette: state.mind.preview?.palette || state.mind.palette,
          style: btn.dataset.val,
        };
        render();
        break;
      case "mind-preview-palette":
        state.mind.preview = {
          layout: state.mind.preview?.layout || state.mind.layout,
          palette: btn.dataset.val,
          style: state.mind.preview?.style || state.mind.style,
        };
        render();
        break;
      case "mind-revert-preview":
        state.mind.preview = null;
        notify("已还原到打开面板前的结构与配色（未写入撤销栈）");
        break;
      case "mind-apply-preview":
        if (state.mind.preview) {
          Object.assign(state.mind, state.mind.preview);
          state.mind.preview = null;
        }
        state.subPanel = null;
        notify("已按整树 diff 一次性提交新导图外观（一步可撤销）");
        break;
      case "mind-toggle-default":
        state.mind.asDefault = !state.mind.asDefault;
        notify(state.mind.asDefault ? "已将当前布局与配色存为新导图默认" : "已取消设为新导图默认");
        break;
      case "mind-toggle-note": {
        const b = state.mind.nodes.find(n => n.id === state.selectedIds[0]);
        if (b) {
          if (b.hasNote) notify(`正在打开关联笔记《${b.text}》…`);
          else {
            b.hasNote = true;
            notify("已关联知识库笔记，节点右侧出现速览图标");
          }
        }
        break;
      }
      case "mind-toggle-fold": {
        const b = state.mind.nodes.find(n => n.id === state.selectedIds[0]);
        if (b) {
          b.collapsed = !b.collapsed;
          render();
        }
        break;
      }
      case "mind-toggle-summary":
        state.mind.hasSummary = !state.mind.hasSummary;
        notify(state.mind.hasSummary ? "已为同级分支添加概要括号" : "已移除概要");
        break;
      case "mind-toggle-boundary":
        state.mind.hasBoundary = !state.mind.hasBoundary;
        notify(state.mind.hasBoundary ? "已为同级分支添加虚线外框" : "已移除外框");
        break;
      case "toggle-right-dock":
        state.rightDocked = !state.rightDocked;
        if (state.rightDocked && !state.subPanel) state.subPanel = "style";
        render();
        break;
      case "set-tool":
        state.tool = btn.dataset.tool;
        if (state.tool === "ink") state.subPanel = null;
        render();
        break;
      case "set-ink-tool":
        state.inkTool = btn.dataset.ink;
        render();
        break;
      case "set-ink-tone":
        state.elements["ink-1"].tone = btn.dataset.tone;
        render();
        break;
      case "set-el-tone":
        state.selectedIds.forEach(id => {
          if (state.elements[id]) state.elements[id].tone = btn.dataset.tone;
        });
        render();
        break;
      case "set-fill-mode":
        if (el) el.fillMode = btn.dataset.val;
        render();
        break;
      case "set-radius":
        if (el) el.radius = Number(btn.dataset.val);
        render();
        break;
      case "set-note-var":
        if (el) el.variant = btn.dataset.val;
        render();
        break;
      case "toggle-sketch":
        state.sketch = !state.sketch;
        notify(state.sketch ? "已切换为手绘线条风格" : "已恢复标准几何线条");
        break;
      case "mind-add-child": {
        const m = state.mind;
        if (m.nodes.length < 4) {
          const id = `mind-b${m.nodes.length + 1}`;
          m.nodes.push({
            id,
            text: `${m.nodes.length + 1}. 新增分支`,
            hasNote: false,
            collapsed: false,
          });
          state.selectedIds = [id];
          notify("已新增子节点并按当前配色自动分配分支色相");
        } else {
          m.nodes = initialMind().nodes;
          state.selectedIds = ["mind-root"];
          notify("已重置演示分支数量");
        }
        break;
      }
      case "mind-add-sibling": {
        const m = state.mind;
        const id = `mind-b${m.nodes.length + 1}`;
        if (m.nodes.length < 4) {
          m.nodes.push({
            id,
            text: `${m.nodes.length + 1}. 同级兄弟`,
            hasNote: false,
            collapsed: false,
          });
          state.selectedIds = [id];
          notify("已在下方新增同级兄弟节点");
        } else {
          notify("已在当前层级新增同级节点");
        }
        break;
      }
      case "cycle-route":
        if (el) {
          const next = el.route === "ortho" ? "curve" : el.route === "curve" ? "straight" : "ortho";
          el.route = next;
          notify(
            `连线已切换为「${next === "ortho" ? "正交避障线" : next === "curve" ? "平滑曲线" : "直线"}」`
          );
        }
        break;
      case "cycle-ink-alpha":
        if (el) {
          el.faded = !el.faded;
          render();
        }
        break;
      case "open-source":
        notify("正在跳转 PDF 原文第 " + state.elements["doc-1"].page + " 页…");
        break;
      case "pdf-prev":
        state.elements["doc-1"].page = Math.max(1, state.elements["doc-1"].page - 1);
        render();
        break;
      case "pdf-next":
        state.elements["doc-1"].page = Math.min(48, state.elements["doc-1"].page + 1);
        render();
        break;
      case "toggle-lock":
        if (el) {
          el.locked = !el.locked;
          state.subPanel = null;
          notify(el.locked ? "已锁定：拖动不会误移，仅保留解锁与复制" : "已解锁，恢复完整编辑操作");
        }
        break;
      case "toggle-group":
        state.grouped = !state.grouped;
        notify(state.grouped ? `已将 ${state.selectedIds.length} 个元素组合为整体` : "已取消组合");
        break;
      case "duplicate-sel":
        notify("已创建选中对象副本（右下偏移 16px）");
        break;
      case "delete-sel":
        state.selectedIds = [];
        state.subPanel = null;
        notify("已删除选中对象（可点顶栏撤销恢复）");
        break;
      case "start-typing":
        state.typing = true;
        state.subPanel = null;
        render();
        break;
      case "stop-typing":
        state.typing = false;
        notify("已完成文字编辑");
        break;
    }
  }

  document.addEventListener("click", e => {
    const modeBtn = e.target.closest("[data-mode-ui]");
    if (modeBtn) {
      state.uiMode = modeBtn.dataset.modeUi;
      render();
      return;
    }
    const vpBtn = e.target.closest(".vp-btn");
    if (vpBtn) {
      state.viewport = vpBtn.dataset.vp;
      render();
      return;
    }
    const scBtn = e.target.closest(".scene-pill");
    if (scBtn) {
      applyScene(scBtn.dataset.scene);
      return;
    }
    const actBtn = e.target.closest("[data-act]");
    if (actBtn) {
      e.stopPropagation();
      onAction(actBtn);
    }
  });

  document.getElementById("theme-family")?.addEventListener("change", e => {
    document.documentElement.setAttribute("data-theme", e.target.value);
  });
  document.getElementById("theme-mode")?.addEventListener("click", e => {
    const next = document.documentElement.getAttribute("data-mode") === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-mode", next);
    e.currentTarget.textContent = next === "dark" ? "深色" : "浅色";
  });
  document.getElementById("btn-reset")?.addEventListener("click", () => {
    state = createState();
    notify("已重置演示画布");
  });

  render();
})();

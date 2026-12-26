/* Tau 白板手写体验交互主控制器（完整闭环交互：自由书写、局部/整笔擦除、套索跨卡拖动、改色、撤销重做） */
window.TAU_APP = (() => {
  const E = window.TAU_INK_ENGINE;
  const P = window.TAU_STATE_PRESETS;
  const UI = window.TAU_UI_CHROME;
  const I = window.TAU_ICONS;

  let viewport = "desktop"; // "desktop" | "ipad" | "split"
  let camera = { ...P.VIEWPORT_DEFAULTS.desktop };
  let state = P.createInitialState();
  state.ipadHandedness = "right"; // "right" | "left"
  state.showWristGuide = false;

  // 撤销 / 重做历史栈（保存画布数据快照：strokes, cards, selectedStrokeIds）
  let undoStack = [];
  let redoStack = [];
  let toastTimer = null;

  // 活动手势状态
  let gesture = null;
  let spaceHeld = false;
  let preSpaceMode = null;
  let quickPeekActive = false;
  let lastPointerScreen = null;

  const $ = id => document.getElementById(id);

  function snapshotModel() {
    return JSON.stringify({
      strokes: state.strokes,
      cards: state.cards,
      selectedStrokeIds: state.selectedStrokeIds,
      selectedCardId: state.selectedCardId,
    });
  }

  function pushUndo() {
    undoStack.push(snapshotModel());
    if (undoStack.length > 60) undoStack.shift();
    redoStack = [];
    syncUndoFlags();
  }

  function syncUndoFlags() {
    state.canUndo = undoStack.length > 0;
    state.canRedo = redoStack.length > 0;
  }

  function undo() {
    if (!undoStack.length) return;
    redoStack.push(snapshotModel());
    const prev = JSON.parse(undoStack.pop());
    Object.assign(state, prev);
    state.lassoOverlayPolygon = null;
    syncUndoFlags();
    showToast("已撤销上一步手势");
    renderAll();
  }

  function redo() {
    if (!redoStack.length) return;
    undoStack.push(snapshotModel());
    const next = JSON.parse(redoStack.pop());
    Object.assign(state, next);
    syncUndoFlags();
    showToast("已重做");
    renderAll();
  }

  function showToast(msg) {
    state.toast = msg;
    const el = $("canvas-toast");
    if (el) {
      el.textContent = msg;
      el.classList.add("visible");
    }
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      state.toast = null;
      const node = $("canvas-toast");
      if (node) node.classList.remove("visible");
    }, 2400);
  }

  function screenToWorld(clientX, clientY) {
    const pane = $("whiteboard-pane");
    const rect = pane.getBoundingClientRect();
    return {
      x: (clientX - rect.left - camera.panX) / camera.zoom,
      y: (clientY - rect.top - camera.panY) / camera.zoom,
      sx: clientX - rect.left,
      sy: clientY - rect.top,
    };
  }

  /* ───────── 加载 5 步故事预设或关键状态 ───────── */
  function loadScenario(stepId) {
    const hand = state.ipadHandedness;
    const wrist = state.showWristGuide;
    state = P.buildScenarioSnapshot(stepId);
    state.ipadHandedness = hand;
    state.showWristGuide = wrist;
    undoStack = [];
    redoStack = [];
    // 为步骤 2 预置一步可撤销历史（方便评审者直接按 ⌘Z 验证“一次连续擦除一步撤销”！）
    if (stepId === "step2") {
      const before = P.buildScenarioSnapshot("step1");
      undoStack.push(
        JSON.stringify({
          strokes: before.strokes,
          cards: before.cards,
          selectedStrokeIds: [],
          selectedCardId: null,
        })
      );
    }
    syncUndoFlags();
    renderAll();

    const hints = {
      normal: "普通白板态：顶部紧凑主工具栏，点手写或按 P 即刻书写",
      step1: "步骤 1：已进入手写态，可区分压感笔（黑）与等宽笔注释（蓝），直接落笔试试",
      step2: "步骤 2：数字 5 已局部擦出真实缺口（按 ⌘Z 可一步撤销），点左侧压感笔或按 E/P 续写",
      step3: "步骤 3：套索穿过卡片边缘仍只选中下方两行笔迹，可拖动或在选区上方改样式",
      step4: "步骤 4：荧光笔划重点已置于墨迹底层；现已切回指针，可拖动文档卡或按空格速览",
      step5: "步骤 5：浮条明确标注「改所选」，顶部笔盒仍保持下一笔（压感笔 · 绿），互不混淆",
    };
    if (hints[stepId]) showToast(hints[stepId]);
  }

  function triggerKeyState(keyId) {
    if (keyId === "brush-detail") {
      state.readonly = false;
      state.mainMode = "handwrite";
      state.inkTool = "pen";
      state.lastPenTool = "pen";
      state.selectedStrokeIds = [];
      state.openPopover = "brush";
      showToast("关键状态：笔刷详情浮层（真实起收笔预览 · 仅影响下一笔）");
    } else if (keyId === "eraser-compare") {
      loadScenario("step2");
      state.openPopover = "eraser";
      showToast("关键状态：局部与整笔橡皮对比（显示 1:1 直径与真实缺口）");
      return;
    } else if (keyId === "mixed-legacy") {
      loadScenario("step5");
      state.openPopover = "sel-color";
      showToast("关键状态：混合颜色选区 + 历史纯轮廓旧笔（改宽禁用说明）");
      return;
    } else if (keyId === "readonly") {
      state.readonly = !state.readonly;
      state.openPopover = null;
      state.selectedStrokeIds = [];
      showToast(state.readonly ? "已切换只读态：编辑入口隐藏，落笔被拦截" : "已恢复可编辑白板");
    } else if (keyId === "write-failed") {
      state.readonly = false;
      state.mainMode = "handwrite";
      state.openPopover = null;
      const draftId = "draft-unconfirmed-1";
      if (!state.strokes.some(s => s.id === draftId)) {
        state.strokes.push({
          id: draftId,
          group: "unconfirmed",
          brushKind: "pen",
          colorId: "primary",
          width: 3.0,
          opacity: 0.9,
          thinning: 0.6,
          unconfirmed: true,
          points: [
            [748, 434, 0.38],
            [760, 448, 0.78],
            [776, 422, 0.85],
            [796, 408, 0.42],
          ],
          dx: 0,
          dy: 0,
          cuts: [],
        });
      }
      state.writeFailedStrokeId = draftId;
      showToast("关键状态：写入暂时受阻，笔迹保留在画布草稿中，仅在故障时提示");
    } else if (keyId === "ipad-edge") {
      viewport = "ipad";
      camera = { ...P.VIEWPORT_DEFAULTS.ipad };
      state.showWristGuide = true;
      state.readonly = false;
      state.mainMode = "handwrite";
      state.inkTool = "lasso";
      // 选中最靠近顶栏的第一行公式，演示浮动属性条自动翻转到选区下方避让顶栏！
      const topIds = state.strokes.filter(s => s.id.startsWith("l1-")).map(s => s.id);
      state.selectedStrokeIds = topIds;
      state.openPopover = null;
      showToast("iPad 贴边避让：选区靠近顶栏时属性条自动翻转至下方，并标出手腕保护区");
      renderAll();
      return;
    }
    renderAll();
  }

  function setViewport(next) {
    viewport = next;
    camera = { ...P.VIEWPORT_DEFAULTS[next] };
    state.openPopover = null;
    if (next !== "ipad") state.showWristGuide = false;
    renderAll();
  }

  /* ───────── 渲染画布核心（卡片 + SVG 笔迹 + 实时预览 + 套索） ───────── */
  function renderCanvas() {
    const pane = $("whiteboard-pane");
    const world = $("canvas-world");
    if (!pane || !world) return;

    world.style.transform = `translate3d(${camera.panX}px, ${camera.panY}px, 0) scale(${camera.zoom})`;

    // 1. 渲染卡片（题目摘录 + 文档卡）
    const excerpt = state.cards.excerpt;
    const doc = state.cards.doc;
    const pointerMode = state.mainMode === "pointer" && !state.readonly;

    const cardsHtml = `
      <div class="wb-card excerpt-card ${state.selectedCardId === excerpt.id ? "selected" : ""}"
        data-card-id="${excerpt.id}"
        style="left:${excerpt.x}px;top:${excerpt.y}px;">
        <div class="excerpt-header">
          <span class="excerpt-tag">题目摘录</span>
          <span class="excerpt-lock" title="已固定位置，套索与橡皮不会误动">${I.lock}<span>已固定</span></span>
        </div>
        <div class="excerpt-body">
          <div class="excerpt-text">
            已知 <span class="excerpt-math">f(x) = x² − 2x</span>，在 <span class="excerpt-math">x = 3</span> 处求曲线的切线方程。
          </div>
          <div class="excerpt-graph">${window.TAU_STROKES_DATA.buildParabolaSvg()}</div>
        </div>
        <div class="excerpt-footer">
          <span class="excerpt-source">${I.bookOpen}<span>高等数学 · 第 34 页</span></span>
          <span>点击回跳原文</span>
        </div>
      </div>

      <div class="wb-card doc-card ${pointerMode ? "interactive" : ""} ${state.selectedCardId === doc.id ? "selected" : ""} ${quickPeekActive && state.selectedCardId === doc.id ? "quick-peek" : ""}"
        data-card-id="${doc.id}"
        style="left:${doc.x}px;top:${doc.y}px;">
        <div class="doc-card-head">
          <span class="doc-card-icon">${I.fileText}</span>
          <span class="doc-card-title">切线的几何意义</span>
        </div>
        <p class="doc-card-excerpt">
          函数在点 x₀ 处的导数 f′(x₀) 等于曲线在该点切线的斜率 k；由点斜式可得 y − f(x₀) = f′(x₀)(x − x₀)。
        </p>
        <div class="doc-card-meta">
          <span>文档卡 · 可双指/指针拖动</span>
          <span>${pointerMode ? "选中按空格速览" : "手写态已防误选"}</span>
        </div>
      </div>
    `;

    // 2. 渲染 SVG 笔迹（荧光笔置于底层，深色笔迹在上层，带真实局部擦除 <mask>）
    const sortedStrokes = [
      ...state.strokes.filter(s => s.brushKind === "high"),
      ...state.strokes.filter(s => s.brushKind !== "high"),
    ];

    const wholeHoverIds = gesture && gesture.kind === "erase-whole" ? gesture.hitIds : new Set();

    const defsList = [];
    const strokesSvg = sortedStrokes
      .map(s => {
        const dx = s.dx || 0;
        const dy = s.dy || 0;
        const hex = E.getColorHex(s.colorId);
        const isWholeTarget = wholeHoverIds.has(s.id);
        const maskAttr = s.cuts && s.cuts.length ? `mask="url(#mask-${s.id})"` : "";

        if (s.cuts && s.cuts.length) {
          const b = E.getStrokeBBox({ ...s, dx: 0, dy: 0 });
          const cutShapes = s.cuts
            .map(c => {
              if (c.points.length === 1) {
                return `<circle cx="${c.points[0][0]}" cy="${c.points[0][1]}" r="${c.radius}" fill="black" />`;
              }
              return `<polyline points="${c.points.map(p => `${p[0]},${p[1]}`).join(" ")}" stroke="black" stroke-width="${c.radius * 2}" fill="none" stroke-linecap="round" stroke-linejoin="round" />`;
            })
            .join("");
          defsList.push(`
            <mask id="mask-${s.id}" maskUnits="userSpaceOnUse" x="${b.x - 40}" y="${b.y - 40}" width="${b.width + 80}" height="${b.height + 80}">
              <rect x="${b.x - 40}" y="${b.y - 40}" width="${b.width + 80}" height="${b.height + 80}" fill="white" />
              ${cutShapes}
            </mask>
          `);
        }

        let body = "";
        if (s.brushKind === "pen") {
          const d = E.buildPressureRibbonPath(s.points, s.width, s.thinning ?? 0.65);
          body = `<path d="${d}" fill="${isWholeTarget ? "#B0564D" : hex}" fill-opacity="${isWholeTarget ? 0.35 : s.opacity}" />`;
        } else if (s.brushKind === "mono") {
          const d = E.buildCenterlinePath(s.points);
          body = `<path d="${d}" fill="none" stroke="${isWholeTarget ? "#B0564D" : hex}" stroke-width="${s.width}" stroke-opacity="${isWholeTarget ? 0.35 : s.opacity}" stroke-linecap="round" stroke-linejoin="round" />`;
        } else {
          const d = E.buildCenterlinePath(s.points);
          body = `<path d="${d}" fill="none" stroke="${isWholeTarget ? "#B0564D" : hex}" stroke-width="${s.width}" stroke-opacity="${isWholeTarget ? 0.25 : s.opacity}" stroke-linecap="butt" stroke-linejoin="round" style="mix-blend-mode:multiply;" />`;
        }

        // 未确认写入笔迹的温和虚线外框标记
        const unconfirmedBox = s.unconfirmed
          ? (() => {
              const bb = E.getStrokeBBox({ ...s, dx: 0, dy: 0 });
              return `<rect x="${bb.x - 4}" y="${bb.y - 4}" width="${bb.width + 8}" height="${bb.height + 8}" rx="6" fill="none" stroke="#B0564D" stroke-width="1.2" stroke-dasharray="4 3" />`;
            })()
          : "";

        return `<g data-stroke-id="${s.id}" transform="translate(${dx} ${dy})" ${maskAttr}>${body}${unconfirmedBox}</g>`;
      })
      .join("");

    // 3. 实时正在书写的预览笔迹
    let livePreviewSvg = "";
    if (gesture && gesture.kind === "draw" && gesture.points.length > 0) {
      const b = gesture.brush;
      const hex = E.getColorHex(b.colorId);
      if (b.kind === "pen") {
        livePreviewSvg = `<path d="${E.buildPressureRibbonPath(gesture.points, b.width, b.thinning)}" fill="${hex}" fill-opacity="${b.opacity}" />`;
      } else if (b.kind === "mono") {
        livePreviewSvg = `<path d="${E.buildCenterlinePath(gesture.points)}" fill="none" stroke="${hex}" stroke-width="${b.width}" stroke-opacity="${b.opacity}" stroke-linecap="round" stroke-linejoin="round" />`;
      } else {
        livePreviewSvg = `<path d="${E.buildCenterlinePath(gesture.points)}" fill="none" stroke="${hex}" stroke-width="${b.width}" stroke-opacity="${b.opacity}" stroke-linecap="butt" stroke-linejoin="round" />`;
      }
    }

    // 4. 实时或演示套索多边形 + 选中笔迹外框
    let lassoSvg = "";
    const poly =
      (gesture && gesture.kind === "lasso" ? gesture.points : state.lassoOverlayPolygon) || null;
    if (poly && poly.length > 2) {
      const ptsStr = poly.map(p => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
      lassoSvg += `<polygon points="${ptsStr}" fill="hsla(22,58%,42%,0.06)" stroke="hsl(22 58% 42%)" stroke-width="1.35" stroke-dasharray="5 4" />`;
    }

    const selStrokes = state.strokes.filter(s => state.selectedStrokeIds.includes(s.id));
    if (selStrokes.length > 0) {
      const bb = E.getGroupBBox(selStrokes);
      if (bb) {
        const x1 = bb.x - 8,
          y1 = bb.y - 8,
          w = bb.width + 16,
          h = bb.height + 16;
        const corners = [
          { id: "nw", cx: x1, cy: y1, cursor: "nwse-resize" },
          { id: "ne", cx: x1 + w, cy: y1, cursor: "nesw-resize" },
          { id: "sw", cx: x1, cy: y1 + h, cursor: "nesw-resize" },
          { id: "se", cx: x1 + w, cy: y1 + h, cursor: "nwse-resize" },
        ];
        lassoSvg += `
          <rect x="${x1}" y="${y1}" width="${w}" height="${h}" rx="10"
            fill="hsla(22,58%,42%,0.05)" stroke="hsl(22 58% 42%)" stroke-width="1.35" stroke-dasharray="4 3" style="cursor:move;" />
          ${corners
            .map(
              c => `<rect data-scale-handle="${c.id}" x="${c.cx - 4}" y="${c.cy - 4}" width="8" height="8" rx="2.5"
                fill="#FFFDF9" stroke="hsl(22 58% 42%)" stroke-width="1.5" style="cursor:${c.cursor};" />`
            )
            .join("")}
        `;
      }
    }

    world.innerHTML = `
      ${cardsHtml}
      <svg class="ink-svg-layer" aria-label="白板手写笔迹层">
        <defs>${defsList.join("")}</defs>
        ${strokesSvg}
        ${livePreviewSvg}
        ${lassoSvg}
      </svg>
    `;

    // 更新光标样式类
    pane.className = "whiteboard-pane";
    if (state.readonly) {
      pane.classList.add("cursor-readonly");
    } else if (state.mainMode === "hand" || spaceHeld) {
      pane.classList.add("cursor-hand");
      if (gesture && gesture.kind === "pan") pane.classList.add("dragging");
    } else if (state.mainMode === "handwrite") {
      if (state.inkTool === "eraser") {
        pane.classList.add(
          state.eraser.mode === "partial" ? "cursor-eraser-partial" : "cursor-eraser-whole"
        );
      } else if (state.inkTool === "lasso") {
        pane.classList.add("cursor-lasso");
      } else {
        pane.classList.add("cursor-pen");
      }
    }
  }

  /* ───────── 渲染所有浮动 Chrome 与外壳状态 ───────── */
  function renderChrome() {
    const layer = $("chrome-layer");
    const pane = $("whiteboard-pane");
    if (!layer || !pane) return;
    const rect = pane.getBoundingClientRect();

    const wristOverlay =
      viewport === "ipad" && state.showWristGuide
        ? `<div class="wrist-guard-zone ${state.ipadHandedness === "left" ? "left-hand" : "right-hand"}">
            <strong>${state.ipadHandedness === "left" ? "左手腕" : "右手腕"}掌触防误触区</strong>
            <span>主笔盒位于顶栏远离掌压；掌触不画线、不拖卡片、不点中底栏页签</span>
          </div>`
        : "";

    layer.innerHTML = `
      ${UI.renderPrimaryToolbar(state, viewport)}
      ${UI.renderInkDockBar(state, viewport)}
      ${UI.renderActivePopover(state, viewport)}
      ${UI.renderSelectionAttrBar(state, camera, rect, viewport)}
      ${UI.renderWriteErrorBanner(state)}
      ${UI.renderBottomChrome(state, camera, viewport)}
      ${wristOverlay}
    `;
  }

  function renderOuterShell() {
    const frame = $("viewport-frame");
    if (frame) {
      frame.className = `viewport-frame mode-${viewport}`;
    }

    // 同步顶部视口与模式按钮 aria-pressed
    document.querySelectorAll("[data-vp]").forEach(btn => {
      btn.setAttribute("aria-pressed", String(btn.dataset.vp === viewport));
    });
    document.querySelectorAll("[data-step]").forEach(btn => {
      btn.setAttribute("aria-pressed", String(btn.dataset.step === state.stepId));
    });

    const ipadControls = $("ipad-extra-controls");
    if (ipadControls) {
      ipadControls.style.display = viewport === "ipad" ? "inline-flex" : "none";
      const handBtn = $("btn-ipad-hand");
      if (handBtn) handBtn.textContent = state.ipadHandedness === "left" ? "左手书写" : "右手书写";
      const wristBtn = $("btn-ipad-wrist");
      if (wristBtn) wristBtn.setAttribute("aria-pressed", String(state.showWristGuide));
    }

    // 右上状态栏显示当前「下一笔」直观摘要（供评审快速核验）
    const badge = $("app-next-stroke-badge");
    if (badge) {
      if (state.readonly) {
        badge.textContent = "只读模式";
      } else if (state.mainMode === "handwrite") {
        const penKey = ["pen", "mono", "high"].includes(state.inkTool)
          ? state.inkTool
          : state.lastPenTool;
        const b = state.brushes[penKey];
        const toolText =
          state.inkTool === "eraser"
            ? `橡皮（${state.eraser.mode === "partial" ? `局部 ${state.eraser.diameter}px` : "整笔"}）`
            : state.inkTool === "lasso"
              ? "手写套索（仅笔迹）"
              : `${b.label} · ${E.getColorLabel(b.colorId)}`;
        badge.textContent = `当前：${toolText}`;
      } else {
        badge.textContent = state.mainMode === "hand" ? "抓手平移" : "普通白板指针";
      }
    }
  }

  function renderAll() {
    renderOuterShell();
    renderCanvas();
    renderChrome();
    updateCustomCursor();
  }

  /* ───────── 实时自定义橡皮光标（1:1 真实作用直径 / 整笔红色断笔圈） ───────── */
  function updateCustomCursor() {
    const el = $("ink-cursor-overlay");
    if (!el) return;
    const showEraser =
      !state.readonly &&
      !spaceHeld &&
      state.mainMode === "handwrite" &&
      state.inkTool === "eraser" &&
      lastPointerScreen;

    if (!showEraser) {
      el.classList.remove("visible");
      return;
    }

    el.classList.add("visible");
    el.style.left = `${lastPointerScreen.sx}px`;
    el.style.top = `${lastPointerScreen.sy}px`;

    if (state.eraser.mode === "partial") {
      const px = Math.max(8, Math.round(state.eraser.diameter * camera.zoom));
      el.innerHTML = `<div class="eraser-circle-cursor" style="width:${px}px;height:${px}px;"></div>`;
    } else {
      el.innerHTML = `<div class="eraser-whole-cursor">${I.close}</div>`;
    }
  }

  /* ───────── 指针交互处理（画布落笔、擦除、套索、拖动卡片、平移） ───────── */
  function handleCanvasPointerDown(ev) {
    if (ev.target.closest("[data-chrome='true']")) return;
    if (ev.button !== 0 && ev.button !== 1) return;

    // 点空白画布自动关掉工具浮层
    if (state.openPopover) {
      state.openPopover = null;
      renderChrome();
    }

    const pt = screenToWorld(ev.clientX, ev.clientY);
    lastPointerScreen = { sx: pt.sx, sy: pt.sy };

    // 中键或抓手或空格临时平移
    if (ev.button === 1 || state.mainMode === "hand" || spaceHeld) {
      gesture = {
        kind: "pan",
        startX: ev.clientX,
        startY: ev.clientY,
        origPanX: camera.panX,
        origPanY: camera.panY,
      };
      ev.currentTarget.setPointerCapture(ev.pointerId);
      renderCanvas();
      return;
    }

    if (state.readonly) {
      showToast("当前白板为只读状态，不能落笔或修改");
      return;
    }

    // 选区四角等比缩放手柄（指针态与套索态均可用，复用仿射坐标，旧轮廓笔亦可安全等比缩放）
    const scaleHandle = ev.target.closest("[data-scale-handle]");
    if (scaleHandle && state.selectedStrokeIds.length > 0) {
      const selStrokes = state.strokes.filter(s => state.selectedStrokeIds.includes(s.id));
      const bb = E.getGroupBBox(selStrokes);
      if (bb) {
        pushUndo();
        const cx = bb.x + bb.width / 2;
        const cy = bb.y + bb.height / 2;
        const startDist = Math.max(12, Math.hypot(pt.x - cx, pt.y - cy));
        const origSnap = new Map(
          selStrokes.map(s => [
            s.id,
            {
              dx: s.dx || 0,
              dy: s.dy || 0,
              points: s.points.map(p => [...p]),
              cuts: JSON.parse(JSON.stringify(s.cuts || [])),
            },
          ])
        );
        gesture = { kind: "scale-strokes", cx, cy, startDist, origSnap };
        ev.currentTarget.setPointerCapture(ev.pointerId);
        renderAll();
        return;
      }
    }

    // ─── 普通指针模式（可点选/拖动卡片或笔迹） ───
    if (state.mainMode === "pointer") {
      const cardEl = ev.target.closest("[data-card-id]");
      if (cardEl) {
        const cid = cardEl.dataset.cardId;
        state.selectedCardId = cid;
        state.selectedStrokeIds = [];
        const card = cid === "card-doc" ? state.cards.doc : state.cards.excerpt;
        if (!card.locked) {
          pushUndo();
          gesture = { kind: "drag-card", cardId: cid, startW: pt, origX: card.x, origY: card.y };
          ev.currentTarget.setPointerCapture(ev.pointerId);
        } else {
          showToast("题目摘录卡已固定，解锁后可移动");
        }
        renderAll();
        return;
      }

      // 点选已有笔迹
      const hitStroke = [...state.strokes].reverse().find(s => E.hitTestStroke(s, pt.x, pt.y, 6));
      if (hitStroke) {
        state.selectedCardId = null;
        if (!state.selectedStrokeIds.includes(hitStroke.id)) {
          state.selectedStrokeIds = [hitStroke.id];
        }
        pushUndo();
        const origOffsets = new Map(
          state.strokes
            .filter(s => state.selectedStrokeIds.includes(s.id))
            .map(s => [s.id, { dx: s.dx || 0, dy: s.dy || 0 }])
        );
        gesture = { kind: "drag-strokes", startW: pt, origOffsets };
        ev.currentTarget.setPointerCapture(ev.pointerId);
        renderAll();
        return;
      }

      // 点空白取消选中
      state.selectedCardId = null;
      state.selectedStrokeIds = [];
      state.lassoOverlayPolygon = null;
      renderAll();
      return;
    }

    // ─── 手写模式：三支笔（支持停顿 ~320ms 自动拉直模拟） ───
    if (["pen", "mono", "high"].includes(state.inkTool)) {
      state.selectedStrokeIds = [];
      state.selectedCardId = null;
      state.lassoOverlayPolygon = null;
      const brush = { ...state.brushes[state.inkTool] };
      gesture = {
        kind: "draw",
        brush,
        points: [[pt.x, pt.y, 0.55]],
        lastTime: performance.now(),
        snapped: false,
        snapTimer: null,
      };
      ev.currentTarget.setPointerCapture(ev.pointerId);
      renderAll();
      return;
    }

    // ─── 手写模式：橡皮（局部 / 整笔，只作用可编辑笔迹） ───
    if (state.inkTool === "eraser") {
      state.selectedStrokeIds = [];
      state.lassoOverlayPolygon = null;
      if (state.eraser.mode === "partial") {
        pushUndo();
        const radius = state.eraser.diameter / 2;
        const cutId = `cut-${Date.now()}`;
        gesture = {
          kind: "erase-partial",
          cutId,
          radius,
          points: [[pt.x, pt.y]],
          touched: new Set(),
        };
        applyPartialErasePoint(gesture, pt.x, pt.y);
      } else {
        gesture = { kind: "erase-whole", hitIds: new Set() };
        collectWholeEraseHit(gesture, pt.x, pt.y);
      }
      ev.currentTarget.setPointerCapture(ev.pointerId);
      renderAll();
      return;
    }

    // ─── 手写模式：仅笔迹套索 ───
    if (state.inkTool === "lasso") {
      // 如果已有选区，且点在选区包围盒内 → 直接拖动选中笔迹！
      if (
        state.selectedStrokeIds.length > 0 &&
        state.lassoMode === "replace" &&
        !ev.shiftKey &&
        !ev.altKey
      ) {
        const selStrokes = state.strokes.filter(s => state.selectedStrokeIds.includes(s.id));
        const bb = E.getGroupBBox(selStrokes);
        if (
          bb &&
          pt.x >= bb.x - 10 &&
          pt.x <= bb.x + bb.width + 10 &&
          pt.y >= bb.y - 10 &&
          pt.y <= bb.y + bb.height + 10
        ) {
          pushUndo();
          const origOffsets = new Map(
            selStrokes.map(s => [s.id, { dx: s.dx || 0, dy: s.dy || 0 }])
          );
          gesture = { kind: "drag-strokes", startW: pt, origOffsets };
          state.lassoOverlayPolygon = null;
          ev.currentTarget.setPointerCapture(ev.pointerId);
          renderAll();
          return;
        }
      }

      // 否则起新套索圈选
      const effectiveMode = ev.altKey ? "subtract" : ev.shiftKey ? "add" : state.lassoMode;
      state.lassoOverlayPolygon = null;
      gesture = { kind: "lasso", mode: effectiveMode, points: [[pt.x, pt.y]] };
      ev.currentTarget.setPointerCapture(ev.pointerId);
      renderCanvas();
    }
  }

  function applyPartialErasePoint(g, wx, wy) {
    const r = g.radius;
    for (const s of state.strokes) {
      if (E.hitTestStroke(s, wx, wy, r)) {
        const lx = wx - (s.dx || 0);
        const ly = wy - (s.dy || 0);
        let cut = s.cuts.find(c => c.id === g.cutId);
        if (!cut) {
          cut = { id: g.cutId, radius: r, points: [] };
          s.cuts.push(cut);
        }
        cut.points.push([Number(lx.toFixed(1)), Number(ly.toFixed(1))]);
        g.touched.add(s.id);
      }
    }
  }

  function collectWholeEraseHit(g, wx, wy) {
    for (const s of state.strokes) {
      if (E.hitTestStroke(s, wx, wy, 7)) {
        g.hitIds.add(s.id);
      }
    }
  }

  function handleCanvasPointerMove(ev) {
    // 指针悬停在工具栏或浮层上时自动隐藏自定义橡皮圆圈光标，恢复系统指针
    if (!gesture && ev.target.closest && ev.target.closest("[data-chrome='true']")) {
      if (lastPointerScreen) {
        lastPointerScreen = null;
        updateCustomCursor();
      }
      return;
    }

    const pt = screenToWorld(ev.clientX, ev.clientY);
    lastPointerScreen = { sx: pt.sx, sy: pt.sy };
    updateCustomCursor();

    if (!gesture) return;

    if (gesture.kind === "pan") {
      camera.panX = gesture.origPanX + (ev.clientX - gesture.startX);
      camera.panY = gesture.origPanY + (ev.clientY - gesture.startY);
      renderCanvas();
      renderChrome();
      return;
    }

    if (gesture.kind === "drag-card") {
      const card = gesture.cardId === "card-doc" ? state.cards.doc : state.cards.excerpt;
      card.x = Math.round(gesture.origX + (pt.x - gesture.startW.x));
      card.y = Math.round(gesture.origY + (pt.y - gesture.startW.y));
      renderCanvas();
      return;
    }

    if (gesture.kind === "drag-strokes") {
      const ddx = pt.x - gesture.startW.x;
      const ddy = pt.y - gesture.startW.y;
      for (const s of state.strokes) {
        const orig = gesture.origOffsets.get(s.id);
        if (orig) {
          s.dx = Number((orig.dx + ddx).toFixed(1));
          s.dy = Number((orig.dy + ddy).toFixed(1));
        }
      }
      renderCanvas();
      renderChrome();
      return;
    }

    if (gesture.kind === "scale-strokes") {
      const dist = Math.max(10, Math.hypot(pt.x - gesture.cx, pt.y - gesture.cy));
      const factor = Math.max(0.45, Math.min(2.4, dist / gesture.startDist));
      for (const s of state.strokes) {
        const orig = gesture.origSnap.get(s.id);
        if (!orig) continue;
        s.points = orig.points.map(p => [
          Number((gesture.cx + (p[0] + orig.dx - gesture.cx) * factor - orig.dx).toFixed(1)),
          Number((gesture.cy + (p[1] + orig.dy - gesture.cy) * factor - orig.dy).toFixed(1)),
          p[2],
        ]);
        s.cuts = orig.cuts.map(c => ({
          ...c,
          radius: Number((c.radius * factor).toFixed(1)),
          points: c.points.map(cp => [
            Number((gesture.cx + (cp[0] + orig.dx - gesture.cx) * factor - orig.dx).toFixed(1)),
            Number((gesture.cy + (cp[1] + orig.dy - gesture.cy) * factor - orig.dy).toFixed(1)),
          ]),
        }));
      }
      renderCanvas();
      renderChrome();
      return;
    }

    if (gesture.kind === "draw") {
      const prev = gesture.points[gesture.points.length - 1];
      const dist = Math.hypot(pt.x - prev[0], pt.y - prev[1]);
      if (dist < 1.8) return;
      clearTimeout(gesture.snapTimer);
      if (gesture.snapped) {
        // 已拉直后拖动末端可自由调整直线终点
        const start = gesture.points[0];
        gesture.points = [
          start,
          [(start[0] + pt.x) / 2, (start[1] + pt.y) / 2, 0.7],
          [Number(pt.x.toFixed(1)), Number(pt.y.toFixed(1)), 0.65],
        ];
        renderCanvas();
        return;
      }
      const now = performance.now();
      const dt = Math.max(4, now - gesture.lastTime);
      const velocity = dist / dt;
      const p =
        ev.pointerType === "pen" && ev.pressure > 0
          ? ev.pressure
          : Math.max(0.28, Math.min(0.92, 0.88 - velocity * 0.28));
      gesture.points.push([Number(pt.x.toFixed(1)), Number(pt.y.toFixed(1)), Number(p.toFixed(2))]);
      gesture.lastTime = now;

      // 停顿约 320ms 自动拉直（模拟 Hold-to-Snap 直线体验）
      const activeG = gesture;
      activeG.snapTimer = setTimeout(() => {
        if (gesture !== activeG || activeG.points.length < 4) return;
        const first = activeG.points[0];
        const last = activeG.points[activeG.points.length - 1];
        if (Math.hypot(last[0] - first[0], last[1] - first[1]) < 36) return;
        activeG.snapped = true;
        activeG.points = [first, [(first[0] + last[0]) / 2, (first[1] + last[1]) / 2, 0.72], last];
        showToast("停顿已自动拉直（继续拖动可调终点角度）");
        renderCanvas();
      }, 320);
      renderCanvas();
      return;
    }

    if (gesture.kind === "erase-partial") {
      applyPartialErasePoint(gesture, pt.x, pt.y);
      renderCanvas();
      return;
    }

    if (gesture.kind === "erase-whole") {
      collectWholeEraseHit(gesture, pt.x, pt.y);
      renderCanvas();
      return;
    }

    if (gesture.kind === "lasso") {
      const prev = gesture.points[gesture.points.length - 1];
      if (Math.hypot(pt.x - prev[0], pt.y - prev[1]) >= 4) {
        gesture.points.push([pt.x, pt.y]);
        renderCanvas();
      }
    }
  }

  function handleCanvasPointerUp(ev) {
    if (!gesture) return;
    const g = gesture;
    gesture = null;

    if (g.kind === "draw") {
      clearTimeout(g.snapTimer);
      pushUndo();
      const b = g.brush;
      state.strokes.push({
        id: `usr-${Date.now()}`,
        group: "user",
        brushKind: b.kind,
        colorId: b.colorId,
        width: b.width,
        opacity: b.opacity,
        thinning: b.thinning,
        points: g.points,
        dx: 0,
        dy: 0,
        cuts: [],
      });
      renderAll();
      return;
    }

    if (g.kind === "erase-partial") {
      if (g.touched.size === 0) {
        undoStack.pop();
        syncUndoFlags();
      } else if (state.eraser.autoReturn) {
        state.inkTool = state.lastPenTool || "pen";
        const b = state.brushes[state.inkTool];
        showToast(`已局部擦除并自动回${b.label}（⌘Z 可一步撤销）`);
      } else {
        showToast(`局部擦除完成（共影响 ${g.touched.size} 笔，⌘Z 可一步撤销）`);
      }
      renderAll();
      return;
    }

    if (g.kind === "erase-whole") {
      if (g.hitIds.size > 0) {
        pushUndo();
        state.strokes = state.strokes.filter(s => !g.hitIds.has(s.id));
        if (state.eraser.autoReturn) {
          state.inkTool = state.lastPenTool || "pen";
          const b = state.brushes[state.inkTool];
          showToast(`已整笔擦除 ${g.hitIds.size} 笔并自动回${b.label}`);
        } else {
          showToast(`整笔擦除 ${g.hitIds.size} 笔（⌘Z 可一步撤销，题卡与文档未受影响）`);
        }
      }
      renderAll();
      return;
    }

    if (g.kind === "lasso") {
      const pt = screenToWorld(ev.clientX, ev.clientY);
      let hits = [];
      if (g.points.length < 5) {
        // 短按视为点选单笔（仅笔迹）
        const hit = [...state.strokes].reverse().find(s => E.hitTestStroke(s, pt.x, pt.y, 7));
        if (hit) hits = [hit.id];
      } else {
        hits = state.strokes.filter(s => E.strokeIntersectsLasso(s, g.points)).map(s => s.id);
      }

      if (g.mode === "add") {
        state.selectedStrokeIds = [...new Set([...state.selectedStrokeIds, ...hits])];
      } else if (g.mode === "subtract") {
        const drop = new Set(hits);
        state.selectedStrokeIds = state.selectedStrokeIds.filter(id => !drop.has(id));
      } else {
        state.selectedStrokeIds = hits;
      }

      if (state.selectedStrokeIds.length > 0) {
        showToast(`套索仅选中 ${state.selectedStrokeIds.length} 笔手写内容，卡片与题图已自动避开`);
      } else if (g.points.length >= 5) {
        showToast("圈选范围内无可编辑笔迹（套索默认不选卡片与擦空区域）");
      }
      renderAll();
      return;
    }

    renderAll();
  }

  /* ───────── Chrome 点击与表单事件委托 ───────── */
  function handleChromeClick(ev) {
    const target = ev.target.closest("[data-action]");
    if (!target) return;
    ev.stopPropagation();
    const action = target.dataset.action;

    if (action === "activate-pointer") {
      state.mainMode = state.lastPointerMode;
      state.openPopover = null;
      renderAll();
      return;
    }

    if (action === "set-pointer-mode") {
      state.lastPointerMode = target.dataset.mode;
      state.mainMode = target.dataset.mode;
      state.openPopover = null;
      renderAll();
      return;
    }

    if (action === "activate-handwrite") {
      state.mainMode = "handwrite";
      state.selectedCardId = null;
      state.openPopover = null;
      renderAll();
      return;
    }

    if (action === "select-ink-tool") {
      const tool = target.dataset.tool;
      const alreadyActive = state.mainMode === "handwrite" && state.inkTool === tool;
      state.mainMode = "handwrite";
      state.selectedCardId = null;

      if (alreadyActive) {
        // 再次点击当前已激活的笔或橡皮 → 展开/收起详细设置浮层（无悬停依赖，iPad 也顺手！）
        if (["pen", "mono", "high"].includes(tool)) {
          state.openPopover = state.openPopover === "brush" ? null : "brush";
        } else if (tool === "eraser") {
          state.openPopover = state.openPopover === "eraser" ? null : "eraser";
        }
      } else {
        state.inkTool = tool;
        if (["pen", "mono", "high"].includes(tool)) state.lastPenTool = tool;
        state.openPopover = null;
        if (tool !== "lasso") {
          state.selectedStrokeIds = [];
          state.lassoOverlayPolygon = null;
        }
      }
      renderAll();
      return;
    }

    if (action === "return-last-pen") {
      state.mainMode = "handwrite";
      state.inkTool = state.lastPenTool || "pen";
      state.selectedStrokeIds = [];
      state.lassoOverlayPolygon = null;
      state.openPopover = null;
      const b = state.brushes[state.inkTool];
      showToast(
        `已回到 ${b.label}（保留 ${E.getColorLabel(b.colorId)} · ${b.width.toFixed(1)}px）`
      );
      renderAll();
      return;
    }

    if (action === "quick-color") {
      const key = ["pen", "mono", "high"].includes(state.inkTool)
        ? state.inkTool
        : state.lastPenTool;
      state.brushes[key].colorId = target.dataset.color;
      renderChrome();
      renderOuterShell();
      return;
    }

    if (action === "quick-width") {
      const key = ["pen", "mono", "high"].includes(state.inkTool)
        ? state.inkTool
        : state.lastPenTool;
      state.brushes[key].width = Number(target.dataset.width);
      renderChrome();
      renderOuterShell();
      return;
    }

    if (action === "set-eraser-mode") {
      state.eraser.mode = target.dataset.mode;
      renderAll();
      return;
    }

    if (action === "set-eraser-size") {
      state.eraser.diameter = Number(target.dataset.size);
      renderAll();
      return;
    }

    if (action === "set-lasso-mode") {
      state.lassoMode = target.dataset.mode;
      renderChrome();
      return;
    }

    if (action === "toggle-eraser-autoreturn") {
      state.eraser.autoReturn = !state.eraser.autoReturn;
      showToast(
        state.eraser.autoReturn ? "已开启：擦完一笔自动回到上支笔" : "已关闭：擦除后保持在橡皮"
      );
      renderChrome();
      return;
    }

    if (action === "toggle-finger-draw") {
      state.ipadFingerDraw = !state.ipadFingerDraw;
      showToast(
        state.ipadFingerDraw
          ? "已允许手指书写（没带笔时也可圈画）"
          : "已恢复仅 Apple Pencil 落笔、单指平移"
      );
      renderChrome();
      return;
    }

    if (action === "toggle-ipad-add-lasso") {
      state.lassoMode = state.lassoMode === "add" ? "replace" : "add";
      showToast(
        state.lassoMode === "add" ? "接着圈选：新圈到的笔迹会并入当前选区" : "已切回普通圈选"
      );
      renderChrome();
      return;
    }

    if (action === "toggle-popover") {
      const pop = target.dataset.popover;
      state.openPopover = state.openPopover === pop ? null : pop;
      renderChrome();
      return;
    }

    if (action === "close-popover") {
      state.openPopover = null;
      renderChrome();
      return;
    }

    if (action === "toggle-legacy-note") {
      state.showLegacyWidthNote = !state.showLegacyWidthNote;
      renderChrome();
      return;
    }

    // ─── 修改所选笔迹属性（不影响顶部下一笔设置！） ───
    if (action === "apply-sel-color") {
      const cid = target.dataset.color;
      pushUndo();
      for (const s of state.strokes) {
        if (state.selectedStrokeIds.includes(s.id)) s.colorId = cid;
      }
      state.openPopover = null;
      const nextB = state.brushes[state.lastPenTool];
      showToast(
        `已将所选 ${state.selectedStrokeIds.length} 笔改为${E.getColorLabel(cid)}（下一笔仍为 ${nextB.label}·${E.getColorLabel(nextB.colorId)}）`
      );
      renderAll();
      return;
    }

    if (action === "apply-sel-width") {
      const w = Number(target.dataset.width);
      pushUndo();
      for (const s of state.strokes) {
        if (state.selectedStrokeIds.includes(s.id) && !s.legacyOutlineOnly) s.width = w;
      }
      state.openPopover = null;
      showToast(`已将所选笔迹改为 ${w} px（一步可撤销）`);
      renderAll();
      return;
    }

    if (action === "sel-opacity-toggle") {
      pushUndo();
      const targets = state.strokes.filter(s => state.selectedStrokeIds.includes(s.id));
      const nextOp = targets.some(s => s.opacity > 0.7) ? 0.45 : 1;
      targets.forEach(s => (s.opacity = nextOp));
      showToast(`已调整所选笔迹不透明度为 ${Math.round(nextOp * 100)}%`);
      renderAll();
      return;
    }

    if (action === "sel-duplicate") {
      pushUndo();
      const clones = state.strokes
        .filter(s => state.selectedStrokeIds.includes(s.id))
        .map((s, idx) => ({
          ...JSON.parse(JSON.stringify(s)),
          id: `dup-${Date.now()}-${idx}`,
          dx: (s.dx || 0) + 22,
          dy: (s.dy || 0) + 22,
        }));
      state.strokes.push(...clones);
      state.selectedStrokeIds = clones.map(c => c.id);
      showToast(`已创建 ${clones.length} 笔副本`);
      renderAll();
      return;
    }

    if (action === "sel-delete") {
      deleteSelectedStrokes();
      return;
    }

    if (action === "undo") {
      undo();
      return;
    }
    if (action === "redo") {
      redo();
      return;
    }

    if (action === "retry-write") {
      const s = state.strokes.find(x => x.id === state.writeFailedStrokeId);
      if (s) s.unconfirmed = false;
      state.writeFailedStrokeId = null;
      showToast("重试成功：草稿笔迹已写入本地库（正常保存恢复静默）");
      renderAll();
      return;
    }

    if (action === "keep-draft") {
      state.writeFailedStrokeId = null;
      showToast("已保留未确认草稿，恢复可用时将继续写入");
      renderAll();
      return;
    }

    if (action === "zoom-in") {
      camera.zoom = Math.min(2, Number((camera.zoom + 0.1).toFixed(2)));
      renderAll();
      return;
    }
    if (action === "zoom-out") {
      camera.zoom = Math.max(0.5, Number((camera.zoom - 0.1).toFixed(2)));
      renderAll();
      return;
    }
    if (action === "zoom-reset") {
      camera = { ...P.VIEWPORT_DEFAULTS[viewport] };
      renderAll();
      return;
    }
    if (action === "zoom-fit") {
      camera = { ...P.VIEWPORT_DEFAULTS[viewport] };
      showToast("已适应画布全部内容");
      renderAll();
      return;
    }

    if (action === "noop-tool") {
      state.openPopover = null;
      showToast(`现有白板入口「${target.dataset.toolName}」已保留原位与行为`);
      renderChrome();
    }
  }

  function handleChromeInput(ev) {
    const action = ev.target.dataset.action;
    if (!action) return;
    const key = ["pen", "mono", "high"].includes(state.inkTool) ? state.inkTool : state.lastPenTool;
    if (action === "slider-opacity") {
      state.brushes[key].opacity = Number(ev.target.value) / 100;
      renderChrome();
    } else if (action === "slider-thinning") {
      state.brushes[key].thinning = Number(ev.target.value) / 100;
      renderChrome();
    }
  }

  function deleteSelectedStrokes() {
    if (!state.selectedStrokeIds.length) return;
    pushUndo();
    const count = state.selectedStrokeIds.length;
    const drop = new Set(state.selectedStrokeIds);
    state.strokes = state.strokes.filter(s => !drop.has(s.id));
    state.selectedStrokeIds = [];
    state.openPopover = null;
    showToast(`已删除 ${count} 笔（⌘Z 可撤销）`);
    renderAll();
  }

  /* ───────── 键盘快捷键（完全沿用 Tau 既有键位语义） ───────── */
  function handleKeyDown(ev) {
    if (ev.target.tagName === "INPUT" || ev.target.tagName === "TEXTAREA") return;
    const key = ev.key.toLowerCase();

    if ((ev.metaKey || ev.ctrlKey) && key === "z") {
      ev.preventDefault();
      if (ev.shiftKey) redo();
      else undo();
      return;
    }

    if (ev.key === " " && !ev.repeat) {
      ev.preventDefault();
      // 保留原有规则：指针态选中文档卡时，空格触发原位速览！
      if (state.mainMode === "pointer" && state.selectedCardId === "card-doc") {
        quickPeekActive = true;
        renderCanvas();
        return;
      }
      // 否则在手写态临时切换为抓手平移
      spaceHeld = true;
      preSpaceMode = state.mainMode;
      renderCanvas();
      updateCustomCursor();
      return;
    }

    if (ev.key === "Escape") {
      const drawer = $("spec-drawer-backdrop");
      if (drawer && drawer.classList.contains("open")) {
        drawer.classList.remove("open");
        return;
      }
      if (state.openPopover) {
        state.openPopover = null;
      } else if (state.selectedStrokeIds.length || state.selectedCardId) {
        state.selectedStrokeIds = [];
        state.selectedCardId = null;
        state.lassoOverlayPolygon = null;
      } else if (state.mainMode === "handwrite") {
        state.mainMode = "pointer";
      }
      renderAll();
      return;
    }

    if (state.readonly) return;

    if (ev.key === "Delete" || ev.key === "Backspace") {
      if (state.selectedStrokeIds.length) {
        ev.preventDefault();
        deleteSelectedStrokes();
      }
      return;
    }

    if (key === "v") {
      state.lastPointerMode = "pointer";
      state.mainMode = "pointer";
      state.openPopover = null;
      renderAll();
    } else if (key === "h") {
      state.lastPointerMode = "hand";
      state.mainMode = "hand";
      state.openPopover = null;
      renderAll();
    } else if (key === "p") {
      state.mainMode = "handwrite";
      state.inkTool = state.lastPenTool || "pen";
      state.openPopover = null;
      renderAll();
    } else if (key === "1") {
      state.mainMode = "handwrite";
      state.inkTool = "pen";
      state.lastPenTool = "pen";
      state.openPopover = null;
      renderAll();
    } else if (key === "2") {
      state.mainMode = "handwrite";
      state.inkTool = "mono";
      state.lastPenTool = "mono";
      state.openPopover = null;
      renderAll();
    } else if (key === "3") {
      state.mainMode = "handwrite";
      state.inkTool = "high";
      state.lastPenTool = "high";
      state.openPopover = null;
      renderAll();
    } else if (key === "e") {
      state.mainMode = "handwrite";
      state.inkTool = state.inkTool === "eraser" ? state.lastPenTool || "pen" : "eraser";
      state.openPopover = null;
      renderAll();
    } else if (key === "l") {
      state.mainMode = "handwrite";
      state.inkTool = "lasso";
      state.openPopover = null;
      renderAll();
    }
  }

  function handleKeyUp(ev) {
    if (ev.key === " ") {
      if (quickPeekActive) {
        quickPeekActive = false;
        renderCanvas();
      }
      if (spaceHeld) {
        spaceHeld = false;
        if (preSpaceMode) state.mainMode = preSpaceMode;
        preSpaceMode = null;
        renderCanvas();
        updateCustomCursor();
      }
    }
  }

  /* ───────── 初始化绑定 ───────── */
  function init() {
    const pane = $("whiteboard-pane");
    const chrome = $("chrome-layer");

    pane.addEventListener("pointerdown", handleCanvasPointerDown);
    pane.addEventListener("pointermove", handleCanvasPointerMove);
    pane.addEventListener("pointerup", handleCanvasPointerUp);
    pane.addEventListener("pointerleave", () => {
      lastPointerScreen = null;
      updateCustomCursor();
    });

    chrome.addEventListener("click", handleChromeClick);
    chrome.addEventListener("input", handleChromeInput);

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("resize", renderChrome);

    // 外部评审顶栏：视口切换
    document.querySelectorAll("[data-vp]").forEach(btn => {
      btn.addEventListener("click", () => setViewport(btn.dataset.vp));
    });

    // 外部评审顶栏：关键状态快捷切换
    document.querySelectorAll("[data-keystate]").forEach(btn => {
      btn.addEventListener("click", () => triggerKeyState(btn.dataset.keystate));
    });

    // 底部 5 步故事演练切换
    document.querySelectorAll("[data-step]").forEach(btn => {
      btn.addEventListener("click", () => loadScenario(btn.dataset.step));
    });

    // iPad 专项控制：左右手切换 & 手腕区示意
    $("btn-ipad-hand").addEventListener("click", () => {
      state.ipadHandedness = state.ipadHandedness === "left" ? "right" : "left";
      showToast(
        `iPad 已切换为${state.ipadHandedness === "left" ? "左手" : "右手"}布局（撤销与底栏同步避让）`
      );
      renderAll();
    });
    $("btn-ipad-wrist").addEventListener("click", () => {
      state.showWristGuide = !state.showWristGuide;
      renderAll();
    });

    // 设计说明抽屉
    const specBody = $("spec-drawer-body");
    if (specBody) specBody.innerHTML = window.TAU_SPEC_PANEL.renderSpecBody();

    $("btn-open-spec").addEventListener("click", () => {
      $("spec-drawer-backdrop").classList.add("open");
    });
    $("btn-close-spec").addEventListener("click", () => {
      $("spec-drawer-backdrop").classList.remove("open");
    });
    $("spec-drawer-backdrop").addEventListener("click", ev => {
      if (ev.target === ev.currentTarget) ev.currentTarget.classList.remove("open");
    });

    syncUndoFlags();
    renderAll();
  }

  return { init };
})();

window.addEventListener("DOMContentLoaded", () => window.TAU_APP.init());

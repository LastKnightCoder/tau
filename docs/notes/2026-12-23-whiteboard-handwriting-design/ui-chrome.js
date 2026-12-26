/* Tau 白板 Chrome 浮动组件渲染器（桌面 1440 / iPad 1194 触控 / 分屏 680 自适应） */
window.TAU_UI_CHROME = (() => {
  const I = window.TAU_ICONS;
  const E = window.TAU_INK_ENGINE;

  /** 渲染顶部主工具栏（桌面保持原骨架零跳动；分屏 680 收纳低频建构工具；iPad 合并为 44pt 单层触控笔盒） */
  function renderPrimaryToolbar(state, viewport) {
    if (state.readonly) {
      return `
        <div class="chrome-bar readonly-banner" role="status" data-chrome="true">
          <span style="display:grid;place-items:center;color:var(--tau-ink-2)">${I.lock}</span>
          <span style="font-weight:600;font-size:12.5px;color:var(--tau-ink-1)">只读白板</span>
          <span class="readonly-dot"></span>
          <span style="font-size:12px;color:var(--tau-ink-3)">可浏览、缩放与查看摘录，不能继续落笔或擦除</span>
        </div>
      `;
    }

    const isPointer = state.mainMode === "pointer";
    const isHand = state.mainMode === "hand";
    const isHandwrite = state.mainMode === "handwrite";
    const pointerActive = isPointer || isHand;
    const pointerIcon = state.lastPointerMode === "hand" ? I.hand : I.pointer;
    const pointerLabel = state.lastPointerMode === "hand" ? "抓手 (H)" : "指针 (V)";

    // ───────── iPad 1194×834 单层触控笔盒（44pt 命中区，远离手腕压屏的下半部） ─────────
    if (viewport === "ipad") {
      return renderIpadTouchToolbar(state, pointerActive, pointerIcon, pointerLabel);
    }

    // ───────── 680px 窄分屏：手写态下收纳低频工具到「⋯」，绝不等比缩小桌面图 ─────────
    if (viewport === "split" && isHandwrite) {
      return `
        <div class="chrome-bar toolbar-primary" data-chrome="true" role="toolbar" aria-label="白板主工具栏">
          <span class="pointer-split ${pointerActive ? "active" : ""}">
            <button type="button" class="chrome-btn" data-action="activate-pointer" aria-label="${pointerLabel}" title="${pointerLabel}">${pointerIcon}</button>
            <button type="button" class="chrome-btn split-arrow" data-action="toggle-popover" data-popover="pointer-menu" aria-label="切换指针或抓手" aria-expanded="${state.openPopover === "pointer-menu"}">${I.chevronDown}</button>
          </span>
          <span class="chrome-gap"></span>
          <button type="button" class="chrome-btn active" data-action="activate-handwrite" aria-pressed="true" aria-label="手写 (P)" title="手写 (P)">${I.handwrite}</button>
          <span class="chrome-gap"></span>
          <button type="button" class="chrome-btn" data-action="toggle-popover" data-popover="overflow" aria-label="其他白板工具" title="内容框、形状、箭头、导图等" aria-expanded="${state.openPopover === "overflow"}">${I.more}</button>
        </div>
      `;
    }

    // ───────── 桌面 1440×900（以及分屏普通态）：完整保留 Tau 原主工具栏结构与位置 ─────────
    return `
      <div class="chrome-bar toolbar-primary" data-chrome="true" role="toolbar" aria-label="白板主工具栏">
        <span class="pointer-split ${pointerActive ? "active" : ""}">
          <button type="button" class="chrome-btn" data-action="activate-pointer" aria-label="${pointerLabel}" title="${pointerLabel}">${pointerIcon}</button>
          <button type="button" class="chrome-btn split-arrow" data-action="toggle-popover" data-popover="pointer-menu" aria-label="切换指针或抓手" aria-expanded="${state.openPopover === "pointer-menu"}">${I.chevronDown}</button>
        </span>
        <span class="chrome-gap"></span>
        <button type="button" class="chrome-btn" data-action="noop-tool" data-tool-name="内容框 (T)" aria-label="内容框 (T)" title="内容框 (T)">${I.contentCard}</button>
        <button type="button" class="chrome-btn" data-action="noop-tool" data-tool-name="形状 (R)" aria-label="形状 (R)" title="形状 (R)">${I.shape}<span class="sub-tri"></span></button>
        <button type="button" class="chrome-btn" data-action="noop-tool" data-tool-name="箭头 (A)" aria-label="箭头 (A)" title="箭头 (A)">${I.arrow}</button>
        <button type="button" class="chrome-btn ${isHandwrite ? "active" : ""}" data-action="activate-handwrite" aria-pressed="${isHandwrite}" aria-label="手写 (P)" title="手写 (P)">${I.handwrite}</button>
        <button type="button" class="chrome-btn" data-action="noop-tool" data-tool-name="思维导图 (M)" aria-label="思维导图 (M)" title="思维导图 (M)">${I.mindmap}</button>
        <button type="button" class="chrome-btn" data-action="noop-tool" data-tool-name="画框 (F)" aria-label="画框 (F)" title="画框 (F)">${I.frame}</button>
        <button type="button" class="chrome-btn" data-action="noop-tool" data-tool-name="分栏" aria-label="分栏" title="分栏">${I.columns}</button>
        <span class="chrome-gap"></span>
        <button type="button" class="chrome-btn" data-action="noop-tool" data-tool-name="扩展工具" aria-label="扩展工具" title="扩展工具">${I.puzzle}<span class="sub-tri"></span></button>
      </div>
    `;
  }

  /** iPad 横向 1194×834 单层触控笔盒（支持左/右手习惯微调与 44pt 命中区） */
  function renderIpadTouchToolbar(state, pointerActive, pointerIcon, pointerLabel) {
    const isHandwrite = state.mainMode === "handwrite";
    const leftHand = state.ipadHandedness === "left";

    const undoRedoBlock = `
      <button type="button" class="chrome-btn" data-action="undo" ${state.canUndo ? "" : "disabled"} aria-label="撤销" title="撤销">${I.undo}</button>
      <button type="button" class="chrome-btn" data-action="redo" ${state.canRedo ? "" : "disabled"} aria-label="重做" title="重做">${I.redo}</button>
    `;

    const inkCoreBlock = isHandwrite
      ? renderInkSlotsHtml(state, true) +
        `<span class="chrome-gap"></span>` +
        renderInkQuickContextHtml(state, "ipad")
      : `
        <button type="button" class="chrome-btn" data-action="activate-handwrite" aria-label="手写" title="进入手写">${I.handwrite}</button>
        <button type="button" class="chrome-btn" data-action="noop-tool" data-tool-name="内容框" aria-label="内容框">${I.contentCard}</button>
        <button type="button" class="chrome-btn" data-action="noop-tool" data-tool-name="形状" aria-label="形状">${I.shape}</button>
        <button type="button" class="chrome-btn" data-action="noop-tool" data-tool-name="箭头" aria-label="箭头">${I.arrow}</button>
      `;

    const overflowBtn = `
      <button type="button" class="chrome-btn" data-action="toggle-popover" data-popover="overflow" aria-label="更多白板工具" aria-expanded="${state.openPopover === "overflow"}">${I.more}</button>
    `;

    const pointerBtn = `
      <button type="button" class="chrome-btn ${pointerActive ? "active" : ""}" data-action="activate-pointer" aria-pressed="${pointerActive}" aria-label="${pointerLabel}">${pointerIcon}</button>
    `;

    // 左手书写时把撤销/重做移到右侧，远离左手腕常经的左上边缘
    return `
      <div class="chrome-bar toolbar-primary" data-chrome="true" role="toolbar" aria-label="iPad 触控工具栏">
        ${leftHand ? "" : undoRedoBlock + `<span class="chrome-gap"></span>`}
        ${pointerBtn}
        <span class="chrome-gap"></span>
        ${inkCoreBlock}
        <span class="chrome-gap"></span>
        ${overflowBtn}
        ${leftHand ? `<span class="chrome-gap"></span>` + undoRedoBlock : ""}
      </div>
    `;
  }

  /** 渲染 3 支笔 + 橡皮 + 套索槽位（每支笔图标下方直接展示当前墨色与粗细！） */
  function renderInkSlotsHtml(state, isTouch) {
    const active = state.mainMode === "handwrite" ? state.inkTool : null;
    const pen = state.brushes.pen;
    const mono = state.brushes.mono;
    const high = state.brushes.high;

    const penSlot = (key, brush, icon) => {
      const isOn = active === key;
      const color = E.getColorHex(brush.colorId);
      const barH = key === "high" ? 5 : Math.max(2, Math.min(5, Math.round(brush.width * 0.9)));
      const op = key === "high" ? 0.52 : brush.opacity;
      return `
        <button type="button" class="pen-slot-btn" data-action="select-ink-tool" data-tool="${key}"
          aria-pressed="${isOn}" aria-label="${brush.label}（${E.getColorLabel(brush.colorId)}，再点展开设置）"
          title="${brush.label} (${brush.kbd}) · 再点展开详细设置">
          ${icon}
          <span class="pen-ink-indicator" style="height:${barH}px;background:${color};opacity:${op};"></span>
          ${isOn ? `<span class="sub-tri"></span>` : ""}
        </button>
      `;
    };

    const isEraser = active === "eraser";
    const isPartial = state.eraser.mode === "partial";
    const eraserIcon = isPartial ? I.eraserPartial : I.eraserWhole;
    const eraserTag = isPartial ? "局部" : "整笔";

    const isLasso = active === "lasso";

    return `
      ${penSlot("pen", pen, I.penPressure)}
      ${penSlot("mono", mono, I.penMono)}
      ${penSlot("high", high, I.penHighlighter)}
      <span class="chrome-gap"></span>
      <button type="button" class="pen-slot-btn" data-action="select-ink-tool" data-tool="eraser"
        aria-pressed="${isEraser}" aria-label="橡皮·${eraserTag}擦除 (E)" title="橡皮 · 当前${eraserTag}擦除 (E)，再点展开设置">
        ${eraserIcon}
        ${isEraser ? `<span class="sub-tri"></span>` : ""}
      </button>
      <button type="button" class="pen-slot-btn" data-action="select-ink-tool" data-tool="lasso"
        aria-pressed="${isLasso}" aria-label="手写套索·仅选笔迹 (L)" title="手写套索 (L) · 默认只选笔迹，不误拖卡片">
        ${I.lasso}
      </button>
    `;
  }

  /** 渲染笔盒条右侧的上下文高频区（换笔→色点+粗细；橡皮→局部/整笔+直径+回笔；套索→增减选+回笔） */
  function renderInkQuickContextHtml(state, viewport) {
    const tool = state.inkTool;
    const compact = viewport === "split";
    const isIpad = viewport === "ipad";

    if (tool === "pen" || tool === "mono" || tool === "high") {
      const brush = state.brushes[tool];
      const palette = tool === "high" ? E.QUICK_HIGH_COLORS : E.QUICK_PEN_COLORS;
      const shownColors = compact ? palette.slice(0, 3) : palette;
      const widths = tool === "high" ? [14, 20, 28] : [2.0, 3.2, 5.2];
      const widthLabels = ["细", "标准", "粗"];

      const swatchesHtml = shownColors
        .map(cid => {
          const hex = E.getColorHex(cid);
          const on = brush.colorId === cid;
          const btn = `<button type="button" class="quick-swatch-btn ${tool === "high" ? "is-highlighter" : ""}"
            data-action="quick-color" data-color="${cid}" aria-pressed="${on}"
            aria-label="切换墨色：${E.getColorLabel(cid)}" title="${E.getColorLabel(cid)}"
            style="background:${hex};${tool === "high" ? "opacity:0.55;" : ""}"></button>`;
          return isIpad ? `<span class="quick-swatch-hit">${btn}</span>` : btn;
        })
        .join("");

      const widthsHtml = compact
        ? ""
        : `<div class="quick-widths" role="group" aria-label="常用粗细">
            ${widths
              .map((w, idx) => {
                const on = Math.abs(brush.width - w) < 0.6;
                const dotSize = idx === 0 ? 5 : idx === 1 ? 8 : 11;
                return `<button type="button" class="quick-width-btn" data-action="quick-width" data-width="${w}"
                  aria-pressed="${on}" aria-label="${widthLabels[idx]}线宽" title="${widthLabels[idx]}线宽">
                  <span class="quick-width-dot" style="width:${dotSize}px;height:${dotSize}px;"></span>
                </button>`;
              })
              .join("")}
          </div>`;

      return `
        <div class="quick-swatches" role="group" aria-label="常用墨色">${swatchesHtml}</div>
        ${widthsHtml}
        <button type="button" class="chrome-btn sm-icon" data-action="toggle-popover" data-popover="brush"
          aria-expanded="${state.openPopover === "brush"}" aria-label="笔刷详细设置" title="更多颜色、粗细与手感">${I.sliders}</button>
      `;
    }

    if (tool === "eraser") {
      const sizes = [
        { d: 10, label: "细" },
        { d: 20, label: "中" },
        { d: 36, label: "粗" },
      ];
      return `
        <div class="inline-seg" role="group" aria-label="橡皮模式">
          <button type="button" class="inline-seg-btn" data-action="set-eraser-mode" data-mode="partial" aria-pressed="${state.eraser.mode === "partial"}">局部</button>
          <button type="button" class="inline-seg-btn" data-action="set-eraser-mode" data-mode="whole" aria-pressed="${state.eraser.mode === "whole"}">整笔</button>
        </div>
        ${
          !compact && state.eraser.mode === "partial"
            ? `<div class="quick-widths" role="group" aria-label="擦除直径">
                ${sizes
                  .map(
                    s => `<button type="button" class="quick-width-btn" data-action="set-eraser-size" data-size="${s.d}"
                      aria-pressed="${state.eraser.diameter === s.d}" aria-label="局部擦除${s.label} (${s.d}px)" title="直径 ${s.d}px">
                      <span style="width:${Math.min(14, s.d * 0.45)}px;height:${Math.min(14, s.d * 0.45)}px;border-radius:50%;border:1.5px solid currentColor;"></span>
                    </button>`
                  )
                  .join("")}
              </div>`
            : ""
        }
        <button type="button" class="chrome-btn sm-icon" data-action="toggle-popover" data-popover="eraser"
          aria-expanded="${state.openPopover === "eraser"}" aria-label="橡皮详细设置" title="橡皮设置（含擦完自动回笔）">${I.sliders}</button>
      `;
    }

    // Lasso context：极简化，三支笔就在左侧直接点选，右侧只做轻量状态提示
    const hintText = isIpad ? "仅选笔迹" : compact ? "仅笔迹" : "仅笔迹 · ⇧加选";
    return `<span class="dock-subtle-label">${hintText}</span>`;
  }

  /** 桌面与 680 分屏的二级笔盒条（top: 58px；iPad 已整合在顶栏故不重复渲染） */
  function renderInkDockBar(state, viewport) {
    if (state.readonly || state.mainMode !== "handwrite" || viewport === "ipad") return "";
    return `
      <div class="chrome-bar ink-dock-bar" data-chrome="true" role="toolbar" aria-label="手写笔盒设置条（设置下一笔）">
        ${renderInkSlotsHtml(state, false)}
        <span class="chrome-gap"></span>
        ${renderInkQuickContextHtml(state, viewport)}
      </div>
    `;
  }

  /** 渲染浮层：笔刷详情 / 橡皮详情 / 指针抓手切换 / 其他工具菜单 */
  function renderActivePopover(state, viewport) {
    if (!state.openPopover || state.readonly) return "";
    const topBase = viewport === "ipad" ? 68 : 104;

    if (state.openPopover === "pointer-menu") {
      return `
        <div class="overflow-menu" data-chrome="true" style="top:54px;left:50%;transform:translateX(-180px);">
          <button type="button" class="overflow-item" data-action="set-pointer-mode" data-mode="pointer">
            ${I.pointer}<span>指针（选择与移动）</span><kbd>V</kbd>
          </button>
          <button type="button" class="overflow-item" data-action="set-pointer-mode" data-mode="hand">
            ${I.hand}<span>抓手（平移画布）</span><kbd>H</kbd>
          </button>
        </div>
      `;
    }

    if (state.openPopover === "overflow") {
      return `
        <div class="overflow-menu" data-chrome="true" style="top:${viewport === "ipad" ? 68 : 56}px;left:50%;transform:translateX(84px);">
          <button type="button" class="overflow-item" data-action="noop-tool" data-tool-name="内容框">${I.contentCard}<span>内容框</span><kbd>T</kbd></button>
          <button type="button" class="overflow-item" data-action="noop-tool" data-tool-name="形状">${I.shape}<span>形状</span><kbd>R</kbd></button>
          <button type="button" class="overflow-item" data-action="noop-tool" data-tool-name="箭头">${I.arrow}<span>箭头</span><kbd>A</kbd></button>
          <button type="button" class="overflow-item" data-action="noop-tool" data-tool-name="思维导图">${I.mindmap}<span>思维导图</span><kbd>M</kbd></button>
          <button type="button" class="overflow-item" data-action="noop-tool" data-tool-name="画框">${I.frame}<span>画框</span><kbd>F</kbd></button>
          <button type="button" class="overflow-item" data-action="noop-tool" data-tool-name="分栏">${I.columns}<span>分栏</span></button>
          ${
            viewport === "ipad"
              ? `<div class="pop-toggle-row" style="margin:6px 6px 2px;padding-top:8px;">
                  <div><span>允许手指书写</span><small>${state.ipadFingerDraw ? "已开：手指也可画线" : "已关：仅笔写、单指平移"}</small></div>
                  <button type="button" class="tau-switch" role="switch" aria-checked="${state.ipadFingerDraw}" data-action="toggle-finger-draw" aria-label="允许手指书写"></button>
                </div>`
              : ""
          }
        </div>
      `;
    }

    if (state.openPopover === "brush") {
      const activeKey = ["pen", "mono", "high"].includes(state.inkTool)
        ? state.inkTool
        : state.lastPenTool;
      const brush = state.brushes[activeKey];
      const isHigh = activeKey === "high";
      const sizeOpts = isHigh
        ? [
            { v: 12, label: "细", h: 3 },
            { v: 20, label: "标准", h: 5 },
            { v: 28, label: "粗", h: 7 },
            { v: 36, label: "特粗", h: 9 },
          ]
        : [
            { v: 1.8, label: "细", h: 1.5 },
            { v: 3.2, label: "标准", h: 3 },
            { v: 5.2, label: "粗", h: 5 },
            { v: 8.5, label: "特粗", h: 7.5 },
          ];

      return `
        <div class="tau-popover" data-chrome="true" style="top:${topBase}px;left:50%;transform:translateX(-50%);">
          <div class="popover-head">
            <span class="popover-title">${brush.label} · 下一笔设置</span>
            <button type="button" class="popover-close" data-action="close-popover" aria-label="关闭设置">${I.close}</button>
          </div>
          <div class="stroke-preview-box" aria-label="笔迹效果实时预览">
            ${E.buildBrushPreviewSvg(brush)}
          </div>
          <div class="pop-field">
            <div class="pop-field-head">
              <span>墨色（独立于界面强调色）</span>
              <span class="pop-field-val">${E.getColorLabel(brush.colorId)}</span>
            </div>
            <div class="swatch-grid">
              ${E.TAU_COLORS.map(
                c => `<button type="button" class="swatch-item" data-action="quick-color" data-color="${c.id}"
                  aria-pressed="${brush.colorId === c.id}" aria-label="${c.label}" title="${c.label}"
                  style="background:${c.hex};"></button>`
              ).join("")}
            </div>
          </div>
          <div class="pop-field">
            <div class="pop-field-head">
              <span>粗细</span>
              <span class="pop-field-val">${brush.width.toFixed(1)} px</span>
            </div>
            <div class="option-grid">
              ${sizeOpts
                .map(
                  o => `<button type="button" class="opt-tile" data-action="quick-width" data-width="${o.v}"
                    aria-pressed="${Math.abs(brush.width - o.v) < 0.55}" title="${o.label}">
                    <span class="line-weight-bar" style="height:${o.h}px;"></span>
                  </button>`
                )
                .join("")}
            </div>
          </div>
          <div class="pop-field">
            <div class="pop-field-head">
              <span>不透明度</span>
              <span class="pop-field-val">${Math.round(brush.opacity * 100)}%</span>
            </div>
            <div class="tau-slider-row">
              <input type="range" class="tau-slider" data-action="slider-opacity" min="15" max="100" step="5" value="${Math.round(brush.opacity * 100)}" aria-label="不透明度" />
            </div>
          </div>
          ${
            activeKey === "pen"
              ? `<div class="pop-field">
                  <div class="pop-field-head">
                    <span>压感粗细变化（手感）</span>
                    <span class="pop-field-val">${Math.round(brush.thinning * 100)}%</span>
                  </div>
                  <div class="tau-slider-row">
                    <input type="range" class="tau-slider" data-action="slider-thinning" min="0" max="95" step="5" value="${Math.round(brush.thinning * 100)}" aria-label="压感粗细变化" />
                  </div>
                </div>`
              : ""
          }
          ${
            viewport === "ipad"
              ? `<div class="pop-toggle-row">
                  <div><span>允许手指书写</span><small>${state.ipadFingerDraw ? "当前手指与触控笔皆可落笔" : "默认仅 Apple Pencil 落笔，单指平移"}</small></div>
                  <button type="button" class="tau-switch" role="switch" aria-checked="${state.ipadFingerDraw}" data-action="toggle-finger-draw" aria-label="允许手指书写"></button>
                </div>`
              : ""
          }
          <div class="pop-hint-note">
            手感与笔刷设置仅影响<strong>接下来的书写</strong>，不会改动已写好的笔迹；落笔停顿约 0.3 秒可自动拉直（模拟体验）。
          </div>
        </div>
      `;
    }

    if (state.openPopover === "eraser") {
      const isPartial = state.eraser.mode === "partial";
      return `
        <div class="tau-popover" data-chrome="true" style="top:${topBase}px;left:50%;transform:translateX(-50%);width:276px;">
          <div class="popover-head">
            <span class="popover-title">橡皮设置</span>
            <button type="button" class="popover-close" data-action="close-popover" aria-label="关闭设置">${I.close}</button>
          </div>
          <div class="pop-field">
            <div class="pop-field-head"><span>擦除方式（落笔前可从图标与光标辨认）</span></div>
            <div class="option-grid cols-2">
              <button type="button" class="opt-tile" data-action="set-eraser-mode" data-mode="partial" aria-pressed="${isPartial}">局部擦除</button>
              <button type="button" class="opt-tile" data-action="set-eraser-mode" data-mode="whole" aria-pressed="${!isPartial}">整笔擦除</button>
            </div>
          </div>
          ${
            isPartial
              ? `<div class="pop-field">
                  <div class="pop-field-head">
                    <span>实际擦除直径</span>
                    <span class="pop-field-val">${state.eraser.diameter} px</span>
                  </div>
                  <div class="eraser-diameter-preview">
                    <span class="eraser-dot-sample" style="width:${state.eraser.diameter}px;height:${state.eraser.diameter}px;"></span>
                    <span style="font-size:11.5px;color:var(--tau-ink-2)">1:1 实际作用圆径</span>
                  </div>
                  <div class="option-grid cols-3">
                    <button type="button" class="opt-tile" data-action="set-eraser-size" data-size="10" aria-pressed="${state.eraser.diameter === 10}">细 10</button>
                    <button type="button" class="opt-tile" data-action="set-eraser-size" data-size="20" aria-pressed="${state.eraser.diameter === 20}">中 20</button>
                    <button type="button" class="opt-tile" data-action="set-eraser-size" data-size="36" aria-pressed="${state.eraser.diameter === 36}">粗 36</button>
                  </div>
                </div>`
              : `<div class="pop-hint-note">整笔擦除经过任意可编辑笔迹时会高亮预判，松手后整笔移除；一次连续扫擦可按 ⌘Z 一步撤销。</div>`
          }
          <div class="pop-toggle-row">
            <div>
              <span>擦完一笔自动回笔</span>
              <small>抬笔即刻回到上支笔，改错字仅需 1 次点击</small>
            </div>
            <button type="button" class="tau-switch" role="switch" aria-checked="${state.eraser.autoReturn}" data-action="toggle-eraser-autoreturn" aria-label="擦完一笔自动回笔"></button>
          </div>
          <div class="pop-hint-note">
            橡皮<strong>仅作用于可编辑笔迹</strong>，绝不会删除题目摘录、文档卡或形状。
          </div>
        </div>
      `;
    }

    return "";
  }

  /**
   * 渲染选中已有笔迹时的浮动属性条：
   * - 优先浮在选区正上方，靠近画布顶部或工具栏时自动翻转到选区下方（贴边避让！）
   * - 明确标出「修改所选 N 笔」，与顶部「下一笔设置」彻底隔离
   * - 多色/多粗细不展示误导性单一值；含历史纯轮廓旧笔时禁用改宽并说明原因
   */
  function renderSelectionAttrBar(state, camera, paneRect, viewport) {
    if (state.readonly) return "";
    const selectedStrokes = state.strokes.filter(s => state.selectedStrokeIds.includes(s.id));
    if (!selectedStrokes.length) return "";

    const bbox = E.getGroupBBox(selectedStrokes);
    if (!bbox) return "";

    const screenLeft = bbox.x * camera.zoom + camera.panX;
    const screenTop = bbox.y * camera.zoom + camera.panY;
    const screenRight = (bbox.x + bbox.width) * camera.zoom + camera.panX;
    const screenBottom = (bbox.y + bbox.height) * camera.zoom + camera.panY;

    const barWidth = viewport === "ipad" ? 302 : 258;
    const centerX = (screenLeft + screenRight) / 2;
    const clampedLeft = Math.max(
      12,
      Math.min(centerX - barWidth / 2, (paneRect.width || 900) - barWidth - 12)
    );

    // 自动避让顶部工具栏（iPad 单层 80px / 桌面双层 112px）
    const topSafe = viewport === "ipad" ? 80 : 112;
    const flippedBelow = screenTop - 48 < topSafe;
    const barTop = flippedBelow
      ? Math.min((paneRect.height || 680) - 96, screenBottom + 10)
      : Math.max(topSafe, screenTop - 46);

    const uniqueColors = [...new Set(selectedStrokes.map(s => s.colorId))];
    const isMixedColor = uniqueColors.length > 1;
    const uniqueWidths = [...new Set(selectedStrokes.map(s => Math.round(s.width * 10) / 10))];
    const isMixedWidth = uniqueWidths.length > 1;
    const hasLegacyOutline = selectedStrokes.some(s => s.legacyOutlineOnly);

    const colorDot = isMixedColor
      ? `<span class="sel-mixed-swatch" title="多种颜色（混合）"></span>`
      : `<span style="width:15px;height:15px;border-radius:50%;background:${E.getColorHex(uniqueColors[0])};border:1.5px solid rgba(67,57,44,0.16);display:block;"></span>`;

    const widthText = hasLegacyOutline
      ? "改宽不可用"
      : isMixedWidth
        ? "混合"
        : `${uniqueWidths[0]}px`;

    return `
      <div class="selection-attr-bar" data-chrome="true" style="left:${Math.round(clampedLeft)}px;top:${Math.round(barTop)}px;" role="toolbar" aria-label="修改所选笔迹属性（不影响下一笔）">
        <span class="sel-count-badge" title="已选中 ${selectedStrokes.length} 笔；此处仅改所选，不影响顶部下一笔设置">${selectedStrokes.length}</span>
        <button type="button" class="chrome-btn" data-action="toggle-popover" data-popover="sel-color"
          aria-expanded="${state.openPopover === "sel-color"}" aria-label="修改所选笔迹颜色（${isMixedColor ? "混合" : E.getColorLabel(uniqueColors[0])}）"
          title="修改所选颜色（不影响下一笔）">
          ${colorDot}
        </button>
        <button type="button" class="sel-width-btn ${hasLegacyOutline ? "is-locked" : ""}"
          data-action="${hasLegacyOutline ? "toggle-legacy-note" : "toggle-popover"}" data-popover="sel-width"
          aria-disabled="${hasLegacyOutline}"
          title="${hasLegacyOutline ? "包含历史纯轮廓笔迹，点击查看为何不可改宽" : "修改所选笔迹粗细"}">
          ${hasLegacyOutline ? I.info : ""}
          <span>${widthText}</span>
        </button>
        <button type="button" class="chrome-btn sm-icon" data-action="sel-opacity-toggle" aria-label="切换所选不透明度" title="切换半透明 / 实色">
          <span style="width:13px;height:13px;border-radius:3.5px;border:1.4px solid currentColor;background:rgba(67,57,44,0.28);"></span>
        </button>
        ${
          viewport === "ipad"
            ? `<button type="button" class="sel-width-btn" data-action="toggle-ipad-add-lasso"
                style="${state.lassoMode === "add" ? "background:var(--tau-accent-soft);color:var(--tau-accent-text);font-weight:500;" : ""}"
                title="接着圈选更多笔迹加入当前选区">+续圈</button>`
            : ""
        }
        <button type="button" class="chrome-btn sm-icon" data-action="sel-duplicate" aria-label="创建副本 (⌘D)" title="创建副本 (⌘D)">${I.copy}</button>
        <button type="button" class="chrome-btn sm-icon" data-action="sel-delete" aria-label="删除所选笔迹 (Delete)" title="删除 (Delete)" style="color:var(--tau-danger)">${I.trash}</button>

        ${
          hasLegacyOutline && state.showLegacyWidthNote
            ? `<div class="sel-legacy-note">
                <span style="color:var(--tau-accent-text);display:grid;place-items:center;">${I.info}</span>
                <span>含缺少原始中心线的旧笔迹，暂不可统一改宽；改色、透明、等比缩放、移动与删除照常可用。</span>
              </div>`
            : ""
        }
        ${
          state.openPopover === "sel-color"
            ? `<div class="tau-popover" data-chrome="true" style="left:0;top:${flippedBelow ? "auto" : "calc(100% + 8px)"};bottom:${flippedBelow ? "calc(100% + 8px)" : "auto"};width:256px;">
                <div class="popover-head">
                  <span class="popover-title">修改所选 ${selectedStrokes.length} 笔颜色</span>
                  <span class="popover-badge">${isMixedColor ? "当前：混合" : E.getColorLabel(uniqueColors[0])}</span>
                </div>
                <div class="swatch-grid">
                  ${E.TAU_COLORS.map(
                    c => `<button type="button" class="swatch-item" data-action="apply-sel-color" data-color="${c.id}"
                      aria-pressed="${!isMixedColor && uniqueColors[0] === c.id}" aria-label="将所选改为${c.label}" title="${c.label}"
                      style="background:${c.hex};"></button>`
                  ).join("")}
                </div>
                <div class="pop-hint-note">仅修改当前选中的笔迹（一次撤销），顶部「下一笔设置」保持不变。</div>
              </div>`
            : ""
        }
        ${
          state.openPopover === "sel-width" && !hasLegacyOutline
            ? `<div class="tau-popover" data-chrome="true" style="left:58px;top:${flippedBelow ? "auto" : "calc(100% + 8px)"};bottom:${flippedBelow ? "calc(100% + 8px)" : "auto"};width:228px;">
                <div class="popover-head">
                  <span class="popover-title">修改所选粗细</span>
                  <span class="popover-badge">${isMixedWidth ? "当前：混合" : uniqueWidths[0] + " px"}</span>
                </div>
                <div class="option-grid">
                  ${[2.0, 3.2, 5.0, 7.5]
                    .map(
                      (
                        w,
                        idx
                      ) => `<button type="button" class="opt-tile" data-action="apply-sel-width" data-width="${w}"
                        aria-pressed="${!isMixedWidth && Math.abs(uniqueWidths[0] - w) < 0.4}">
                        <span class="line-weight-bar" style="height:${[1.5, 3, 5, 7][idx]}px;"></span>
                      </button>`
                    )
                    .join("")}
                </div>
              </div>`
            : ""
        }
      </div>
    `;
  }

  /** 写入异常非模态提示（正常保存完全静默；仅故障时出现，不显示虚假成功） */
  function renderWriteErrorBanner(state) {
    if (!state.writeFailedStrokeId) return "";
    return `
      <div class="chrome-bar write-error-banner" role="alert" data-chrome="true">
        <span class="write-error-badge">${I.alert}</span>
        <div>
          <div class="write-error-text">1 笔暂未写入本地库</div>
          <div class="write-error-sub">笔迹已保留在画布草稿中，不会丢失</div>
        </div>
        <button type="button" class="soft-btn" data-action="retry-write">重试写入</button>
        <button type="button" class="ghost-btn" data-action="keep-draft">暂存稍后</button>
      </div>
    `;
  }

  /** 底部多页页签（为原有多页功能保留空间） + 右下角缩放与视图状态栏 */
  function renderBottomChrome(state, camera, viewport) {
    const compact = viewport === "split";
    const pct = Math.round(camera.zoom * 100);
    const leftHand = viewport === "ipad" && state.ipadHandedness === "left";

    // 左手在 iPad 上书写时，页签避让到底部居中略偏右，避免左手掌误点页签切页
    const tabsStyle = leftHand ? `style="left:auto;right:180px;"` : "";

    return `
      <div class="chrome-bar page-tabs-bar" data-chrome="true" ${tabsStyle} role="tablist" aria-label="白板页面切换">
        <button type="button" class="page-tab-btn" role="tab" aria-selected="true">切线与导数</button>
        ${compact ? "" : `<button type="button" class="page-tab-btn" role="tab" aria-selected="false" data-action="noop-tool" data-tool-name="第 2 页：极值练习">极值练习</button>`}
        <button type="button" class="chrome-btn sm-icon" style="width:26px;height:26px;" data-action="noop-tool" data-tool-name="新建白板页" aria-label="新建页" title="新建页">${I.plus}</button>
      </div>

      <div class="chrome-bar status-bar" data-chrome="true" aria-label="缩放与视图状态栏">
        ${
          compact
            ? ""
            : `<button type="button" class="status-text-btn" data-action="noop-tool" data-tool-name="画风：普通">
                <span style="width:14px;height:14px;display:grid;place-items:center;">${I.penLine}</span>普通
              </button><span class="chrome-gap" style="width:4px"></span>`
        }
        <button type="button" class="chrome-btn sm-icon" data-action="zoom-out" aria-label="缩小" title="缩小 (⌘-)">${I.minus}</button>
        <button type="button" class="status-text-btn" data-action="zoom-reset" aria-label="当前缩放 ${pct}%，点击重置" title="点击回到 100%">${pct}%</button>
        <button type="button" class="chrome-btn sm-icon" data-action="zoom-in" aria-label="放大" title="放大 (⌘=)">${I.plus}</button>
        <button type="button" class="chrome-btn sm-icon" data-action="zoom-fit" aria-label="适应全部" title="适应全部 (⇧1)">${I.maximize}</button>
        ${
          compact
            ? ""
            : `<span class="chrome-gap" style="width:4px"></span>
              <button type="button" class="status-text-btn" data-action="noop-tool" data-tool-name="演示模式">
                <span style="width:13px;height:13px;display:grid;place-items:center;">${I.play}</span>演示
              </button>`
        }
      </div>
    `;
  }

  return {
    renderPrimaryToolbar,
    renderInkDockBar,
    renderActivePopover,
    renderSelectionAttrBar,
    renderWriteErrorBanner,
    renderBottomChrome,
  };
})();

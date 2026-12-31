/* 画布渲染器：7 类可点击白板真实元素 + 「+ 加选」勾选圆环 + iPad 带字上下文浮条 + 旧版无字盲盒对照条 */
window.WbTbCanvas = (function () {
  const { icon } = window.WbTbIcons;
  const { toneOf, actionsFor } = window.WbTbData;
  const { renderMindOnCanvas } = window.WbTbMind;

  function handles(rotatable) {
    return `
      ${rotatable ? `<span class="el-rot-handle" title="拖动旋转">${icon("rotate", 11, 2.2)}</span>` : ""}
      <span class="el-handle" style="top:-5px;left:-5px;"></span>
      <span class="el-handle" style="top:-5px;right:-5px;"></span>
      <span class="el-handle" style="bottom:-5px;left:-5px;"></span>
      <span class="el-handle" style="bottom:-5px;right:-5px;"></span>
    `;
  }

  function badgeOverlay(state, id) {
    const el = state.elements[id];
    const isSel = state.selectedIds.includes(id);
    if (state.additiveMode) {
      return `<span class="el-add-check ${isSel ? "checked" : ""}">${icon("check", 14, 2.6)}</span>`;
    }
    if (el.locked) {
      return `<span class="el-lock-badge" title="已锁定">${icon("lock", 12, 2.1)}</span>`;
    }
    if (isSel && state.selectedIds.length === 1 && !state.typing && state.uiMode !== "legacy") {
      return handles(el.rotatable);
    }
    return "";
  }

  /* 旧版现状对照：9~11 个无字裸图标挤成一条隐藏横滑栏，多选/组合/置顶/置底全是方框，删除没标红 */
  function renderLegacyBlindBar(state, isPhone) {
    if (!state.selectedIds.length || state.typing || state.tool === "ink") return "";
    const firstId = state.selectedIds[0];
    const first = state.elements[firstId];
    const isMind = firstId.startsWith("mind-");
    const topPx = isPhone ? 106 : 114;
    return `
      <div class="legacy-callout" style="top:${topPx - 32}px;">
        ⚠ 现状：${isMind ? "11" : "8"} 个无字图标挤一排（溢出被截断）· 4 个叠方框分不清 · 点属性后主工具栏直接消失
      </div>
      <div class="legacy-blind-bar" style="top:${topPx}px;" role="toolbar" aria-label="旧版无字浮条">
        <button class="chrome-btn ${state.additiveMode ? "on" : ""}" data-act="toggle-additive">${icon("mysteryMulti", 19)}</button>
        ${first?.kind === "doc" ? `<button class="chrome-btn" data-act="open-source">${icon("open", 19)}</button>` : ""}
        <button class="chrome-btn ${state.subPanel === "style" ? "on" : ""}" data-act="toggle-subpanel" data-panel="style">${icon("sliders", 19)}</button>
        ${
          isMind
            ? `
          <button class="chrome-btn" data-act="start-typing">${icon("pencil", 19)}</button>
          <button class="chrome-btn" data-act="mind-add-child">${icon("childNode", 19)}</button>
          <button class="chrome-btn" data-act="mind-add-sibling">${icon("plus", 19)}</button>
          <button class="chrome-btn" data-act="toast" data-msg="折叠/展开">${icon("collapse", 19)}</button>
          <button class="chrome-btn" data-act="toast" data-msg="关联线">${icon("link", 19)}</button>
        `
            : `<button class="chrome-btn" data-act="start-typing">${icon("pencil", 19)}</button>`
        }
        <button class="chrome-btn" data-act="duplicate-sel">${icon("copy", 19)}</button>
        <button class="chrome-btn" data-act="toggle-group">${icon("group", 19)}</button>
        <button class="chrome-btn" data-act="toggle-lock">${icon("lock", 19)}</button>
        <button class="chrome-btn" data-act="delete-sel">${icon("trash", 19)}</button>
        <button class="chrome-btn" data-act="toast" data-msg="移到最前">${icon("toFront", 19)}</button>
        <button class="chrome-btn" data-act="toast" data-msg="移到最后">${icon("toBack", 19)}</button>
      </div>
    `;
  }

  /* iPad（以及方案 B 下的手机）：紧贴选中对象正上方、带中文短名的暖纸胶囊浮条 */
  function renderObjectFloatBar(state, kind) {
    const isPhone = kind === "phone";
    if (state.uiMode === "legacy") return renderLegacyBlindBar(state, isPhone);
    if (isPhone && state.uiMode === "dock") return "";
    if (!state.selectedIds.length || state.typing || state.tool === "ink") return "";

    const spec = actionsFor(state);
    if (!spec) return "";

    const anchorId = state.selectedIds[0].startsWith("mind-") ? "mind-root" : state.selectedIds[0];
    const posMap = isPhone
      ? {
          "doc-1": "left:12px;top:62px;",
          "shape-1": "left:12px;top:172px;",
          "arrow-1": "left:16px;top:186px;",
          "mind-root": "left:12px;top:268px;",
          "note-1": "left:12px;top:418px;",
          "ink-1": "left:16px;top:420px;",
          "frame-1": "left:12px;top:62px;",
        }
      : {
          "doc-1": "left:62px;top:80px;",
          "shape-1": "left:350px;top:76px;",
          "arrow-1": "left:242px;top:114px;",
          "mind-root": "left:376px;top:256px;",
          "note-1": "left:68px;top:322px;",
          "ink-1": "left:418px;top:448px;",
          "frame-1": "left:54px;top:72px;",
        };
    const pos =
      state.selectedIds.length > 1
        ? isPhone
          ? "left:12px;top:58px;"
          : "left:210px;top:76px;"
        : posMap[anchorId] || posMap["shape-1"];

    return `
      <div class="obj-float-bar" style="${pos}" role="toolbar" aria-label="${spec.badge}">
        ${spec.locked ? `<span style="font-size:11px;font-weight:700;color:var(--tau-ink-3);padding:0 8px;display:inline-flex;flex-direction:column;align-items:center;gap:2px;">${icon("lock", 16)}<span>已锁定</span></span>` : ""}
        ${spec.items
          .map(
            it => `
          <button class="float-act-btn ${it.on ? "on" : ""} ${it.primary ? "primary" : ""} ${it.danger ? "danger" : ""}"
            data-act="${it.act}" ${it.panel ? `data-panel="${it.panel}"` : ""} ${it.msg ? `data-msg="${it.msg}"` : ""}>
            ${it.swatch ? `<span class="swatch-ring" style="background:${it.swatch};"></span>` : icon(it.icon, 17)}
            <span>${it.label}</span>
          </button>
        `
          )
          .join("")}
        ${
          !spec.locked
            ? `
          <div class="chrome-sep" style="height:28px;"></div>
          <button class="float-act-btn ${state.additiveMode ? "on" : ""}" data-act="toggle-additive">
            ${icon("multiAdd", 17)}<span>${state.additiveMode ? `加选(${state.selectedIds.length})` : "加选"}</span>
          </button>
        `
            : ""
        }
      </div>
    `;
  }

  function renderCanvas(state, kind) {
    const isPhone = kind === "phone";
    const els = state.elements;
    const sel = id => (state.selectedIds.includes(id) ? "selected" : "");
    const lockCls = id => (els[id]?.locked ? "locked" : "");

    const sh = els["shape-1"];
    const shTone = toneOf(sh.tone);
    const shBg =
      sh.fillMode === "solid"
        ? shTone.solid
        : sh.fillMode === "outline"
          ? "var(--tau-bg-surface)"
          : shTone.soft;
    const shColor = sh.fillMode === "solid" ? "var(--tau-ink-inverse)" : "var(--tau-ink-1)";
    const shBorder = `${sh.strokeWidth}px ${state.sketch ? "dashed" : "solid"} ${shTone.solid}`;

    const nt = els["note-1"];
    const ntTone = toneOf(nt.tone);
    const ar = els["arrow-1"];
    const arTone = toneOf(ar.tone);
    const ik = els["ink-1"];
    const ikTone = toneOf(ik.tone);

    const layout = isPhone
      ? {
          frame: "left:14px;top:92px;width:347px;height:520px;",
          doc: "left:26px;top:114px;width:154px;",
          arrowBox: "left:176px;top:148px;width:44px;height:96px;",
          shape: "left:198px;top:228px;width:150px;padding:11px 12px;",
          mind: "left:26px;top:340px;width:320px;height:124px;",
          note: "left:26px;top:482px;width:166px;padding:10px 11px;",
          ink: "left:204px;top:484px;width:144px;height:108px;",
        }
      : {
          frame: "left:48px;top:120px;width:728px;height:508px;",
          doc: "left:72px;top:148px;width:236px;",
          arrowBox: "left:308px;top:176px;width:82px;height:48px;",
          shape: "left:390px;top:148px;width:214px;padding:14px 16px;",
          mind: "left:386px;top:338px;width:362px;height:132px;",
          note: "left:74px;top:390px;width:252px;padding:13px 14px;",
          ink: "left:416px;top:514px;width:312px;height:102px;",
        };

    const arrowSvg = isPhone
      ? ar.route === "curve"
        ? `<path d="M 6 12 C 36 12, 10 80, 36 84" fill="none" stroke="${arTone.solid}" stroke-width="${ar.width}" />`
        : ar.route === "straight"
          ? `<path d="M 6 14 L 36 84" fill="none" stroke="${arTone.solid}" stroke-width="${ar.width}" />`
          : `<path d="M 6 14 L 24 14 L 24 84 L 38 84" fill="none" stroke="${arTone.solid}" stroke-width="${ar.width}" />`
      : ar.route === "curve"
        ? `<path d="M 4 24 C 34 4, 48 44, 76 24" fill="none" stroke="${arTone.solid}" stroke-width="${ar.width}" />`
        : ar.route === "straight"
          ? `<path d="M 4 24 L 76 24" fill="none" stroke="${arTone.solid}" stroke-width="${ar.width}" />`
          : `<path d="M 4 14 L 40 14 L 40 34 L 76 34" fill="none" stroke="${arTone.solid}" stroke-width="${ar.width}" />`;

    return `
      <div class="board-world" data-act="canvas-bg">
        <!-- 演示画框 -->
        <div class="el-node ${sel("frame-1")} ${lockCls("frame-1")}" data-act="tap-el" data-id="frame-1"
          style="${layout.frame}border:1.5px dashed var(--tau-line-1);border-radius:18px;background:color-mix(in srgb, var(--tau-bg-surface) 50%, transparent);">
          <span style="position:absolute;top:-21px;left:6px;font-size:11px;font-weight:700;color:var(--tau-ink-3);display:inline-flex;align-items:center;gap:4px;">
            ${icon("frame", 12)} 帧 1 · 离线笔迹与增量同步
          </span>
          ${badgeOverlay(state, "frame-1")}
        </div>

        <!-- PDF 摘录 / 文档卡 -->
        <div class="el-node ${sel("doc-1")} ${lockCls("doc-1")}" data-act="tap-el" data-id="doc-1"
          style="${layout.doc}background:var(--tau-bg-surface);border:1px solid var(--tau-line-1);box-shadow:var(--tau-shadow-card);padding:10px 12px;">
          <div style="font-size:10.5px;font-weight:700;color:var(--tau-accent-text);display:flex;align-items:center;justify-content:space-between;">
            <span style="display:inline-flex;align-items:center;gap:4px;">${icon("book", 12)} PDF 摘录</span>
            <span style="font-family:var(--mono);color:var(--tau-ink-3);">P.${els["doc-1"].page}/48</span>
          </div>
          <div style="font-size:12.5px;font-weight:700;margin-top:4px;line-height:1.35;">增量复制水位协议</div>
          ${!isPhone ? `<div style="font-size:11.5px;color:var(--tau-ink-2);margin-top:4px;line-height:1.5;">移动端写事务经 capture 捕获，断点重连零丢笔…</div>` : ""}
          ${badgeOverlay(state, "doc-1")}
        </div>

        <!-- 连线箭头（可独立点选切换线型） -->
        <div class="el-node ${sel("arrow-1")} ${lockCls("arrow-1")}" data-act="tap-el" data-id="arrow-1" style="${layout.arrowBox}">
          <svg width="100%" height="100%" style="overflow:visible;">${arrowSvg}</svg>
          ${badgeOverlay(state, "arrow-1")}
        </div>

        <!-- 几何形状（矩形流程块） -->
        <div class="el-node ${sel("shape-1")} ${lockCls("shape-1")}" data-act="tap-el" data-id="shape-1"
          style="${layout.shape}background:${shBg};color:${shColor};border:${shBorder};border-radius:${sh.radius}px;box-shadow:var(--tau-shadow-card);">
          <div style="font-size:12.5px;font-weight:700;line-height:1.4;">${sh.text}</div>
          <div style="font-size:11px;opacity:0.78;margin-top:3px;">点击体验形状工具栏</div>
          ${badgeOverlay(state, "shape-1")}
        </div>

        <!-- 思维导图（中心主题 + 各分支独立点选，4 种结构布局 × 8 套多分支色板实时预览） -->
        ${renderMindOnCanvas(state, isPhone)}

        <!-- 内容框 / 便签 -->
        <div class="el-node ${sel("note-1")} ${lockCls("note-1")}" data-act="tap-el" data-id="note-1"
          style="${layout.note}background:${nt.variant === "plain" ? "var(--tau-bg-surface)" : ntTone.soft};border:1px solid ${nt.variant === "plain" ? "var(--tau-line-1)" : ntTone.solid};border-top:${nt.variant === "band" ? `5px solid ${ntTone.solid}` : ""};box-shadow:var(--tau-shadow-card);">
          <div style="font-size:11px;font-weight:700;color:${ntTone.text};margin-bottom:3px;">便签 · 触控原则</div>
          <div style="font-size:12px;line-height:1.5;color:var(--tau-ink-1);">
            每个按钮必有名字${state.typing ? '<span style="display:inline-block;width:2px;height:13px;background:var(--tau-accent);margin-left:2px;vertical-align:-2px;"></span>' : "，高频直达 ≤ 5 项。"}
          </div>
          ${badgeOverlay(state, "note-1")}
        </div>

        <!-- 手写笔迹块 -->
        <div class="el-node ${sel("ink-1")} ${lockCls("ink-1")}" data-act="tap-el" data-id="ink-1" style="${layout.ink}">
          <svg viewBox="0 0 260 96" style="width:100%;height:100%;opacity:${ik.faded ? 0.48 : 1};">
            <path d="M 16 36 C 52 14, 96 54, 146 28 C 182 10, 212 36, 244 24" fill="none" stroke="${ikTone.solid}" stroke-width="${ik.width}" stroke-linecap="round"/>
            <path d="M 28 72 C 78 58, 144 82, 226 62" fill="none" stroke="${ikTone.solid}" stroke-width="${ik.width + 2}" stroke-linecap="round" opacity="0.32"/>
          </svg>
          ${badgeOverlay(state, "ink-1")}
        </div>
      </div>
      ${renderObjectFloatBar(state, kind)}
    `;
  }

  return { renderCanvas };
})();

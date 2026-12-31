/* 交互画布渲染器：在手机 375 / iPad 820 / iPad 1180 上自适应排布真实白板元素与对象上方选区浮条 */
window.WbdCanvas = (function () {
  const { icon } = window.WbdIcons;
  const { colorCss } = window.WbdData;

  function renderHandles() {
    return `
      <span class="el-handle" style="top:-5px;left:-5px;"></span>
      <span class="el-handle" style="top:-5px;right:-5px;"></span>
      <span class="el-handle" style="bottom:-5px;left:-5px;"></span>
      <span class="el-handle" style="bottom:-5px;right:-5px;"></span>
    `;
  }

  function renderSelectionBar(state, kind) {
    if (!state.selectedId || state.focusMode || state.presenting || state.typing) return "";
    const isPhone = kind === "phone";
    const isInk = state.selectedId === "ink-1";
    const isDoc = state.selectedId === "doc-1";

    // 浮在选中对象上方（手机窄屏保持居中防裁切）
    let posStyle = isPhone
      ? "left:50%;transform:translateX(-50%);top:66px;"
      : state.selectedId === "doc-1"
        ? "left:68px;top:92px;"
        : state.selectedId === "mind-1"
          ? "left:372px;top:86px;"
          : state.selectedId === "ink-1"
            ? "left:396px;top:352px;"
            : "left:138px;top:340px;";

    if (isInk) {
      return `
        <div class="chrome-pill sel-bar" style="${posStyle}" role="toolbar" aria-label="笔迹属性">
          <span class="sel-badge">12 笔</span>
          <button class="chrome-btn" style="width:30px;height:30px;" data-act="open-panel" data-panel="brush" title="笔迹颜色">
            <span style="width:15px;height:15px;border-radius:50%;background:${colorCss(state.ink.color)};border:1.5px solid var(--tau-line-1);"></span>
          </button>
          <button class="sel-text-btn" data-act="open-panel" data-panel="brush">${state.ink.width}px${icon("chevronDown", 13)}</button>
          <div class="chrome-sep"></div>
          <button class="chrome-btn" style="width:30px;height:30px;" data-act="toast" data-msg="已复制选中笔迹" title="复制">${icon("copy", 15)}</button>
          <button class="chrome-btn" style="width:30px;height:30px;color:var(--tau-danger);" data-act="delete-selected" title="删除">${icon("trash", 15)}</button>
        </div>
      `;
    }

    return `
      <div class="chrome-pill sel-bar" style="${posStyle}" role="toolbar" aria-label="对象快捷属性">
        ${
          isDoc
            ? `<button class="sel-text-btn" style="color:var(--tau-accent-text);" data-act="toast" data-msg="正在跳转文档原文《增量复制架构》">
                ${icon("open", 14)} 打开原文
              </button><div class="chrome-sep"></div>`
            : ""
        }
        <button class="chrome-btn" style="width:30px;height:30px;" data-act="cycle-el-tone" title="配色">
          <span style="width:15px;height:15px;border-radius:50%;background:${colorCss(state.elTone)};border:1.5px solid var(--tau-line-1);"></span>
        </button>
        <button class="sel-text-btn ${state.rightPanel === "properties" ? "on" : ""}" data-act="toggle-properties">
          ${icon("sliders", 14)} 属性
        </button>
        <div class="chrome-sep"></div>
        <button class="chrome-btn" style="width:30px;height:30px;" data-act="toast" data-msg="已复制选中对象" title="复制">${icon("copy", 15)}</button>
        <button class="chrome-btn" style="width:30px;height:30px;color:var(--tau-danger);" data-act="delete-selected" title="删除">${icon("trash", 15)}</button>
      </div>
    `;
  }

  function renderCanvas(state, kind) {
    const isPhone = kind === "phone";
    const scale = state.zoom / 100;
    const toneColor = colorCss(state.elTone);
    const toneSoft =
      state.elTone === "accent"
        ? "var(--tau-accent-soft)"
        : state.elTone === "sage"
          ? "var(--tau-tag-1-soft)"
          : state.elTone === "sky"
            ? "var(--tau-tag-2-soft)"
            : "var(--tau-tag-4-soft)";

    // 针对手机与平板调整空间构图，保证首屏都能清晰看到多类真实白板内容
    const coords = isPhone
      ? {
          frame: "left:16px;top:92px;width:343px;height:492px;",
          doc: "left:28px;top:114px;width:316px;",
          mindSvg: "left:24px;top:248px;width:324px;height:132px;",
          note: "left:28px;top:388px;width:214px;",
          ink: "left:174px;top:454px;width:170px;height:112px;",
          cursor: "left:238px;top:270px;",
        }
      : {
          frame: "left:54px;top:128px;width:716px;height:476px;",
          doc: "left:76px;top:154px;width:274px;",
          mindSvg: "left:386px;top:148px;width:362px;height:196px;",
          note: "left:84px;top:372px;width:258px;",
          ink: "left:392px;top:380px;width:344px;height:192px;",
          cursor: "left:548px;top:246px;",
        };

    const pageIdx = state.pages.findIndex(p => p.id === state.activePageId);
    const pageTag = state.pages[pageIdx]?.title || "总览拓扑";

    return `
      <div class="board-canvas-world" data-act="canvas-bg" style="transform:scale(${scale});">
        <!-- 演示画框 -->
        <div class="el-box el-frame ${state.selectedId === "frame-1" ? "selected" : ""}"
          style="${coords.frame}" data-act="select-el" data-el-id="frame-1">
          <div class="el-frame-tag">
            ${icon("frame", 12)}
            <span>帧 1 · ${pageTag}</span>
          </div>
        </div>

        <!-- 嵌入文档卡（封面/眉题 + 标题 + 开头摘录） -->
        <div class="el-box el-doc-card ${state.selectedId === "doc-1" ? "selected" : ""}"
          style="${coords.doc}" data-act="select-el" data-el-id="doc-1">
          <div class="el-doc-kicker">
            ${icon("book", 12)}
            <span>文档卡 · 知识库引用</span>
          </div>
          <div class="el-doc-title">增量复制架构与设备水位确认</div>
          <div class="el-doc-excerpt">
            移动端写事务统一经 capture 捕获，断点快照复用降低 68% 重复拉取，离线笔迹保留独立草稿轨道…
          </div>
          ${state.selectedId === "doc-1" ? renderHandles() : ""}
        </div>

        <!-- 思维导图（SVG 枝干 + 节点） -->
        <div class="el-box ${state.selectedId === "mind-1" ? "selected" : ""}"
          style="${coords.mindSvg}" data-act="select-el" data-el-id="mind-1">
          <svg viewBox="0 0 360 190" style="width:100%;height:100%;overflow:visible;">
            <path d="M 118 96 C 154 96, 158 38, 198 38" fill="none" stroke="var(--tau-tag-1)" stroke-width="2.2"/>
            <path d="M 118 96 C 156 96, 160 96, 198 96" fill="none" stroke="var(--tau-accent)" stroke-width="2.2"/>
            <path d="M 118 96 C 154 96, 158 154, 198 154" fill="none" stroke="var(--tau-tag-2)" stroke-width="2.2"/>
            <rect x="6" y="74" width="112" height="44" rx="12" fill="var(--tau-accent-soft)" stroke="var(--tau-accent)" stroke-width="1.6"/>
            <text x="62" y="101" text-anchor="middle" font-size="13" font-weight="700" fill="var(--tau-accent-text)">白板体验收口</text>

            <rect x="198" y="18" width="144" height="40" rx="11" fill="var(--tau-tag-1-soft)" stroke="var(--tau-tag-1)" stroke-width="1.4"/>
            <text x="270" y="43" text-anchor="middle" font-size="12.5" font-weight="600" fill="var(--tau-ink-1)">1. 顶栏零堆叠</text>

            <rect x="198" y="76" width="144" height="40" rx="11" fill="var(--tau-bg-surface)" stroke="var(--tau-line-1)" stroke-width="1.4"/>
            <text x="270" y="101" text-anchor="middle" font-size="12.5" font-weight="600" fill="var(--tau-ink-1)">2. 统一插入入口</text>

            <rect x="198" y="134" width="144" height="40" rx="11" fill="var(--tau-tag-2-soft)" stroke="var(--tau-tag-2)" stroke-width="1.4"/>
            <text x="270" y="159" text-anchor="middle" font-size="12.5" font-weight="600" fill="var(--tau-ink-1)">3. iPad 停靠辅栏</text>
          </svg>
          ${state.selectedId === "mind-1" ? renderHandles() : ""}
        </div>

        <!-- 文字便签（文字编辑场景下展示光标与激活态） -->
        <div class="el-box el-note-card ${state.selectedId === "note-1" ? "selected" : ""} ${state.typing ? "editing" : ""}"
          style="${coords.note}background:${toneSoft};border-color:${toneColor};"
          data-act="select-el" data-el-id="note-1">
          <div style="font-size:11px;font-weight:700;color:${toneColor};margin-bottom:4px;">
            ${state.typing ? "正在编辑便签" : "触控与笔交互原则"}
          </div>
          <div style="color:var(--tau-ink-1);">
            双指随时平移缩放，不占工具槽；单指仅在关闭「仅用笔」时落笔${state.typing ? '<span style="display:inline-block;width:2px;height:14px;background:var(--tau-accent);vertical-align:-2px;margin-left:1px;"></span>' : "。"}
          </div>
          ${state.selectedId === "note-1" ? renderHandles() : ""}
        </div>

        <!-- Apple Pencil 真实手写笔迹块 -->
        <div class="el-box ${state.selectedId === "ink-1" ? "selected" : ""}"
          style="${coords.ink}" data-act="select-el" data-el-id="ink-1">
          <svg viewBox="0 0 340 190" style="width:100%;height:100%;">
            <path d="M 24 62 C 56 34, 108 32, 148 56 C 188 80, 232 48, 296 58"
              fill="none" stroke="${colorCss(state.ink.color)}" stroke-width="${Math.max(2.2, state.ink.width)}"
              stroke-linecap="round" opacity="${state.ink.opacity / 100}"/>
            <path d="M 38 118 C 72 86, 138 88, 152 122 C 166 154, 102 172, 62 154 C 34 142, 28 130, 38 118 Z"
              fill="var(--tau-tag-4-soft)" stroke="var(--tau-tag-4)" stroke-width="2.4" stroke-linecap="round" opacity="0.9"/>
            <path d="M 164 126 C 204 124, 232 106, 274 96"
              fill="none" stroke="var(--tau-accent)" stroke-width="2.6" stroke-linecap="round"/>
            <path d="M 262 91 L 278 96 L 268 109"
              fill="none" stroke="var(--tau-accent)" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
            <path d="M 188 152 C 228 144, 268 158, 314 148"
              fill="none" stroke="var(--tau-accent)" stroke-width="9" stroke-linecap="round" opacity="0.22"/>
          </svg>
          ${state.selectedId === "ink-1" ? renderHandles() : ""}
        </div>

        <!-- 协作远程光标（开启协作场景时可见） -->
        ${
          state.collabActive
            ? `
          <div class="remote-cursor" style="${coords.cursor}">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="var(--tau-tag-1)" stroke="#fff" stroke-width="1.8">
              <path d="m4 4 7 17 2.5-7.4L21 11z"/>
            </svg>
            <span class="remote-cursor-tag">林致远</span>
          </div>
        `
            : ""
        }
      </div>
      ${renderSelectionBar(state, kind)}
    `;
  }

  return { renderCanvas };
})();

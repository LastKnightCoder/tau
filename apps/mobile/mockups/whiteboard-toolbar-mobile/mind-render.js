/* 思维导图专项渲染器：对齐桌面端真实架构（4 种结构布局 × 3 档节点风格 × 8 套多分支色板 + 缩略图 + 画布避让实时预览） */
window.WbTbMind = (function () {
  const { icon } = window.WbTbIcons;

  const LAYOUTS = [
    { id: "mind", label: "思维导图", desc: "左右均衡放射" },
    { id: "logic", label: "逻辑图", desc: "向右单侧递进" },
    { id: "org", label: "组织结构图", desc: "自上而下层级" },
    { id: "tree", label: "树状图", desc: "大纲缩进树" },
  ];

  const STYLES = [
    { id: "solid", label: "实心" },
    { id: "soft", label: "浅底" },
    { id: "outline", label: "线框" },
  ];

  /* 对齐 packages/whiteboard/src/constants/mind-themes.ts 的 8 套多分支主题 */
  const PALETTES = [
    {
      id: "classic",
      label: "经典",
      root: "#3c3744",
      branches: ["#c85a32", "#2d7d6f", "#3b6ea8", "#8b5ca8"],
    },
    {
      id: "ink",
      label: "墨白",
      root: "#3a342d",
      branches: ["#574f46", "#574f46", "#574f46", "#574f46"],
    },
    {
      id: "mist",
      label: "晨雾",
      root: "#58637a",
      branches: ["#6b7c96", "#a8746d", "#638775", "#8a769c"],
    },
    {
      id: "ocean",
      label: "海洋",
      root: "#274c77",
      branches: ["#386fa4", "#2b8a9e", "#4d908e", "#5c7cfa"],
    },
    {
      id: "autumn",
      label: "暖秋",
      root: "#6f4518",
      branches: ["#bc6c25", "#b58328", "#606c38", "#c85a32"],
    },
    {
      id: "forest",
      label: "森林",
      root: "#2d4a3e",
      branches: ["#3a7d5c", "#2f857a", "#5f8d4e", "#768948"],
    },
    {
      id: "berry",
      label: "莓果",
      root: "#642ca9",
      branches: ["#b5179e", "#9d4edd", "#c9184a", "#7209b7"],
    },
    {
      id: "neon",
      label: "霓虹",
      root: "#1f1b2e",
      branches: ["#e63976", "#0096c7", "#2dc653", "#8338ec"],
    },
  ];

  function getPalette(id) {
    return PALETTES.find(p => p.id === id) || PALETTES[0];
  }

  /* 模拟 MindThemeUtil.getNodeVisual：一级重、二级按分支色相区分实心/浅底/线框、三级轻文字节点 */
  function nodeVisual(paletteId, styleId, level, branchIdx) {
    const pal = getPalette(paletteId);
    const hue = level === 1 ? pal.root : pal.branches[Math.max(0, branchIdx) % pal.branches.length];
    if (level === 1) {
      if (styleId === "outline")
        return { bg: "var(--tau-bg-surface)", border: hue, bw: 2, text: hue, line: hue };
      if (styleId === "soft")
        return {
          bg: `color-mix(in srgb, ${hue} 16%, var(--tau-bg-surface))`,
          border: hue,
          bw: 1.6,
          text: "var(--tau-ink-1)",
          line: hue,
        };
      return { bg: hue, border: hue, bw: 0, text: "#ffffff", line: hue };
    }
    if (level === 2) {
      if (styleId === "solid") return { bg: hue, border: hue, bw: 0, text: "#ffffff", line: hue };
      if (styleId === "soft")
        return {
          bg: `color-mix(in srgb, ${hue} 14%, var(--tau-bg-surface))`,
          border: `color-mix(in srgb, ${hue} 45%, transparent)`,
          bw: 1.3,
          text: "var(--tau-ink-1)",
          line: hue,
        };
      return {
        bg: "var(--tau-bg-surface)",
        border: hue,
        bw: 1.5,
        text: "var(--tau-ink-1)",
        line: hue,
      };
    }
    return { bg: "transparent", border: "none", bw: 0, text: "var(--tau-ink-1)", line: hue };
  }

  /* 布局微缩预览 SVG（对齐桌面端 LayoutThumbnail.tsx） */
  function renderLayoutThumb(layoutId, paletteId, styleId) {
    const pal = getPalette(paletteId);
    const rFill = styleId === "outline" ? "none" : pal.root;
    const rStroke = pal.root;
    const [b0, b1, b2] = pal.branches;
    const fillOf = c =>
      styleId === "solid"
        ? c
        : styleId === "soft"
          ? `color-mix(in srgb, ${c} 22%, var(--tau-bg-surface))`
          : "var(--tau-bg-surface)";
    if (layoutId === "mind") {
      return `<svg viewBox="0 0 96 44" style="width:100%;height:38px;">
        <path d="M38 22 C28 22,28 11,20 11 M38 22 C28 22,28 33,20 33 M58 22 C68 22,68 11,76 11 M58 22 C68 22,68 33,76 33" fill="none" stroke="${b0}" stroke-width="1.4"/>
        <rect x="38" y="16" width="20" height="12" rx="3.5" fill="${rFill}" stroke="${rStroke}" stroke-width="1.4"/>
        <rect x="4" y="6" width="16" height="9" rx="2.5" fill="${fillOf(b1)}" stroke="${b1}" stroke-width="1.2"/>
        <rect x="4" y="28" width="16" height="9" rx="2.5" fill="${fillOf(b2)}" stroke="${b2}" stroke-width="1.2"/>
        <rect x="76" y="6" width="16" height="9" rx="2.5" fill="${fillOf(b0)}" stroke="${b0}" stroke-width="1.2"/>
        <rect x="76" y="28" width="16" height="9" rx="2.5" fill="${fillOf(b1)}" stroke="${b1}" stroke-width="1.2"/>
      </svg>`;
    }
    if (layoutId === "logic") {
      return `<svg viewBox="0 0 96 44" style="width:100%;height:38px;">
        <path d="M26 22 C35 22,35 9,44 9 M26 22 L44 22 M26 22 C35 22,35 35,44 35 M66 9 L76 9" fill="none" stroke="${b0}" stroke-width="1.4"/>
        <rect x="6" y="16" width="20" height="12" rx="3.5" fill="${rFill}" stroke="${rStroke}" stroke-width="1.4"/>
        <rect x="44" y="4.5" width="22" height="9" rx="2.5" fill="${fillOf(b0)}" stroke="${b0}" stroke-width="1.2"/>
        <rect x="44" y="17.5" width="22" height="9" rx="2.5" fill="${fillOf(b1)}" stroke="${b1}" stroke-width="1.2"/>
        <rect x="44" y="30.5" width="22" height="9" rx="2.5" fill="${fillOf(b2)}" stroke="${b2}" stroke-width="1.2"/>
        <rect x="76" y="5.5" width="15" height="7" rx="2" fill="none" stroke="${b0}" stroke-width="1"/>
      </svg>`;
    }
    if (layoutId === "org") {
      return `<svg viewBox="0 0 96 44" style="width:100%;height:38px;">
        <path d="M48 15 V22 M18 22 H78 M18 22 V28 M48 22 V28 M78 22 V28" fill="none" stroke="${b0}" stroke-width="1.4"/>
        <rect x="36" y="4" width="24" height="11" rx="3" fill="${rFill}" stroke="${rStroke}" stroke-width="1.4"/>
        <rect x="7" y="28" width="22" height="10" rx="2.5" fill="${fillOf(b0)}" stroke="${b0}" stroke-width="1.2"/>
        <rect x="37" y="28" width="22" height="10" rx="2.5" fill="${fillOf(b1)}" stroke="${b1}" stroke-width="1.2"/>
        <rect x="67" y="28" width="22" height="10" rx="2.5" fill="${fillOf(b2)}" stroke="${b2}" stroke-width="1.2"/>
      </svg>`;
    }
    return `<svg viewBox="0 0 96 44" style="width:100%;height:38px;">
      <path d="M16 14 V36 H28 M16 24 H28 M38 36 V41 H50" fill="none" stroke="${b0}" stroke-width="1.4"/>
      <rect x="8" y="3" width="26" height="11" rx="3" fill="${rFill}" stroke="${rStroke}" stroke-width="1.4"/>
      <rect x="28" y="19" width="28" height="9" rx="2.5" fill="${fillOf(b0)}" stroke="${b0}" stroke-width="1.2"/>
      <rect x="28" y="31" width="28" height="9" rx="2.5" fill="${fillOf(b1)}" stroke="${b1}" stroke-width="1.2"/>
    </svg>`;
  }

  /* 配色微缩预览 SVG（对齐桌面端 ThemeThumbnail.tsx：1 根 + 3 条不同色分支 + 三级叶子） */
  function renderThemeThumb(paletteId, styleId) {
    const r = nodeVisual(paletteId, styleId, 1, -1);
    const b = [0, 1, 2].map(i => nodeVisual(paletteId, styleId, 2, i));
    return `<svg viewBox="0 0 96 42" style="width:100%;height:34px;">
      <path d="M25 21 C33 21,33 8,41 8" fill="none" stroke="${b[0].line}" stroke-width="1.5"/>
      <path d="M25 21 L41 21" fill="none" stroke="${b[1].line}" stroke-width="1.5"/>
      <path d="M25 21 C33 21,33 34,41 34" fill="none" stroke="${b[2].line}" stroke-width="1.5"/>
      <path d="M65 8 L74 8" fill="none" stroke="${b[0].line}" stroke-width="1.3"/>
      <rect x="4" y="15" width="21" height="12" rx="3.5" fill="${r.bg}" stroke="${r.border}" stroke-width="${r.bw}"/>
      ${b.map((v, i) => `<rect x="41" y="${3 + i * 13}" width="24" height="10" rx="3" fill="${v.bg}" stroke="${v.border}" stroke-width="${v.bw}"/>`).join("")}
      <rect x="75" y="6.5" width="16" height="3" rx="1.5" fill="${b[0].line}" opacity="0.65"/>
    </svg>`;
  }

  /* 画布上的真实可交互思维导图（中心主题与各分支节点均可独立点击选中，实时响应 4 种结构布局与 8 套配色预览） */
  function renderMindOnCanvas(state, isPhone) {
    const m = state.mind;
    const effLayout = m.preview?.layout || m.layout;
    const effPalette = m.preview?.palette || m.palette;
    const effStyle = m.preview?.style || m.style;
    const rv = nodeVisual(effPalette, effStyle, 1, -1);

    /* 根据 4 种真实结构计算中心节点和子节点的坐标 */
    let rootBox, branchBoxes;
    if (effLayout === "mind") {
      rootBox = { x: 112, y: 52, w: 96, h: 36 };
      branchBoxes = m.nodes.map((n, i) => {
        const right = i % 2 === 0;
        const row = Math.floor(i / 2);
        return {
          ...n,
          idx: i,
          x: right ? 232 : 0,
          y: 20 + row * 56,
          w: 96,
          h: 32,
          side: right ? "R" : "L",
        };
      });
    } else if (effLayout === "org") {
      rootBox = { x: 110, y: 6, w: 104, h: 34 };
      branchBoxes = m.nodes.slice(0, 3).map((n, i) => ({
        ...n,
        idx: i,
        x: i * 112,
        y: 74,
        w: 100,
        h: 32,
        side: "D",
      }));
    } else if (effLayout === "tree") {
      rootBox = { x: 12, y: 4, w: 108, h: 32 };
      branchBoxes = m.nodes.slice(0, 3).map((n, i) => ({
        ...n,
        idx: i,
        x: 46,
        y: 44 + i * 33,
        w: 156,
        h: 27,
        side: "T",
      }));
    } else {
      /* logic 向右逻辑图 */
      rootBox = { x: 6, y: 50, w: 100, h: 36 };
      const count = m.nodes.length;
      const step = count <= 2 ? 52 : 38;
      const startY = 68 - ((count - 1) * step) / 2 - 15;
      branchBoxes = m.nodes.map((n, i) => ({
        ...n,
        idx: i,
        x: 146,
        y: startY + i * step,
        w: 114,
        h: 30,
        side: "R",
      }));
    }

    const linesSvg = branchBoxes
      .map(b => {
        const bv = nodeVisual(effPalette, effStyle, 2, b.idx);
        let d = "";
        if (effLayout === "org") {
          const rx = rootBox.x + rootBox.w / 2,
            ry = rootBox.y + rootBox.h;
          const bx = b.x + b.w / 2,
            by = b.y,
            my = (ry + by) / 2;
          d = `M ${rx} ${ry} V ${my} H ${bx} V ${by}`;
        } else if (effLayout === "tree") {
          const rx = rootBox.x + 16,
            ry = rootBox.y + rootBox.h;
          const by = b.y + b.h / 2;
          d = `M ${rx} ${ry} V ${by} H ${b.x}`;
        } else if (b.side === "L") {
          const rx = rootBox.x,
            ry = rootBox.y + rootBox.h / 2;
          const bx = b.x + b.w,
            by = b.y + b.h / 2,
            mx = (rx + bx) / 2;
          d = `M ${rx} ${ry} C ${mx} ${ry}, ${mx} ${by}, ${bx} ${by}`;
        } else {
          const rx = rootBox.x + rootBox.w,
            ry = rootBox.y + rootBox.h / 2;
          const bx = b.x,
            by = b.y + b.h / 2,
            mx = (rx + bx) / 2;
          d = `M ${rx} ${ry} C ${mx} ${ry}, ${mx} ${by}, ${bx} ${by}`;
        }
        /* 第一条分支在 logic 布局下附带一个三级叶节点，直观呈现三级纯文字层级 */
        const leaf =
          effLayout === "logic" && b.idx === 0 && !b.collapsed
            ? `<path d="M ${b.x + b.w} ${b.y + 15} L ${b.x + b.w + 18} ${b.y + 15}" stroke="${bv.line}" stroke-width="1.6"/>
           <text x="${b.x + b.w + 22}" y="${b.y + 19}" font-size="10.5" font-weight="600" fill="var(--tau-ink-2)">三级细化项</text>`
            : "";
        return `<path d="${d}" fill="none" stroke="${bv.line}" stroke-width="2" stroke-linecap="round"/>${leaf}`;
      })
      .join("");

    /* 外框与概要演示（多选同级分支可添加） */
    const rangeSvg = `
      ${
        m.hasBoundary && branchBoxes.length >= 2
          ? `
        <rect x="${branchBoxes[0].x - 6}" y="${branchBoxes[0].y - 6}" width="${branchBoxes[0].w + 12}"
          height="${branchBoxes[1].y + branchBoxes[1].h - branchBoxes[0].y + 12}" rx="10"
          fill="color-mix(in srgb, var(--tau-accent) 7%, transparent)" stroke="var(--tau-accent)" stroke-width="1.4" stroke-dasharray="4 3"/>
      `
          : ""
      }
      ${
        m.hasSummary && branchBoxes.length >= 2 && effLayout === "logic"
          ? `
        <path d="M ${branchBoxes[0].x + branchBoxes[0].w + 6} ${branchBoxes[0].y + 4}
                 C ${branchBoxes[0].x + branchBoxes[0].w + 16} ${branchBoxes[0].y + 4},
                   ${branchBoxes[0].x + branchBoxes[0].w + 10} ${(branchBoxes[0].y + branchBoxes[1].y + 30) / 2},
                   ${branchBoxes[0].x + branchBoxes[0].w + 20} ${(branchBoxes[0].y + branchBoxes[1].y + 30) / 2}
                 C ${branchBoxes[0].x + branchBoxes[0].w + 10} ${(branchBoxes[0].y + branchBoxes[1].y + 30) / 2},
                   ${branchBoxes[0].x + branchBoxes[0].w + 16} ${branchBoxes[1].y + 26},
                   ${branchBoxes[0].x + branchBoxes[0].w + 6} ${branchBoxes[1].y + 26}"
              fill="none" stroke="var(--tau-accent)" stroke-width="1.8"/>
        <text x="${branchBoxes[0].x + branchBoxes[0].w + 24}" y="${(branchBoxes[0].y + branchBoxes[1].y + 36) / 2}" font-size="10.5" font-weight="700" fill="var(--tau-accent-text)">阶段概要</text>
      `
          : ""
      }
    `;

    const isRootSel = state.selectedIds.includes("mind-root");
    const panUp = isPhone && ["mind-layout", "mind-theme"].includes(state.subPanel);
    const boxPos = isPhone
      ? `left:18px;top:${panUp ? "96px" : "326px"};width:338px;height:142px;transition:top 0.22s ease;`
      : "left:380px;top:322px;width:368px;height:146px;";

    return `
      ${
        panUp
          ? `
        <div style="position:absolute;left:16px;top:62px;z-index:25;padding:3px 9px;border-radius:999px;background:var(--tau-accent-soft);color:var(--tau-accent-text);font-size:11px;font-weight:700;">
          ↑ 画布已自动上移避让面板 · 点选下方卡片实时预览整棵导图
        </div>
      `
          : ""
      }
      <div style="position:absolute;${boxPos}">
        <svg viewBox="0 0 336 140" style="width:100%;height:100%;overflow:visible;">
          ${rangeSvg}
          ${linesSvg}
        </svg>

        <!-- 中心主题（根节点：独立点选，执掌整图布局与配色） -->
        <div class="el-node ${isRootSel ? "selected" : ""}" data-act="tap-el" data-id="mind-root"
          style="left:${rootBox.x}px;top:${rootBox.y}px;width:${rootBox.w}px;height:${rootBox.h}px;border-radius:10px;
                 background:${rv.bg};color:${rv.text};border:${rv.bw ? `${rv.bw}px solid ${rv.border}` : "none"};
                 display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;box-shadow:var(--tau-shadow-card);">
          <span>${m.rootText}</span>
          ${state.additiveMode ? `<span class="el-add-check ${isRootSel ? "checked" : ""}">${icon("check", 13, 2.6)}</span>` : ""}
        </div>

        <!-- 各分支子节点（独立点选：出子节点/同级/笔记/收起；多选同级出概要/外框） -->
        ${branchBoxes
          .map(b => {
            const bv = nodeVisual(effPalette, effStyle, 2, b.idx);
            const bSel = state.selectedIds.includes(b.id);
            return `
            <div class="el-node ${bSel ? "selected" : ""}" data-act="tap-el" data-id="${b.id}"
              style="left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px;border-radius:8px;
                     background:${bv.bg};color:${bv.text};border:${bv.bw ? `${bv.bw}px solid ${bv.border}` : "none"};
                     display:flex;align-items:center;justify-content:space-between;padding:0 8px;font-size:11px;font-weight:600;">
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${b.text}</span>
              ${b.hasNote ? `<span title="已关联笔记" style="color:${bv.text};opacity:0.85;">${icon("book", 12)}</span>` : ""}
              ${b.collapsed ? `<span style="margin-left:3px;padding:0 5px;border-radius:99px;background:${bv.line};color:#fff;font-size:9.5px;font-weight:700;">2</span>` : ""}
              ${state.additiveMode ? `<span class="el-add-check ${bSel ? "checked" : ""}">${icon("check", 13, 2.6)}</span>` : ""}
            </div>
          `;
          })
          .join("")}
      </div>
    `;
  }

  /* 导图「结构布局」与「风格配色」实时预览面板（带 [还原] / [应用] 与「设为新导图默认」） */
  function renderMindPreviewPanel(state, kind) {
    const m = state.mind;
    const isLayout = kind === "mind-layout";
    const curLayout = m.preview?.layout || m.layout;
    const curPalette = m.preview?.palette || m.palette;
    const curStyle = m.preview?.style || m.style;
    const hasDiff = Boolean(m.preview);

    if (isLayout) {
      return `
        <div class="field-block">
          <div class="field-label">
            <span>4 种导图结构（点选立即在画布整树预览）</span>
            ${hasDiff ? `<button style="color:var(--tau-accent-text);font-weight:700;" data-act="mind-revert-preview">还原原结构</button>` : ""}
          </div>
          <div class="grid-2">
            ${LAYOUTS.map(
              l => `
              <button class="tile-btn ${curLayout === l.id ? "on" : ""}" style="padding:7px 8px;align-items:stretch;"
                data-act="mind-preview-layout" data-val="${l.id}">
                ${renderLayoutThumb(l.id, curPalette, curStyle)}
                <div style="display:flex;justify-content:space-between;align-items:center;margin-top:2px;">
                  <span>${l.label}</span>
                  <span style="font-size:10px;color:var(--tau-ink-3);font-weight:500;">${l.desc}</span>
                </div>
              </button>
            `
            ).join("")}
          </div>
        </div>
      `;
    }

    return `
      <div class="field-block">
        <div class="field-label">
          <span>节点轻重风格（一级 → 二级 → 三级自动递减）</span>
          ${hasDiff ? `<button style="color:var(--tau-accent-text);font-weight:700;" data-act="mind-revert-preview">还原原配色</button>` : ""}
        </div>
        <div class="seg-row">
          ${STYLES.map(
            s => `
            <button class="seg-opt ${curStyle === s.id ? "on" : ""}" data-act="mind-preview-style" data-val="${s.id}">${s.label}</button>
          `
          ).join("")}
        </div>
      </div>
      <div class="field-block">
        <div class="field-label"><span>8 套多分支色板（点选实时重绘整棵导图）</span><span>${getPalette(curPalette).label}</span></div>
        <div class="grid-4">
          ${PALETTES.map(
            p => `
            <button class="tile-btn ${curPalette === p.id ? "on" : ""}" style="padding:5px;"
              data-act="mind-preview-palette" data-val="${p.id}">
              ${renderThemeThumb(p.id, curStyle)}
              <span>${p.label}</span>
            </button>
          `
          ).join("")}
        </div>
      </div>
      <label class="menu-row-btn" style="justify-content:space-between;cursor:pointer;" data-act="mind-toggle-default">
        <span style="font-size:12px;">设为新导图默认风格与配色</span>
        <span style="color:${m.asDefault ? "var(--tau-accent-text)" : "var(--tau-ink-3)"};font-size:12px;font-weight:700;">${m.asDefault ? "✓ 已勾选" : "未勾选"}</span>
      </label>
    `;
  }

  return { LAYOUTS, STYLES, PALETTES, getPalette, renderMindOnCanvas, renderMindPreviewPanel };
})();

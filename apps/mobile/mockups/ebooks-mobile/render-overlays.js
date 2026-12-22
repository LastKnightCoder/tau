/* 渲染器：所有浮层（手机 BottomSheet/SnapSheet · iPad 居中卡/右侧抽屉 · 插图灯箱） */
window.EbookMockOverlays = (function () {
  const { icon } = window.EbookMockIcons;
  const { TAG_TREE, TXT_SPLIT_SAMPLES, statusLabel } = window.EbookMockData;
  const { esc } = window.EbookMockLibrary;
  const { renderFigureSvg, renderDockLeftPanel, renderCompanionBody } = window.EbookMockReader;

  function renderOverlay(state, deviceKind) {
    const ov = state.overlay;
    if (!ov) return "";

    const book = state.books.find(b => b.key === state.activeBookKey) || state.books[0];
    const isPhone = deviceKind === "phone";
    const isWide = deviceKind === "tablet-land";

    // 对比视口下：iPad 横屏已走停靠侧栏展示目录/伴读时，不再叠加重复浮层
    if (isWide && ov === "companion" && state.reader.rightDockOpen) return "";
    if (isWide && ov === "toc" && state.reader.leftDockOpen) return "";

    if (ov === "lightbox") {
      return `
        <div class="lightbox-backdrop" role="dialog" aria-label="插图灯箱">
          <div style="display:flex;align-items:center;justify-content:space-between;">
            <span style="font-size:13.5px;font-weight:700;">图 3-1 示能、自然映射与即时反馈闭环</span>
            <button class="lb-btn" style="padding:0 10px;" data-act="close-overlay">${icon("close", 16)}关闭</button>
          </div>
          <div class="lightbox-stage">
            <div style="width:min(520px,92%);background:#fffdf9;border-radius:16px;padding:18px;">
              ${renderFigureSvg()}
            </div>
          </div>
          <div class="lightbox-bar">
            <button class="lb-btn" data-act="toast" data-msg="已复制高清插图到剪贴板">${icon("copy", 15)}复制图片</button>
            <button class="lb-btn" data-act="excerpt-figure">${icon("note", 15)}摘入关联笔记</button>
            <button class="lb-btn accent" data-act="ai-explain-figure">${icon("sparkle", 15)}AI 解读图表</button>
          </div>
        </div>
      `;
    }

    let title = "";
    let modeCls = "mode-center";
    let tallCls = "";
    let body = "";

    if (ov === "typo") {
      title = "排版与阅读设置（Aa）";
      const t = state.typo;
      const pageThemes = [
        { key: "paper", label: "暖纸", bg: "#fffdf9", fg: "#43392c" },
        { key: "white", label: "纯白", bg: "#ffffff", fg: "#242424" },
        { key: "green", label: "淡绿", bg: "#e9f2e6", fg: "#243326" },
        { key: "dark", label: "深夜", bg: "#1d1a16", fg: "#e4dac8" },
      ];
      body = `
        <div class="typo-group">
          <div class="typo-label"><span>阅读方式</span><span>实时重排 · CFI 不跳位</span></div>
          <div class="seg-pills" style="width:100%;display:grid;grid-template-columns:repeat(${isPhone ? 2 : 3},1fr);">
            <button class="seg-pill ${t.flow === "single" ? "on" : ""}" style="justify-content:center;" data-act="typo-set" data-k="flow" data-v="single">单页翻页</button>
            ${
              !isPhone
                ? `<button class="seg-pill ${t.flow === "spread" ? "on" : ""}" style="justify-content:center;" data-act="typo-set" data-k="flow" data-v="spread">双栏对页</button>`
                : ""
            }
            <button class="seg-pill ${t.flow === "scrolled" ? "on" : ""}" style="justify-content:center;" data-act="typo-set" data-k="flow" data-v="scrolled">连续滚动</button>
          </div>
        </div>

        <div class="typo-group">
          <div class="typo-label"><span>书页纸色</span><span>原生 CSS 注入，无反色失真</span></div>
          <div class="theme-swatches">
            ${pageThemes
              .map(
                p => `
              <button class="page-theme-btn ${t.pageTheme === p.key ? "on" : ""}" style="background:${p.bg};color:${p.fg};" data-act="typo-set" data-k="pageTheme" data-v="${p.key}">
                ${p.label}
              </button>
            `
              )
              .join("")}
          </div>
        </div>

        <div class="typo-group">
          <div class="typo-label"><span>字体</span></div>
          <div class="seg-pills" style="width:100%;display:grid;grid-template-columns:repeat(3,1fr);">
            <button class="seg-pill ${t.fontFamily === "default" ? "on" : ""}" style="justify-content:center;" data-act="typo-set" data-k="fontFamily" data-v="default">跟随 Tau</button>
            <button class="seg-pill ${t.fontFamily === "serif" ? "on" : ""}" style="justify-content:center;" data-act="typo-set" data-k="fontFamily" data-v="serif">衬线宋体</button>
            <button class="seg-pill ${t.fontFamily === "kai" ? "on" : ""}" style="justify-content:center;" data-act="typo-set" data-k="fontFamily" data-v="kai">楷体</button>
          </div>
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
          <div class="typo-group">
            <div class="typo-label"><span>字号</span></div>
            <div class="stepper-row">
              <button class="step-btn" data-act="typo-step" data-k="fontSize" data-d="-1">A-</button>
              <span class="step-val">${t.fontSize}px</span>
              <button class="step-btn" data-act="typo-step" data-k="fontSize" data-d="1">A+</button>
            </div>
          </div>
          <div class="typo-group">
            <div class="typo-label"><span>行距</span></div>
            <div class="stepper-row">
              <button class="step-btn" data-act="typo-step" data-k="lineHeight" data-d="-0.1">${icon("minus", 14)}</button>
              <span class="step-val">${t.lineHeight.toFixed(1)}</span>
              <button class="step-btn" data-act="typo-step" data-k="lineHeight" data-d="0.1">${icon("plus", 14)}</button>
            </div>
          </div>
        </div>

        <div class="typo-group">
          <div class="typo-label"><span>正文栏宽</span></div>
          <div class="seg-pills" style="width:100%;display:grid;grid-template-columns:repeat(3,1fr);">
            <button class="seg-pill ${t.columnWidth === "narrow" ? "on" : ""}" style="justify-content:center;" data-act="typo-set" data-k="columnWidth" data-v="narrow">紧凑</button>
            <button class="seg-pill ${t.columnWidth === "medium" ? "on" : ""}" style="justify-content:center;" data-act="typo-set" data-k="columnWidth" data-v="medium">适中</button>
            <button class="seg-pill ${t.columnWidth === "wide" ? "on" : ""}" style="justify-content:center;" data-act="typo-set" data-k="columnWidth" data-v="wide">舒展</button>
          </div>
        </div>
      `;
    } else if (ov === "toc") {
      title = "目录与标注";
      modeCls = "mode-right";
      tallCls = "tall";
      body = `<div style="display:flex;flex-direction:column;height:100%;margin:-14px -18px -16px;">${renderDockLeftPanel(book, state, true)}</div>`;
    } else if (ov === "companion") {
      title = state.reader.rightTab === "ai" ? "AI 伴读对话" : "关联阅读笔记";
      modeCls = "mode-right";
      tallCls = "tall";
      body = `<div style="display:flex;flex-direction:column;height:100%;margin:-14px -18px -16px;">${renderCompanionBody(book, state, true)}</div>`;
    } else if (ov === "note") {
      const ann =
        book.annotations.find(a => a.id === state.reader.noteAnnId) || book.annotations[0];
      title = "页边批注（实时保存）";
      body = ann
        ? `
        <div class="ann-quote c-${ann.color}">${esc(ann.quote)}</div>
        <textarea data-input="edit-ann-note" data-ann="${ann.id}" rows="4" style="width:100%;padding:11px 12px;border-radius:12px;border:1px solid var(--tau-line-1);background:var(--tau-bg-surface);font-size:14px;line-height:1.6;resize:none;outline:0;" placeholder="写下你对这段文字的想法…">${esc(ann.note)}</textarea>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <span style="font-size:11.5px;color:var(--tau-ink-3);">输入即自动保存并同步到桌面</span>
          <button class="text-btn" data-act="excerpt-to-doc" data-ann="${ann.id}">摘入关联笔记 ›</button>
        </div>
      `
        : "";
    } else if (ov === "meta") {
      title = "书目信息与状态";
      body = `
        <div class="typo-group">
          <div class="typo-label"><span>阅读状态</span><span>修改不重载原书文件</span></div>
          <div class="seg-pills" style="width:100%;display:grid;grid-template-columns:repeat(4,1fr);">
            ${["unread", "reading", "done", "archived"]
              .map(
                s => `
              <button class="seg-pill ${book.readingStatus === s ? "on" : ""}" style="justify-content:center;" data-act="set-book-status" data-status="${s}">${statusLabel(s)}</button>
            `
              )
              .join("")}
          </div>
        </div>
        <div style="display:grid;grid-template-columns:auto 1fr;gap:8px 14px;font-size:13px;padding:12px;border-radius:14px;border:1px solid var(--tau-line-1);">
          <span style="color:var(--tau-ink-3);">作者</span><span>${esc(book.author)}</span>
          <span style="color:var(--tau-ink-3);">出版/来源</span><span>${esc(book.publisher)} (${book.year || "—"})</span>
          <span style="color:var(--tau-ink-3);">格式/体积</span><span>${book.format.toUpperCase()} · ${esc(book.fileSize)}</span>
          ${book.isbn ? `<span style="color:var(--tau-ink-3);">ISBN</span><span>${esc(book.isbn)}</span>` : ""}
          ${book.doi ? `<span style="color:var(--tau-ink-3);">DOI</span><span>${esc(book.doi)}</span>` : ""}
          <span style="color:var(--tau-ink-3);">标签</span>
          <span style="display:flex;gap:5px;flex-wrap:wrap;">${(book.tags || []).map(t => `<span class="mini-tag">${esc(t)}</span>`).join("") || "空"}</span>
        </div>
        ${book.summary ? `<div style="font-size:12.5px;line-height:1.6;color:var(--tau-ink-2);">${esc(book.summary)}</div>` : ""}
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          ${book.format === "pdf" ? `<button class="ghost-btn" data-act="toast" data-msg="已复制 BibTeX 引用条目">${icon("copy", 14)}复制 BibTeX</button>` : ""}
          <button class="ghost-btn" data-act="open-overlay" data-overlay="export">${icon("download", 14)}导出标注</button>
        </div>
      `;
    } else if (ov === "tags") {
      title = isPhone ? "筛选格式与标签" : "按层级标签筛选";
      const fmts = [
        { k: "all", l: "全部格式" },
        { k: "epub", l: "EPUB" },
        { k: "pdf", l: "PDF" },
        { k: "txt", l: "TXT" },
        { k: "mobi", l: "MOBI" },
      ];
      body = `
        ${
          isPhone
            ? `<div class="typo-group">
                <div class="typo-label"><span>电子书格式</span></div>
                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                  ${fmts
                    .map(
                      f => `
                    <button class="chip ${state.filter.format === f.k ? "on" : ""}" data-act="set-format" data-format="${f.k}">${f.l}</button>
                  `
                    )
                    .join("")}
                </div>
              </div>`
            : ""
        }
        <div class="typo-group">
          <div class="typo-label"><span>层级标签</span></div>
          <div style="display:flex;flex-direction:column;gap:4px;">
            ${TAG_TREE.map(
              node => `
              <button class="toc-item ${node.level ? "sub" : ""} ${state.filter.tag === node.key ? "on" : ""}" data-act="set-tag-close" data-tag="${esc(node.key)}">
                <span class="toc-item-lead">${icon(node.key ? "tag" : "bookOpen", 15)}<span>${esc(node.label)}</span></span>
                ${state.filter.tag === node.key ? icon("check", 15) : ""}
              </button>
            `
            ).join("")}
          </div>
        </div>
      `;
    } else if (ov === "import") {
      title = "添加电子书";
      body = `
        <button class="ann-card" data-act="toast-close" data-msg="已唤起系统文件选择器（支持 EPUB / PDF / MOBI / AZW3 / TXT）">
          <div style="display:flex;align-items:center;gap:10px;font-weight:700;font-size:14px;">
            <span class="me-tile-icon" style="width:38px;height:38px;border-radius:12px;background:var(--tau-accent-soft);color:var(--tau-accent-text);">${icon("folder", 20)}</span>
            <div>
              <div>从本机「文件」导入</div>
              <div style="font-size:12px;font-weight:400;color:var(--tau-ink-2);">支持 .epub / .pdf / .mobi / .azw3 / .txt · SHA-256 自动去重</div>
            </div>
          </div>
        </button>
        <button class="ann-card" data-act="open-overlay" data-overlay="txt-split">
          <div style="display:flex;align-items:center;gap:10px;font-weight:700;font-size:14px;">
            <span class="me-tile-icon" style="width:38px;height:38px;border-radius:12px;background:var(--tau-tag-1-soft);color:var(--tau-tag-1);">${icon("scissors", 20)}</span>
            <div>
              <div>演示：导入 TXT 并体验 AI 智能分章</div>
              <div style="font-size:12px;font-weight:400;color:var(--tau-ink-2);">自动检测编码乱码 · AI 读样本生成分章正则 · 固化 parse_options</div>
            </div>
          </div>
        </button>
        <div style="padding:10px 12px;border-radius:12px;border:1px solid var(--tau-line-1);font-size:12px;color:var(--tau-ink-2);line-height:1.55;">
          <strong>系统共享直达：</strong>在微信、Safari 或「文件」中打开任意电子书，点系统「共享 → Tau」，即可直接收入书库并自动打标签。
        </div>
      `;
    } else if (ov === "txt-split") {
      title = "TXT 智能分章预览";
      modeCls = "mode-wide";
      const sp = TXT_SPLIT_SAMPLES[state.txtSplitMode];
      body = `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
          <div>
            <div style="font-size:14px;font-weight:700;">红楼梦_程乙本.txt · 2.8 MB</div>
            <div style="font-size:12px;color:var(--tau-ok);">${esc(sp.encoding)}</div>
          </div>
          <div class="seg-pills">
            <button class="seg-pill ${state.txtSplitMode === "default" ? "on" : ""}" data-act="set-txt-split" data-mode="default">默认规则</button>
            <button class="seg-pill ${state.txtSplitMode === "ai" ? "on" : ""}" data-act="set-txt-split" data-mode="ai">${icon("sparkle", 13)}AI 智能识别</button>
          </div>
        </div>

        <div style="display:flex;gap:8px;">
          <input type="text" value="${state.txtSplitMode === "ai" ? "合并前序楔子，按「第 X 回」严格分章" : ""}" placeholder="也可以用白话告诉 AI 分章要求，如「按卷分、忽略目录」…" style="flex:1;height:36px;padding:0 11px;border-radius:10px;border:1px solid var(--tau-line-1);background:var(--tau-bg-surface);font-size:12.5px;outline:0;" />
          <button class="ghost-btn" data-act="set-txt-split" data-mode="ai">${icon("sparkle", 14)}生成</button>
        </div>

        <div style="padding:10px 12px;border-radius:12px;border:1px solid var(--tau-line-1);font-size:12px;">
          <div style="color:var(--tau-ink-2);margin-bottom:4px;"><strong>${esc(sp.ruleName)}</strong> · 共识别 ${sp.totalChapters} 章</div>
          <code style="display:block;overflow-x:auto;white-space:nowrap;">${esc(sp.regex)}</code>
        </div>

        <div style="display:flex;flex-direction:column;gap:5px;">
          ${sp.chapters
            .map(
              c => `
            <div class="toc-item" style="border:1px solid var(--tau-line-2);">
              <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${c.idx}. ${esc(c.title)}</span>
              <span style="font-size:11.5px;color:var(--tau-ink-3);flex:none;white-space:nowrap;">${esc(c.words)}</span>
            </div>
          `
            )
            .join("")}
        </div>

        <div class="sheet-footer-actions">
          <button class="ghost-btn" data-act="close-overlay">取消</button>
          <button class="primary-btn" data-act="confirm-txt-import">确认导入并固化规则</button>
        </div>
      `;
    } else if (ov === "export") {
      title = "导出标注与笔记";
      modeCls = "mode-wide";
      const md = [
        `# ${book.title} · 阅读标注`,
        `_${book.author} · ${book.publisher}_`,
        "",
        ...book.annotations
          .slice(0, 3)
          .map(
            a =>
              `> ${a.quote}\n> — _${a.chapterTitle} · ${Math.round(a.progress * 100)}%_${a.note ? `\n\n${a.note}` : ""}`
          ),
      ].join("\n\n");
      body = `
        <pre style="white-space:pre-wrap;font:12px/1.6 var(--mono);padding:12px;border-radius:12px;border:1px solid var(--tau-line-1);max-height:240px;overflow:auto;color:var(--tau-ink-1);">${esc(md)}</pre>
        <div class="sheet-footer-actions">
          <button class="ghost-btn" data-act="toast-close" data-msg="已复制 Markdown 到剪贴板">${icon("copy", 14)}复制 Markdown</button>
          <button class="primary-btn" data-act="toast-close" data-msg="已生成文章《${esc(book.title)} · 阅读标注》收入文章库">${icon("article", 14)}生成文章</button>
        </div>
      `;
    } else if (ov === "more") {
      title = "更多阅读选项";
      body = `
        <div style="display:flex;flex-direction:column;gap:6px;">
          <button class="toc-item" data-act="open-overlay" data-overlay="meta"><span class="toc-item-lead">${icon("info", 16)}<span>书目信息、状态与标签</span></span><span>›</span></button>
          <button class="toc-item" data-act="open-overlay" data-overlay="export"><span class="toc-item-lead">${icon("download", 16)}<span>导出全部标注为 Markdown</span></span><span>›</span></button>
          ${book.format === "txt" ? `<button class="toc-item" data-act="open-overlay" data-overlay="txt-split"><span class="toc-item-lead">${icon("scissors", 16)}<span>重新调整 TXT 分章规则</span></span><span>›</span></button>` : ""}
          ${!isPhone ? `<button class="toc-item" data-act="toggle-reader-rail"><span class="toc-item-lead">${icon("panelLeft", 16)}<span>${state.reader.showTabletRail ? "隐藏左侧全局导航条（纯沉浸）" : "显示左侧全局导航条"}</span></span></button>` : ""}
          <button class="toc-item" data-act="toggle-hud"><span class="toc-item-lead">${icon("more", 16)}<span>隐藏 / 呼出阅读工具栏</span></span></button>
        </div>
      `;
    }

    return `
      <div class="overlay-root open">
        <div class="overlay-scrim" data-act="close-overlay"></div>
        <div class="sheet-panel ${modeCls} ${tallCls}" role="dialog" aria-label="${esc(title)}">
          <div class="sheet-handle"></div>
          <div class="sheet-head">
            <h3>${esc(title)}</h3>
            <button class="icon-btn" style="width:32px;height:32px;" data-act="close-overlay">${icon("close", 16)}</button>
          </div>
          <div class="sheet-body scroll-y">${body}</div>
        </div>
      </div>
    `;
  }

  return { renderOverlay };
})();

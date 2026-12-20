/* 渲染器：EPUB 流式阅读（单页 / iPad 双栏对页 / 连续滚动）、PDF 固定版式、待拉取同步书、停靠侧栏与浮条 */
window.EbookMockReader = (function () {
  const { icon } = window.EbookMockIcons;
  const { COLORS, STYLES, statusLabel } = window.EbookMockData;
  const { esc, renderCoverArt } = window.EbookMockLibrary;

  function highlightMatch(text, query) {
    if (!query || !query.trim()) return esc(text);
    const q = query.trim();
    const safe = esc(text);
    const idx = safe.toLowerCase().indexOf(q.toLowerCase());
    if (idx < 0) return safe;
    return (
      safe.slice(0, idx) +
      `<mark class="search-hit">${safe.slice(idx, idx + q.length)}</mark>` +
      safe.slice(idx + q.length)
    );
  }

  function renderAnnSpan(ann, state) {
    const selected = state.reader.selectedAnnId === ann.id;
    const hasNote = Boolean(ann.note && ann.note.trim());
    const showPin = hasNote && !state.reader.marginOpen;
    return `<span class="hl-span s-${ann.style} c-${ann.color} ${selected ? "is-selected" : ""}" data-act="select-ann" data-ann="${ann.id}">${highlightMatch(ann.quote, state.reader.findOpen ? state.reader.findQuery : "")}</span>${showPin ? `<button class="note-pin c-${ann.color}" data-act="open-note" data-ann="${ann.id}" title="查看批注">注</button>` : ""}`;
  }

  function renderFigureSvg() {
    return `
      <svg viewBox="0 0 360 124" width="100%" height="112" style="display:block;">
        <defs>
          <marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M1 2l7 3-7 3z" fill="var(--tau-accent)"/>
          </marker>
        </defs>
        <rect x="8" y="18" width="102" height="62" rx="12" fill="var(--tau-accent-soft)" stroke="var(--tau-accent)" stroke-width="1.5"/>
        <text x="59" y="45" text-anchor="middle" font-size="12" font-weight="700" fill="var(--tau-ink-1)">示能与意符</text>
        <text x="59" y="64" text-anchor="middle" font-size="10" fill="var(--tau-ink-2)">外化在界面中</text>
        <path d="M116 49 L148 49" stroke="var(--tau-accent)" stroke-width="1.8" marker-end="url(#arr)"/>
        <rect x="154" y="18" width="96" height="62" rx="12" fill="var(--tau-tag-2-soft)" stroke="var(--tau-tag-2)" stroke-width="1.5"/>
        <text x="202" y="45" text-anchor="middle" font-size="12" font-weight="700" fill="var(--tau-ink-1)">自然映射</text>
        <text x="202" y="64" text-anchor="middle" font-size="10" fill="var(--tau-ink-2)">手势直觉对应</text>
        <path d="M256 49 L288 49" stroke="var(--tau-tag-1)" stroke-width="1.8"/>
        <rect x="290" y="18" width="64" height="62" rx="12" fill="var(--tau-tag-1-soft)" stroke="var(--tau-tag-1)" stroke-width="1.5"/>
        <text x="322" y="45" text-anchor="middle" font-size="12" font-weight="700" fill="var(--tau-ink-1)">反馈</text>
        <text x="322" y="64" text-anchor="middle" font-size="10" fill="var(--tau-ink-2)">即时落标</text>
        <path d="M322 86 C322 108, 59 108, 59 86" fill="none" stroke="var(--tau-ink-3)" stroke-width="1.3" stroke-dasharray="4 3"/>
        <text x="190" y="114" text-anchor="middle" font-size="10" fill="var(--tau-ink-3)">缩小执行鸿沟与评估鸿沟</text>
      </svg>
    `;
  }

  function renderDockLeftPanel(book, state, isOverlay) {
    const tab = state.reader.leftTab;
    const tabs = [
      { key: "toc", label: "目录" },
      { key: "annotations", label: `标注 ${book.annotations.length}` },
      { key: "bookmarks", label: `书签 ${book.bookmarks.length}` },
      { key: "related", label: "关联" },
    ];

    let bodyHtml = "";
    if (tab === "toc") {
      bodyHtml = (book.toc || [])
        .map(
          item => `
        <button class="toc-item ${item.level ? "sub" : ""} ${item.active ? "on" : ""}" data-act="jump-toc" data-pct="${item.pct}" data-title="${esc(item.title)}">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(item.title)}</span>
          <span style="font-size:11px;color:var(--tau-ink-3);flex:none;">${item.pct}%</span>
        </button>
      `
        )
        .join("");
    } else if (tab === "annotations") {
      const f = state.reader.annFilter;
      const list = book.annotations.filter(a => {
        if (f === "notes") return Boolean(a.note && a.note.trim());
        if (f !== "all") return a.color === f;
        return true;
      });
      bodyHtml = `
        <div class="filter-strip scroll-x" style="margin-bottom:8px;">
          <button class="chip ${f === "all" ? "on" : ""}" data-act="set-ann-filter" data-val="all">全部</button>
          <button class="chip ${f === "notes" ? "on" : ""}" data-act="set-ann-filter" data-val="notes">有笔记</button>
          ${COLORS.map(
            c =>
              `<button class="swatch-dot c-${c.key} ${f === c.key ? "on" : ""}" data-act="set-ann-filter" data-val="${c.key}" title="按${c.label}色筛选"></button>`
          ).join("")}
        </div>
        <div style="display:flex;flex-direction:column;gap:8px;">
          ${list
            .map(
              a => `
            <button class="ann-card" data-act="select-ann" data-ann="${a.id}">
              <div class="ann-quote c-${a.color}">${esc(a.quote)}</div>
              ${a.note ? `<div class="ann-note">${esc(a.note)}</div>` : ""}
              <div class="ann-meta">
                <span>${esc(a.chapterTitle)} · ${Math.round(a.progress * 100)}%</span>
                <span>${esc(a.createdAt)}</span>
              </div>
            </button>
          `
            )
            .join("")}
        </div>
        <button class="ghost-btn" style="margin-top:10px;width:100%;" data-act="open-overlay" data-overlay="export">
          ${icon("download", 15)}导出全部标注为 Markdown
        </button>
      `;
    } else if (tab === "bookmarks") {
      bodyHtml = book.bookmarks.length
        ? `<div style="display:flex;flex-direction:column;gap:8px;">
            ${book.bookmarks
              .map(
                bm => `
              <button class="ann-card" data-act="jump-toc" data-pct="${Math.round(bm.progress * 100)}" data-title="${esc(bm.chapterTitle)}">
                <div style="display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:700;color:var(--tau-accent-text);">
                  ${icon("bookmarkFill", 14)}<span>${esc(bm.chapterTitle)}</span>
                </div>
                <div class="ann-note">${esc(bm.excerpt)}</div>
                <div class="ann-meta"><span>${Math.round(bm.progress * 100)}%</span><span>${esc(bm.createdAt)}</span></div>
              </button>
            `
              )
              .join("")}
          </div>`
        : `<div style="padding:28px 8px;text-align:center;color:var(--tau-ink-3);font-size:12.5px;">暂无书签，点顶栏书签图标即可一键记录当前页</div>`;
    } else {
      bodyHtml = `
        <div style="display:flex;flex-direction:column;gap:8px;">
          <button class="ann-card" data-act="open-companion" data-tab="note">
            <div style="display:flex;align-items:center;gap:7px;font-weight:700;font-size:13px;">
              ${icon("article", 16)}
              <span>${esc(book.relatedDoc.title || "新建关联读书笔记")}</span>
            </div>
            <div class="ann-meta"><span>关联${esc(book.relatedDoc.kind)} · 双向 CFI 引用</span><span>打开 ›</span></div>
          </button>
          <button class="ann-card" data-act="open-companion" data-tab="ai">
            <div style="display:flex;align-items:center;gap:7px;font-weight:700;font-size:13px;">
              ${icon("sparkle", 16)}
              <span>AI 伴读对话（已关联 ${book.annotations.length} 条标注）</span>
            </div>
            <div class="ann-meta"><span>${book.aiMessages.length} 条对话记录</span><span>打开 ›</span></div>
          </button>
        </div>
      `;
    }

    return `
      <div class="dock-tabs">
        ${tabs
          .map(
            t =>
              `<button class="dock-tab-btn ${tab === t.key ? "on" : ""}" data-act="set-left-tab" data-tab="${t.key}">${t.label}</button>`
          )
          .join("")}
        ${
          !isOverlay
            ? `<button class="icon-btn" style="margin-left:auto;width:30px;height:30px;" data-act="toggle-left-dock" title="收起目录">${icon("close", 15)}</button>`
            : ""
        }
      </div>
      <div class="scroll-y" style="flex:1;min-height:0;padding:10px 12px 18px;">
        ${bodyHtml}
      </div>
    `;
  }

  function renderCompanionBody(book, state, isOverlay) {
    const tab = state.reader.rightTab;
    const header = `
      <div class="dock-tabs">
        <button class="dock-tab-btn ${tab === "note" ? "on" : ""}" data-act="set-right-tab" data-tab="note">
          ${icon("note", 14)}关联笔记
        </button>
        <button class="dock-tab-btn ${tab === "ai" ? "on" : ""}" data-act="set-right-tab" data-tab="ai">
          ${icon("sparkle", 14)}AI 伴读
        </button>
        ${
          !isOverlay
            ? `<button class="icon-btn" style="margin-left:auto;width:30px;height:30px;" data-act="close-right-dock" title="收起右侧栏">${icon("close", 15)}</button>`
            : ""
        }
      </div>
    `;

    if (tab === "note") {
      const doc = book.relatedDoc;
      return `
        ${header}
        <div class="companion-body">
          <div class="doc-selector-bar">
            <div>
              <div class="doc-title-input">${esc(doc.title || "未命名读书笔记")}</div>
              <div style="font-size:11px;color:var(--tau-ink-3);">Slate 富文本 · 实时保存 · 与桌面同源</div>
            </div>
            <span class="mini-tag">${esc(doc.kind || "文章")}</span>
          </div>
          <div class="slate-doc scroll-y">
            ${(doc.blocks || [])
              .map(blk => {
                if (blk.type === "h2") return `<div class="slate-h2">${esc(blk.text)}</div>`;
                if (blk.type === "quote") {
                  return `
                    <div class="slate-quote">
                      <div>${esc(blk.text)}</div>
                      <button class="ebook-ref-chip" data-act="toast" data-msg="已回跳至原书 ${esc(blk.refLabel)} 并闪烁定位">
                        ${icon("bookOpen", 12)}<span>${esc(blk.refLabel)}</span>
                      </button>
                    </div>
                  `;
                }
                return `<p style="color:var(--tau-ink-1);">${esc(blk.text)}</p>`;
              })
              .join("")}
          </div>
          <div class="ai-composer">
            <input type="text" data-input="note-append" placeholder="继续写一点思考，回车追加到文档…" value="${esc(state.reader.noteDraft || "")}" />
            <button class="icon-btn accent" style="width:36px;height:36px;" data-act="append-note-line" title="写入笔记">
              ${icon("send", 16)}
            </button>
          </div>
        </div>
      `;
    }

    return `
      ${header}
      <div class="companion-body">
        <div class="ai-context-bar">
          <div style="display:flex;align-items:center;gap:6px;">
            ${icon("highlighter", 14)}
            <span>带入我的标注（${book.annotations.length} 条）</span>
          </div>
          <button class="chip ${state.reader.aiIncludeAnns ? "on" : ""}" style="height:24px;padding:0 9px;" data-act="toggle-ai-anns">
            ${state.reader.aiIncludeAnns ? "已开启" : "已关闭"}
          </button>
        </div>

        <div class="ai-prompts">
          <button class="chip" data-act="ask-ai-preset" data-q="串联我本章的重点标注">串联本章重点</button>
          <button class="chip" data-act="ask-ai-preset" data-q="解答我批注里的疑问">解答批注疑问</button>
          <button class="chip" data-act="ask-ai-preset" data-q="按我的重点出 3 道检验题">按重点出 3 题</button>
        </div>

        <div class="ai-msg-list scroll-y">
          ${(book.aiMessages || [])
            .map(m => {
              if (m.role === "user") {
                return `<div class="ai-msg user">${esc(m.text)}</div>`;
              }
              return `
                <div class="ai-msg assistant">
                  ${m.thought ? `<div class="ai-thought">${icon("sparkle", 12)}<span>${esc(m.thought)}</span></div>` : ""}
                  <div style="white-space:pre-line;">${esc(m.text)}</div>
                  ${
                    m.refLabel
                      ? `<button class="ebook-ref-chip" data-act="toast" data-msg="已跳转到 ${esc(m.refLabel)}">${icon("link", 12)}<span>引用：${esc(m.refLabel)}</span></button>`
                      : ""
                  }
                </div>
              `;
            })
            .join("")}
        </div>

        <div class="ai-composer">
          <input type="text" data-input="ai-prompt" placeholder="针对本书或当前章节提问…" value="${esc(state.reader.aiDraft || "")}" />
          <button class="icon-btn accent" style="width:36px;height:36px;" data-act="send-ai-chat" title="发送">
            ${icon("send", 16)}
          </button>
        </div>
      </div>
    `;
  }

  function renderFloatToolbar(book, state, isWide) {
    const ann = book.annotations.find(a => a.id === state.reader.selectedAnnId);
    if (!ann) return "";
    const hasRightDoc = isWide && state.reader.rightDockOpen && state.reader.rightTab === "note";
    return `
      <div class="float-toolbar" role="toolbar" aria-label="划线工具条">
        <div class="ft-row">
          ${COLORS.map(
            c =>
              `<button class="swatch-dot c-${c.key} ${ann.color === c.key ? "on" : ""}" data-act="ann-color" data-ann="${ann.id}" data-color="${c.key}" title="${c.label}">${ann.color === c.key ? icon("check", 12) : ""}</button>`
          ).join("")}
          <span class="ft-div"></span>
          ${STYLES.map(
            s =>
              `<button class="ft-style-btn ${ann.style === s.key ? "on" : ""}" data-act="ann-style" data-ann="${ann.id}" data-style="${s.key}" title="${s.label}">${icon(s.ic, 15)}</button>`
          ).join("")}
          <span class="ft-div"></span>
          <button class="ft-act danger" data-act="ann-delete" data-ann="${ann.id}" title="删除划线">${icon("trash", 14)}</button>
        </div>
        <div class="ft-row">
          ${
            hasRightDoc
              ? `<button class="ft-act primary" data-act="excerpt-to-doc" data-ann="${ann.id}">${icon("note", 13)}摘入「${esc(book.relatedDoc.title)}」</button>`
              : `<button class="ft-act primary" data-act="excerpt-to-doc" data-ann="${ann.id}">${icon("note", 13)}摘入笔记</button>`
          }
          <button class="ft-act" data-act="open-note" data-ann="${ann.id}">${icon("article", 13)}写批注</button>
          <button class="ft-act" data-act="open-quick-ai" data-ann="${ann.id}">${icon("sparkle", 13)}问 AI</button>
          <button class="ft-act hide-phone" data-act="toast" data-msg="已转为知识卡片，保留出处回跳链接">${icon("layers", 13)}转卡片</button>
          <button class="ft-act" data-act="toast" data-msg="已复制摘录文本">${icon("copy", 13)}复制</button>
        </div>
      </div>
    `;
  }

  function renderEpubStage(book, state, deviceKind) {
    const isWide = deviceKind === "tablet-land";
    const isPhone = deviceKind === "phone";
    const typo = state.typo;
    const canSpread =
      isWide && typo.flow === "spread" && !state.reader.leftDockOpen && !state.reader.rightDockOpen;
    const showMargin =
      !isPhone && !canSpread && state.reader.marginOpen && !state.reader.rightDockOpen;

    const ann1 = book.annotations[0];
    const ann2 = book.annotations[1];
    const ann5 = book.annotations[4] || book.annotations[0];

    const pStyle = `font-size:${typo.fontSize}px;line-height:${typo.lineHeight};`;
    const fontCls = `font-${typo.fontFamily}`;

    const pageLeftHtml = `
      <div class="epub-ch-kicker">第三章 · 知识在头脑中与在世界中</div>
      <h2 class="epub-ch-title">精确行为源于不精确的知识</h2>
      <p class="epub-p ${fontCls}" style="${pStyle}">
        人们在日常生活中很少依赖精准完整的内在记忆去完成复杂操作。相反，${ann1 ? renderAnnSpan(ann1, state) : "好的设计把操作所需的大部分知识留在外界环境中，而不要求用户死记硬背。"}<button class="fn-ref" data-act="toggle-footnote" title="查看脚注">[1]</button>
      </p>
      <p class="epub-p ${fontCls}" style="${pStyle}">
        当我们拿起一本纸质书，书脊的厚度、翻过的页数与页边铅笔批注都在无声地传递进度与思考轨迹；电子阅读器如果不把这些线索柔和地外化出来，读者就很容易在无边无际的文本里失去空间锚点。
      </p>
      <figure class="epub-figure" data-act="open-lightbox">
        ${renderFigureSvg()}
        <figcaption class="epub-fig-cap">
          <span>图 3-1 示能、自然映射与即时反馈闭环</span>
          <span style="color:var(--tau-accent-text);font-weight:600;">点图进灯箱 / AI 解读 ›</span>
        </figcaption>
      </figure>
    `;

    const pageRightHtml = `
      <p class="epub-p ${fontCls}" style="${pStyle}">
        ${ann2 ? renderAnnSpan(ann2, state) : "自然映射利用物理类比和文化标准，能够带来即时的理解，几乎不消耗工作记忆。"}在平板这样宽阔的纸面上，左右双栏摊开阅读或将笔记停靠在一侧，本质上就是把「边读边写」的桌面书桌关系自然地映射到了触控屏上。
      </p>
      <p class="epub-p ${fontCls}" style="${pStyle}">
        ${ann5 ? renderAnnSpan(ann5, state) : "记忆在头脑中容易衰减，但放在世界中的提醒（意符）只要出现在正确时刻就能生效。"}这也是为何在跨端同步的场景中，即便原书文件还在云端等待拉取，先前写下的每一条划线和思考也应该立刻呈现给读者。
      </p>
      <p class="epub-p ${fontCls}" style="${pStyle};color:var(--reader-ink-2);">
        提示：点击上方任意彩色划线可体验 5 色 × 4 样式浮条；点「[1]」查看脚注预读卡；点图表进入全屏灯箱；轻点正文空白处切换 HUD 显示。
      </p>
    `;

    const marginHtml = showMargin
      ? `
        <aside class="margin-col" aria-label="页边批注栏">
          <div style="font-size:11.5px;font-weight:700;color:var(--reader-ink-3);margin-bottom:2px;">页边批注（本章）</div>
          ${book.annotations
            .filter(a => a.note && a.note.trim())
            .slice(0, 3)
            .map(
              a => `
            <button class="margin-note-card" data-act="open-note" data-ann="${a.id}">
              <div class="margin-note-bar">
                <span class="status-dot" style="background:var(--hl-${a.color}-line)"></span>
                <span>${Math.round(a.progress * 100)}% · ${esc(a.createdAt)}</span>
              </div>
              <div class="margin-note-quote" style="border-left-color:var(--hl-${a.color}-line)">${esc(a.quote)}</div>
              <div class="margin-note-body">${esc(a.note)}</div>
            </button>
          `
            )
            .join("")}
        </aside>
      `
      : "";

    return `
      <div class="reader-canvas scroll-y" data-canvas-tap="1">
        <div class="epub-article-wrap width-${typo.columnWidth} ${canSpread ? "spread-mode" : ""} ${showMargin ? "has-margin" : ""}">
          ${
            canSpread
              ? `<div class="epub-spread-grid">
                  <div class="epub-col">${pageLeftHtml}</div>
                  <div class="epub-spread-spine"></div>
                  <div class="epub-col">${pageRightHtml}</div>
                </div>`
              : `<div class="epub-col">${pageLeftHtml}${pageRightHtml}</div>${marginHtml}`
          }
        </div>
      </div>
    `;
  }

  function renderPdfStage(book, state) {
    const ann1 = book.annotations[0];
    const ann2 = book.annotations[1];
    return `
      <div class="reader-canvas scroll-y" data-canvas-tap="1">
        <div class="pdf-stage-wrap">
          <div class="pdf-page-sheet">
            <div class="pdf-paper-head">
              <div class="pdf-paper-title">Attention Is All You Need</div>
              <div class="pdf-paper-authors">Ashish Vaswani · Noam Shazeer · Niki Parmar · Jakob Uszkoreit · Llion Jones (NeurIPS 2017)</div>
            </div>
            <div class="pdf-cols">
              <div>
                <p style="margin-bottom:8px;"><strong>3.2.1 Scaled Dot-Product Attention</strong></p>
                <p style="margin-bottom:8px;">
                  We compute the dot products of the query with all keys, divide each by √d<sub>k</sub>, and apply a softmax function to obtain the weights on the values.
                  ${ann1 ? renderAnnSpan(ann1, state) : ""}
                </p>
                <div class="pdf-box-select">
                  <span class="pdf-box-tag">区域框选 · 公式摘录</span>
                  <div style="text-align:center;font-family:var(--font-serif);font-size:13px;padding:6px 0 4px;">
                    Attention(Q, K, V) = softmax( QK<sup>T</sup> / √d<sub>k</sub> ) V
                  </div>
                  <div style="display:flex;gap:6px;justify-content:center;margin-top:6px;flex-wrap:wrap;">
                    <button class="ft-act primary" data-act="excerpt-formula">${icon("note", 12)}摘图入笔记</button>
                    <button class="ft-act" data-act="open-quick-ai" data-ann="formula">${icon("sparkle", 12)}AI 解读公式</button>
                  </div>
                </div>
              </div>
              <div>
                <p style="margin-bottom:8px;"><strong>3.2.2 Multi-Head Attention</strong></p>
                <p style="margin-bottom:8px;">
                  Instead of performing a single attention function with d<sub>model</sub>-dimensional keys, values and queries, we found it beneficial to linearly project them h times.
                  ${ann2 ? renderAnnSpan(ann2, state) : ""}
                </p>
                <div style="margin-top:10px;padding:10px;border:1px solid #e5dfd5;border-radius:8px;text-align:center;font-size:11px;color:#6b6257;">
                  <strong>Figure 2:</strong> Scaled Dot-Product &amp; Multi-Head Attention 架构示意图（双指缩放查看高清矢量）
                </div>
              </div>
            </div>
          </div>
          <div style="font-size:11.5px;color:var(--reader-ink-3);">
            第 ${book.lastPage || 6} / ${book.pageCount || 15} 页 · 缩放 ${state.reader.pdfZoom}% · 纸白页面与暖纸舞台靠细描边分层（无深凹槽）
          </div>
        </div>
      </div>
    `;
  }

  function renderPendingStage(book, state) {
    const pulling = state.reader.pullingKey === book.key;
    const pct = book.downloadPct || 0;
    return `
      <div class="unpulled-stage scroll-y">
        <div class="unpulled-card">
          <div class="unpulled-head">
            <div style="width:62px;height:86px;border-radius:8px;overflow:hidden;flex:none;box-shadow:var(--tau-shadow-lift);">
              ${renderCoverArt(book, true)}
            </div>
            <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:4px;">
              <div style="font-size:16px;font-weight:700;">${esc(book.title)}</div>
              <div style="font-size:12.5px;color:var(--tau-ink-2);">${esc(book.author)} · ${book.format.toUpperCase()} · ${esc(book.fileSize)}</div>
              <div style="font-size:12px;color:var(--tau-warn);font-weight:600;">来自桌面同步 · 原书文件尚未下载到本机</div>
            </div>
          </div>
          ${
            pulling
              ? `<div>
                  <div style="display:flex;justify-content:space-between;font-size:12px;color:var(--tau-ink-2);margin-bottom:5px;">
                    <span>正在从同步存储拉取原书并校验 SHA-256…</span>
                    <strong>${pct}%</strong>
                  </div>
                  <div class="prog-track" style="height:6px;"><div class="prog-fill" style="width:${pct}%"></div></div>
                </div>`
              : `<div class="unpulled-actions">
                  <button class="primary-btn" data-act="pull-book" data-key="${book.key}">
                    ${icon("download", 16)}立即拉取原书（${esc(book.fileSize)}）
                  </button>
                  <button class="ghost-btn" data-act="open-overlay" data-overlay="txt-split">
                    ${icon("scissors", 15)}预览 TXT AI 分章
                  </button>
                </div>`
          }
        </div>

        <section>
          <div class="sec-head">
            <h3>已同步的划线与批注（${book.annotations.length} 条 · 离线立即可读）</h3>
            <span>无需等待原书下载</span>
          </div>
          <div style="display:flex;flex-direction:column;gap:8px;">
            ${book.annotations
              .map(
                a => `
              <div class="ann-card">
                <div class="ann-quote c-${a.color}">${esc(a.quote)}</div>
                ${a.note ? `<div class="ann-note">${esc(a.note)}</div>` : ""}
                <div class="ann-meta"><span>${esc(a.chapterTitle)}</span><span>${esc(a.createdAt)}</span></div>
              </div>
            `
              )
              .join("")}
          </div>
        </section>
      </div>
    `;
  }

  function renderReader(state, deviceKind) {
    const book = state.books.find(b => b.key === state.activeBookKey) || state.books[0];
    const isPhone = deviceKind === "phone";
    const isWide = deviceKind === "tablet-land";
    const isPdf = book.format === "pdf";
    const pct = Math.round((book.progress || 0) * 100);
    const pageTheme = book.filePending ? "paper" : state.typo.pageTheme;

    const topHud = state.reader.hudVisible
      ? `
        <header class="reader-top-hud">
          <button class="icon-btn" data-act="go-library" title="返回电子书库">${icon("back", 20)}</button>
          ${
            isWide && !book.filePending
              ? `<button class="icon-btn ${state.reader.leftDockOpen ? "soft" : ""}" data-act="toggle-left-dock" title="目录/标注侧栏">${icon("panelLeft", 18)}</button>`
              : ""
          }
          <button class="reader-meta-pill" data-act="open-overlay" data-overlay="meta" title="编辑阅读状态与书目信息">
            <span class="reader-meta-title">${esc(book.title)}</span>
            <span class="status-pill">${statusLabel(book.readingStatus)} ${icon("chevronDown", 11)}</span>
          </button>
          ${
            !isPhone && !isPdf && !book.filePending
              ? `<button class="icon-btn ${state.reader.marginOpen ? "soft" : ""}" data-act="toggle-margin" title="页边批注栏">${icon("columns", 18)}</button>`
              : ""
          }
          <button class="icon-btn ${state.reader.bookmarked ? "soft" : ""}" data-act="toggle-bookmark" title="添加/取消书签">
            ${icon(state.reader.bookmarked ? "bookmarkFill" : "bookmark", 18)}
          </button>
          <button class="icon-btn ${state.reader.findOpen ? "soft" : ""}" data-act="toggle-find" title="全书检索">
            ${icon("search", 18)}
          </button>
          <button class="icon-btn" data-act="open-overlay" data-overlay="more" title="更多操作">
            ${icon("more", 18)}
          </button>
        </header>
      `
      : "";

    const findBar = state.reader.findOpen
      ? `
        <div class="reader-find-bar">
          <label class="search-box" style="height:32px;">
            ${icon("search", 14)}
            <input type="text" data-input="find" value="${esc(state.reader.findQuery)}" placeholder="在全书中查找关键词…" />
          </label>
          <span class="find-count">3 处命中</span>
          <button class="icon-btn" style="width:30px;height:30px;" data-act="toast" data-msg="已定位到下一处命中">${icon("next", 15)}</button>
          <button class="icon-btn" style="width:30px;height:30px;" data-act="toggle-find">${icon("close", 15)}</button>
        </div>
      `
      : "";

    const contBar = state.reader.continuousMode
      ? `
        <div class="cont-hl-bar">
          <div class="cont-hl-left">
            <strong style="color:var(--tau-accent-text);white-space:nowrap;">连续划线</strong>
            ${COLORS.map(
              c =>
                `<button class="swatch-dot c-${c.key} ${state.reader.contColor === c.key ? "on" : ""}" style="width:18px;height:18px;flex:none;" data-act="set-cont-color" data-color="${c.key}"></button>`
            ).join("")}
            <span class="hide-phone" style="color:var(--tau-ink-2);white-space:nowrap;">划过文字直接落标</span>
          </div>
          <button class="text-btn" style="height:26px;flex:none;" data-act="toggle-continuous">退出</button>
        </div>
      `
      : "";

    const footnotePop = state.reader.footnoteOpen
      ? `
        <div class="inline-popover" role="dialog" aria-label="脚注预读">
          <div class="inline-pop-head">
            <span>脚注 [1] · 原文注记</span>
            <button class="icon-btn" style="width:26px;height:26px;" data-act="toggle-footnote">${icon("close", 14)}</button>
          </div>
          <div class="inline-pop-body">
            Donald Norman 在 2013 年增订版中将「意符（Signifier）」与「示能（Affordance）」明确区分：意符负责向用户传达「在哪里、如何操作」。
          </div>
          <div class="inline-pop-acts">
            <button class="text-btn" data-act="jump-footnote">前往文末注释 ›</button>
            <button class="text-btn muted" data-act="toast" data-msg="脚注已钉住，可边对照边读">钉住对照</button>
          </div>
        </div>
      `
      : "";

    const quickAiPop = state.reader.quickAiOpen
      ? `
        <div class="inline-popover" role="dialog" aria-label="问 AI 轻气泡">
          <div class="inline-pop-head">
            <span style="display:inline-flex;align-items:center;gap:5px;color:var(--tau-accent-text);">${icon("sparkle", 14)}问 AI · 解释这段内容</span>
            <button class="icon-btn" style="width:26px;height:26px;" data-act="close-quick-ai">${icon("close", 14)}</button>
          </div>
          <div class="inline-pop-body">
            ${
              state.reader.quickAiTarget === "formula"
                ? "缩放点积注意力通过除以 √d_k 稳定点积方差，避免高维向量下 softmax 进入梯度极小的饱和区，让反向传播更平稳。"
                : "这段话的核心在于降低工作记忆负荷：与其让用户记住复杂的隐藏手势或规则，不如通过清晰、克制的界面线索在恰当时机直接提示。"
            }
          </div>
          <div class="inline-pop-acts">
            <button class="ft-act primary" data-act="save-quick-ai-note">存为页边批注</button>
            <button class="ft-act" data-act="promote-ai-chat">转入 AI 深聊 ↗</button>
            <button class="ft-act" data-act="toast" data-msg="已复制 AI 解释">复制</button>
          </div>
        </div>
      `
      : "";

    const jumpBack = state.reader.jumpBackLabel
      ? `<button class="jump-back-pill" data-act="jump-back">${icon("undo", 14)}<span>返回 ${esc(state.reader.jumpBackLabel)}</span></button>`
      : "";

    const bottomHud =
      state.reader.hudVisible && !book.filePending
        ? `
        <footer class="reader-bottom-hud">
          <div class="scrubber-row">
            <button class="icon-btn" style="width:30px;height:30px;" data-act="step-progress" data-delta="-0.04" title="上一页/章">${icon("back", 16)}</button>
            <input class="scrubber-range" type="range" min="0" max="100" value="${pct}" data-input="progress" aria-label="阅读进度" />
            <span class="scrubber-meta">${isPdf ? `${book.lastPage || 6}/${book.pageCount || 15}` : `${pct}%`}</span>
            <button class="icon-btn" style="width:30px;height:30px;" data-act="step-progress" data-delta="0.04" title="下一页/章">${icon("next", 16)}</button>
          </div>
          <div class="hud-actions">
            <button class="hud-btn ${isWide && state.reader.leftDockOpen ? "on" : ""}" data-act="open-toc-or-dock">
              ${icon("toc", 19)}
              <span>目录</span>
            </button>
            ${
              isPdf
                ? `<button class="hud-btn" data-act="cycle-pdf-zoom">${icon("zoomIn", 19)}<span>${state.reader.pdfZoom}%</span></button>
                   <button class="hud-btn on" data-act="toast" data-msg="拖框即可截取 PDF 公式与图表">${icon("crop", 19)}<span>框选</span></button>`
                : `<button class="hud-btn" data-act="open-overlay" data-overlay="typo">${icon("type", 19)}<span>Aa 排版</span></button>
                   <button class="hud-btn ${state.reader.continuousMode ? "on" : ""}" data-act="toggle-continuous">${icon("highlighter", 19)}<span>连续划线</span></button>`
            }
            <button class="hud-btn ${isWide && state.reader.rightDockOpen && state.reader.rightTab === "note" ? "on" : ""}" data-act="open-companion" data-tab="note">
              ${icon("note", 19)}
              <span>关联笔记</span>
              <span class="hud-badge">1</span>
            </button>
            <button class="hud-btn ${isWide && state.reader.rightDockOpen && state.reader.rightTab === "ai" ? "on" : ""}" data-act="open-companion" data-tab="ai">
              ${icon("sparkle", 19)}
              <span>AI 对话</span>
            </button>
          </div>
        </footer>
      `
        : "";

    const mainStage = book.filePending
      ? renderPendingStage(book, state)
      : isPdf
        ? renderPdfStage(book, state)
        : renderEpubStage(book, state, deviceKind);

    return `
      <div class="reader-shell" data-page-theme="${pageTheme}">
        ${topHud}
        ${findBar}
        ${contBar}
        <div class="reader-workspace">
          ${isWide && state.reader.leftDockOpen && !book.filePending ? `<aside class="dock-left">${renderDockLeftPanel(book, state, false)}</aside>` : ""}

          <div class="reader-stage">
            ${
              !book.filePending
                ? `<div class="reader-chrome-top">
                    <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(book.lastChapterTitle)}</span>
                    <span>${!state.reader.hudVisible ? "轻点画面中央呼出 HUD" : isWide && state.typo.flow === "spread" && !state.reader.leftDockOpen && !state.reader.rightDockOpen ? "双栏对页" : ""}</span>
                  </div>`
                : ""
            }

            ${!book.filePending ? renderFloatToolbar(book, state, isWide) : ""}
            ${mainStage}
            ${footnotePop}
            ${quickAiPop}
            ${jumpBack}

            ${
              !book.filePending
                ? `<div class="reader-chrome-bottom">
                    <span>${book.annotations.length} 条标注</span>
                    <span>${isPdf ? `第 ${book.lastPage || 6} / ${book.pageCount || 15} 页` : `${pct}%`}</span>
                  </div>`
                : ""
            }
          </div>

          ${isWide && state.reader.rightDockOpen && !book.filePending ? `<aside class="dock-right">${renderCompanionBody(book, state, false)}</aside>` : ""}
        </div>
        ${bottomHud}
      </div>
    `;
  }

  return {
    renderFigureSvg,
    renderDockLeftPanel,
    renderCompanionBody,
    renderReader,
  };
})();

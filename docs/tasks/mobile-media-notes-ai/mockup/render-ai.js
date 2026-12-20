window.MockRenderAi = (() => {
  const I = window.MockIcons;
  const D = window.MockData;

  function renderParagraphWithTs(html) {
    return html.replace(/\{\{ts:(\d+)\}\}/g, (_, sec) => {
      const n = Number(sec);
      return `<button type="button" class="ts-chip" data-action="seek-to" data-sec="${n}">${D.formatTime(n)}</button>`;
    });
  }

  function currentChapterName(state, entry) {
    if (!state.transcriptReady || !state.chaptersReady) return entry.title;
    let cur = entry.chapters[0]?.title || entry.title;
    for (const ch of entry.chapters) {
      if (state.timeSec >= ch.start) cur = ch.title;
    }
    return cur;
  }

  function renderChatPanel(state, entry) {
    const locText = `${D.formatTime(state.timeSec)} · ${currentChapterName(state, entry)}`;
    const starters = state.transcriptReady ? D.startersWithTranscript : D.startersNoTranscript;

    const messagesHtml =
      state.chatMessages.length === 0
        ? `
          <div class="chat-empty">
            <p class="chat-empty-hint">
              ${
                state.transcriptReady
                  ? `针对当前${entry.kind === "video" ? "视频" : "音频"}随时提问，支持结合转录与笔记讨论`
                  : "当前暂无转录，可基于你的笔记与标题继续讨论"
              }
            </p>
            ${starters
              .map(
                (q, i) =>
                  `<button type="button" class="starter-btn" data-action="send-starter" data-idx="${i}">${q}</button>`
              )
              .join("")}
          </div>`
        : state.chatMessages
            .map((m, idx) => {
              if (m.role === "user") {
                return `
                  <div class="msg-user">
                    ${m.quote ? `<div class="msg-user-quote">${m.quote}</div>` : ""}
                    <div>${m.text}</div>
                  </div>`;
              }
              const expanded = Boolean(state.expandedTools[idx]);
              return `
                <div class="msg-ai">
                  ${
                    m.toolSummary
                      ? `<button type="button" class="tool-fold" data-action="toggle-tool" data-idx="${idx}">
                          ${expanded ? I.chevDown(12) : I.chevRight(12)}
                          <span>${m.toolSummary}</span>
                        </button>
                        ${expanded ? `<div class="tool-fold-detail">${m.toolDetail}</div>` : ""}`
                      : ""
                  }
                  <div class="msg-ai-body">
                    ${m.paragraphs.map(p => `<p>${renderParagraphWithTs(p)}</p>`).join("")}
                  </div>
                  <div class="msg-ai-actions">
                    <button type="button" class="msg-act-btn primary" data-action="insert-chat-msg" data-idx="${idx}">
                      ${I.insertNote(12)}<span>插入笔记</span>
                    </button>
                    <button type="button" class="msg-act-btn" data-action="toast-msg" data-msg="已复制 AI 回复">
                      ${I.copy(12)}<span>复制</span>
                    </button>
                  </div>
                </div>`;
            })
            .join("");

    return `
      <div class="chat-panel">
        <div class="chat-head">
          <div class="chat-head-row">
            <button type="button" class="model-pill" data-action="toast-msg" data-msg="切换 AI 模型（复用 ModelPickerSheet）">
              <span class="model-dot"></span>
              <span>Gemini 2.5 Pro</span>
              ${I.chevDown(12)}
            </button>
            <div class="chat-tools">
              <button type="button" class="chat-tool-btn" data-action="open-history" title="本片对话记录">${I.history(15)}</button>
              <button type="button" class="chat-tool-btn" data-action="new-chat" title="新建本片对话">${I.newChat(14)}</button>
            </div>
          </div>

          <div class="chat-source-bar">
            <button type="button" class="source-loc-btn" data-action="seek-to" data-sec="${state.timeSec}" title="点击回到当前讨论时刻">
              ${I.clock(12)}
              <span class="loc-text">${locText}</span>
            </button>
            <button type="button" class="ctx-toggle ${state.includeNotes ? "on" : ""}" data-action="toggle-include-notes">
              ${I.fileText(11)}
              <span>带入笔记 (${entry.noteTabs.length})</span>
            </button>
          </div>

          ${
            !state.transcriptReady
              ? `<div class="chat-warn-strip">
                  <span>暂无转录 · 仅基于标题与笔记回答</span>
                  <button type="button" data-action="enable-transcript">去导入字幕</button>
                </div>`
              : ""
          }
        </div>

        <div class="chat-messages" id="chat-messages-scroll">${messagesHtml}</div>

        <form class="chat-composer" data-action="chat-submit">
          <input
            type="text"
            class="composer-input"
            name="prompt"
            value="${state.chatDraft.replace(/"/g, "&quot;")}"
            placeholder="针对当前${entry.kind === "video" ? "视频" : "音频"}提问，点回复时间戳可跳播…"
          />
          <button type="submit" class="composer-send" aria-label="发送">${I.send(14)}</button>
        </form>
      </div>`;
  }

  function renderQuickAiPopover(state) {
    const q = state.quickAi;
    if (!q) return "";
    const isFrame = q.mode === "frame";
    const tabs = isFrame
      ? [
          { key: "explain", label: "解读画面" },
          { key: "ocr", label: "提取文字/公式" },
          { key: "summarize", label: "概括要点" },
        ]
      : [
          { key: "explain", label: "解释" },
          { key: "translate", label: "翻译" },
          { key: "summarize", label: "提炼要点" },
        ];
    const bodyText = isFrame
      ? D.quickFrameResponses[q.action] || D.quickFrameResponses.explain
      : D.quickTranscriptResponses[q.action] || D.quickTranscriptResponses.explain;

    return `
      <div class="quick-ai-popover" role="dialog" aria-label="轻问 AI">
        <div class="qai-head">
          <div class="qai-tabs">
            <span style="color:var(--tau-accent-text);display:inline-flex">${I.sparkles(14)}</span>
            ${tabs
              .map(
                t =>
                  `<button type="button" class="qai-tab ${q.action === t.key ? "on" : ""}" data-action="qai-tab" data-key="${t.key}">${t.label}</button>`
              )
              .join("")}
          </div>
          <button type="button" class="chat-tool-btn" data-action="qai-close" aria-label="关闭">${I.close(14)}</button>
        </div>

        <div class="qai-source-preview">
          ${isFrame ? `<div class="qai-frame-mini">${D.videoSlideSvg(true)}</div>` : ""}
          <div style="min-width:0;flex:1">
            <span class="ts-chip" style="margin-right:4px">${D.formatTime(q.timeSec)}</span>
            <span>${isFrame ? "已截取当前视频画面发送给多模态模型" : q.quote}</span>
          </div>
        </div>

        <div class="qai-body">${bodyText}</div>

        <div class="qai-foot">
          <button type="button" class="qai-btn primary" data-action="qai-insert">
            ${I.insertNote(12)}<span>${isFrame ? "附截帧插入笔记" : "插入笔记"}</span>
          </button>
          <button type="button" class="qai-btn" data-action="qai-promote">
            <span>转入 AI 深聊</span>${I.arrowUpRight(12)}
          </button>
          <button type="button" class="qai-btn muted" data-action="toast-msg" data-msg="已复制 AI 解读">
            ${I.copy(12)}<span>复制</span>
          </button>
        </div>
      </div>`;
  }

  function renderHistorySheet(state) {
    if (!state.historyOpen) return "";
    return `
      <div class="sheet-mask" data-action="close-history">
        <div class="sheet-panel compact" data-stop="1">
          <div class="sheet-handle"></div>
          <div class="sheet-title-row">
            <span>本片对话历史</span>
            <button type="button" class="chat-tool-btn" data-action="close-history">${I.close(15)}</button>
          </div>
          <div>
            ${D.chatHistory
              .map(
                (h, i) => `
                  <button type="button" class="history-item ${i === 0 ? "on" : ""}" data-action="pick-history" data-id="${h.id}">
                    <span class="h-title">${h.title}</span>
                    <span class="h-meta">${h.meta}</span>
                  </button>`
              )
              .join("")}
          </div>
        </div>
      </div>`;
  }

  function renderSideGuide(state) {
    const carrierHint =
      state.device === "tablet-wide"
        ? "平板横屏完全对齐电子书 <code>BookCompanionPanel</code>：左栏 46% 保持「播放器 + 常驻转录」，右栏 54% 顶栏切换 <code>笔记</code> / <code>AI 助手</code>。"
        : state.carrier === "inline"
          ? "<strong>推荐 · 下方原位切换</strong>：点纸顶栏右侧 <code>AI</code> 胶囊后，AI 对话直接承接播放器下方空间，视频画面与音频波形始终在场；点击 AI 回复中的 <code>[06:22]</code> 时间戳会立即跳播。"
          : "<strong>对照 · BottomSheet 弹层</strong>：沿用电子书移动端底部抽屉；对话可视面积更大，但会遮住上方视频画面，点击时间戳需先收起抽屉才能对照画面。";

    return `
      <aside class="side-guide">
        <div class="guide-card">
          <h3>本屏可点击体验</h3>
          <ul class="guide-list">
            <li><strong>切到 AI 对话</strong>：点纸顶栏 <code>AI</code> 胶囊，试着点回复里的橙色时间戳 <code>06:22</code> / <code>08:42</code>，上方播放器会立即跳播；点 <code>插入笔记</code> 会真实写入笔记正文。</li>
            <li><strong>转录轻问 AI</strong>：切到 <code>转录</code>，点击任意一句高亮后展开具名操作条（<code>摘录到笔记</code> / <code>问 AI</code> / <code>复制</code>），点 <code>问 AI</code> 弹出不透明轻浮卡，再试 <code>转入 AI 深聊 ↗</code>。</li>
            <li><strong>视频 AI 看帧</strong>：视频播控条右侧点 <code>看帧</code>，模拟截取当前 PPT/公式帧给多模态模型解读，并支持 <code>附截帧插入笔记</code>。</li>
            <li><strong>AI 划分章节</strong>：切到「⑥ AI 划分章节」或在转录顶条点击，体验生成后同步点亮转录章节头与进度条刻度。</li>
          </ul>
        </div>
        <div class="guide-card">
          <h3>当前承载方式说明</h3>
          <p>${carrierHint}</p>
          <p>切换顶栏 <strong>转录（有/无）</strong> 与 <strong>键盘（收起/弹起）</strong>，可同步验证边界空态与音频迷你折叠条。</p>
        </div>
      </aside>`;
  }

  function renderSpecSection() {
    return `
      <div class="spec-card">
        <h2>电子书 AI vs 音视频笔记 AI · 设计对照</h2>
        <table class="cmp-table">
          <thead>
            <tr>
              <th>能力层级</th>
              <th>移动端电子书（参照现状）</th>
              <th>移动端音视频笔记（本稿设计）</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>1. 伴读 / 伴看长对话</td>
              <td><code>BookChat</code>（嵌入式 <code>ChatWorkspace</code>）：位置条 + <code>带入我的标注</code> + 空态 3 句 + <code>discussed_in</code> 关联</td>
              <td><code>MediaChat</code>（同复用 <code>ChatWorkspace</code>）：<strong>当前时刻条</strong> + <code>带入笔记</code> 开关 + 有/无转录分态引导 + <strong>时间戳点播芯片</strong> + <strong>回复一键插入笔记</strong></td>
            </tr>
            <tr>
              <td>2. 轻问 AI 浮卡</td>
              <td><code>BookQuickAiPopover</code>：划词 / PDF 框选 / 插图触发；切换 <code>解释 / 翻译 / 概括</code>；<code>存批注 / 转深聊 / 复制</code></td>
              <td><code>MediaQuickAiPopover</code>：转录选中句 <code>问 AI</code> + 视频播控条 <code>看帧</code>；单次流式不污染会话；<code>插入笔记（带时刻/截帧）/ 转入 AI 深聊 ↗ / 复制</code></td>
            </tr>
            <tr>
              <td>3. 场景化微 AI</td>
              <td>TXT 导入与事后重分章的 <code>AI 智能分章</code></td>
              <td>转录顶部 <code>AI 划分章节</code>，直接写回与桌面端互通的 <code>insights (version: 2)</code>，同时更新转录章节头与进度条刻度</td>
            </tr>
            <tr>
              <td>手机承载与视觉克重</td>
              <td>底部 5 格阅读 HUD → 弹出 <code>BottomSheet</code></td>
              <td>保持昨日减法后的 2 层中部结构：纸顶栏右侧紧邻 <code>转录</code> 放轻量 <code>AI</code> 胶囊，默认在播放器下方原位切换（不遮画面、键盘弹起时音频缩为迷你条）</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="spec-card">
        <h2>待拍板的 4 个交互与架构决策</h2>
        <div class="decision-grid">
          <div class="decision-item">
            <span class="d-tag">决策 1 · 手机承载</span>
            <h4>下方原位切换 vs BottomSheet</h4>
            <p>推荐「播放器下方原位切换」以保留画面与点播联动；可点页面顶栏「手机 AI 承载」实时对比两种手感。</p>
          </div>
          <div class="decision-item">
            <span class="d-tag">决策 2 · 转录交互</span>
            <h4>选中行下方展开具名动作条</h4>
            <p>非当前行全宽呈现正文，点击某句高亮后在下方展开 <code>摘录到笔记 / 问 AI / 复制</code>，避免每行右侧塞双按钮挤碎文字。</p>
          </div>
          <div class="decision-item">
            <span class="d-tag">决策 3 · 能力范围</span>
            <h4>「视频 AI 看帧」是否一期同步</h4>
            <p>复用现有 <code>captureVideoScreenshot</code> 截帧能力与多模态生成接口，跨域受限源自动隐藏；确认一期一并上还是先做纯文本。</p>
          </div>
          <div class="decision-item">
            <span class="d-tag">决策 4 · 跨端会话</span>
            <h4>对齐 <code>discussed_in</code> 脉络</h4>
            <p>沿用电子书与桌面端 <code>ActivePageChatContext</code> 的 <code>discussed_in</code> 关联，并兼容读取历史 <code>video-note-chat / audio-note-chat</code> 会话。</p>
          </div>
        </div>
      </div>`;
  }

  return {
    renderChatPanel,
    renderQuickAiPopover,
    renderHistorySheet,
    renderSideGuide,
    renderSpecSection,
  };
})();

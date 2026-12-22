(() => {
  const I = window.MockIcons;
  const D = window.MockData;
  const RM = window.MockRenderMedia;
  const RA = window.MockRenderAi;

  const SPEEDS = [1, 1.25, 1.5, 2, 0.75];

  const state = {
    device: "phone-video", // phone-video | phone-audio | tablet-wide
    carrier: "inline", // inline | sheet
    scene: "overview",
    transcriptReady: true,
    chaptersReady: true,
    chaptersGenerating: false,
    keyboard: false,
    mode: "light",

    playing: false,
    timeSec: D.videoEntry.initialTimeSec,
    speed: 1,
    cc: true,
    skipSilence: false,

    mobileTab: "notes", // notes | transcript | ai
    tabletRightTab: "ai", // notes | ai
    aiSheetOpen: false,
    historyOpen: false,

    activeNoteIdx: 0,
    noteBlocks: structuredClone(D.videoEntry.initialBlocks),
    includeNotes: true,
    chatMessages: structuredClone(D.initialChatMessages),
    chatDraft: "",
    expandedTools: {},

    quickAi: null, // { mode: 'transcript' | 'frame', action, timeSec, quote }
    toastText: "",
  };

  let playTimer = null;
  let toastTimer = null;
  let chapterTimer = null;

  function currentEntry() {
    return state.device === "phone-audio" ? D.audioEntry : D.videoEntry;
  }

  function showToast(text) {
    state.toastText = text;
    render();
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      state.toastText = "";
      render();
    }, 2000);
  }

  function syncPlaybackTimer() {
    clearInterval(playTimer);
    if (!state.playing) return;
    playTimer = setInterval(() => {
      const entry = currentEntry();
      state.timeSec = Math.min(entry.durationSec, state.timeSec + state.speed);
      if (state.timeSec >= entry.durationSec) state.playing = false;
      render();
    }, 1000);
  }

  function applyScene(scene) {
    state.scene = scene;
    state.quickAi = null;
    state.historyOpen = false;
    state.aiSheetOpen = false;
    state.chaptersGenerating = false;
    clearTimeout(chapterTimer);

    if (scene === "overview") {
      state.mobileTab = "notes";
      state.tabletRightTab = "notes";
      state.chaptersReady = true;
    } else if (scene === "chat-active") {
      state.chatMessages = structuredClone(D.initialChatMessages);
      if (state.device === "tablet-wide") state.tabletRightTab = "ai";
      else if (state.carrier === "sheet") state.aiSheetOpen = true;
      else state.mobileTab = "ai";
    } else if (scene === "chat-empty") {
      state.chatMessages = [];
      if (state.device === "tablet-wide") state.tabletRightTab = "ai";
      else if (state.carrier === "sheet") state.aiSheetOpen = true;
      else state.mobileTab = "ai";
    } else if (scene === "quick-transcript") {
      state.transcriptReady = true;
      state.mobileTab = "transcript";
      const entry = currentEntry();
      const seg = entry.segments[4] || entry.segments[0];
      state.timeSec = seg.start;
      state.quickAi = {
        mode: "transcript",
        action: "explain",
        timeSec: seg.start,
        quote: seg.text,
      };
    } else if (scene === "quick-frame") {
      if (state.device === "phone-audio") state.device = "phone-video";
      state.mobileTab = "notes";
      state.timeSec = 522;
      state.quickAi = {
        mode: "frame",
        action: "explain",
        timeSec: 522,
        quote: "视频当前画面 · Raft Figure 8",
      };
    } else if (scene === "chapters") {
      state.transcriptReady = true;
      state.chaptersReady = false;
      state.mobileTab = "transcript";
    }
    syncControls();
    render();
  }

  function renderKeyboard() {
    if (!state.keyboard || state.device === "tablet-wide") return "";
    return `
      <div class="mock-keyboard" aria-hidden="true">
        <div class="kb-row">${"QWERTYUIOP"
          .split("")
          .map(k => `<span class="kb-key">${k}</span>`)
          .join("")}</div>
        <div class="kb-row">${"ASDFGHJKL"
          .split("")
          .map(k => `<span class="kb-key">${k}</span>`)
          .join("")}</div>
        <div class="kb-row">${"ZXCVBNM"
          .split("")
          .map(k => `<span class="kb-key">${k}</span>`)
          .join("")}</div>
        <div class="kb-row">
          <span class="kb-key" style="max-width:48px">123</span>
          <span class="kb-key space">空格</span>
          <span class="kb-key send">发送</span>
        </div>
      </div>`;
  }

  function renderDeviceScreen() {
    const entry = currentEntry();
    const isWide = state.device === "tablet-wide";
    const playerHtml =
      entry.kind === "video"
        ? RM.renderVideoPlayer(state, entry)
        : RM.renderAudioPlayer(state, entry);

    const headerHtml = `
      <div class="status-bar">
        <span>13:42</span>
        <span>5G · 88%</span>
      </div>
      <div class="app-header">
        <button type="button" class="hdr-btn" data-action="toast-msg" data-msg="返回音视频列表">${I.back()}</button>
        <h1 class="hdr-title">${entry.title}</h1>
        <button type="button" class="meta-pill" data-action="toast-msg" data-msg="打开状态、标签与信息抽屉">
          <span class="meta-dot"></span>
          <span>${entry.status} · 2</span>
          ${I.chevDown(12)}
        </button>
      </div>`;

    let bodyHtml = "";
    if (isWide) {
      const activeNote = entry.noteTabs[state.activeNoteIdx] || entry.noteTabs[0];
      bodyHtml = `
        <div class="media-body wide">
          <div class="wide-left">
            ${playerHtml}
            ${RM.renderTranscript(state, entry)}
          </div>
          <div class="wide-right">
            <div class="companion-tabs">
              <button type="button" class="comp-tab ${state.tabletRightTab === "notes" ? "on" : ""}" data-action="switch-tablet-tab" data-tab="notes">
                ${I.fileText(13)}<span>笔记</span>
              </button>
              <button type="button" class="comp-tab ${state.tabletRightTab === "ai" ? "on" : ""}" data-action="switch-tablet-tab" data-tab="ai">
                ${I.sparkles(13)}<span>AI 助手</span>
              </button>
              ${
                state.tabletRightTab === "notes"
                  ? `<button type="button" class="note-picker-btn" style="margin-left:auto" data-action="cycle-note-tab">
                      <span class="lbl">${activeNote.title}</span>
                      <span class="count-badge">${state.activeNoteIdx + 1}/${entry.noteTabs.length}</span>
                      ${I.chevDown(12)}
                    </button>`
                  : ""
              }
            </div>
            ${
              state.tabletRightTab === "ai"
                ? RA.renderChatPanel(state, entry)
                : RM.renderNotesEditor(state, entry)
            }
          </div>
        </div>`;
    } else {
      const hideTopbar = state.keyboard && state.mobileTab === "notes";
      let lowerHtml = "";
      if (state.mobileTab === "transcript") lowerHtml = RM.renderTranscript(state, entry);
      else if (state.mobileTab === "ai" && state.carrier === "inline")
        lowerHtml = RA.renderChatPanel(state, entry);
      else lowerHtml = RM.renderNotesEditor(state, entry);

      bodyHtml = `
        <div class="media-body">
          ${playerHtml}
          ${hideTopbar ? "" : RM.renderPaperTopbar(state, entry)}
          ${lowerHtml}
          ${renderKeyboard()}
        </div>`;
    }

    const aiSheetHtml =
      !isWide && state.carrier === "sheet" && state.aiSheetOpen
        ? `
          <div class="sheet-mask" data-action="close-ai-sheet">
            <div class="sheet-panel" data-stop="1">
              <div class="sheet-handle"></div>
              <div class="sheet-title-row">
                <span style="display:inline-flex;align-items:center;gap:6px">${I.sparkles(15)}<span>AI 伴看对话（BottomSheet 对照）</span></span>
                <button type="button" class="chat-tool-btn" data-action="close-ai-sheet">${I.close(15)}</button>
              </div>
              ${RA.renderChatPanel(state, entry)}
            </div>
          </div>`
        : "";

    return `
      ${headerHtml}
      ${bodyHtml}
      ${aiSheetHtml}
      ${RA.renderQuickAiPopover(state)}
      ${RA.renderHistorySheet(state)}
      ${state.toastText ? `<div class="mock-toast">${state.toastText}</div>` : ""}`;
  }

  function render() {
    document.documentElement.dataset.mode = state.mode;
    const isWide = state.device === "tablet-wide";
    const stage = document.getElementById("stage-area");
    const caption =
      state.device === "phone-video"
        ? "手机端 · 视频笔记（390 × 790）"
        : state.device === "phone-audio"
          ? "手机端 · 音频笔记（390 × 790）"
          : "平板横屏 · 双栏停靠（960 × 670）";

    stage.innerHTML = `
      <div class="device-col">
        <div class="device-caption"><strong>${caption}</strong></div>
        <div class="${isWide ? "tablet-frame" : "phone-frame"}">
          <div class="device-screen" id="device-screen">${renderDeviceScreen()}</div>
        </div>
      </div>
      ${isWide ? "" : RA.renderSideGuide(state)}`;

    const spec = document.getElementById("spec-section");
    if (!spec.dataset.mounted) {
      spec.innerHTML = RA.renderSpecSection();
      spec.dataset.mounted = "1";
    }
  }

  function syncControls() {
    document
      .querySelectorAll("#device-ctrl .seg-btn")
      .forEach(b => b.classList.toggle("on", b.dataset.device === state.device));
    document
      .querySelectorAll("#carrier-ctrl .seg-btn")
      .forEach(b => b.classList.toggle("on", b.dataset.carrier === state.carrier));
    document
      .getElementById("carrier-ctrl")
      .classList.toggle("disabled", state.device === "tablet-wide");
    document
      .querySelectorAll("#tr-ctrl .seg-btn")
      .forEach(b => b.classList.toggle("on", (b.dataset.tr === "ready") === state.transcriptReady));
    document
      .querySelectorAll("#kb-ctrl .seg-btn")
      .forEach(b => b.classList.toggle("on", (b.dataset.kb === "on") === state.keyboard));
    document.getElementById("kb-ctrl").classList.toggle("disabled", state.device === "tablet-wide");
    document
      .querySelectorAll("#mode-ctrl .seg-btn")
      .forEach(b => b.classList.toggle("on", b.dataset.mode === state.mode));
    document
      .querySelectorAll("#scene-bar .scene-pill")
      .forEach(b => b.classList.toggle("on", b.dataset.scene === state.scene));
  }

  function bindHeaderControls() {
    document.getElementById("device-ctrl").addEventListener("click", e => {
      const btn = e.target.closest("[data-device]");
      if (!btn) return;
      const prevKind = currentEntry().kind;
      state.device = btn.dataset.device;
      const nextEntry = currentEntry();
      if (prevKind !== nextEntry.kind) {
        state.noteBlocks = structuredClone(nextEntry.initialBlocks);
        state.timeSec = nextEntry.initialTimeSec;
        state.activeNoteIdx = 0;
        state.quickAi = null;
      }
      if (state.device === "tablet-wide") {
        state.keyboard = false;
        state.aiSheetOpen = false;
      }
      syncControls();
      render();
    });

    document.getElementById("carrier-ctrl").addEventListener("click", e => {
      const btn = e.target.closest("[data-carrier]");
      if (!btn) return;
      state.carrier = btn.dataset.carrier;
      if (state.mobileTab === "ai" && state.carrier === "sheet") {
        state.mobileTab = "notes";
        state.aiSheetOpen = true;
      } else if (state.aiSheetOpen && state.carrier === "inline") {
        state.aiSheetOpen = false;
        state.mobileTab = "ai";
      }
      syncControls();
      render();
    });

    document.getElementById("tr-ctrl").addEventListener("click", e => {
      const btn = e.target.closest("[data-tr]");
      if (!btn) return;
      state.transcriptReady = btn.dataset.tr === "ready";
      if (!state.transcriptReady) state.quickAi = null;
      syncControls();
      render();
    });

    document.getElementById("kb-ctrl").addEventListener("click", e => {
      const btn = e.target.closest("[data-kb]");
      if (!btn) return;
      state.keyboard = btn.dataset.kb === "on";
      syncControls();
      render();
    });

    document.getElementById("mode-ctrl").addEventListener("click", e => {
      const btn = e.target.closest("[data-mode]");
      if (!btn) return;
      state.mode = btn.dataset.mode;
      syncControls();
      render();
    });

    document.getElementById("scene-bar").addEventListener("click", e => {
      const btn = e.target.closest("[data-scene]");
      if (btn) applyScene(btn.dataset.scene);
    });
  }

  function bindStageInteractions() {
    const stage = document.getElementById("stage-area");
    stage.addEventListener("input", e => {
      if (e.target.matches(".composer-input")) state.chatDraft = e.target.value;
    });

    stage.addEventListener("submit", e => {
      const form = e.target.closest('[data-action="chat-submit"]');
      if (!form) return;
      e.preventDefault();
      const text = state.chatDraft.trim();
      if (!text) return;
      sendUserMessage(text);
    });

    stage.addEventListener("click", e => {
      const actEl = e.target.closest("[data-action]");
      if (!actEl) return;
      const action = actEl.dataset.action;
      if (
        actEl.closest("[data-stop]") &&
        (action === "close-history" || action === "close-ai-sheet")
      ) {
        if (actEl.classList.contains("sheet-mask")) return;
      }
      const entry = currentEntry();

      switch (action) {
        case "toggle-play":
          state.playing = !state.playing;
          syncPlaybackTimer();
          render();
          break;
        case "seek-delta":
          state.timeSec = Math.max(
            0,
            Math.min(entry.durationSec, state.timeSec + Number(actEl.dataset.delta))
          );
          render();
          break;
        case "seek-to": {
          const sec = Number(actEl.dataset.sec);
          state.timeSec = sec;
          showToast(`已跳播至 ${D.formatTime(sec)}`);
          break;
        }
        case "seek-bar": {
          const rect = actEl.getBoundingClientRect();
          const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
          state.timeSec = Math.round(ratio * entry.durationSec);
          render();
          break;
        }
        case "cycle-speed": {
          const idx = SPEEDS.indexOf(state.speed);
          state.speed = SPEEDS[(idx + 1) % SPEEDS.length];
          render();
          break;
        }
        case "toggle-cc":
          state.cc = !state.cc;
          render();
          break;
        case "toggle-silence":
          state.skipSilence = !state.skipSilence;
          showToast(state.skipSilence ? "已开启跳过静音" : "已关闭跳过静音");
          break;
        case "toggle-kb":
          state.keyboard = !state.keyboard;
          syncControls();
          render();
          break;
        case "tap-note-title":
          if (state.mobileTab !== "notes") {
            state.mobileTab = "notes";
            render();
          } else {
            state.activeNoteIdx = (state.activeNoteIdx + 1) % entry.noteTabs.length;
            showToast(`已切换至「${entry.noteTabs[state.activeNoteIdx].title}」`);
          }
          break;
        case "cycle-note-tab":
          state.activeNoteIdx = (state.activeNoteIdx + 1) % entry.noteTabs.length;
          showToast(`已切换至「${entry.noteTabs[state.activeNoteIdx].title}」`);
          break;
        case "switch-mobile-tab":
          state.mobileTab = actEl.dataset.tab;
          state.aiSheetOpen = false;
          render();
          break;
        case "open-ai":
          if (state.carrier === "sheet") {
            state.aiSheetOpen = !state.aiSheetOpen;
          } else {
            state.mobileTab = state.mobileTab === "ai" ? "notes" : "ai";
          }
          render();
          break;
        case "close-ai-sheet":
          state.aiSheetOpen = false;
          render();
          break;
        case "switch-tablet-tab":
          state.tabletRightTab = actEl.dataset.tab;
          render();
          break;
        case "insert-ts":
          state.noteBlocks.push({
            type: "text",
            timeSec: state.timeSec,
            text: "（在此继续记录当前时刻的思考…）",
          });
          showToast(`已插入时间点 ${D.formatTime(state.timeSec)}`);
          break;
        case "insert-frame":
          state.noteBlocks.push({
            type: "ai",
            label: "视频截帧",
            timeSec: state.timeSec,
            text: "已截取当前画面入笔记。",
            withFrame: true,
          });
          showToast(`已截帧插入笔记（${D.formatTime(state.timeSec)}）`);
          break;
        case "select-segment": {
          const seg = entry.segments[Number(actEl.dataset.idx)];
          if (seg) {
            state.timeSec = seg.start;
            render();
          }
          break;
        }
        case "quote-segment": {
          e.stopPropagation();
          const seg = entry.segments[Number(actEl.dataset.idx)];
          if (!seg) return;
          state.noteBlocks.push({ type: "quote", timeSec: seg.start, text: seg.text });
          showToast(`已摘录 ${D.formatTime(seg.start)} 到笔记`);
          break;
        }
        case "copy-segment":
          e.stopPropagation();
          showToast("已复制该段转录");
          break;
        case "quick-segment": {
          e.stopPropagation();
          const seg = entry.segments[Number(actEl.dataset.idx)];
          if (!seg) return;
          state.quickAi = {
            mode: "transcript",
            action: "explain",
            timeSec: seg.start,
            quote: seg.text,
          };
          render();
          break;
        }
        case "quick-frame":
          state.quickAi = {
            mode: "frame",
            action: "explain",
            timeSec: state.timeSec,
            quote: "视频当前画面 · Raft Figure 8",
          };
          render();
          break;
        case "qai-tab":
          if (state.quickAi) {
            state.quickAi.action = actEl.dataset.key;
            render();
          }
          break;
        case "qai-close":
          state.quickAi = null;
          render();
          break;
        case "qai-insert": {
          if (!state.quickAi) break;
          const isFrame = state.quickAi.mode === "frame";
          const text = isFrame
            ? D.quickFrameResponses[state.quickAi.action]
            : D.quickTranscriptResponses[state.quickAi.action];
          state.noteBlocks.push({
            type: "ai",
            label: isFrame ? "AI 看帧解读" : "AI 转录解读",
            timeSec: state.quickAi.timeSec,
            text,
            withFrame: isFrame,
          });
          state.quickAi = null;
          if (state.device !== "tablet-wide") state.mobileTab = "notes";
          else state.tabletRightTab = "notes";
          showToast("已插入当前笔记并附带时间戳");
          break;
        }
        case "qai-promote": {
          if (!state.quickAi) break;
          const q = state.quickAi;
          const isFrame = q.mode === "frame";
          const body = isFrame
            ? D.quickFrameResponses[q.action]
            : D.quickTranscriptResponses[q.action];
          state.chatMessages.push(
            {
              role: "user",
              quote: `[${D.formatTime(q.timeSec)}] ${q.quote}`,
              text: isFrame
                ? "请结合整段课程进一步拆解这张画面里的细节。"
                : "请结合上下文展开讲讲这句话。",
            },
            {
              role: "assistant",
              toolSummary: "已承接轻问解读并关联当前时刻上下文",
              toolDetail: `已携带 ${D.formatTime(q.timeSec)} 原文${isFrame ? "与当前视频截帧" : ""}进入本片会话。`,
              paragraphs: [
                body.replace(/\n/g, "<br/>"),
                `可点击 {{ts:${q.timeSec}}} 回看原处，或继续追问具体推导。`,
              ],
              plainForNote: body,
              anchorSec: q.timeSec,
            }
          );
          state.quickAi = null;
          if (state.device === "tablet-wide") state.tabletRightTab = "ai";
          else if (state.carrier === "sheet") state.aiSheetOpen = true;
          else state.mobileTab = "ai";
          showToast("已带入原文与解读进入 AI 深聊");
          break;
        }
        case "run-chapters":
          state.chaptersGenerating = true;
          render();
          clearTimeout(chapterTimer);
          chapterTimer = setTimeout(() => {
            state.chaptersGenerating = false;
            state.chaptersReady = true;
            showToast("AI 已划分 3 个章节并同步至进度条");
          }, 1100);
          break;
        case "cancel-chapters":
          clearTimeout(chapterTimer);
          state.chaptersGenerating = false;
          render();
          break;
        case "enable-transcript":
          state.transcriptReady = true;
          syncControls();
          showToast("已导入示例字幕");
          break;
        case "toggle-include-notes":
          state.includeNotes = !state.includeNotes;
          render();
          break;
        case "toggle-tool": {
          const i = Number(actEl.dataset.idx);
          state.expandedTools[i] = !state.expandedTools[i];
          render();
          break;
        }
        case "send-starter": {
          const list = state.transcriptReady ? D.startersWithTranscript : D.startersNoTranscript;
          const q = list[Number(actEl.dataset.idx)];
          if (q) sendUserMessage(q);
          break;
        }
        case "insert-chat-msg": {
          const m = state.chatMessages[Number(actEl.dataset.idx)];
          if (!m) break;
          state.noteBlocks.push({
            type: "ai",
            label: "AI 对话整理",
            timeSec: m.anchorSec ?? state.timeSec,
            text: m.plainForNote || m.paragraphs.join("\n"),
          });
          showToast("已插入当前笔记");
          break;
        }
        case "open-history":
          state.historyOpen = true;
          render();
          break;
        case "close-history":
          state.historyOpen = false;
          render();
          break;
        case "pick-history":
          state.historyOpen = false;
          state.chatMessages = structuredClone(D.initialChatMessages);
          showToast("已切换本片历史对话");
          break;
        case "new-chat":
          state.chatMessages = [];
          showToast("已新建本片对话");
          break;
        case "toast-msg":
          showToast(actEl.dataset.msg || "");
          break;
      }
    });
  }

  function sendUserMessage(text) {
    const t = state.timeSec;
    state.chatDraft = "";
    state.chatMessages.push(
      { role: "user", text },
      {
        role: "assistant",
        toolSummary: state.transcriptReady
          ? `已读取 ${D.formatTime(t)} 附近转录与 ${state.includeNotes ? "2 篇笔记" : "标题"}`
          : `已读取${state.includeNotes ? " 2 篇笔记与标题（无转录）" : "当前标题（无转录）"}`,
        toolDetail: state.transcriptReady
          ? `read_media_transcript_range(around=${D.formatTime(t)}) + 用户笔记上下文`
          : "当前条目未包含转录，已基于用户笔记回答。",
        paragraphs: [
          `结合你在 {{ts:${t}}} 附近的内容，可以这样理解「${text}」：`,
          "• 核心论点已经落在当前章节的约束条件里，建议点击上方时间戳回看原话对照；如需沉淀到复习资料，点下方「插入笔记」即可带时间点写入。",
        ],
        plainForNote: `关于「${text}」的要点整理：核心约束见 ${D.formatTime(t)} 处讲解。`,
        anchorSec: t,
      }
    );
    render();
    const scroller = document.getElementById("chat-messages-scroll");
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  }

  bindHeaderControls();
  bindStageInteractions();
  syncControls();
  render();
})();

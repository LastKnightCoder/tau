window.MockRenderMedia = (() => {
  const I = window.MockIcons;
  const D = window.MockData;

  function activeSegmentIndex(segments, timeSec) {
    if (!segments.length) return -1;
    const idx = segments.findIndex(s => timeSec >= s.start && timeSec < s.end);
    if (idx >= 0) return idx;
    let best = 0;
    for (let i = 0; i < segments.length; i++) {
      if (segments[i].start <= timeSec) best = i;
    }
    return best;
  }

  function renderVideoPlayer(state, entry) {
    const pct = Math.max(0, Math.min(100, (state.timeSec / entry.durationSec) * 100));
    const isKb = state.keyboard && state.device !== "tablet-wide";
    const chapters = state.transcriptReady && state.chaptersReady ? entry.chapters : [];
    const segIdx = state.transcriptReady ? activeSegmentIndex(entry.segments, state.timeSec) : -1;
    const currentCaption = segIdx >= 0 ? entry.segments[segIdx].text : "";
    const noteSecs = state.noteBlocks.map(b => b.timeSec);

    return `
      <div class="video-wrap">
        <div class="video-stage ${isKb ? "kb-compact" : ""}">
          ${D.videoSlideSvg(isKb)}
          ${
            state.cc && currentCaption && !isKb
              ? `<div class="video-caption-overlay"><span class="video-caption-pill">${currentCaption}</span></div>`
              : ""
          }
        </div>
        <div class="seam-bar" data-action="seek-bar" title="点击跳转播放位置">
          <div class="seam-track">
            <div class="seam-fill" style="width:${pct}%"></div>
            ${chapters
              .filter(c => c.start > 0)
              .map(
                c =>
                  `<span class="seam-chapter-tick" style="left:${(c.start / entry.durationSec) * 100}%"></span>`
              )
              .join("")}
            ${noteSecs
              .map(
                sec =>
                  `<span class="seam-note-dot" style="left:${Math.max(2, Math.min(98, (sec / entry.durationSec) * 100))}%"></span>`
              )
              .join("")}
          </div>
          <span class="seam-thumb" style="left:${pct}%"></span>
        </div>
        <div class="player-ctrl ${isKb ? "compact" : ""}">
          <div class="ctrl-left">
            <button type="button" class="play-btn" data-action="toggle-play" aria-label="${state.playing ? "暂停" : "播放"}">
              ${state.playing ? I.pause(13) : I.play(13)}
            </button>
            <button type="button" class="ctrl-icon-btn" data-action="seek-delta" data-delta="-15" aria-label="后退 15 秒">${I.back15()}</button>
            ${!isKb ? `<button type="button" class="ctrl-icon-btn" data-action="seek-delta" data-delta="15" aria-label="前进 15 秒">${I.fwd15()}</button>` : ""}
            <span class="time-readout">${D.formatTime(state.timeSec)}<span> / ${D.formatTime(entry.durationSec)}</span></span>
          </div>
          <div class="ctrl-right">
            ${
              !isKb
                ? `<button type="button" class="ctrl-icon-btn ai-frame" data-action="quick-frame" title="截取当前画面让 AI 解读公式/PPT/图表">${I.sparkles(12)}<span>看帧</span></button>`
                : ""
            }
            ${
              !isKb && state.transcriptReady
                ? `<button type="button" class="ctrl-icon-btn ${state.cc ? "on" : ""}" data-action="toggle-cc" aria-label="字幕">${I.captions()}</button>`
                : ""
            }
            <button type="button" class="ctrl-icon-btn" data-action="cycle-speed">${state.speed}x</button>
            <button type="button" class="ctrl-icon-btn" data-action="toast-msg" data-msg="已切换全屏（示意）" aria-label="全屏">${I.max()}</button>
          </div>
        </div>
      </div>`;
  }

  function renderAudioPlayer(state, entry) {
    const pct = Math.max(0, Math.min(100, (state.timeSec / entry.durationSec) * 100));
    if (state.keyboard && state.device !== "tablet-wide") {
      return `
        <div class="mini-player">
          <button type="button" class="play-btn" data-action="toggle-play" aria-label="${state.playing ? "暂停" : "播放"}">
            ${state.playing ? I.pause(12) : I.play(12)}
          </button>
          <div class="mini-info">
            <div class="mini-title">${entry.title}</div>
            <div class="mini-meta">${D.formatTime(state.timeSec)} / ${D.formatTime(entry.durationSec)} · ${state.speed}x</div>
          </div>
          <button type="button" class="ctrl-icon-btn" data-action="seek-delta" data-delta="-10">${I.back15()}</button>
          <button type="button" class="subtab-pill" data-action="toggle-kb">展开</button>
          <div class="mini-progress"><div class="mini-progress-fill" style="width:${pct}%"></div></div>
        </div>`;
    }
    const noteSecs = state.noteBlocks.map(b => b.timeSec);
    return `
      <div class="video-wrap">
        <div class="audio-wave-wrap" data-action="seek-bar" title="点击波形跳转播放位置">
          ${entry.peaks
            .map((val, idx) => {
              const barPct = (idx / entry.peaks.length) * 100;
              return `<span class="wave-bar ${barPct <= pct ? "played" : ""}" style="height:${Math.max(18, Math.round(val * 100))}%"></span>`;
            })
            .join("")}
          ${noteSecs
            .map(
              sec =>
                `<span class="wave-pin" style="left:${Math.max(3, Math.min(97, (sec / entry.durationSec) * 100))}%"></span>`
            )
            .join("")}
        </div>
        <div class="player-ctrl">
          <div class="ctrl-left">
            <button type="button" class="play-btn" data-action="toggle-play" aria-label="${state.playing ? "暂停" : "播放"}">
              ${state.playing ? I.pause(13) : I.play(13)}
            </button>
            <button type="button" class="ctrl-icon-btn" data-action="seek-delta" data-delta="-15">${I.back15()}</button>
            <button type="button" class="ctrl-icon-btn" data-action="seek-delta" data-delta="15">${I.fwd15()}</button>
            <span class="time-readout">${D.formatTime(state.timeSec)}<span> / ${D.formatTime(entry.durationSec)}</span></span>
          </div>
          <div class="ctrl-right">
            <button type="button" class="ctrl-icon-btn ${state.skipSilence ? "on" : ""}" data-action="toggle-silence">跳过静音</button>
            <button type="button" class="ctrl-icon-btn" data-action="cycle-speed">${state.speed}x</button>
          </div>
        </div>
      </div>`;
  }

  function renderPaperTopbar(state, entry) {
    const activeNote = entry.noteTabs[state.activeNoteIdx] || entry.noteTabs[0];
    const inNotes = state.mobileTab === "notes";
    const inTr = state.mobileTab === "transcript";
    const inAi = state.mobileTab === "ai" || (state.carrier === "sheet" && state.aiSheetOpen);
    return `
      <div class="paper-topbar">
        <button type="button" class="note-picker-btn ${inNotes ? "" : "muted"}" data-action="tap-note-title">
          <span class="lbl">${activeNote.title}</span>
          <span class="count-badge">${state.activeNoteIdx + 1}/${entry.noteTabs.length}</span>
          ${I.chevDown(13)}
        </button>
        <div class="subtab-group">
          <button type="button" class="subtab-pill ${inTr ? "on" : ""}" data-action="switch-mobile-tab" data-tab="transcript">
            ${I.alignLeft(12)}
            <span>转录</span>
            ${state.transcriptReady ? `<span style="font-family:var(--mono);font-size:10.5px;opacity:.78">${entry.segments.length}</span>` : ""}
          </button>
          <button type="button" class="subtab-pill ${inAi ? "ai-on" : ""}" data-action="open-ai">
            ${I.sparkles(12)}
            <span>AI</span>
          </button>
        </div>
      </div>`;
  }

  function renderNotesEditor(state, entry) {
    const activeNote = entry.noteTabs[state.activeNoteIdx] || entry.noteTabs[0];
    return `
      <div class="note-scroll">
        <h2 class="note-title">${activeNote.title}</h2>
        ${state.noteBlocks
          .map(b => {
            if (b.type === "quote") {
              return `
                <div class="note-quote-card">
                  <button type="button" class="ts-chip" data-action="seek-to" data-sec="${b.timeSec}">${D.formatTime(b.timeSec)}</button>
                  <span>${b.text}</span>
                </div>`;
            }
            if (b.type === "ai") {
              return `
                <div class="note-ai-card">
                  <div class="note-ai-head">
                    ${I.sparkles(11)}
                    <span>${b.label || "AI 解读"}</span>
                    <button type="button" class="ts-chip" data-action="seek-to" data-sec="${b.timeSec}">${D.formatTime(b.timeSec)}</button>
                  </div>
                  <div style="font-size:12.5px;line-height:1.6;white-space:pre-wrap">${b.text}</div>
                  ${b.withFrame ? `<div class="note-frame-thumb">${D.videoSlideSvg(true)}</div>` : ""}
                </div>`;
            }
            return `
              <div class="note-block">
                <button type="button" class="ts-chip" data-action="seek-to" data-sec="${b.timeSec}">${D.formatTime(b.timeSec)}</button>
                <span>${b.text}</span>
              </div>`;
          })
          .join("")}
      </div>
      <div class="editor-toolbar">
        <button type="button" class="tb-pill primary" data-action="insert-ts">
          ${I.clock(12)}<span>时间点 ${D.formatTime(state.timeSec)}</span>
        </button>
        ${
          entry.kind === "video"
            ? `<button type="button" class="tb-pill" data-action="insert-frame">${I.camera(12)}<span>截帧</span></button>`
            : ""
        }
        ${
          state.transcriptReady && state.device !== "tablet-wide"
            ? `<button type="button" class="tb-pill" data-action="switch-mobile-tab" data-tab="transcript">${I.quote(11)}<span>摘录转录</span></button>`
            : ""
        }
        <button type="button" class="tb-icon" data-action="toast-msg" data-msg="已插入二级标题">H2</button>
        <button type="button" class="tb-icon" data-action="toast-msg" data-msg="已切换加粗">B</button>
        <button type="button" class="tb-icon" data-action="toast-msg" data-msg="已触发双链选择">[[</button>
      </div>`;
  }

  function renderTranscript(state, entry) {
    if (!state.transcriptReady) {
      return `
        <div class="tr-scroll" style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;text-align:center">
          <div style="width:44px;height:44px;border-radius:14px;background:var(--tau-bg-hover);color:var(--tau-ink-3);display:grid;place-items:center">${I.captions()}</div>
          <div style="font-size:13.5px;font-weight:600;color:var(--tau-ink-2)">暂无字幕或转写</div>
          <div style="font-size:12px;color:var(--tau-ink-3);max-width:240px">导入 .srt / .vtt 或获取平台字幕后，可开启转录轻问 AI 与 AI 划分章节。</div>
          <button type="button" class="ai-chapter-btn" data-action="enable-transcript">加载示例字幕（体验 AI 能力）</button>
        </div>`;
    }

    const activeIdx = activeSegmentIndex(entry.segments, state.timeSec);
    const chapters = state.chaptersReady ? entry.chapters : [];
    const chapMap = new Map();
    chapters.forEach(c => {
      const idx = entry.segments.findIndex(s => s.start >= c.start);
      if (idx >= 0) chapMap.set(idx, c);
    });

    const chapterBanner = state.chaptersGenerating
      ? `
        <div class="ai-chapter-bar">
          <div class="ai-chapter-bar-left">${I.sparkles(13)}<span>正在分析 ${entry.segments.length} 段转录并划分章节…</span></div>
          <button type="button" class="ai-chapter-btn subtle" data-action="cancel-chapters">取消</button>
        </div>`
      : state.chaptersReady
        ? `
          <div class="ai-chapter-bar">
            <div class="ai-chapter-bar-left">${I.listTree(13)}<span>AI 已划分 ${chapters.length} 个章节 · 进度条刻度已同步</span></div>
            <button type="button" class="ai-chapter-btn subtle" data-action="run-chapters">重新划分</button>
          </div>`
        : `
          <div class="ai-chapter-bar">
            <div class="ai-chapter-bar-left">${I.sparkles(13)}<span>用 AI 为 ${entry.segments.length} 段转录自动划分章节</span></div>
            <button type="button" class="ai-chapter-btn" data-action="run-chapters">AI 划分章节</button>
          </div>`;

    let prevSpeaker = "";
    const rowsHtml = entry.segments
      .map((seg, idx) => {
        const chap = chapMap.get(idx);
        const isActive = idx === activeIdx;
        const showSpeaker = seg.speaker && seg.speaker !== prevSpeaker;
        prevSpeaker = seg.speaker || "";
        return `
          ${
            chap
              ? `<button type="button" class="tr-chapter-head" data-action="seek-to" data-sec="${chap.start}">
                  <span class="tr-chapter-time">${D.formatTime(chap.start)}</span>
                  <span>${chap.title}</span>
                </button>`
              : ""
          }
          ${showSpeaker ? `<div><span class="speaker-tag ${seg.speaker}">${seg.speakerName}</span></div>` : ""}
          <div class="tr-row ${isActive ? "active" : ""}" data-action="select-segment" data-idx="${idx}">
            <div class="tr-row-main">
              <span class="tr-time">${D.formatTime(seg.start)}</span>
              <p class="tr-text">${seg.text}</p>
            </div>
            ${
              isActive
                ? `<div class="tr-row-actions">
                    <button type="button" class="tr-act-btn" data-action="quote-segment" data-idx="${idx}">${I.quote(11)}<span>摘录到笔记</span></button>
                    <button type="button" class="tr-act-btn ai" data-action="quick-segment" data-idx="${idx}">${I.sparkles(11)}<span>问 AI</span></button>
                    <button type="button" class="tr-act-btn" data-action="copy-segment" data-idx="${idx}">${I.copy(11)}<span>复制</span></button>
                  </div>`
                : ""
            }
          </div>`;
      })
      .join("");

    return `<div class="tr-scroll">${chapterBanner}${rowsHtml}</div>`;
  }

  return {
    renderVideoPlayer,
    renderAudioPlayer,
    renderPaperTopbar,
    renderNotesEditor,
    renderTranscript,
    activeSegmentIndex,
  };
})();

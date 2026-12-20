window.MockData = (() => {
  const formatTime = sec => {
    const s = Math.max(0, Math.floor(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  };

  // 视频画面的 PPT / 公式示意（供视频舞台与 AI 看帧复用）
  const videoSlideSvg = (compact = false) => `
    <svg class="video-slide-svg" viewBox="0 0 640 360" xmlns="http://www.w3.org/2000/svg">
      <rect width="640" height="360" fill="#231e19"/>
      <rect x="26" y="22" width="588" height="316" rx="14" fill="#fffdf9" opacity="0.96"/>
      <text x="52" y="64" fill="#a05236" font-size="14" font-weight="700" font-family="-apple-system,sans-serif">MIT 6.824 · Lecture 6</text>
      <text x="52" y="96" fill="#43392c" font-size="24" font-weight="700" font-family="-apple-system,sans-serif">Raft 日志复制与安全性约束</text>
      <rect x="52" y="118" width="250" height="118" rx="10" fill="#f3eee2" stroke="#e9e1d2"/>
      <text x="68" y="144" fill="#6a5c49" font-size="13" font-weight="700" font-family="-apple-system,sans-serif">Leader 任期约束 (Fig. 8)</text>
      <text x="68" y="172" fill="#43392c" font-size="14" font-family="ui-monospace,monospace">commitIndex &lt;= N</text>
      <text x="68" y="196" fill="#43392c" font-size="14" font-family="ui-monospace,monospace">log[N].term == currentTerm</text>
      <text x="68" y="220" fill="#a05236" font-size="12" font-family="-apple-system,sans-serif">仅提交当前任期已复制到多数派的日志</text>
      <rect x="326" y="118" width="262" height="118" rx="10" fill="#fffdf9" stroke="#e9e1d2"/>
      <text x="342" y="144" fill="#6a5c49" font-size="13" font-weight="700" font-family="-apple-system,sans-serif">节点日志槽位</text>
      <g font-family="ui-monospace,monospace" font-size="12" fill="#43392c">
        <rect x="342" y="158" width="44" height="28" rx="5" fill="#e5ede2"/><text x="357" y="177">T1</text>
        <rect x="392" y="158" width="44" height="28" rx="5" fill="#e2ebf3"/><text x="407" y="177">T2</text>
        <rect x="442" y="158" width="44" height="28" rx="5" fill="#f6efd6"/><text x="457" y="177">T4</text>
        <rect x="492" y="158" width="76" height="28" rx="5" fill="#f6e3e0" stroke="#b0564d" stroke-dasharray="3 2"/><text x="503" y="177" fill="#b0564d">未提交?</text>
      </g>
      ${compact ? "" : '<text x="52" y="274" fill="#6a5c49" font-size="13" font-family="-apple-system,sans-serif">核心结论：旧任期日志只能通过新任期日志被「间接提交」，防止幽灵覆盖。</text>'}
    </svg>`;

  const videoEntry = {
    kind: "video",
    title: "MIT 6.824 · Raft 共识算法核心与 Fig.8 陷阱",
    status: "在看",
    durationSec: 1260,
    initialTimeSec: 522,
    noteTabs: [
      { id: 1, title: "课堂精读笔记" },
      { id: 2, title: "面试高频追问" },
    ],
    initialBlocks: [
      {
        type: "text",
        timeSec: 128,
        text: "Raft 把共识拆成 Leader 选举、日志复制与安全性三个子问题，本质是通过强主模型降低理解门槛。",
      },
      {
        type: "quote",
        timeSec: 522,
        text: "如果 Leader 贸然直接按多数派提交旧任期的日志条目，新当选的 Leader 仍可能把它覆盖掉。",
      },
    ],
    segments: [
      {
        start: 18,
        end: 115,
        text: "今天我们重点拆解 Raft 里最容易踩坑的部分：日志匹配性质以及论文中著名的 Figure 8 边界场景。",
      },
      {
        start: 128,
        end: 245,
        text: "首先回顾一下：只要两个日志中同一索引的条目拥有相同任期，那么它们在这个索引之前的所有条目必然完全一致。",
      },
      {
        start: 258,
        end: 370,
        text: "当网络发生分区时，旧 Leader 可能还在向少数派追加条目，而新任期已经选举出了新的 Leader。",
      },
      {
        start: 382,
        end: 510,
        text: "很多同学在写 Lab 2C 时会问：为什么不能直接统计历史任期条目的复制数量，只要超过半数就立刻 commit？",
      },
      {
        start: 522,
        end: 648,
        text: "看画面里的 Figure 8：如果 Leader 贸然直接按多数派提交旧任期的日志条目，新当选的 Leader 仍可能把它覆盖掉。",
      },
      {
        start: 660,
        end: 790,
        text: "因此 Raft 增加了一条铁律：Leader 只能通过计数提交当前任期的日志；旧任期日志只能随着当前任期条目被顺带间接提交。",
      },
      {
        start: 805,
        end: 960,
        text: "实现上通常会在新 Leader 上任后追加一条空操作（no-op）日志，快速把之前任期已复制的条目推进到安全提交态。",
      },
      {
        start: 980,
        end: 1180,
        text: "最后总结：理解 Figure 8 后，快照安装（InstallSnapshot）和成员变更的安全性约束就会顺理成章。",
      },
    ],
    chapters: [
      { start: 18, title: "日志匹配性质回顾" },
      { start: 382, title: "Figure 8 旧任期覆盖陷阱" },
      { start: 660, title: "当前任期提交铁律与 no-op 实践" },
    ],
  };

  const audioEntry = {
    kind: "audio",
    title: "技术播客 #42 · 本地优先软件与增量同步取舍",
    status: "在听",
    durationSec: 1840,
    initialTimeSec: 522,
    peaks: [
      0.32, 0.54, 0.78, 0.41, 0.62, 0.9, 0.72, 0.45, 0.35, 0.66, 0.84, 0.52, 0.48, 0.74, 0.95, 0.61,
      0.38, 0.28, 0.56, 0.79, 0.68, 0.42, 0.51, 0.88, 0.77, 0.63, 0.4, 0.33, 0.59, 0.81, 0.92, 0.57,
      0.44, 0.69, 0.75, 0.49, 0.36, 0.64, 0.86, 0.53, 0.47, 0.71, 0.6, 0.39, 0.55, 0.76, 0.62, 0.34,
    ],
    noteTabs: [
      { id: 1, title: "收听摘录" },
      { id: 2, title: "同步架构对照" },
    ],
    initialBlocks: [
      {
        type: "text",
        timeSec: 145,
        text: "Local-First 的核心不是「能离线」，而是本地数据库就是权威主副本，UI 读写零网络等待。",
      },
    ],
    segments: [
      {
        start: 20,
        end: 135,
        speaker: "s1",
        speakerName: "主持人",
        text: "欢迎回到这一期节目。今天我们聊一个大家既向往又头疼的话题：本地优先（Local-First）应用怎么做好跨端同步。",
      },
      {
        start: 145,
        end: 310,
        speaker: "s2",
        speakerName: "林工",
        text: "很多团队误以为离线缓存就是本地优先，其实最关键的差异在于写入路径：所有操作先落本机 SQLite，网络只做异步复制。",
      },
      {
        start: 330,
        end: 510,
        speaker: "s1",
        speakerName: "主持人",
        text: "那桌面端和手机端同时改了同一篇笔记或同一个元数据字段，冲突怎么收敛才不会吓到用户？",
      },
      {
        start: 522,
        end: 690,
        speaker: "s2",
        speakerName: "林工",
        text: "我们把结构化元数据和长正文拆开处理：行级字段用逻辑时钟与增量日志收敛，长正文则走 CRDT 或显式版本快照。",
      },
      {
        start: 710,
        end: 890,
        speaker: "s2",
        speakerName: "林工",
        text: "另外特别要注意大附件和音频原件，一定要跟结构化主库解耦，按内容哈希懒加载，不然手机流量和电量立刻吃不消。",
      },
      {
        start: 910,
        end: 1120,
        speaker: "s1",
        speakerName: "主持人",
        text: "这一条非常实在。最后给正在做双端产品的工程师一条最核心的建议是什么？",
      },
    ],
    chapters: [
      { start: 20, title: "为什么离线缓存不是本地优先" },
      { start: 330, title: "双端并发冲突的分层收敛" },
      { start: 710, title: "大媒体资源与主库解耦策略" },
    ],
  };

  const quickTranscriptResponses = {
    explain:
      "核心原因在于「任期权威性」：\n1. 旧任期条目即使已复制到多数派，在未经过当前任期日志确认前，另一个包含更高任期日志的节点仍可能赢得选举。\n2. 新 Leader 强制以自己的日志覆盖跟随者，导致之前误以为已提交的旧条目丢失。\n3. 只有当前任期条目提交后，根据「日志匹配性质」，其前面所有旧条目才被永久锁定。",
    translate:
      "If a Leader rashly commits a log entry from a previous term merely by counting replicas on a majority of servers, a newly elected Leader may still overwrite that entry.",
    summarize:
      "• 痛点：仅凭多数派计数直接提交旧任期日志存在被覆盖风险。\n• 规则：Leader 仅能通过计数提交当前任期的日志条目。\n• 推论：旧任期日志靠新任期条目（或 no-op）间接提交。",
  };

  const quickFrameResponses = {
    explain:
      "当前画面（08:42）展示的是 Raft 论文 Figure 8 的核心安全条件：\n• 左侧公式指出提交需同时满足多数派复制与 `log[N].term == currentTerm`。\n• 右侧槽位图演示了 T1 → T2 → T4 的日志序列，虚线红框标注了「旧任期未决条目」可能被新主回滚的风险点。",
    ocr: "标题：Raft 日志复制与安全性约束\n约束条件：\n  commitIndex <= N\n  log[N].term == currentTerm\n说明：仅提交当前任期已复制到多数派的日志\n节点槽位：[T1] [T2] [T4] [未提交?]",
    summarize:
      "• 关键公式：`log[N].term == currentTerm` 是触发 commit 的硬门槛。\n• 画面要点：用 4 个日志槽位直观对比了已确认任期与悬而未决的旧任期槽位。",
  };

  const chatHistory = [
    { id: "c1", title: "Figure 8 为什么不能直接提交旧任期日志", meta: "今天 12:40 · 4 条消息" },
    { id: "c2", title: "帮我整理这节课的 Lab 2C 避坑清单", meta: "昨天 · 6 条消息" },
  ];

  const initialChatMessages = [
    {
      role: "user",
      text: "帮我结合刚才讲的 Figure 8，讲清楚为什么一定要等当前任期日志复制过半才安全？",
    },
    {
      role: "assistant",
      toolSummary: "已检索本片转录 · 命中 3 处片段（06:22 – 13:25）",
      toolDetail:
        'search_media_transcript(query="Figure 8 旧任期 提交") → 命中 06:22、08:42、11:00 共 3 段转录与 1 条用户笔记。',
      paragraphs: [
        "这正是这节课最关键的安全边界，结合转录和你的笔记可以拆成三步看：",
        "1. <strong>问题起点</strong>（{{ts:382}}）：直觉上觉得「复制到超过半数就不会丢」，但在分区反复切换时，旧任期日志仍可能被更高任期的 Leader 覆盖（{{ts:522}}）。",
        "2. <strong>Raft 的解法</strong>（{{ts:660}}）：规定 Leader 只能对<strong>当前任期</strong>的日志做计数提交；一旦当前任期某条日志提交，它之前所有旧任期日志就因日志匹配性质被「间接锁定」。",
        "3. <strong>工程落地</strong>（{{ts:805}}）：新主当选后立刻追加一条 <code>no-op</code> 空日志，用来快速推进旧任期条目的提交。",
      ],
      plainForNote:
        "Figure 8 核心结论：\n1. 仅凭多数派计数直接提交旧任期日志仍可能被新 Leader 覆盖；\n2. Leader 只能通过计数提交当前任期日志，旧任期日志随其间接提交；\n3. 工程上用新主追加 no-op 日志加速推进提交。",
      anchorSec: 522,
    },
  ];

  const startersWithTranscript = [
    "梳理全片核心观点与关键时间线",
    "结合我的笔记查漏补缺，指出遗漏重点",
    "按本片核心内容出 3 道检验题",
  ];

  const startersNoTranscript = [
    "把我目前的零散时间点笔记整理成结构化提纲",
    "围绕这个主题补充核心概念与背景知识",
    "根据我的笔记内容出 3 道复习追问",
  ];

  return {
    formatTime,
    videoSlideSvg,
    videoEntry,
    audioEntry,
    quickTranscriptResponses,
    quickFrameResponses,
    chatHistory,
    initialChatMessages,
    startersWithTranscript,
    startersNoTranscript,
  };
})();

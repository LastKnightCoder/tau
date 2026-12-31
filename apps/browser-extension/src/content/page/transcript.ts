/**
 * 视频页字幕与章节提取（纯解析函数 + YouTube / B 站 / HTML5 <video> 适配）：
 * - 扩展内优先读取当前页面的官方/AI 字幕与章节点（复用浏览器登录态、零桌面依赖）；
 * - 汇总为带 [mm:ss] 标记的段落供 AI 对话使用，并提供按区间读取与关键词检索工具函数。
 */
import type { VideoCaptionCue, VideoChapter } from "@tau/shared/browser-companion";
import { detectVideoPlatform, formatTimestamp } from "../../shared/media";
import { findPrimaryVideo, isCaptionTrack } from "./media";

export interface VideoCaptionTrack {
  id: string;
  label: string;
  language: string;
  url: string;
  kind: "youtube" | "bilibili" | "vtt";
  isAuto?: boolean;
  nativeTrack?: TextTrack;
}

export interface ExtractedTranscript {
  language: string;
  cues: VideoCaptionCue[];
  chapters: VideoChapter[];
  tracks: VideoCaptionTrack[];
  selectedTrackIndex: number;
}

export interface TranscriptBlock {
  start: number;
  end: number;
  text: string;
}

const cleanCueText = (raw: string): string =>
  raw
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const decodeXmlEntities = (raw: string): string =>
  raw
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));

/** 从脚本或 HTML 文本中，按花括号配对提取指定标记后的 JSON 对象 */
export function extractJsonObjectAfter(source: string, marker: string): unknown {
  const idx = source.indexOf(marker);
  if (idx < 0) return null;
  const start = source.indexOf("{", idx + marker.length);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(source.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** 解析 YouTube timedtext fmt=json3 字幕 */
export function parseYouTubeJson3(raw: string): VideoCaptionCue[] {
  let data: {
    events?: Array<{
      tStartMs?: number;
      dDurationMs?: number;
      segs?: Array<{ utf8?: string }>;
    }>;
  };
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(data?.events)) return [];
  const cues: VideoCaptionCue[] = [];
  for (const event of data.events) {
    if (!Array.isArray(event.segs) || typeof event.tStartMs !== "number") continue;
    const text = cleanCueText(event.segs.map(seg => seg.utf8 ?? "").join(""));
    if (!text) continue;
    const start = Math.max(0, event.tStartMs / 1000);
    const dur =
      typeof event.dDurationMs === "number" && event.dDurationMs > 0 ? event.dDurationMs / 1000 : 2;
    cues.push({ start, end: start + dur, text });
  }
  return normalizeCues(cues);
}

/** 解析 YouTube timedtext XML 字幕（json3 不可用时的兜底） */
export function parseYouTubeXml(raw: string): VideoCaptionCue[] {
  const cues: VideoCaptionCue[] = [];
  const re = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw))) {
    const attrs = match[1];
    const startMatch = /\bstart="([\d.]+)"/i.exec(attrs);
    if (!startMatch) continue;
    const durMatch = /\bdur="([\d.]+)"/i.exec(attrs);
    const start = Number(startMatch[1]);
    const dur = durMatch ? Number(durMatch[1]) : 2;
    const text = decodeXmlEntities(match[2].replace(/<[^>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim();
    if (!Number.isFinite(start) || !text) continue;
    cues.push({
      start: Math.max(0, start),
      end: Math.max(0, start + (Number.isFinite(dur) && dur > 0 ? dur : 2)),
      text,
    });
  }
  return normalizeCues(cues);
}

/** 解析 B 站 JSON 字幕 */
export function parseBilibiliJson(raw: string): VideoCaptionCue[] {
  let data: { body?: Array<{ from?: number; to?: number; content?: string }> };
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(data?.body)) return [];
  const cues: VideoCaptionCue[] = [];
  for (const item of data.body) {
    if (typeof item.from !== "number" || typeof item.content !== "string") continue;
    const text = cleanCueText(item.content);
    if (!text) continue;
    const start = Math.max(0, item.from);
    const end = typeof item.to === "number" && item.to > start ? item.to : start + 2;
    cues.push({ start, end, text });
  }
  return normalizeCues(cues);
}

const parseVttTime = (raw: string): number | null => {
  const parts = raw.trim().replace(",", ".").split(":");
  if (parts.length < 2 || parts.length > 3) return null;
  const nums = parts.map(Number);
  if (nums.some(n => !Number.isFinite(n) || n < 0)) return null;
  return nums.length === 3 ? nums[0] * 3600 + nums[1] * 60 + nums[2] : nums[0] * 60 + nums[1];
};

/** 解析 WebVTT / SRT 字幕文本 */
export function parseWebVtt(raw: string): VideoCaptionCue[] {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const cues: VideoCaptionCue[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    const arrow = line.indexOf("-->");
    if (arrow < 0) continue;
    const start = parseVttTime(line.slice(0, arrow));
    const endToken =
      line
        .slice(arrow + 3)
        .trim()
        .split(/\s+/)[0] ?? "";
    const end = parseVttTime(endToken);
    if (start === null) continue;
    const textLines: string[] = [];
    while (i + 1 < lines.length && lines[i + 1].trim() !== "") {
      i += 1;
      textLines.push(lines[i].trim());
    }
    const text = cleanCueText(textLines.join(" "));
    if (!text) continue;
    cues.push({ start, end: end !== null && end > start ? end : start + 2, text });
  }
  return normalizeCues(cues);
}

function normalizeCues(cues: VideoCaptionCue[]): VideoCaptionCue[] {
  const sorted = [...cues].sort((a, b) => a.start - b.start);
  const out: VideoCaptionCue[] = [];
  for (const cue of sorted) {
    const prev = out.at(-1);
    if (prev && Math.abs(prev.start - cue.start) < 0.05 && prev.text === cue.text) continue;
    out.push(cue);
  }
  return out;
}

/** 从视频简介文本中提取章节列表（至少 2 条单调递增时间戳才视为章节） */
export function parseChaptersFromText(description: string): VideoChapter[] {
  if (!description.trim()) return [];
  const chapters: VideoChapter[] = [];
  const lineRe = /^\s*(?:\[)?(\d{1,2}:\d{2}(?::\d{2})?)(?:\])?\s*[-–—|·:]?\s+(.+?)\s*$/;
  for (const line of description.replace(/\r\n?/g, "\n").split("\n")) {
    const match = lineRe.exec(line);
    if (!match) continue;
    const seconds = parseVttTime(match[1]);
    const title = match[2].replace(/\s+/g, " ").trim();
    if (seconds === null || !title) continue;
    if (chapters.length > 0 && seconds <= chapters[chapters.length - 1].start) continue;
    chapters.push({ start: Math.floor(seconds), title: title.slice(0, 120) });
  }
  return chapters.length >= 2 ? chapters : [];
}

/** 将细粒度字幕按时间窗口合并成易读段落（供 AI 上下文与长视频阅读使用） */
export function mergeTranscriptBlocks(
  cues: readonly VideoCaptionCue[],
  windowSeconds = 45
): TranscriptBlock[] {
  if (!cues.length) return [];
  const blocks: TranscriptBlock[] = [];
  let current: TranscriptBlock | null = null;
  for (const cue of cues) {
    if (!current || cue.start - current.start >= windowSeconds) {
      if (current) blocks.push(current);
      current = { start: cue.start, end: cue.end, text: cue.text };
    } else {
      const joiner =
        /[\u4e00-\u9fff]$/.test(current.text) && /^[\u4e00-\u9fff]/.test(cue.text) ? "，" : " ";
      current.text = `${current.text}${joiner}${cue.text}`;
      current.end = Math.max(current.end, cue.end);
    }
  }
  if (current) blocks.push(current);
  return blocks;
}

/** 构造给 AI 对话使用的视频字幕上下文（带 [mm:ss] 时间戳标记） */
export function transcriptAsPrompt(
  cues: readonly VideoCaptionCue[],
  chapters: readonly VideoChapter[],
  maxChars = 52_000
): string {
  const sections: string[] = [];
  if (chapters.length > 0) {
    sections.push(
      `视频章节目录：\n${chapters
        .map(ch => `- [${formatTimestamp(ch.start)}] ${ch.title}`)
        .join("\n")}`
    );
  }
  const blocks = mergeTranscriptBlocks(cues, 45);
  const lines: string[] = [];
  let used = 0;
  for (const block of blocks) {
    const line = `[${formatTimestamp(block.start)}] ${block.text}`;
    if (used + line.length > maxChars) {
      lines.push(
        `（字幕较长，以上到 ${formatTimestamp(block.start)}；需要后文请调用 read_transcript 或 search_transcript）`
      );
      break;
    }
    lines.push(line);
    used += line.length + 2;
  }
  sections.push(`视频时间轴字幕：\n\n${lines.join("\n\n")}`);
  return sections.join("\n\n");
}

/** 按时间区间读取字幕（read_transcript 工具） */
export function readTranscriptRange(
  cues: readonly VideoCaptionCue[],
  fromSec = 0,
  toSec = fromSec + 300
): string {
  const start = Math.max(0, Number.isFinite(fromSec) ? fromSec : 0);
  const end = Math.max(
    start + 10,
    Number.isFinite(toSec) ? Math.min(toSec, start + 600) : start + 300
  );
  const picked = cues.filter(cue => cue.end >= start && cue.start <= end);
  if (!picked.length) return `在 ${formatTimestamp(start)}–${formatTimestamp(end)} 之间没有字幕。`;
  return picked.map(cue => `[${formatTimestamp(cue.start)}] ${cue.text}`).join("\n");
}

/** 在字幕中按关键词检索（search_transcript 工具） */
export function searchTranscript(
  cues: readonly VideoCaptionCue[],
  query: string,
  limit = 15
): string {
  const q = query.trim().toLowerCase();
  if (!q) return "请提供检索关键词。";
  const hits: string[] = [];
  for (let i = 0; i < cues.length && hits.length < limit; i += 1) {
    if (!cues[i].text.toLowerCase().includes(q)) continue;
    const prev = i > 0 ? cues[i - 1].text : "";
    const next = i + 1 < cues.length ? cues[i + 1].text : "";
    const snippet = [prev, cues[i].text, next].filter(Boolean).join(" ");
    hits.push(`[${formatTimestamp(cues[i].start)}] ${snippet}`);
  }
  return hits.length ? hits.join("\n\n") : `字幕中没有找到「${query.trim()}」。`;
}

/** 第一章之前的字幕单独保留，不虚构章节标题或改写起点。 */
export function groupTranscriptCues(
  cues: readonly VideoCaptionCue[],
  chapters: readonly VideoChapter[]
) {
  const groups: { chapter: VideoChapter | null; cues: VideoCaptionCue[] }[] = [];
  let index = 0;
  for (const cue of cues) {
    while (index < chapters.length && chapters[index].start <= cue.start) {
      groups.push({ chapter: chapters[index++], cues: [] });
    }
    if (!groups.length) groups.push({ chapter: null, cues: [] });
    groups[groups.length - 1].cues.push(cue);
  }
  for (; index < chapters.length; index++) groups.push({ chapter: chapters[index], cues: [] });
  return groups;
}

/** 导出带章节与时间戳的完整 Markdown 文稿 */
export function formatTranscriptMarkdown(
  title: string,
  url: string,
  cues: readonly VideoCaptionCue[],
  chapters: readonly VideoChapter[]
): string {
  const out: string[] = [];
  if (title.trim()) out.push(`# ${title.trim()}`);
  if (url.trim()) out.push(url.trim());
  for (const { chapter, cues: lines } of groupTranscriptCues(cues, chapters)) {
    if (chapter) out.push(`## [${formatTimestamp(chapter.start)}] ${chapter.title}`);
    if (lines.length) {
      out.push(lines.map(cue => `- \`${formatTimestamp(cue.start)}\` ${cue.text}`).join("\n"));
    }
  }
  return out.join("\n\n");
}

// ———————— 平台页内提取 ————————

function pickPreferredTrackIndex(tracks: readonly VideoCaptionTrack[]): number {
  if (!tracks.length) return -1;
  const preferredLangs = [
    ...(typeof navigator !== "undefined" ? (navigator.languages ?? [navigator.language]) : []),
    "zh",
    "en",
  ]
    .filter(Boolean)
    .map(lang => lang.toLowerCase().split("-")[0]);

  let bestIndex = 0;
  let bestScore = -1;
  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i];
    const langBase = track.language.toLowerCase().split("-")[0];
    const langRank = preferredLangs.indexOf(langBase);
    let score = track.isAuto ? 0 : 100;
    if (langRank >= 0) score += 50 - Math.min(langRank * 10, 40);
    if (score > bestScore) {
      bestScore = score;
      bestIndex = i;
    }
  }
  return bestIndex;
}

function getYouTubeVideoId(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname === "youtu.be") return parsed.pathname.slice(1).split("/")[0] || null;
    return (
      parsed.searchParams.get("v") ||
      parsed.pathname.match(/^\/(?:shorts|live)\/([^/?]+)/i)?.[1] ||
      null
    );
  } catch {
    return null;
  }
}

function readYouTubeScriptObjects(doc: Document): { player: unknown; initialData: unknown } {
  let player: unknown = null;
  let initialData: unknown = null;
  for (const script of doc.querySelectorAll("script")) {
    const text = script.textContent ?? "";
    if (!player && text.includes("ytInitialPlayerResponse")) {
      player = extractJsonObjectAfter(text, "ytInitialPlayerResponse");
    }
    if (!initialData && text.includes("ytInitialData")) {
      initialData = extractJsonObjectAfter(text, "ytInitialData");
    }
    if (player && initialData) break;
  }
  return { player, initialData };
}

function extractYouTubeChapters(player: unknown, initialData: unknown): VideoChapter[] {
  const chapters: VideoChapter[] = [];
  const walk = (node: unknown, depth = 0) => {
    if (!node || typeof node !== "object" || depth > 24) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    const obj = node as Record<string, unknown>;
    const renderer = (obj.chapterRenderer ?? obj.macroMarkersListItemRenderer) as
      | Record<string, unknown>
      | undefined;
    if (renderer && typeof renderer === "object") {
      const titleObj = renderer.title as
        | { simpleText?: string; runs?: Array<{ text?: string }> }
        | undefined;
      const title = titleObj?.simpleText || titleObj?.runs?.map(r => r.text ?? "").join("") || "";
      const ms = Number(renderer.timeRangeStartMillis);
      const timeDesc = (renderer.timeDescription as { simpleText?: string } | undefined)
        ?.simpleText;
      const start = Number.isFinite(ms)
        ? Math.floor(ms / 1000)
        : timeDesc
          ? parseVttTime(timeDesc)
          : null;
      if (title.trim() && start !== null && start >= 0) {
        if (!chapters.some(ch => ch.start === Math.floor(start))) {
          chapters.push({ start: Math.floor(start), title: title.trim().slice(0, 120) });
        }
      }
      return;
    }
    for (const value of Object.values(obj)) walk(value, depth + 1);
  };
  if (initialData) walk(initialData);
  if (chapters.length >= 2) return chapters.sort((a, b) => a.start - b.start);

  const description = (player as { videoDetails?: { shortDescription?: string } } | null)
    ?.videoDetails?.shortDescription;
  return description ? parseChaptersFromText(description) : [];
}

export async function fetchTrackCues(
  track: VideoCaptionTrack,
  fetchText: (url: string) => Promise<string>
): Promise<VideoCaptionCue[]> {
  if (track.kind === "youtube") {
    const jsonUrl = track.url.includes("fmt=")
      ? track.url.replace(/fmt=[^&]+/i, "fmt=json3")
      : `${track.url}${track.url.includes("?") ? "&" : "?"}fmt=json3`;
    const body = await fetchText(jsonUrl).catch(() => "");
    const parsed = body ? parseYouTubeJson3(body) : [];
    if (parsed.length) return parsed;
    const xmlBody = await fetchText(track.url).catch(() => "");
    return xmlBody ? parseYouTubeXml(xmlBody) : [];
  }
  if (track.kind === "bilibili") {
    const body = await fetchText(track.url);
    return parseBilibiliJson(body);
  }
  if (track.nativeTrack?.cues?.length) {
    const cues = Array.from(track.nativeTrack.cues, cue => ({
      start: Math.max(0, cue.startTime),
      end: Math.max(cue.startTime, cue.endTime),
      text: cleanCueText((cue as VTTCue).text ?? ""),
    })).filter(cue => cue.text);
    if (cues.length) return normalizeCues(cues);
  }
  if (!track.url) return [];
  const vttBody = await fetchText(track.url);
  return parseWebVtt(vttBody);
}

async function extractYouTubeTranscript(
  doc: Document,
  pageUrl: string,
  fetchText: (url: string) => Promise<string>
): Promise<ExtractedTranscript | null> {
  const videoId = getYouTubeVideoId(pageUrl);
  if (!videoId) return null;

  let { player, initialData } = readYouTubeScriptObjects(doc);
  const currentId = (player as { videoDetails?: { videoId?: string } } | null)?.videoDetails
    ?.videoId;
  if (!player || currentId !== videoId) {
    const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
    const html = await fetchText(watchUrl).catch(() => "");
    player = extractJsonObjectAfter(html, "ytInitialPlayerResponse");
    if (
      (player as { videoDetails?: { videoId?: string } } | null)?.videoDetails?.videoId !== videoId
    )
      return null;
    initialData = extractJsonObjectAfter(html, "ytInitialData");
  }

  const rawTracks = (
    player as {
      captions?: {
        playerCaptionsTracklistRenderer?: {
          captionTracks?: Array<{
            baseUrl?: string;
            languageCode?: string;
            kind?: string;
            name?: { simpleText?: string; runs?: Array<{ text?: string }> };
          }>;
        };
      };
    } | null
  )?.captions?.playerCaptionsTracklistRenderer?.captionTracks;

  const chapters = extractYouTubeChapters(player, initialData);
  const tracks: VideoCaptionTrack[] = (rawTracks ?? [])
    .filter(
      (t): t is typeof t & { baseUrl: string } =>
        typeof t.baseUrl === "string" && t.baseUrl.startsWith("http")
    )
    .map((t, idx) => ({
      id: `yt-${idx}-${t.languageCode ?? "und"}`,
      label:
        t.name?.simpleText ||
        t.name?.runs?.map(r => r.text ?? "").join("") ||
        t.languageCode ||
        `Track ${idx + 1}`,
      language: t.languageCode ?? "und",
      url: t.baseUrl,
      kind: "youtube" as const,
      isAuto: t.kind === "asr",
    }));

  if (!tracks.length) {
    return chapters.length
      ? { language: "", cues: [], chapters, tracks: [], selectedTrackIndex: -1 }
      : null;
  }

  const selectedTrackIndex = pickPreferredTrackIndex(tracks);
  const selected = tracks[selectedTrackIndex];
  const cues = await fetchTrackCues(selected, fetchText).catch(() => []);
  return {
    language: selected.language,
    cues,
    chapters,
    tracks,
    selectedTrackIndex,
  };
}

async function extractBilibiliTranscript(
  pageUrl: string,
  fetchText: (url: string) => Promise<string>
): Promise<ExtractedTranscript | null> {
  const parsed = new URL(pageUrl);
  const bvid = parsed.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/i)?.[1];
  if (!bvid) return null;
  const pageNum = Math.max(1, Number(parsed.searchParams.get("p") ?? "1") || 1);

  const viewRaw = await fetchText(
    `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`
  ).catch(() => "");
  if (!viewRaw) return null;
  let viewData: {
    data?: {
      cid?: number;
      desc?: string;
      pages?: Array<{ page?: number; cid?: number }>;
    };
  };
  try {
    viewData = JSON.parse(viewRaw);
  } catch {
    return null;
  }
  const cid = viewData.data?.pages?.find(item => item.page === pageNum)?.cid ?? viewData.data?.cid;
  if (!cid) return null;

  let playerData: {
    data?: {
      subtitle?: {
        subtitles?: Array<{
          lan?: string;
          lan_doc?: string;
          subtitle_url?: string;
          ai_status?: number;
        }>;
      };
      view_points?: Array<{ content?: string; from?: number }>;
    };
  } | null = null;

  for (const endpoint of [
    `https://api.bilibili.com/x/player/wbi/v2?bvid=${encodeURIComponent(bvid)}&cid=${cid}`,
    `https://api.bilibili.com/x/player/v2?bvid=${encodeURIComponent(bvid)}&cid=${cid}`,
  ]) {
    const raw = await fetchText(endpoint).catch(() => "");
    if (!raw) continue;
    try {
      const json = JSON.parse(raw);
      if (json?.data?.subtitle?.subtitles?.length || json?.data?.view_points?.length) {
        playerData = json;
        break;
      }
      if (!playerData && json?.data) playerData = json;
    } catch {
      // 尝试下一个端点
    }
  }

  const viewPoints = (playerData?.data?.view_points ?? [])
    .filter(
      (vp): vp is { from: number; content: string } =>
        typeof vp.from === "number" &&
        typeof vp.content === "string" &&
        vp.content.trim().length > 0
    )
    .map(vp => ({
      start: Math.max(0, Math.floor(vp.from)),
      title: vp.content.trim().slice(0, 120),
    }));
  const chapters =
    viewPoints.length >= 2
      ? viewPoints.sort((a, b) => a.start - b.start)
      : parseChaptersFromText(viewData.data?.desc ?? "");

  const rawSubs = playerData?.data?.subtitle?.subtitles ?? [];
  const tracks: VideoCaptionTrack[] = rawSubs
    .filter(
      (item): item is typeof item & { subtitle_url: string } =>
        typeof item.subtitle_url === "string" && item.subtitle_url.trim().length > 0
    )
    .map((item, idx) => {
      const rawUrl = item.subtitle_url.trim();
      const url = rawUrl.startsWith("//") ? `https:${rawUrl}` : rawUrl;
      return {
        id: `bili-${idx}-${item.lan ?? "zh"}`,
        label: item.lan_doc || item.lan || `字幕 ${idx + 1}`,
        language: item.lan || "zh",
        url,
        kind: "bilibili" as const,
        isAuto: Boolean(item.ai_status) || /^ai-/i.test(item.lan ?? ""),
      };
    });

  if (!tracks.length) {
    return chapters.length
      ? { language: "", cues: [], chapters, tracks: [], selectedTrackIndex: -1 }
      : null;
  }
  const selectedTrackIndex = pickPreferredTrackIndex(tracks);
  const selected = tracks[selectedTrackIndex];
  const cues = await fetchTrackCues(selected, fetchText).catch(() => []);
  return {
    language: selected.language,
    cues,
    chapters,
    tracks,
    selectedTrackIndex,
  };
}

/** 同一条轨道可能同时有已加载的原生字幕和可重新获取的 src。 */
export function htmlCaptionTracks(video: HTMLVideoElement): VideoCaptionTrack[] {
  const tracks: VideoCaptionTrack[] = [];
  const linked = new Set<TextTrack>();
  const add = (nativeTrack: TextTrack | undefined, element?: HTMLTrackElement) => {
    const url = element?.src && /^https?:\/\//i.test(element.src) ? element.src : "";
    if (!url && !nativeTrack?.cues?.length) return;
    const language = element?.srclang || nativeTrack?.language || "";
    tracks.push({
      id: `vtt-${tracks.length}-${language}`,
      label: element?.label || nativeTrack?.label || language || `Track ${tracks.length + 1}`,
      language,
      url,
      kind: "vtt",
      nativeTrack,
    });
  };
  for (const element of video.querySelectorAll("track")) {
    if (!["captions", "subtitles", ""].includes(element.kind ?? element.getAttribute("kind") ?? ""))
      continue;
    linked.add(element.track);
    add(element.track, element);
  }
  for (const track of Array.from(video.textTracks)) {
    if (!linked.has(track) && isCaptionTrack(track)) add(track);
  }
  return tracks;
}

async function extractHtml5TrackTranscript(
  doc: Document,
  fetchText: (url: string) => Promise<string>
): Promise<ExtractedTranscript | null> {
  const video = findPrimaryVideo(doc);
  if (!video) return null;

  const tracks = htmlCaptionTracks(video);
  if (!tracks.length) return null;
  const showing = tracks.findIndex(track => track.nativeTrack?.mode === "showing");
  const loaded = tracks.findIndex(track => track.nativeTrack?.cues?.length);
  const selectedTrackIndex =
    showing >= 0 ? showing : loaded >= 0 ? loaded : pickPreferredTrackIndex(tracks);
  const selected = tracks[selectedTrackIndex];
  const cues = await fetchTrackCues(selected, fetchText).catch(() => []);
  return {
    language: selected.language,
    cues,
    chapters: [],
    tracks,
    selectedTrackIndex,
  };
}

/** 尝试从当前视频网页提取字幕与章节 */
export async function extractPageTranscript(
  doc: Document,
  pageUrl: string,
  fetchText: (url: string) => Promise<string>
): Promise<ExtractedTranscript | null> {
  const platform = detectVideoPlatform(pageUrl);
  if (platform === "youtube") {
    const result = await extractYouTubeTranscript(doc, pageUrl, fetchText);
    if (result) return result;
  } else if (platform === "bilibili") {
    const result = await extractBilibiliTranscript(pageUrl, fetchText);
    if (result) return result;
  }
  return extractHtml5TrackTranscript(doc, fetchText);
}

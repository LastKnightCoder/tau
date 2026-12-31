import { afterEach, describe, expect, it, vi } from "vitest";
import { BackgroundBridge } from "../content/bridge";
import {
  extractJsonObjectAfter,
  formatTranscriptMarkdown,
  mergeTranscriptBlocks,
  parseBilibiliJson,
  parseChaptersFromText,
  parseWebVtt,
  parseYouTubeJson3,
  parseYouTubeXml,
  readTranscriptRange,
  searchTranscript,
  transcriptAsPrompt,
} from "../content/page/transcript";
import { getState, initialTranscript, setState } from "../content/state/store";
import { PageTranscript } from "../content/state/transcript";
import { linkCites, parseCitationTimestamp } from "../content/ui/Markdown";

describe("transcript parsers", () => {
  it("extracts balanced JSON objects ignoring braces inside strings", () => {
    const html = `var ytInitialPlayerResponse = {"videoDetails":{"title":"a } b { c","videoId":"abc123"},"ok":true}; var other = 1;`;
    expect(extractJsonObjectAfter(html, "ytInitialPlayerResponse")).toEqual({
      videoDetails: { title: "a } b { c", videoId: "abc123" },
      ok: true,
    });
    expect(extractJsonObjectAfter(html, "missingMarker")).toBeNull();
  });

  it("parses YouTube json3 and XML captions cleanly", () => {
    const json3 = JSON.stringify({
      events: [
        { tStartMs: 12000, dDurationMs: 3500, segs: [{ utf8: "Hello " }, { utf8: "world\n" }] },
        { tStartMs: 16000, dDurationMs: 2000, segs: [{ utf8: "   " }] },
      ],
    });
    expect(parseYouTubeJson3(json3)).toEqual([{ start: 12, end: 15.5, text: "Hello world" }]);

    const xml = `<transcript><text start="4.5" dur="2.5">KV &amp; Cache &lt;10x&gt;</text></transcript>`;
    expect(parseYouTubeXml(xml)).toEqual([{ start: 4.5, end: 7, text: "KV & Cache <10x>" }]);
  });

  it("parses Bilibili JSON and WebVTT captions", () => {
    const bili = JSON.stringify({
      body: [
        { from: 5.2, to: 8.1, content: "开启 WAL 模式" },
        { from: 9, to: 12, content: "  " },
      ],
    });
    expect(parseBilibiliJson(bili)).toEqual([{ start: 5.2, end: 8.1, text: "开启 WAL 模式" }]);

    const vtt = `WEBVTT

00:01:02.500 --> 00:01:05.000
First line
second line

00:02:00.000 --> 00:02:03.000
<i>Styled</i> cue`;
    expect(parseWebVtt(vtt)).toEqual([
      { start: 62.5, end: 65, text: "First line second line" },
      { start: 120, end: 123, text: "Styled cue" },
    ]);
  });

  it("parses monotonically increasing chapters from descriptions and ignores single timestamps", () => {
    expect(parseChaptersFromText("Check 04:12 for details")).toEqual([]);
    expect(
      parseChaptersFromText("00:00 Intro\n04:12 - Prefill vs Decode\n01:05:00 Summary")
    ).toEqual([
      { start: 0, title: "Intro" },
      { start: 252, title: "Prefill vs Decode" },
      { start: 3900, title: "Summary" },
    ]);
  });

  it("章节从中途开始时导出保留片头和章界字幕，按时间顺序且不重复", () => {
    const markdown = formatTranscriptMarkdown(
      "",
      "",
      [
        { start: 1, end: 8, text: "片头句" },
        { start: 8, end: 11, text: "开场句" },
        { start: 12, end: 13, text: "收尾句" },
      ],
      [
        { start: 6, title: "序章" },
        { start: 12, title: "尾声" },
      ]
    );
    expect(markdown.match(/片头句|开场句|收尾句/g)).toEqual(["片头句", "开场句", "收尾句"]);
  });

  it("merges cues into prompt blocks and supports range/search queries", () => {
    const cues = [
      { start: 0, end: 10, text: "Intro part one" },
      { start: 20, end: 30, text: "Intro part two" },
      { start: 65, end: 75, text: "KV cache saves compute" },
    ];
    expect(mergeTranscriptBlocks(cues, 45)).toEqual([
      { start: 0, end: 30, text: "Intro part one Intro part two" },
      { start: 65, end: 75, text: "KV cache saves compute" },
    ]);
    expect(readTranscriptRange(cues, 50, 90)).toContain("[01:05] KV cache saves compute");
    expect(searchTranscript(cues, "kv cache")).toContain("[01:05]");
    expect(transcriptAsPrompt(cues, [{ start: 0, title: "Intro" }])).toContain("[00:00] Intro");
    expect(formatTranscriptMarkdown("Demo", "https://example.com/v", cues, [])).toContain(
      "- `01:05` KV cache saves compute"
    );
  });
});

describe("网页视频字幕", () => {
  const vtt = (text: string) => `WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n${text}`;
  const visible = new DOMRect(10, 10, 400, 225);
  let page: PageTranscript;

  function setup(fetchText: (url: string) => Promise<string>) {
    const bridge = new BackgroundBridge({
      onStatus: vi.fn(),
      onNotify: vi.fn(),
      onPageTool: vi.fn(),
      onToggle: vi.fn(),
    });
    vi.spyOn(bridge, "call").mockImplementation(async (method, params) => {
      if (method !== "video.fetchText" || !params || !("url" in params))
        throw new Error(`未预期的请求 ${method}`);
      return fetchText(params.url);
    });
    page = new PageTranscript(bridge);
    page.setPage(location.href);
    const video = document.createElement("video");
    video.controls = true;
    video.src = "https://example.com/lesson.mp4";
    video.getBoundingClientRect = () => visible;
    document.body.append(video);
    return video;
  }

  afterEach(() => {
    page.dispose();
    document.body.replaceChildren();
    setState({ transcript: initialTranscript(), panelOpen: false, tab: "chat" });
  });

  it("已加载的隐藏播放器不触发字幕，出现后补入的字幕轨自动加载，移除视频即清空", async () => {
    const video = setup(async () => vtt("动态字幕"));
    Object.defineProperty(video, "readyState", { value: 4 });
    video.getBoundingClientRect = () => new DOMRect();
    setState({ panelOpen: true });
    page.refreshVideoPresence();
    expect(getState().transcript.hasVideo).toBe(false);

    video.getBoundingClientRect = () => visible;
    page.refreshVideoPresence();
    await vi.waitFor(() => expect(getState().transcript.status).toBe("empty"));
    video.innerHTML = '<track kind="subtitles" srclang="zh" src="https://example.com/zh.vtt">';
    page.refreshVideoPresence();
    await vi.waitFor(() => expect(getState().transcript.cues[0]?.text).toBe("动态字幕"));
    setState({ tab: "transcript" });
    video.remove();
    page.refreshVideoPresence();
    expect(getState()).toMatchObject({
      tab: "chat",
      transcript: { hasVideo: false, cues: [], tracks: [] },
    });
  });

  it("同一播放器换源，旧视频迟到的字幕不会覆盖新字幕", async () => {
    const pending = Promise.withResolvers<string>();
    const started = Promise.withResolvers<void>();
    const video = setup(async url => {
      if (url.endsWith("next.vtt")) return vtt("新字幕");
      started.resolve();
      return pending.promise;
    });
    const track = document.createElement("track");
    track.kind = "subtitles";
    track.src = "https://example.com/old.vtt";
    video.append(track);
    const loading = page.load();
    await started.promise;
    setState({ panelOpen: true });
    video.src = "https://example.com/next.mp4";
    track.src = "https://example.com/next.vtt";
    page.refreshVideoPresence();
    await vi.waitFor(() => expect(getState().transcript.cues[0]?.text).toBe("新字幕"));
    pending.resolve(vtt("旧字幕"));
    await loading;
    expect(getState().transcript.cues.map(cue => cue.text)).toEqual(["新字幕"]);
  });

  it("默认字幕已载入时仍能切换另一轨，快速切回后迟到的译文不替换原文", async () => {
    const pending = Promise.withResolvers<string>();
    const video = setup(async url => (url.endsWith("zh.vtt") ? pending.promise : vtt("Original")));
    video.innerHTML = `
      <track kind="subtitles" srclang="en" src="https://example.com/en.vtt" default>
      <track kind="subtitles" srclang="zh" src="https://example.com/zh.vtt">`;
    const tracks = [...video.querySelectorAll("track")].map(el => {
      const track = {
        kind: el.kind,
        language: el.srclang,
        mode: el.default ? "showing" : "disabled",
        cues: el.default ? [{ startTime: 1, endTime: 3, text: "Original" }] : null,
      };
      Object.defineProperty(el, "track", { value: track });
      return track;
    });
    Object.defineProperty(video, "textTracks", { value: tracks });
    await page.load();
    const languages = getState().transcript.tracks.map(track => track.language);
    expect(languages.toSorted()).toEqual(["en", "zh"]);
    expect(getState().transcript.cues[0].text).toBe("Original");
    const switching = page.selectTrack(languages.indexOf("zh"));
    await page.selectTrack(languages.indexOf("en"));
    pending.resolve(vtt("迟到的译文"));
    await switching;
    expect(getState().transcript.cues.map(cue => cue.text)).toEqual(["Original"]);
    await page.selectTrack(languages.indexOf("zh"));
    expect(getState().transcript.cues.map(cue => cue.text)).toEqual(["迟到的译文"]);
  });
});

describe("timestamp citation linking", () => {
  it("converts [mm:ss] and [h:mm:ss] citations to seek links without breaking markdown links", () => {
    expect(parseCitationTimestamp("04:12")).toBe(252);
    expect(parseCitationTimestamp("1:05:02")).toBe(3902);
    expect(parseCitationTimestamp("04:75")).toBeNull();

    const linked = linkCites(
      "见 [04:12] 和 [1:02:03] 以及段落 [2]，保留已有链接 [04:12](https://example.com)"
    );
    expect(linked).toBe(
      "见 [04:12](#tau-ts-252) 和 [1:02:03](#tau-ts-3723) 以及段落 [2](#tau-cite-2)，保留已有链接 [04:12](https://example.com)"
    );
  });
});

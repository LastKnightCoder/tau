import { COMPANION_METHODS, type VideoCaptionsResult } from "@tau/shared/browser-companion";
import { hostSupportsMethod } from "../../shared/compat";
import { detectVideoPlatform } from "../../shared/media";
import { pageKeyOf } from "../../shared/messages";
import type { BackgroundBridge } from "../bridge";
import { findPrimaryVideo } from "../page/media";
import {
  extractPageTranscript,
  fetchTrackCues,
  htmlCaptionTracks,
  type VideoCaptionTrack,
} from "../page/transcript";
import { getState, initialTranscript, patchTranscript, setState } from "./store";

export class PageTranscript {
  private url = "";
  private video: HTMLVideoElement | null = null;
  private source = "";
  private nativeTracks: { track?: TextTrack; loaded: boolean }[] = [];
  private stream: HTMLVideoElement["srcObject"] = null;
  private version = 0;
  private loading: Promise<void> | null = null;
  private tracks: VideoCaptionTrack[] = [];
  private pollTimer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly bridge: BackgroundBridge) {}

  setPage(url: string): void {
    this.url = url;
    this.refreshVideoPresence();
  }

  dispose(): void {
    this.version++;
    this.loading = null;
    this.tracks = [];
    this.nativeTracks = [];
    this.video = null;
    this.stream = null;
    this.stopPolling();
  }

  /** SPA 可复用同一个 video，也可在面板已打开后才挂载字幕轨。 */
  private syncSource(): boolean {
    const video = findPrimaryVideo(document);
    const stream = video?.srcObject ?? null;
    const htmlTracks = video ? htmlCaptionTracks(video) : [];
    const nativeTracks = htmlTracks.map(({ nativeTrack }) => ({
      track: nativeTrack,
      loaded: Boolean(nativeTrack?.cues?.length),
    }));
    const source = JSON.stringify([
      pageKeyOf(this.url),
      video?.src,
      video?.currentSrc,
      htmlTracks.map(track => [track.url, track.language, track.label]),
    ]);
    const currentTime =
      video && Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0;
    const duration = video && Number.isFinite(video.duration) ? Math.max(0, video.duration) : 0;
    const { transcript, tab } = getState();
    const previousTracks = this.nativeTracks;
    this.nativeTracks = nativeTracks;
    const sameTracks = nativeTracks.every(
      ({ track }, index) => track === previousTracks[index]?.track
    );
    const samePlayer = this.video === video && this.source === source && this.stream === stream;
    // 原生字幕可在后台取轨失败后才就绪，优先恢复用户已选的语言。
    const selected = transcript.selectedTrackIndex;
    const newlyLoaded = nativeTracks.findIndex(
      ({ loaded }, index) =>
        loaded && !previousTracks[index]?.loaded && (selected < 0 || selected === index)
    );
    const recoverTrack = !transcript.cues.length && newlyLoaded >= 0;
    if (samePlayer && sameTracks && (!recoverTrack || selected >= 0)) {
      if (recoverTrack && this.tracks[selected]?.kind === "vtt") void this.readTrack(selected);
      if (transcript.currentTime !== currentTime || transcript.duration !== duration) {
        patchTranscript({ currentTime, duration });
      }
      return false;
    }

    this.video = video;
    this.stream = stream;
    this.source = source;
    this.version++;
    this.loading = null;
    this.tracks = [];
    const hasVideo = Boolean(video || detectVideoPlatform(this.url));
    setState({
      transcript: { ...initialTranscript(), hasVideo, currentTime, duration },
      ...(!hasVideo && tab === "transcript" ? { tab: "chat" as const } : {}),
    });
    return true;
  }

  refreshVideoPresence(): void {
    if (pageKeyOf(location.href) !== pageKeyOf(this.url)) return;
    if (this.syncSource() && getState().panelOpen && getState().transcript.hasVideo) {
      void this.load();
    }
  }

  startPolling(): void {
    if (this.pollTimer !== undefined) return;
    this.pollTimer = setInterval(() => this.refreshVideoPresence(), 600);
  }

  stopPolling(): void {
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private isCurrent(version: number): boolean {
    if (version !== this.version) return false;
    if (pageKeyOf(location.href) !== pageKeyOf(this.url)) {
      // 地址轮询前跳走又返回时，下次检测仍需发起新请求。
      this.version++;
      this.source = "";
      this.loading = null;
      this.tracks = [];
      patchTranscript({ ...initialTranscript(), hasVideo: getState().transcript.hasVideo });
      return false;
    }
    this.refreshVideoPresence();
    return version === this.version;
  }

  private fetchText = (url: string) => this.bridge.call("video.fetchText", { url });

  async load(force = false): Promise<void> {
    this.syncSource();
    const current = getState().transcript;
    if (!current.hasVideo) return;
    if (!force && this.loading) return this.loading;
    if (!force && (current.status === "ready" || current.status === "loading")) return;

    const task = this.loadSource(++this.version);
    this.loading = task;
    try {
      await task;
    } finally {
      if (this.loading === task) this.loading = null;
    }
  }

  private async loadSource(version: number): Promise<void> {
    patchTranscript({ status: "loading", error: null });
    const url = this.url || location.href;
    try {
      const page = await extractPageTranscript(document, url, this.fetchText).catch(() => null);
      if (!this.isCurrent(version)) return;
      let desktop: VideoCaptionsResult | null = null;
      const { status } = getState();
      if (
        !page?.cues.length &&
        status.state === "ready" &&
        hostSupportsMethod(status, COMPANION_METHODS.videoCaptions)
      ) {
        desktop = await this.bridge
          .rpc<VideoCaptionsResult | null>(COMPANION_METHODS.videoCaptions, { url: pageKeyOf(url) })
          .catch(() => null);
        if (!this.isCurrent(version)) return;
      }
      const fromDesktop = Boolean(desktop?.segments.length);
      const cues = desktop?.segments.length ? desktop.segments : (page?.cues ?? []);
      this.tracks = fromDesktop ? [] : (page?.tracks ?? []);
      patchTranscript({
        status: cues.length ? "ready" : "empty",
        source: fromDesktop ? "desktop" : cues.length ? "page" : null,
        language: fromDesktop ? (desktop?.language ?? "") : (page?.language ?? ""),
        cues,
        chapters: desktop?.chapters?.length ? desktop.chapters : (page?.chapters ?? []),
        tracks: this.tracks.map(({ id, label, language, isAuto }) => ({
          id,
          label,
          language,
          isAuto,
        })),
        selectedTrackIndex: fromDesktop ? -1 : (page?.selectedTrackIndex ?? -1),
        error: null,
      });
    } catch (error) {
      if (this.isCurrent(version)) {
        patchTranscript({
          status: "error",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  async selectTrack(index: number): Promise<void> {
    this.refreshVideoPresence();
    return this.readTrack(index);
  }

  private async readTrack(index: number): Promise<void> {
    const track = this.tracks[index];
    if (!track) return;
    const version = ++this.version;
    patchTranscript({ status: "loading", selectedTrackIndex: index, cues: [], error: null });
    try {
      const cues = await fetchTrackCues(track, this.fetchText);
      if (!this.isCurrent(version)) return;
      patchTranscript({
        status: cues.length ? "ready" : "empty",
        source: cues.length ? "page" : null,
        language: track.language,
        cues,
      });
    } catch (error) {
      if (this.isCurrent(version)) {
        patchTranscript({
          status: "error",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}

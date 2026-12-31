import { formatTimestampSec } from "../../services/mediaTime";
import { observeMobileLifecycle } from "../../services/mobile-lifecycle";
import { mediaT, useMediaI18n } from "./i18n";
import {
  activeDatabase,
  prepareLibraryReplacement,
  closeBeforeLibraryReplacement,
} from "../../services/database-runtime";
import {
  captureContentWriteContext,
  assertContentWriteContext,
  type ContentWriteContext,
} from "../../services/content-write-context";
import {
  lazy,
  Suspense,
  useSyncExternalStore,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import {
  AlignLeft,
  Sparkles,
  Captions,
  ChevronDown,
  ChevronLeft,
  FastForward,
  Loader2,
  Maximize,
  Mic,
  Minimize,
  Pause,
  Play,
  Plus,
  RotateCcw,
  RotateCw,
  Square,
  Undo2,
  Volume1,
  Volume2,
  VolumeX,
} from "lucide-react";
import { AppContext } from "../../app/AppContext";
import type { VideoRef } from "@tau/plugins";
import { VideoQualityMenu } from "@tau/shared/src/components/MediaPlayer/MediaControls";
import { useVideoPlaybackSession } from "@tau/shared/src/components/MediaPlayer/useVideoPlaybackSession";
import { dashCodecs } from "@tau/shared/video-stream";
import { useDashSource } from "@tau/shared/src/components/MediaPlayer/useDashSource";
import {
  useVideoDownload,
  useVideoCachePresence,
} from "@tau/shared/src/components/MediaPlayer/videoDownloads";
import {
  mobileVideoDownloads,
  openMobileDash,
  saveVideo,
  supportsVideoCache,
} from "../../services/videoDownloads";
import { isHlsSource, useHlsSource } from "@tau/shared";
import type { VideoPlaybackSource } from "@tau/plugins";
import type { MediaNoteKind, TranscriptSegmentItem } from "../../services/mediaNotes";
import {
  getMediaAudioPeaks,
  prepareMediaSource,
  getMediaCacheStatus,
  releaseMediaCache,
  removeMediaCache,
  type PlaybackStream,
  openMediaStream,
  checkMediaStreamHealth,
  closeMediaStream,
} from "../../services/mediaNotes";
import * as tauri from "../../services/tauri";
import {
  cancelRecording,
  discardRecording,
  pendingRecordings,
  recoverRecording,
  pauseRecording,
  recordingDocumentKey,
  resumeRecording,
  startRecording,
  stopRecording,
} from "../../services/recording";
import { useMobilePlugins } from "../../app/plugins/context";
import {
  coverGradientForKey,
  currentChapters,
  extractPluginProviderId,
  extractPluginRef,
  formatMediaDuration,
} from "./model";
import { useMediaCover, useMediaNoteDetailQuery, useMediaNoteMutations } from "./queries";
import { useVideoFullscreen } from "./useVideoFullscreen";
import { registerActiveMediaPlayer } from "./editor/videoRefExtensions";
import { MediaNoteEditor, type MediaNoteEditorHandle } from "./components/MediaNoteEditor";
import { MediaTranscriptView } from "./components/MediaTranscriptView";
import { RemoteMediaRelinkDialog } from "./components/RemoteMediaRelinkDialog";
import { MediaDetailMetaPill, MediaMetaSheet } from "./components/MediaMetaSheet";
import { PageHeader, PageHeaderButton, PageHeaderTextButton } from "../../components/PageHeader";
import MobileConfirmDialog from "../../components/MobileConfirmDialog";
import { useKeyboardViewport } from "../../components/KeyboardViewportProvider";
import { useWindowClass } from "../../router/windowClass";
import { useOptionalPageInstanceContext } from "../../router/pageLifecycle";
import { BottomSheet } from "../../components/BottomSheet";
import { useLinkedChatState } from "../../hooks/useLinkedChatState";
import type { ChatInput } from "../../services/aiChat/chatController";
import { mediaChatInput } from "./mediaChatInput";
import { useFrameCapture } from "./useFrameCapture";
import { toast } from "../../components/toast";
import { RESOURCE_REFERENCE_PREFIX } from "@tau/db-schema/replication";

const MediaChat = __TAU_MOBILE_AI_ENABLED__ ? lazy(() => import("./components/MediaChat")) : null;

interface MediaNoteDetailPageProps {
  kind: MediaNoteKind;
  id: number;
  startRecording?: boolean;
  initialTimeSec?: number;
  onBack: () => void;
  onOpenProject: (projectId: number) => void;
}

type PlaybackPrepState =
  | { status: "idle" }
  | { status: "loading"; label: string; percent?: number }
  | { status: "ready"; src: string; localPath?: string; hls?: boolean; proxied?: boolean }
  | { status: "error"; message: string };

function asVideoStream(
  playback: Extract<VideoPlaybackSource, { kind: "stream" | "hls" }>
): PlaybackStream {
  return {
    url: playback.stream.url,
    headers: playback.stream.headers,
    kind: playback.kind,
    mimeType: playback.kind === "stream" ? playback.mimeType : undefined,
    expiresAt: playback.expiresAt,
  };
}

const SPEED_STEPS = [1, 1.25, 1.5, 2, 0.75] as const;
const VIDEO_LONG_PRESS_DELAY_MS = 380;
const VIDEO_DRAG_THRESHOLD_PX = 10;
const VIDEO_SWIPE_MAX_SECONDS = 120;
const VIDEO_SUPPRESS_CLICK_MS = 350;
const VIDEO_VOLUME_HUD_HIDE_MS = 700;
// Android WebView 会给没有 poster 的视频填入系统播放图标。
const EMPTY_VIDEO_POSTER = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>';

async function resolvePlayableLocalUrl(
  rawPath: string
): Promise<{ src: string; localPath?: string }> {
  const trimmed = rawPath.trim();
  if (!trimmed) return { src: "" };
  if (/^https?:\/\//i.test(trimmed) || /^(blob:|data:|asset:|tauri:)/i.test(trimmed)) {
    return { src: trimmed };
  }
  let localPath = trimmed;
  if (trimmed.startsWith(RESOURCE_REFERENCE_PREFIX)) {
    // 移动端同步资源会自动按需从云端下载，无需用户手动点拉取
    localPath = await tauri.resolveLibraryResource(trimmed);
  }
  return {
    src: convertFileSrc(localPath),
    localPath,
  };
}

export function MediaNoteDetailPage(props: MediaNoteDetailPageProps) {
  useMediaI18n();
  const { kind, id, initialTimeSec, onBack, onOpenProject } = props;
  const windowClass = useWindowClass();
  const isWideTwoCol = windowClass === "wide";
  const keyboard = useKeyboardViewport();
  const runtime = useMobilePlugins();
  const pageContext = useOptionalPageInstanceContext();

  const {
    data: detail,
    isLoading,
    error: detailError,
    refetch,
  } = useMediaNoteDetailQuery(kind, id);
  const mutations = useMediaNoteMutations();

  const [activeSubTab, setActiveSubTab] = useState<"notes" | "transcript" | "ai">("notes");
  const chatState = useLinkedChatState(
    JSON.stringify([activeDatabase(), kind, id, detail?.entry.createTime])
  );
  const [includeNote, setIncludeNote] = useState(true);
  const [activeNoteTabId, setActiveNoteTabId] = useState<number>(0);
  const [noteSaving, setNoteSaving] = useState(false);
  const [activeNoteTitleDraft, setActiveNoteTitleDraft] = useState<
    { id: number; title: string } | undefined
  >(undefined);
  const [metaSheetOpen, setMetaSheetOpen] = useState(false);
  const [relinkTarget, setRelinkTarget] = useState<string>();
  const closeRelink = useCallback(() => setRelinkTarget(undefined), []);

  // 播放状态
  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const [videoFrameReady, setVideoFrameReady] = useState(false);
  const [videoRatio, setVideoRatio] = useState<number>();
  const editorHandleRef = useRef<MediaNoteEditorHandle | null>(null);
  const [prep, setPrep] = useState<PlaybackPrepState>({ status: "idle" });
  const [playing, setPlaying] = useState(false);
  const [currentTimeSec, setCurrentTimeSec] = useState(0);
  const [durationSec, setDurationSec] = useState(0);
  const [speedIndex, setSpeedIndex] = useState(0);
  const [ccEnabled, setCcEnabled] = useState(true);
  const [skipSilence, setSkipSilence] = useState(false);
  const [videoVolume, setVideoVolume] = useState(1);
  const [volumeHudVisible, setVolumeHudVisible] = useState(false);
  const [longPressSpeed, setLongPressSpeed] = useState<number | null>(null);
  const [audioPeaks, setAudioPeaks] = useState<number[]>([]);
  const [noteMarkerSecs, setNoteMarkerSecs] = useState<number[]>([]);
  const [fetchingCaptions, setFetchingCaptions] = useState(false);
  const [autoCompletedBanner, setAutoCompletedBanner] = useState(false);

  // 画面横滑和进度条共用预览，松手后才提交播放位置。
  const scrubPointerRef = useRef<number | null>(null);
  const [scrub, setScrub] = useState<{ time: number; swipeStart?: number } | null>(null);
  const [qualityOpen, setQualityOpen] = useState(false);
  const videoScreen = useVideoFullscreen(
    kind === "video" && !!detail?.entry && pageContext?.phase !== "paused",
    videoRatio,
    playing,
    scrub !== null || qualityOpen
  );
  const { fullscreen, controlsHidden, rotation } = videoScreen;

  // 单段录音状态
  const [recordingId, setRecordingId] = useState<string | null>(null);
  const [recordingPaused, setRecordingPaused] = useState(false);
  const [recordingElapsedMs, setRecordingElapsedMs] = useState(0);
  const [recordingLevels, setRecordingLevels] = useState<number[]>([]);
  const [discardRecordingOpen, setDiscardRecordingOpen] = useState(false);
  const [discardingRecording, setDiscardingRecording] = useState(false);
  const autoStartTriggeredRef = useRef(false);
  const recordingIdRef = useRef<string | null>(null);
  const finishWhenReady = useRef(false);
  const recordingBusy = useRef(false);
  const [recordingStage, setRecordingStage] = useState<"idle" | "starting" | "saving" | "recover">(
    "idle"
  );
  const session = useRef<{
    context: Awaited<ReturnType<typeof captureContentWriteContext>>;
    document: string;
    id: string;
  } | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    const unregister = prepareLibraryReplacement(activeDatabase(), async () => {
      const check = () => {
        if (recordingBusy.current || recordingIdRef.current) throw new Error(mediaT("record.busy"));
      };
      check();
      return check;
    });
    return () => {
      mounted.current = false;
      unregister();
      const active = recordingIdRef.current;
      if (active && !recordingBusy.current) {
        recordingIdRef.current = null;
        void stopRecording(active).catch(() => undefined);
      }
    };
  }, []);

  const currentTimeRef = useRef(0);
  currentTimeRef.current = currentTimeSec;
  const initialSeekDoneRef = useRef(false);
  const resume = useRef<{ key: string; time: number; playing: boolean } | null>(null);

  const entry = detail?.entry;
  const coverUrl = useMediaCover(kind === "video" ? entry?.coverPath : undefined);
  const [source, setSource] = useState<Awaited<ReturnType<typeof prepareMediaSource>>>();
  const stamp = useMemo(
    () =>
      source && entry
        ? {
            source,
            origin: {
              title: entry.title,
              ...(entry.sourceKind === "remote" ||
              (entry.sourceKind === "plugin" && /^https?:/.test(entry.sourcePath))
                ? { url: entry.sourcePath }
                : {}),
            },
          }
        : undefined,
    [source, entry?.title, entry?.sourceKind, entry?.sourcePath]
  );
  useEffect(() => {
    if (!entry) return;
    let active = true;
    setSource(undefined);
    void prepareMediaSource(entry)
      .then(source => {
        if (active) setSource(source);
      })
      .catch(() => {
        if (active) toast({ type: "error", text: mediaT("source.unavailable") });
      });
    return () => {
      active = false;
    };
  }, [entry?.key, entry?.createTime]);
  const noteItems = useMemo(() => detail?.noteItems ?? [], [detail?.noteItems]);
  const [pinnedTab, setPinnedTab] = useState<(typeof noteItems)[number]>();
  const missingTab =
    pinnedTab &&
    activeNoteTabId === pinnedTab.id &&
    !noteItems.some(item => item.id === pinnedTab.id);

  const segments = detail?.transcriptSegments ?? [];
  const chapters = useMemo(
    () => currentChapters(detail),
    [detail?.insights, detail?.transcriptSegments]
  );
  const speakers = detail?.speakers ?? {};

  const hlsEnabled =
    kind === "video" && prep.status === "ready" && Boolean(prep.hls || isHlsSource(prep.src));

  useEffect(() => {
    const selected = noteItems.find(item => item.id === activeNoteTabId);
    if (selected) {
      setPinnedTab(selected);
      return;
    }
    let active = true;
    const selectFirst = () => {
      if (active) {
        setPinnedTab(noteItems[0]);
        setActiveNoteTabId(noteItems[0]?.id ?? 0);
      }
    };
    if (missingTab && editorHandleRef.current)
      void editorHandleRef.current.flush().then(saved => {
        if (saved) selectFirst();
      });
    else selectFirst();
    return () => {
      active = false;
    };
  }, [noteItems, activeNoteTabId, missingTab]);

  useEffect(() => {
    if (!entry) return;
    if (entry.durationMs && entry.durationMs > 0) {
      setDurationSec(prev => (prev > 0 ? prev : entry.durationMs! / 1000));
    }
    if (!initialSeekDoneRef.current) {
      const targetSec =
        typeof initialTimeSec === "number" && initialTimeSec >= 0
          ? initialTimeSec
          : entry.lastPositionMs > 0
            ? entry.lastPositionMs / 1000
            : 0;
      setCurrentTimeSec(targetSec);
    }
  }, [entry, initialTimeSec]);

  const pluginProviderId = useMemo(
    () => (entry ? extractPluginProviderId(kind, detail?.metaInfo) : null),
    [entry, kind, detail?.metaInfo]
  );

  const registry = runtime?.[kind];
  const registration = useSyncExternalStore(
    cb => registry?.onChange(cb) ?? (() => {}),
    () => (pluginProviderId ? registry?.getRegistration(pluginProviderId) : undefined)
  );
  const hlsLoaderEnabled = hlsEnabled && registration?.context.environment.platform !== "ios";
  useHlsSource(videoEl, prep.status === "ready" ? prep.src : undefined, hlsLoaderEnabled);
  const dashEnabled = useDashSource(videoEl, prep.status === "ready" ? prep.src : undefined);
  const canFetchCaptions = Boolean(registration);
  const captionRequest = useRef<AbortController | null>(null);
  useEffect(
    () => () => captionRequest.current?.abort(),
    [registration, detail?.revision.sourceHash, pageContext?.phase]
  );

  // 只有第一次起播或主动下载才会创建离线任务。
  const [prepNonce, setPrepNonce] = useState(0);
  const sourceKey = entry?.key + "|" + detail?.revision.sourceHash;
  const automatic =
    useContext(AppContext)?.syncSettings?.safeSetting?.misc?.video?.autoCacheOnPlay === true;
  const libraryVideo = activeDatabase() + "|" + sourceKey;
  const remoteIdentity =
    entry?.sourceKind === "remote"
      ? JSON.stringify([activeDatabase(), entry.key, entry.createTime])
      : undefined;
  const remoteSource =
    remoteIdentity &&
    !String(detailError).includes("MEDIA_NOT_FOUND") &&
    pageContext?.phase !== "paused"
      ? remoteIdentity + "|" + sourceKey
      : undefined;
  useEffect(() => {
    if (relinkTarget && relinkTarget !== remoteSource) closeRelink();
  }, [relinkTarget, remoteSource, closeRelink]);
  const openRelink = remoteSource
    ? () => {
        videoScreen.exit();
        setRelinkTarget(remoteSource);
      }
    : undefined;
  const previousRemote = useRef<{ identity: string; sourceKey: string } | undefined>(undefined);
  const stopPlayback = useRef<(() => void) | undefined>(undefined);
  const quality = useVideoPlaybackSession<VideoRef>(
    kind === "video" && (!pluginProviderId || registration)
      ? libraryVideo + "|" + (pluginProviderId ?? "")
      : undefined,
    async signal =>
      runtime && pluginProviderId
        ? runtime.video.getQualities(
            pluginProviderId,
            extractPluginRef("video", detail?.metaInfo),
            signal,
            dashCodecs()
          )
        : [],
    () => toast({ type: "error", text: mediaT("quality.failed") }),
    () => {
      stopPlayback.current?.();
      setPrep({ status: "error", message: mediaT("load.failed") });
    }
  );
  const { target: qualityTarget, menu: qualityMenu, failed: qualityFailed } = quality;
  const playbackRef = qualityTarget.choice?.ref;
  const downloadKey = playbackRef ? libraryVideo + "|" + JSON.stringify(playbackRef) : libraryVideo;
  const savedQuality = useRef({ video: libraryVideo, key: downloadKey });
  useEffect(() => {
    if (qualityMenu?.pending) return;
    const previous = savedQuality.current;
    if (previous.video === libraryVideo && previous.key !== downloadKey)
      mobileVideoDownloads.cancelAutomatic(previous.key);
    savedQuality.current = { video: libraryVideo, key: downloadKey };
  }, [qualityMenu?.pending, downloadKey, libraryVideo]);
  const task = useVideoDownload(mobileVideoDownloads, downloadKey);
  const [save, setSave] = useState<{ key: string; start: (automatic: boolean) => void }>();
  const [cachedItem, setCachedItem] = useState<{
    key: string;
    local: boolean;
    lookup: () => Promise<boolean>;
    clear: () => Promise<void>;
  }>();
  const cached = useVideoCachePresence(
    downloadKey,
    metaSheetOpen,
    task,
    cachedItem?.key === downloadKey ? cachedItem.lookup : undefined
  );
  const candidate = useRef<string | undefined>(undefined);
  const previousTask = useRef(task);
  useEffect(() => {
    if (
      previousTask.current?.state === "saving" &&
      task?.state === "done" &&
      prep.status === "error"
    )
      setPrepNonce(n => n + 1);
    previousTask.current = task;
  }, [task, prep.status]);
  const pluginPaused = entry?.sourceKind === "plugin" && pageContext?.phase === "paused";
  useEffect(() => {
    if (!entry) return;
    if (pluginPaused) {
      setPrep({ status: "idle" });
      return;
    }
    if (String(detailError).includes("MEDIA_NOT_FOUND")) {
      setPrep({ status: "error", message: mediaT("source.deleted") });
      return;
    }
    if (entry.sourceKind === "recording" && !entry.sourcePath) {
      setPrep({ status: "idle" });
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    const previous = previousRemote.current;
    previousRemote.current = remoteIdentity ? { identity: remoteIdentity, sourceKey } : undefined;
    if (previous && previous.identity === remoteIdentity && previous.sourceKey !== sourceKey) {
      const element = mediaRef.current;
      const time =
        element && element.readyState >= 1 ? element.currentTime : currentTimeRef.current;
      resume.current = {
        key: sourceKey,
        time,
        playing: !!element && !element.paused && !element.ended,
      };
      setPlaying(false);
      setPrep({ status: "loading", label: mediaT(kind === "video" ? "load.video" : "load.audio") });
    }
    let sessionId: string | undefined;
    let audioSessionId: string | undefined;
    let lease: string | undefined;
    setSave(undefined);
    setCachedItem(undefined);
    candidate.current = undefined;
    const lookupCache = async (
      identity: Parameters<typeof getMediaCacheStatus>[0],
      context: ContentWriteContext
    ) => {
      const id = crypto.randomUUID();
      const cached = await getMediaCacheStatus(identity, context, id);
      if (!cancelled)
        setCachedItem({
          key: downloadKey,
          local: !!cached?.localPath,
          lookup: async () => !!(await getMediaCacheStatus(identity, context))?.localPath,
          clear: () => removeMediaCache(identity, context, lease),
        });
      if (!cached?.localPath) return false;
      if (cancelled) {
        void releaseMediaCache(id).catch(() => undefined);
        return true;
      }
      lease = id;
      setPrep({
        status: "ready",
        src: convertFileSrc(cached.localPath),
        localPath: cached.localPath,
      });
      return true;
    };
    let unobserve: (() => void) | undefined;
    const remember = () => {
      const el = mediaRef.current;
      if (el) {
        resume.current = {
          key: sourceKey,
          time: Number.isFinite(el.currentTime) ? el.currentTime : currentTimeRef.current,
          playing: !el.paused && !el.ended,
        };
      }
    };
    const abort = () => {
      if (cancelled) return;
      cancelled = true;
      unobserve?.();
      if (lease) void releaseMediaCache(lease).catch(() => undefined);
      controller.abort();
    };
    stopPlayback.current = abort;
    const release = closeBeforeLibraryReplacement(activeDatabase(), async () => {
      const closing = Promise.all([
        sessionId && closeMediaStream(sessionId),
        audioSessionId && closeMediaStream(audioSessionId),
      ]);
      abort();
      await closing;
      return () => setPrepNonce(n => n + 1);
    });

    const monitor = (...ids: string[]) => {
      let checking = false;
      unobserve = observeMobileLifecycle(foreground => {
        if (!foreground) {
          remember();
          return;
        }
        if (cancelled || checking) return;
        checking = true;
        void Promise.all(ids.map(checkMediaStreamHealth))
          .then(
            states => states.every(Boolean),
            () => false
          )
          .then(alive => {
            checking = false;
            if (cancelled) return;
            if (alive) {
              resume.current = null;
              return;
            }
            if (!resume.current) remember();
            setPrepNonce(n => n + 1);
          });
      });
    };
    const playStream = async (
      source: PlaybackStream,
      context: ContentWriteContext,
      refresh?: (signal: AbortSignal) => Promise<PlaybackStream>
    ) => {
      if (
        kind === "audio" &&
        !Object.keys(source.headers ?? {}).length &&
        source.expiresAt === undefined
      ) {
        setPrep({ status: "ready", src: source.url, hls: source.kind === "hls" });
        return;
      }
      const opened = await openMediaStream(source, context, controller.signal, refresh);
      if (cancelled) return;
      sessionId = opened.sessionId;
      monitor(opened.sessionId);
      setPrep({ status: "ready", src: opened.url, hls: opened.mode === "hls", proxied: true });
    };

    const run = async () => {
      try {
        const context = await captureContentWriteContext();
        if (cancelled) return;
        if (entry.sourceKind === "local" || entry.sourceKind === "recording") {
          setPrep({
            status: "loading",
            label: kind === "video" ? mediaT("load.video") : mediaT("load.audio"),
          });
          const resolved = await resolvePlayableLocalUrl(entry.sourcePath);
          assertContentWriteContext(context);
          if (cancelled) return;
          if (!resolved.src) {
            setPrep({ status: "error", message: mediaT("original.missing") });
            return;
          }
          setPrep({ status: "ready", src: resolved.src, localPath: resolved.localPath });
          return;
        }

        if (entry.sourceKind === "remote") {
          const url =
            entry.sourcePath ||
            (typeof detail?.metaInfo?.url === "string" ? detail.metaInfo.url : "");
          if (!url) {
            setPrep({ status: "error", message: mediaT("media.noUrl") });
            return;
          }
          if (kind === "video" && !isHlsSource(url) && supportsVideoCache(url)) {
            const identity = { remote: true, pluginId: "remote", cacheKey: url, mediaRef: {} };
            if ((await lookupCache(identity, context)) || cancelled) return;
            setSave({
              key: downloadKey,
              start: auto =>
                mobileVideoDownloads.start(downloadKey, auto, (signal, report) =>
                  saveVideo(
                    identity,
                    context,
                    async () => ({ kind: "file", stream: { url } }),
                    signal,
                    report
                  )
                ),
            });
          }
          if (kind === "video") {
            await playStream({ kind: isHlsSource(url) ? "hls" : "stream", url }, context);
          } else {
            setPrep({ status: "ready", src: url, hls: isHlsSource(url) });
          }
          return;
        }

        // 插件源
        if (!pluginProviderId || !runtime || !registration) {
          setPrep({ status: "error", message: mediaT("plugin.disabled") });
          return;
        }
        const ref = playbackRef ?? extractPluginRef(kind, detail?.metaInfo);

        if (kind === "video") {
          setPrep({ status: "loading", label: mediaT("prepare.video") });
          const cacheKey = await runtime.video.cacheKey(pluginProviderId, ref, controller.signal);
          if (cancelled) return;

          const identity = { pluginId: pluginProviderId, mediaRef: ref, cacheKey };
          if ((await lookupCache(identity, context)) || cancelled) return;
          const options = { dashCodecs: dashCodecs(), failed: [...qualityTarget.failed] };
          const playback = await runtime.video.getPlayback(
            pluginProviderId,
            ref,
            controller.signal,
            options
          );
          if (cancelled) return;
          assertContentWriteContext(context);
          candidate.current = playback.candidate;
          const manualOnly =
            playback.canDownload === undefined &&
            (playback.kind === "file" || playback.kind === "split");
          if (
            (playback.canDownload || manualOnly) &&
            playback.kind !== "extract" &&
            playback.kind !== "hls" &&
            (playback.kind !== "stream" ||
              supportsVideoCache(playback.stream.url, playback.mimeType)) &&
            (playback.kind !== "file" || supportsVideoCache(playback.stream.url))
          ) {
            setSave({
              key: downloadKey,
              start: auto => {
                if (auto && manualOnly) return;
                mobileVideoDownloads.start(downloadKey, auto, (signal, report) =>
                  saveVideo(
                    identity,
                    context,
                    async next => {
                      const current = await runtime.video.getPlayback(pluginProviderId, ref, next, {
                        ...options,
                        refresh: playback.candidate,
                        purpose: "download",
                      });
                      if ((await runtime.video.cacheKey(pluginProviderId, ref, next)) !== cacheKey)
                        throw new Error("MEDIA_SOURCE_CHANGED");
                      return current;
                    },
                    signal,
                    report
                  )
                );
              },
            });
          }
          const refresh = (signal: AbortSignal) =>
            runtime.video.getPlayback(pluginProviderId, ref, signal, {
              ...options,
              refresh: playback.candidate,
            });
          if (playback.kind === "dash") {
            const opened = await openMobileDash(playback, context, controller.signal, refresh);
            if (cancelled) return;
            sessionId = opened.sessionId;
            audioSessionId = opened.audioSessionId;
            monitor(sessionId, audioSessionId);
            setPrep({ status: "ready", src: opened.src, proxied: true });
            return;
          }
          if (playback.kind === "file" || playback.kind === "hls" || playback.kind === "stream") {
            const stream =
              playback.kind === "file"
                ? { ...playback.stream, kind: "stream" as const }
                : asVideoStream(playback);
            await playStream(stream, context, async signal => {
              const next = await refresh(signal);
              if (next.kind !== playback.kind || next.candidate !== playback.candidate)
                throw new Error("MEDIA_STREAM_KIND_CHANGED");
              return next.kind === "file"
                ? { ...next.stream, kind: "stream" }
                : asVideoStream(next);
            });
            return;
          }
          if (qualityFailed()) return;
          setPrep({
            status: "error",
            message: mediaT(playback.kind === "split" ? "cache.required" : "source.unsupported"),
          });
        } else {
          setPrep({ status: "loading", label: mediaT("load.audio") });
          const playback = await runtime.audio.getPlayback(
            pluginProviderId,
            ref,
            controller.signal
          );
          if (cancelled) return;
          if (playback.kind === "extract") {
            setPrep({ status: "error", message: mediaT("source.unsupported") });
            return;
          }
          assertContentWriteContext(context);
          await playStream({ ...playback, kind: "stream" }, context, async signal => {
            const next = await runtime.audio.getPlayback(pluginProviderId, ref, signal);
            if (next.kind === "extract") throw new Error("MEDIA_STREAM_KIND_CHANGED");
            return { ...next, kind: "stream" };
          });
        }
      } catch (error) {
        if (cancelled || controller.signal.aborted || qualityFailed()) return;
        const rawMsg = String(error);
        console.warn("[media-notes] 准备播放源失败", {
          kind,
          sourceKind: entry.sourceKind,
          code: rawMsg.match(/^(?:Error: )?((?:MEDIA|RESOURCE|FETCH)_[A-Z_]+)\b/)?.[1],
        });
        const friendly = rawMsg.includes("RESOURCE_PENDING")
          ? mediaT("original.pending")
          : /offline|NETWORK|FETCH_CONNECT/i.test(rawMsg)
            ? mediaT("load.offline")
            : rawMsg.includes("MEDIA_MUX_TIMELINE")
              ? mediaT("timeline.unsupported")
              : rawMsg.includes("MEDIA_CACHE_SPACE")
                ? mediaT("cache.space")
                : mediaT("load.failed");
        setPrep({ status: "error", message: friendly });
      }
    };

    if (registration?.context.signal.aborted) abort();
    registration?.context.signal.addEventListener("abort", abort, { once: true });
    void run();
    return () => {
      if (stopPlayback.current === abort) stopPlayback.current = undefined;
      release();
      registration?.context.signal.removeEventListener("abort", abort);
      if (sessionId && !resume.current) remember();
      abort();
    };
  }, [
    sourceKey,
    remoteIdentity,
    downloadKey,
    playbackRef,
    qualityTarget,
    qualityFailed,
    pluginPaused,
    entry?.sourceKind,
    entry?.sourcePath,
    pluginProviderId,
    runtime,
    kind,
    id,
    prepNonce,
    registration,
    detailError,
  ]);

  // 音频真实波形峰值
  useEffect(() => {
    setAudioPeaks([]);
    if (
      kind !== "audio" ||
      prep.status !== "ready" ||
      prep.proxied ||
      !entry?.sourcePath.startsWith(RESOURCE_REFERENCE_PREFIX)
    )
      return;
    let active = true;
    void getMediaAudioPeaks(entry.sourcePath, 56)
      .then(peaks => {
        if (active && peaks.length > 0) setAudioPeaks(peaks);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [kind, prep, entry?.sourcePath]);

  // 音频「跳过静音」：仅在用户开启且正在播放时按 RMS 振幅临时提速掠过空白段
  const canAnalyzeAudio = useMemo(() => {
    if (prep.status !== "ready" || prep.proxied || window.location.origin === "null") return false;
    try {
      return new URL(prep.src, window.location.href).origin === window.location.origin;
    } catch {
      return false;
    }
  }, [prep]);
  const skipSilenceGraphRef = useRef<{
    el: HTMLMediaElement;
    ctx: AudioContext;
    analyser: AnalyserNode;
  } | null>(null);
  const canUseVideoGain = useMemo(() => {
    if (kind !== "video" || prep.status !== "ready" || window.location.origin === "null") {
      return false;
    }
    if (prep.proxied) return true;
    try {
      return new URL(prep.src, window.location.href).origin === window.location.origin;
    } catch {
      return false;
    }
  }, [kind, prep]);
  const videoGainGraphRef = useRef<{
    el: HTMLMediaElement;
    ctx: AudioContext;
    gain: GainNode;
  } | null>(null);
  const volumeRef = useRef(1);
  const volumeHudTimerRef = useRef<number | undefined>(undefined);
  const longPressActiveRef = useRef(false);
  const longPressTimerRef = useRef<number | undefined>(undefined);
  const suppressVideoClickUntilRef = useRef(0);
  const videoGestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startVolume: number;
    startTime: number;
    targetTime?: number;
    mode: "pending" | "longpress" | "volume" | "seek";
  } | null>(null);

  const speed = SPEED_STEPS[speedIndex];
  const baseSpeedRef = useRef<number>(speed);
  baseSpeedRef.current = speed;

  const applyVideoVolume = useCallback(
    (nextVolume: number) => {
      const clamped = Math.max(0, Math.min(1, Number(nextVolume.toFixed(2))));
      volumeRef.current = clamped;
      setVideoVolume(clamped);

      const el = mediaRef.current;
      if (!(el instanceof HTMLVideoElement)) return;

      if (clamped <= 0.005) {
        el.muted = true;
        try {
          el.volume = 0;
        } catch {
          // iOS WKWebView volume 为只读
        }
        if (videoGainGraphRef.current?.el === el) {
          videoGainGraphRef.current.gain.gain.value = 0;
        }
        return;
      }

      el.muted = false;
      if (videoGainGraphRef.current?.el === el) {
        if (videoGainGraphRef.current.ctx.state === "suspended") {
          void videoGainGraphRef.current.ctx.resume().catch(() => undefined);
        }
        videoGainGraphRef.current.gain.gain.value = clamped;
        return;
      }

      let nativeApplied = false;
      try {
        el.volume = clamped;
        nativeApplied = Math.abs(el.volume - clamped) < 0.005;
      } catch {
        nativeApplied = false;
      }

      // iOS WKWebView 上 video.volume 恒为只读 1：对同源或本机 CORS 代理视频用 GainNode 真实调节响度
      if (!nativeApplied && canUseVideoGain) {
        try {
          const AudioCtx =
            window.AudioContext ||
            (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
          if (AudioCtx) {
            if (videoGainGraphRef.current) {
              void videoGainGraphRef.current.ctx.close().catch(() => undefined);
            }
            const ctx = new AudioCtx();
            const gain = ctx.createGain();
            const source = ctx.createMediaElementSource(el);
            source.connect(gain);
            gain.connect(ctx.destination);
            videoGainGraphRef.current = { el, ctx, gain };
            if (ctx.state === "suspended") {
              void ctx.resume().catch(() => undefined);
            }
            gain.gain.value = clamped;
          }
        } catch {
          // AudioContext 不可用时保留静音/非静音切换结果
        }
      }
    },
    [canUseVideoGain]
  );

  useEffect(() => {
    const el = mediaRef.current;
    if (kind !== "audio" || !canAnalyzeAudio || !skipSilence || !playing || !el) {
      if (kind === "audio" && el && el.playbackRate !== baseSpeedRef.current) {
        el.playbackRate = baseSpeedRef.current;
      }
      return;
    }

    let timer = 0;
    try {
      let graph = skipSilenceGraphRef.current;
      if (!graph || graph.el !== el) {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) return;
        if (graph) void graph.ctx.close().catch(() => undefined);
        const ctx = new AudioCtx();
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        analyser.connect(ctx.destination);
        const source = ctx.createMediaElementSource(el);
        source.connect(analyser);
        graph = { el, ctx, analyser };
        skipSilenceGraphRef.current = graph;
      }
      if (graph.ctx.state === "suspended") {
        void graph.ctx.resume().catch(() => undefined);
      }

      const buf = new Float32Array(graph.analyser.fftSize);
      let silentStreak = 0;
      const SILENCE_RMS = 0.015;

      timer = window.setInterval(() => {
        if (el.paused) return;
        graph!.analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i += 1) sum += buf[i] * buf[i];
        const rms = Math.sqrt(sum / buf.length);
        if (rms < SILENCE_RMS) {
          silentStreak += 1;
          if (silentStreak >= 2) {
            const boosted = Math.min(3, Number((baseSpeedRef.current * 1.9).toFixed(2)));
            if (el.playbackRate !== boosted) el.playbackRate = boosted;
          }
        } else {
          silentStreak = 0;
          if (el.playbackRate !== baseSpeedRef.current) {
            el.playbackRate = baseSpeedRef.current;
          }
        }
      }, 120);
    } catch {
      setSkipSilence(false);
    }

    return () => {
      window.clearInterval(timer);
      if (mediaRef.current) {
        mediaRef.current.playbackRate = baseSpeedRef.current;
      }
    };
  }, [kind, skipSilence, playing, canAnalyzeAudio]);

  useEffect(() => {
    return () => {
      window.clearTimeout(longPressTimerRef.current);
      window.clearTimeout(volumeHudTimerRef.current);
      const graph = skipSilenceGraphRef.current;
      if (graph) {
        skipSilenceGraphRef.current = null;
        void graph.ctx.close().catch(() => undefined);
      }
      const gainGraph = videoGainGraphRef.current;
      if (gainGraph) {
        videoGainGraphRef.current = null;
        void gainGraph.ctx.close().catch(() => undefined);
      }
    };
  }, []);

  // 节流上报播放进度
  const { mutateAsync: recordProgress } = mutations.recordProgress;
  const progress = useMemo(
    () => ({ sentAt: 0, dirty: false, positionMs: 0, durationMs: 0, played: false }),
    [kind, id]
  );
  const flushProgress = useCallback(
    (force = false) => {
      if (!progress.dirty || (!force && Date.now() - progress.sentAt < 8000)) return;
      const { positionMs, durationMs, played } = progress;
      progress.dirty = false;
      progress.sentAt = Date.now();
      void recordProgress({
        kind,
        id,
        positionMs,
        durationMs: durationMs || undefined,
        autoComplete: played,
      })
        .then(result => {
          if (result.autoCompleted) setAutoCompletedBanner(true);
        })
        .catch(() => {
          if (progress.positionMs === positionMs) progress.dirty = true;
        });
    },
    [kind, id, progress, recordProgress]
  );
  useEffect(() => () => flushProgress(true), [flushProgress]);
  const notePosition = useCallback(
    (seconds: number, played: boolean, force = false) => {
      if (!Number.isFinite(seconds)) return;
      const positionMs = Math.max(0, Math.round(seconds * 1000));
      currentTimeRef.current = seconds;
      setCurrentTimeSec(seconds);
      if (positionMs !== progress.positionMs) {
        progress.positionMs = positionMs;
        progress.played = played;
        progress.dirty = true;
      }
      flushProgress(force);
    },
    [flushProgress, progress]
  );
  const onMetadata = (event: React.SyntheticEvent<HTMLMediaElement>) => {
    const el = event.currentTarget;
    if (el instanceof HTMLVideoElement && el.videoWidth && el.videoHeight) {
      setVideoRatio(el.videoWidth / el.videoHeight);
    }
    if (Number.isFinite(el.duration) && el.duration > 0) {
      setDurationSec(el.duration);
      const measured = Math.round(el.duration * 1000);
      progress.durationMs = measured;
      if (kind === "audio" && !entry?.durationMs && measured > 0) {
        progress.positionMs = Math.round(currentTimeRef.current * 1000);
        progress.played = false;
        progress.dirty = true;
        flushProgress(true);
      }
    }
    const restore = resume.current;
    resume.current = null;
    if (!(el instanceof HTMLVideoElement && quality.restore(el))) {
      if (restore?.key === sourceKey) {
        el.currentTime = restore.time;
        if (restore.playing) void el.play().catch(() => setPlaying(false));
      } else if (!initialSeekDoneRef.current && currentTimeRef.current > 0)
        el.currentTime = currentTimeRef.current;
    }
    initialSeekDoneRef.current = true;
    el.playbackRate = longPressActiveRef.current
      ? Math.min(4, Math.max(2, Number((baseSpeedRef.current * 2).toFixed(2))))
      : speed;
    if (el instanceof HTMLVideoElement && volumeRef.current < 1) {
      applyVideoVolume(volumeRef.current);
    }
  };
  const onTimeUpdate = (event: React.SyntheticEvent<HTMLMediaElement>) => {
    const el = event.currentTarget;
    if (!el.paused && !el.seeking && scrubPointerRef.current === null)
      notePosition(el.currentTime, true);
  };
  const onPause = () => {
    setPlaying(false);
    flushProgress(true);
  };
  const onMediaError = (event: React.SyntheticEvent<HTMLMediaElement>) => {
    const el = event.currentTarget;
    if (el !== mediaRef.current || prep.status !== "ready") return;
    if (
      el instanceof HTMLVideoElement &&
      qualityFailed(el, candidate.current, { time: currentTimeRef.current, playing })
    )
      return;
    console.warn("[media-notes] 播放失败", {
      kind,
      sourceKind: entry?.sourceKind,
      local: Boolean(prep.localPath),
      proxied: Boolean(prep.proxied),
      code: el.error?.code,
      readyState: el.readyState,
      networkState: el.networkState,
    });
    stopPlayback.current?.();
    onPause();
    setPrep({ status: "error", message: mediaT("load.failed") });
  };
  const retryPlayback = () => {
    quality.retry();
    resume.current = { key: sourceKey, time: currentTimeRef.current, playing: false };
    setPrepNonce(n => n + 1);
  };
  const onEnded = (event: React.SyntheticEvent<HTMLMediaElement>) => {
    setPlaying(false);
    notePosition(event.currentTarget.currentTime, true, true);
  };
  const attachVideo = useCallback((node: HTMLVideoElement | null) => {
    mediaRef.current = node;
    setVideoEl(node);
    setVideoRatio(undefined);
    setVideoFrameReady(false);
    if (!node || typeof node.requestVideoFrameCallback !== "function") return;

    // 续播时元数据和开头的画面都可能早于目标位置的画面到达。
    const onFrame = () => {
      if (mediaRef.current !== node) return;
      if (node.seeking) frame = node.requestVideoFrameCallback(onFrame);
      else setVideoFrameReady(true);
    };
    let frame = node.requestVideoFrameCallback(onFrame);
    return () => {
      node.cancelVideoFrameCallback(frame);
      mediaRef.current = null;
      setVideoEl(null);
      setVideoFrameReady(false);
    };
  }, []);
  const onVideoData = (event: React.SyntheticEvent<HTMLVideoElement>) => {
    const video = event.currentTarget;
    if (
      typeof video.requestVideoFrameCallback !== "function" &&
      !video.seeking &&
      video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
    ) {
      setVideoFrameReady(true);
    }
  };

  // 路由离开守卫：防录音中手势误滑退出，并在离开前冲洗正文与进度
  const beforeLeaveRef = useRef<() => Promise<boolean>>(async () => true);
  beforeLeaveRef.current = async () => {
    if (recordingBusy.current) return false;
    if (recordingIdRef.current) {
      setDiscardRecordingOpen(true);
      return false;
    }
    flushProgress(true);
    return (await editorHandleRef.current?.flush()) ?? true;
  };
  useEffect(() => {
    if (!pageContext) return;
    pageContext.navigator.registerGuard(pageContext.entry.id, () => beforeLeaveRef.current());
    return () => pageContext.navigator.registerGuard(pageContext.entry.id, null);
  }, [pageContext?.navigator, pageContext?.entry.id]);

  // 注册编辑器时间点点击跳播总线
  const seekTo = useCallback(
    (sec: number, autoPlay = true) => {
      const safe = Math.max(0, sec);
      notePosition(safe, false, true);
      const el = mediaRef.current;
      if (el) {
        el.currentTime = safe;
        if (autoPlay && el.paused) {
          void el.play().catch(() => undefined);
        }
      }
    },
    [notePosition]
  );

  useEffect(() => {
    if (!source || pageContext?.phase === "paused") return;
    return registerActiveMediaPlayer(source, sec => seekTo(sec, true));
  }, [seekTo, source, pageContext?.phase]);

  // 通用指针拖拽进度条绑定（兼容点击和移动端触摸拖拽）
  const createScrubHandlers = () => {
    const calcSec = ({ currentTarget, clientX, clientY }: React.PointerEvent<HTMLDivElement>) => {
      if (durationSec <= 0) return 0;
      const rect = currentTarget.getBoundingClientRect();
      const ratio =
        rotation === 90
          ? (clientY - rect.top) / rect.height
          : rotation === -90
            ? (rect.bottom - clientY) / rect.height
            : (clientX - rect.left) / rect.width;
      return Math.max(0, Math.min(1, ratio)) * durationSec;
    };
    return {
      onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
        if (durationSec <= 0 || videoGestureRef.current || scrubPointerRef.current !== null) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        scrubPointerRef.current = e.pointerId;
        setScrub({ time: calcSec(e) });
      },
      onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => {
        if (scrubPointerRef.current !== e.pointerId || durationSec <= 0) return;
        setScrub({ time: calcSec(e) });
      },
      onPointerUp: (e: React.PointerEvent<HTMLDivElement>) => {
        if (scrubPointerRef.current !== e.pointerId) return;
        scrubPointerRef.current = null;
        const nextSec = calcSec(e);
        setScrub(null);
        seekTo(nextSec, false);
        flushProgress(true);
      },
      onPointerCancel: (e: React.PointerEvent<HTMLDivElement>) => {
        if (scrubPointerRef.current !== e.pointerId) return;
        scrubPointerRef.current = null;
        setScrub(null);
      },
    };
  };

  const togglePlay = () => {
    const el = mediaRef.current;
    if (!el) return;
    if (el.paused) {
      void el.play().catch(() => undefined);
    } else {
      el.pause();
    }
  };

  const seekBy = (deltaSec: number) => {
    const el = mediaRef.current;
    const base = el ? el.currentTime : currentTimeRef.current;
    const maxSec = durationSec > 0 ? durationSec : base + Math.max(0, deltaSec);
    const next = Math.max(0, Math.min(maxSec, base + deltaSec));
    seekTo(next, false);
  };

  const cycleSpeed = () => {
    const nextIdx = (speedIndex + 1) % SPEED_STEPS.length;
    setSpeedIndex(nextIdx);
    if (mediaRef.current && !longPressActiveRef.current) {
      mediaRef.current.playbackRate = SPEED_STEPS[nextIdx];
    }
  };

  const stopLongPressSpeed = useCallback(() => {
    window.clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = undefined;
    if (!longPressActiveRef.current) return;
    longPressActiveRef.current = false;
    setLongPressSpeed(null);
    const el = mediaRef.current;
    if (el) {
      el.playbackRate = baseSpeedRef.current;
    }
  }, []);

  useEffect(() => {
    if (prep.status !== "ready") {
      videoGestureRef.current = null;
      scrubPointerRef.current = null;
      setScrub(null);
      stopLongPressSpeed();
    }
  }, [prep.status, stopLongPressSpeed]);

  const handleVideoPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (prep.status !== "ready" || !event.isPrimary || event.button !== 0) return;
    if (videoGestureRef.current || scrubPointerRef.current !== null) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    videoGestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startVolume: volumeRef.current,
      startTime: videoEl?.readyState ? videoEl.currentTime : currentTimeRef.current,
      mode: "pending",
    };
    window.clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = window.setTimeout(() => {
      const gesture = videoGestureRef.current;
      if (!gesture || gesture.mode !== "pending") return;
      gesture.mode = "longpress";
      longPressActiveRef.current = true;
      const targetRate = Math.min(4, Math.max(2, Number((baseSpeedRef.current * 2).toFixed(2))));
      setLongPressSpeed(targetRate);
      const el = mediaRef.current;
      if (el instanceof HTMLVideoElement) {
        if (el.paused) {
          void el.play().catch(() => undefined);
        }
        el.playbackRate = targetRate;
      }
    }, VIDEO_LONG_PRESS_DELAY_MS);
  };

  const handleVideoPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const gesture = videoGestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const offsetX = event.clientX - gesture.startX;
    const offsetY = event.clientY - gesture.startY;
    const dx = rotation ? Math.sign(rotation) * offsetY : offsetX;
    const dy = rotation ? -Math.sign(rotation) * offsetX : offsetY;

    if (gesture.mode === "pending") {
      if (Math.hypot(dx, dy) < VIDEO_DRAG_THRESHOLD_PX) return;
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = undefined;
      if (Math.abs(dy) >= Math.abs(dx)) {
        gesture.mode = "volume";
        window.clearTimeout(volumeHudTimerRef.current);
        setVolumeHudVisible(true);
      } else {
        gesture.mode = "seek";
        setVolumeHudVisible(false);
      }
    }

    if (gesture.mode === "seek") {
      const rect = event.currentTarget.getBoundingClientRect();
      const width = rotation ? rect.height : rect.width;
      if (width <= 0 || durationSec <= 0) return;
      const offset = (dx / width) * Math.min(durationSec, VIDEO_SWIPE_MAX_SECONDS);
      gesture.targetTime = Math.max(0, Math.min(durationSec, gesture.startTime + offset));
      scrubPointerRef.current = gesture.pointerId;
      setScrub({ time: gesture.targetTime, swipeStart: gesture.startTime });
    } else if (gesture.mode === "volume") {
      const rect = event.currentTarget.getBoundingClientRect();
      const dragRange = Math.max(140, (rotation ? rect.width : rect.height) * 0.75);
      const next = gesture.startVolume + -dy / dragRange;
      applyVideoVolume(next);
    }
  };

  const finishVideoGesture = (event: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const gesture = videoGestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    if (!cancelled && (gesture.mode === "pending" || gesture.mode === "seek"))
      handleVideoPointerMove(event);
    videoGestureRef.current = null;
    window.clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = undefined;
    suppressVideoClickUntilRef.current = performance.now() + VIDEO_SUPPRESS_CLICK_MS;

    if (gesture.mode === "longpress") {
      stopLongPressSpeed();
      return;
    }

    if (gesture.mode === "volume") {
      window.clearTimeout(volumeHudTimerRef.current);
      volumeHudTimerRef.current = window.setTimeout(() => {
        setVolumeHudVisible(false);
      }, VIDEO_VOLUME_HUD_HIDE_MS);
      return;
    }

    if (gesture.mode === "seek") {
      scrubPointerRef.current = null;
      setScrub(null);
      if (!cancelled && gesture.targetTime !== undefined) seekTo(gesture.targetTime, false);
      return;
    }

    if (!cancelled) handleVideoTap();
  };

  const handleVideoTap = () => {
    if (fullscreen && playing) videoScreen.toggleControls();
    else togglePlay();
  };

  const handleVideoClick = () => {
    if (performance.now() < suppressVideoClickUntilRef.current) return;
    handleVideoTap();
  };

  const finishRef = useRef<() => Promise<void>>(async () => {});
  const requestFinish = useCallback(() => {
    if (recordingBusy.current) finishWhenReady.current = true;
    else void finishRef.current();
  }, []);

  // 单段录音逻辑
  const beginLiveRecording = useCallback(
    async (recoverOnly = false) => {
      if (recordingIdRef.current || recordingBusy.current || !entry) return;
      const firstContentId = noteItems[0]?.contentId;
      if (!firstContentId) return;
      recordingBusy.current = true;
      setRecordingStage("starting");
      try {
        const context = await captureContentWriteContext();
        const contentDetail = await tauri.getContentDetail(firstContentId, context);
        const docKey = recordingDocumentKey(contentDetail);
        if (!docKey) {
          toast({ type: "error", text: mediaT("record.noDocument") });
          return;
        }
        assertContentWriteContext(context);
        const pending = (await pendingRecordings(docKey)).find(item => item.target.mediaNote);
        assertContentWriteContext(context);
        if (!mounted.current) return;
        if (pending) {
          session.current = { context, document: docKey, id: pending.id };
          setRecordingStage("recover");
          return;
        }
        if (recoverOnly) return;
        finishWhenReady.current = false;
        const started = await startRecording(
          { document: docKey, mediaNote: true },
          entry.title || mediaT("record.title"),
          event => {
            if (!mounted.current || (session.current && event.id !== session.current.id)) return;
            if (event.type === "level") {
              if (
                event.elapsedMs >= 3 * 60 * 60 * 1000 ||
                (event.freeBytes !== undefined && event.freeBytes < 32 * 1024 * 1024)
              )
                requestFinish();
              setRecordingElapsedMs(event.elapsedMs);
              setCurrentTimeSec(event.elapsedMs / 1000);
              setRecordingLevels(prev => [...prev.slice(-39), Math.max(0.12, event.level)]);
            } else if (event.type === "paused") {
              setRecordingPaused(true);
              setRecordingElapsedMs(event.elapsedMs);
            } else if (event.type === "resumed") {
              setRecordingPaused(false);
              setRecordingElapsedMs(event.elapsedMs);
            } else if (event.type === "error") {
              requestFinish();
              toast({ type: "error", text: event.message || mediaT("record.interrupted") });
            }
          }
        );
        if (!mounted.current) {
          await cancelRecording(started.id);
          return;
        }
        assertContentWriteContext(context);
        session.current = { context, document: docKey, id: started.id };
        recordingIdRef.current = started.id;
        setRecordingId(started.id);
        setRecordingPaused(false);
        setRecordingElapsedMs(0);
        setRecordingLevels([]);
      } catch {
        toast({
          type: "error",
          text: mediaT("record.failed"),
        });
      } finally {
        recordingBusy.current = false;
        setRecordingStage(stage => (stage === "starting" ? "idle" : stage));
        if (finishWhenReady.current && recordingIdRef.current) requestFinish();
      }
    },
    [entry, noteItems, requestFinish]
  );

  useEffect(() => {
    if (
      !autoStartTriggeredRef.current &&
      entry &&
      entry.sourceKind === "recording" &&
      !entry.sourcePath &&
      noteItems.length > 0
    ) {
      autoStartTriggeredRef.current = true;
      void beginLiveRecording(!props.startRecording);
    }
  }, [props.startRecording, entry, noteItems.length, beginLiveRecording]);

  const handleTogglePauseRecording = async () => {
    if (!recordingId || recordingBusy.current) return;
    recordingBusy.current = true;
    try {
      if (recordingPaused) {
        await resumeRecording(recordingId);
        setRecordingPaused(false);
      } else {
        await pauseRecording(recordingId);
        setRecordingPaused(true);
      }
    } catch {
      toast({ type: "error", text: mediaT("record.pauseFailed") });
    } finally {
      recordingBusy.current = false;
      if (finishWhenReady.current) requestFinish();
    }
  };

  const handleStopRecording = async () => {
    const active = session.current;
    finishWhenReady.current = false;
    if (!active || !entry || recordingBusy.current) return;
    recordingBusy.current = true;
    setRecordingStage("saving");
    try {
      assertContentWriteContext(active.context);
      const stored = recordingIdRef.current
        ? await stopRecording(active.id)
        : await recoverRecording(active.id, active.document);
      assertContentWriteContext(active.context);
      await mutations.updateMeta.mutateAsync({
        kind: "audio",
        id: entry.id,
        context: active.context,
        durationMs: stored.durationMs,
        metaInfo: { type: "recording", resourcePath: stored.src },
      });
      setDurationSec(stored.durationMs / 1000);
      setRecordingStage("idle");
      session.current = null;
      await discardRecording(active.id).catch(() =>
        toast({ type: "warning", text: mediaT("record.cleanup") })
      );
    } catch (error) {
      const tooShort = String(error).includes("RECORDING_TOO_SHORT");
      if (tooShort) session.current = null;
      setRecordingStage(tooShort ? "idle" : "recover");
      toast({
        type: "error",
        text: tooShort ? mediaT("record.short") : mediaT("record.saveFailed"),
      });
    } finally {
      recordingBusy.current = false;
      setRecordingPaused(false);
      recordingIdRef.current = null;
      setRecordingId(null);
    }
  };

  finishRef.current = handleStopRecording;
  const handleConfirmDiscardRecording = async () => {
    if (recordingBusy.current) return;
    recordingBusy.current = true;
    const activeRecId = session.current?.id;
    setDiscardingRecording(true);
    try {
      if (activeRecId) {
        await cancelRecording(activeRecId);
        session.current = null;
        setRecordingStage("idle");
      }
      setRecordingId(null);
      recordingIdRef.current = null;
      setRecordingPaused(false);
      setDiscardRecordingOpen(false);
      setCurrentTimeSec(0);
      toast({ type: "info", text: mediaT("record.discarded") });
    } catch {
      toast({ type: "error", text: mediaT("record.interrupted") });
    } finally {
      recordingBusy.current = false;
      setDiscardingRecording(false);
    }
  };

  // 视频截帧
  const frames = useFrameCapture(id);
  // 获取平台字幕
  const handleFetchCaptions = async () => {
    if (!pluginProviderId || !runtime || !detail) return;
    captionRequest.current?.abort();
    const controller = new AbortController();
    captionRequest.current = controller;
    setFetchingCaptions(true);
    try {
      const scope = await captureContentWriteContext();
      const ref = extractPluginRef(kind, detail.metaInfo);
      const captions =
        kind === "video"
          ? await runtime.video.getCaptions(pluginProviderId, ref, controller.signal)
          : await runtime.audio.getCaptions(pluginProviderId, ref, controller.signal);
      assertContentWriteContext(scope);
      controller.signal.throwIfAborted();
      if (!captions || captions.segments.length === 0) {
        toast({ type: "info", text: mediaT("captions.none") });
        return;
      }
      const normalized: TranscriptSegmentItem[] = captions.segments.map(seg => ({
        start: seg.start,
        end: seg.end,
        text: seg.text,
      }));
      const plain = normalized.map(seg => seg.text).join("\n");
      await mutations.saveTranscript.mutateAsync({
        kind,
        id,
        context: scope,
        signal: controller.signal,
        revision: detail.revision,
        transcript: plain,
        transcriptSegments: normalized,
      });
      toast({ type: "success", text: mediaT("captions.fetched", { value: normalized.length }) });
    } catch (error) {
      if (controller.signal.aborted) return;
      toast({
        type: "error",
        text: String(error).includes("MEDIA_TRANSCRIPT_CONFLICT")
          ? mediaT("conflict")
          : mediaT("captions.failed"),
      });
    } finally {
      if (captionRequest.current === controller) setFetchingCaptions(false);
    }
  };

  const handleImportTranscript = async (
    importedSegments: TranscriptSegmentItem[],
    plainText: string,
    context: ContentWriteContext
  ) => {
    if (!detail) return;
    await mutations.saveTranscript.mutateAsync({
      context,
      revision: detail.revision,
      kind,
      id,
      transcript: plainText,
      transcriptSegments: importedSegments,
    });
  };

  const pendingQuote = useRef<{ text: string; timeSec: number; contentId: number } | null>(null);
  const onEditorReady = useCallback((contentId: number) => {
    const quote = pendingQuote.current;
    if (!quote || !editorHandleRef.current) return;
    pendingQuote.current = null;
    if (quote.contentId === contentId)
      editorHandleRef.current.insertQuote(quote.text, quote.timeSec);
  }, []);
  const handleQuoteFromTranscript = (text: string, timeSec: number) => {
    const target = noteItems.find(item => item.id === activeNoteTabId) ?? noteItems[0];
    if (!target) return;
    pendingQuote.current = { text, timeSec, contentId: target.contentId };
    setActiveSubTab("notes");
    if (stamp && editorHandleRef.current?.ready()) onEditorReady(target.contentId);
  };

  const displayTimeSec = scrub?.time ?? currentTimeSec;

  // 当前播放时刻对应的字幕句（供画面 CC 浮层）
  const activeCaptionText = useMemo(() => {
    if (!ccEnabled || segments.length === 0) return "";
    const ms = displayTimeSec * 1000;
    const hit = segments.find(seg => ms >= seg.start && ms < seg.end);
    return hit?.text ?? "";
  }, [ccEnabled, segments, displayTimeSec]);

  const showingChat = !!MediaChat && !recordingId && activeSubTab === "ai";
  const showingNotes = !showingChat && (isWideTwoCol || activeSubTab === "notes" || !!recordingId);
  const editingSingleColumn =
    !fullscreen &&
    !isWideTwoCol &&
    (showingNotes || showingChat) &&
    !recordingId &&
    keyboard.isKeyboardVisible;
  const collapseToMiniPlayer = (kind === "audio" || showingChat) && editingSingleColumn;

  const progressRatio = durationSec > 0 ? Math.min(1, displayTimeSec / durationSec) : 0;
  const gradient = useMemo(() => coverGradientForKey(`${kind}:${id}`), [kind, id]);
  const showVideoFrame = prep.status === "ready" && videoFrameReady;
  const scrubHandlers = createScrubHandlers();

  const isScrubbing = scrub !== null;

  // 接缝进度条 + 单行轻播控，键盘弹起时进一步压缩为紧致条以留出正文写作空间。
  const renderVideoPlayer = () => (
    <dialog
      ref={videoScreen.dialogRef}
      open
      role={fullscreen ? "dialog" : "group"}
      aria-label={entry?.title}
      aria-modal={fullscreen || undefined}
      onCancel={event => {
        event.preventDefault();
        videoScreen.exit();
      }}
      data-theme={fullscreen ? "paper" : undefined}
      data-mode={fullscreen ? "dark" : undefined}
      style={
        rotation
          ? {
              width: "100dvh",
              height: "100dvw",
              top: "50%",
              left: "50%",
              transform: `translate(-50%, -50%) rotate(${rotation}deg)`,
            }
          : undefined
      }
      className={
        fullscreen
          ? "fixed inset-0 m-0 flex h-full max-h-none w-full max-w-none flex-col overflow-hidden border-0 bg-black p-0 text-white backdrop:bg-black"
          : collapseToMiniPlayer
            ? "hidden"
            : `bg-surface border-line-2 relative m-0 flex h-auto w-full shrink-0 flex-col border-0 border-b p-0 text-inherit ${
                isWideTwoCol
                  ? "max-h-[65%]"
                  : editingSingleColumn
                    ? "max-h-[clamp(7rem,calc(100%-12rem),70%)]"
                    : "max-h-[clamp(9rem,calc(100%-15rem),65%)]"
              }`
      }
    >
      <div
        className={`relative min-h-0 w-full overflow-hidden bg-black ${fullscreen ? "flex-1" : ""} ${
          prep.status === "ready" ? "touch-none select-none [-webkit-touch-callout:none]" : ""
        }`}
        style={fullscreen ? undefined : { aspectRatio: videoRatio ?? 16 / 9 }}
        data-no-edge-back={prep.status === "ready" || undefined}
        data-no-tab-swipe
        onPointerDown={handleVideoPointerDown}
        onPointerMove={handleVideoPointerMove}
        onPointerUp={event => finishVideoGesture(event, false)}
        onPointerCancel={event => finishVideoGesture(event, true)}
        onLostPointerCapture={event => finishVideoGesture(event, true)}
        onContextMenu={event => {
          if (prep.status === "ready") event.preventDefault();
        }}
      >
        {prep.status === "ready" && (
          <video
            key={prep.src}
            ref={attachVideo}
            crossOrigin={prep.proxied ? "anonymous" : undefined}
            poster={coverUrl || EMPTY_VIDEO_POSTER}
            src={hlsLoaderEnabled || dashEnabled ? undefined : prep.src}
            playsInline
            preload="metadata"
            onLoadedMetadata={onMetadata}
            onResize={event => {
              const { videoWidth, videoHeight } = event.currentTarget;
              if (videoWidth && videoHeight) setVideoRatio(videoWidth / videoHeight);
            }}
            onLoadedData={onVideoData}
            onSeeked={event => {
              onVideoData(event);
              quality.ready(event.currentTarget);
            }}
            onCanPlay={event => quality.ready(event.currentTarget)}
            onPlaying={event => {
              quality.ready(event.currentTarget);
              onVideoData(event);
              if (quality.firstPlay()) {
                if (automatic && save?.key === downloadKey) save.start(true);
              }
            }}
            onError={onMediaError}
            onTimeUpdate={onTimeUpdate}
            onPlay={() => setPlaying(true)}
            onPause={onPause}
            onEnded={onEnded}
            onClick={handleVideoClick}
            className="h-full w-full object-contain"
          />
        )}
        {!showVideoFrame && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 bg-cover bg-center"
            style={{
              backgroundImage: coverUrl
                ? `url(${JSON.stringify(coverUrl)}), ${gradient}`
                : gradient,
            }}
          />
        )}
        {prep.status === "loading" ? (
          <div className="relative flex h-full w-full flex-col items-center justify-center gap-3 bg-black/35 px-6 text-white">
            <Loader2 size={26} className="animate-spin" />
            <div className="text-[13.5px] font-semibold">{prep.label}</div>
            {typeof prep.percent === "number" && (
              <div className="h-1.5 w-44 overflow-hidden rounded-full bg-white/25">
                <div
                  className="h-full rounded-full bg-white transition-all duration-200"
                  style={{ width: `${Math.max(4, Math.min(100, Math.round(prep.percent)))}%` }}
                />
              </div>
            )}
          </div>
        ) : prep.status === "error" || (prep.status === "idle" && !coverUrl) ? (
          <div className="relative flex h-full w-full flex-col items-center justify-center gap-2.5 bg-black/35 px-6 text-center text-white">
            <div className="text-[13.5px] font-medium">
              {prep.status === "error" ? prep.message : mediaT("player.ready")}
            </div>
            {prep.status === "error" && (
              <div className="flex flex-wrap justify-center gap-2">
                <button
                  type="button"
                  onClick={retryPlayback}
                  className="rounded-full bg-white/20 px-4 py-1.5 text-[12.5px] font-semibold backdrop-blur-xs"
                >
                  {mediaT("retry")}
                </button>
                {openRelink && (
                  <button
                    type="button"
                    onClick={openRelink}
                    className="rounded-full bg-white/20 px-4 py-1.5 text-[12.5px] font-semibold backdrop-blur-xs"
                  >
                    {mediaT("relink.action")}
                  </button>
                )}
              </div>
            )}
          </div>
        ) : null}

        {scrub?.swipeStart !== undefined && (
          <div className="bg-ink-1/90 text-ink-inverse shadow-float pointer-events-none absolute top-1/2 left-1/2 z-30 flex -translate-x-1/2 -translate-y-1/2 items-center gap-2 rounded-xl px-4 py-2 font-mono tabular-nums">
            <span className="text-[17px] font-semibold">{formatTimestampSec(scrub.time)}</span>
            <span className="text-[13px] opacity-80">
              {scrub.time < scrub.swipeStart ? "−" : "+"}
              {formatTimestampSec(Math.abs(scrub.time - scrub.swipeStart))}
            </span>
          </div>
        )}

        {/* 长按倍速徽标 */}
        {longPressSpeed !== null && prep.status === "ready" && (
          <div
            aria-live="polite"
            className="bg-ink-1/90 text-ink-inverse shadow-float pointer-events-none absolute top-3 left-1/2 z-30 flex -translate-x-1/2 items-center gap-1 rounded-full px-3 py-1 font-mono text-[12px] font-semibold tabular-nums"
          >
            <span>{longPressSpeed}x</span>
            <FastForward size={12} fill="currentColor" strokeWidth={0} />
          </div>
        )}

        {/* 上下滑动音量提示 */}
        {volumeHudVisible && prep.status === "ready" && (
          <div
            aria-live="polite"
            className="bg-ink-1/90 text-ink-inverse shadow-float pointer-events-none absolute top-1/2 left-1/2 z-30 flex -translate-x-1/2 -translate-y-1/2 items-center gap-2 rounded-full px-3.5 py-2"
          >
            {videoVolume <= 0.005 ? (
              <VolumeX size={15} />
            ) : videoVolume < 0.5 ? (
              <Volume1 size={15} />
            ) : (
              <Volume2 size={15} />
            )}
            <div className="h-1 w-20 overflow-hidden rounded-full bg-white/25">
              <div
                className="bg-accent h-full rounded-full"
                style={{ width: `${Math.round(videoVolume * 100)}%` }}
              />
            </div>
            <span className="w-8 text-right font-mono text-[11.5px] font-semibold tabular-nums">
              {Math.round(videoVolume * 100)}%
            </span>
          </div>
        )}

        {/* CC 字幕浮层 */}
        {activeCaptionText && showVideoFrame && (
          <div
            className="pointer-events-none absolute inset-x-3 bottom-3 flex justify-center"
            style={
              fullscreen
                ? {
                    bottom: `calc(var(--mobile-safe-bottom) + ${controlsHidden ? "1rem" : "4.75rem"})`,
                  }
                : undefined
            }
          >
            <span
              className={`rounded-lg bg-black/70 px-3 py-1 text-center leading-snug font-medium text-white ${fullscreen ? "text-tau-body-lg max-w-[90%]" : "text-[13px]"}`}
            >
              {activeCaptionText}
            </span>
          </div>
        )}
      </div>

      <div
        className={
          fullscreen
            ? `absolute inset-x-0 bottom-0 flex flex-col bg-linear-to-t from-black/95 via-black/65 to-transparent pt-10 transition-opacity ${controlsHidden ? "pointer-events-none opacity-0" : ""}`
            : "contents"
        }
        style={
          fullscreen
            ? {
                paddingBottom: "var(--mobile-safe-bottom)",
                paddingInline: "max(1rem, var(--mobile-safe-left), var(--mobile-safe-right))",
              }
            : undefined
        }
        inert={controlsHidden}
        onClickCapture={fullscreen ? videoScreen.showControls : undefined}
      >
        {/* 接缝进度条：横贯画面与底栏接缝，不额外占行 */}
        <div
          data-no-edge-back
          data-no-tab-swipe
          className="relative z-10 -my-2.5 flex h-5 shrink-0 cursor-pointer touch-none items-center select-none"
          {...scrubHandlers}
        >
          <div
            className={`bg-track/85 relative w-full transition-[height] duration-150 ${
              isScrubbing ? "h-[5px]" : "h-[3px]"
            }`}
          >
            <div
              className="bg-accent pointer-events-none absolute inset-y-0 left-0"
              style={{ width: `${progressRatio * 100}%` }}
            />
            {durationSec > 0 &&
              chapters.map((chap, idx) => {
                const sec = chap.start / 1000;
                if (sec <= 0) return null;
                const pct = Math.max(0, Math.min(100, (sec / durationSec) * 100));
                return (
                  <span
                    key={`${chap.start}-${idx}`}
                    className="bg-surface pointer-events-none absolute inset-y-0 z-10 w-[2px]"
                    style={{ left: `${pct}%` }}
                  />
                );
              })}
            {durationSec > 0 &&
              noteMarkerSecs.map(sec => {
                const pct = Math.max(1, Math.min(99, (sec / durationSec) * 100));
                return (
                  <span
                    key={`vm-${sec}`}
                    title={mediaT("note.at", { value: formatTimestampSec(sec) })}
                    className="bg-info border-surface pointer-events-none absolute top-1/2 z-20 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full border"
                    style={{ left: `${pct}%` }}
                  />
                );
              })}
          </div>
          <span
            className={`bg-accent border-surface pointer-events-none absolute top-1/2 z-30 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 shadow-xs transition-transform duration-150 ${
              isScrubbing ? "scale-125" : "scale-90"
            }`}
            style={{ left: `${progressRatio * 100}%` }}
          />
          {isScrubbing && scrub.swipeStart === undefined && (
            <span
              className="bg-ink-1 text-ink-inverse pointer-events-none absolute -top-6 z-40 -translate-x-1/2 rounded-md px-1.5 py-0.5 font-mono text-[10.5px] font-semibold whitespace-nowrap tabular-nums shadow-xs"
              style={{ left: `${Math.max(8, Math.min(92, progressRatio * 100))}%` }}
            >
              {formatTimestampSec(displayTimeSec)}
            </span>
          )}
        </div>

        {/* 轻量暖纸播放控制条 */}
        <div
          className={`@container flex shrink-0 items-center justify-between gap-1 ${
            fullscreen
              ? "h-14 text-white [&_button]:min-h-10 [&_button]:min-w-10 [&_svg]:size-5"
              : `bg-hover/50 px-2 ${editingSingleColumn ? "h-[38px]" : "h-[44px] pt-0.5"}`
          }`}
        >
          <div className="flex min-w-0 items-center gap-0.5">
            <button
              type="button"
              disabled={prep.status !== "ready"}
              onMouseDown={editingSingleColumn ? e => e.preventDefault() : undefined}
              onClick={togglePlay}
              className="bg-hover text-ink-1 active:bg-press mr-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-full transition-colors disabled:opacity-45"
              aria-label={playing ? mediaT("pause") : mediaT("play")}
            >
              {playing ? (
                <Pause size={15} fill="currentColor" strokeWidth={0} />
              ) : (
                <Play size={15} fill="currentColor" strokeWidth={0} className="translate-x-[1px]" />
              )}
            </button>
            <button
              type="button"
              onMouseDown={editingSingleColumn ? e => e.preventDefault() : undefined}
              onClick={() => seekBy(-15)}
              className="text-ink-2 active:bg-press grid h-7 w-7 shrink-0 place-items-center rounded-lg transition-colors"
              aria-label={mediaT("back15")}
            >
              <RotateCcw size={15} />
            </button>
            {!editingSingleColumn && (
              <button
                type="button"
                onClick={() => seekBy(15)}
                className="text-ink-2 active:bg-press grid h-7 w-7 shrink-0 place-items-center rounded-lg transition-colors"
                aria-label={mediaT("forward15")}
              >
                <RotateCw size={15} />
              </button>
            )}
            <span className="text-ink-2 ml-1 truncate font-mono text-[11.5px] font-medium tabular-nums">
              {formatTimestampSec(displayTimeSec)}
              <span className="text-ink-3"> / {formatTimestampSec(durationSec)}</span>
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {!editingSingleColumn && segments.length > 0 && (
              <button
                type="button"
                aria-pressed={ccEnabled}
                onClick={() => setCcEnabled(prev => !prev)}
                className={`inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11.5px] font-semibold transition-colors ${
                  ccEnabled ? "bg-hover text-ink-1" : "text-ink-3 hover:bg-hover active:bg-press"
                }`}
                aria-label={mediaT("captions.toggle")}
              >
                <Captions size={14} />
                {ccEnabled && <span className="bg-accent h-1.5 w-1.5 rounded-full" />}
              </button>
            )}
            <VideoQualityMenu
              mobile
              tone={fullscreen ? "float" : "surface"}
              control={qualityMenu}
              recovery={prep.status === "error"}
              video={prep.status === "ready" ? videoEl : null}
              onOpenChange={setQualityOpen}
            />
            <button
              type="button"
              onMouseDown={editingSingleColumn ? e => e.preventDefault() : undefined}
              onClick={cycleSpeed}
              className={`active:bg-press h-7 min-w-8 rounded-lg px-1.5 font-mono text-[11.5px] font-semibold tabular-nums transition-colors ${
                speed !== 1 ? "bg-hover text-ink-1" : "text-ink-2 hover:bg-hover"
              }`}
            >
              {speed}x
            </button>
            <button
              type="button"
              aria-label={mediaT(fullscreen ? "fullscreen.exit" : "fullscreen")}
              aria-expanded={fullscreen}
              disabled={!fullscreen && prep.status !== "ready"}
              onClick={videoScreen.toggle}
              className="text-ink-1 active:bg-press grid size-8 shrink-0 place-items-center rounded-lg disabled:opacity-45"
            >
              {fullscreen ? <Minimize size={18} /> : <Maximize size={18} />}
            </button>
          </div>
        </div>
      </div>
    </dialog>
  );

  const renderAudioPlayer = () => {
    const isNeedsRecordStart =
      entry?.sourceKind === "recording" && !entry.sourcePath && !recordingId;
    const hasAudioMediaBody = !recordingId && !isNeedsRecordStart && prep.status !== "error";

    return (
      <div
        className={
          collapseToMiniPlayer
            ? "hidden"
            : `bg-surface border-line-2 shrink-0 border-b ${hasAudioMediaBody ? "" : "px-4 py-2.5"}`
        }
      >
        {prep.status === "ready" && (
          <audio
            key={prep.src}
            ref={node => {
              mediaRef.current = node;
            }}
            src={prep.src}
            preload="metadata"
            onLoadedMetadata={onMetadata}
            onError={onMediaError}
            onTimeUpdate={onTimeUpdate}
            onPlay={() => setPlaying(true)}
            onPause={onPause}
            onEnded={onEnded}
            className="hidden"
          />
        )}

        {recordingId ? (
          /* 实时单段录音态 */
          <div className="space-y-3">
            <div className="bg-tag-5-soft/50 flex h-12 items-center justify-center gap-[3px] rounded-2xl px-3">
              {recordingLevels.map((lvl, i) => (
                <span
                  key={i}
                  className="bg-tag-5 w-[3px] rounded-full transition-all duration-100"
                  style={{ height: `${Math.round(Math.min(1, Math.max(0.14, lvl)) * 100)}%` }}
                />
              ))}
            </div>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span
                  className={`h-2.5 w-2.5 rounded-full ${
                    recordingPaused ? "bg-ink-3" : "bg-tag-5 animate-pulse"
                  }`}
                />
                <span className="text-ink-1 font-mono text-[15px] font-bold tabular-nums">
                  {formatMediaDuration(recordingElapsedMs)}
                </span>
                <span className="text-ink-3 text-[12px]">
                  {recordingPaused ? mediaT("paused") : mediaT("record.active")}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleTogglePauseRecording()}
                  className="bg-hover text-ink-1 rounded-full px-3.5 py-1.5 text-[13px] font-semibold"
                >
                  {recordingPaused ? mediaT("resume") : mediaT("pause")}
                </button>
                <button
                  type="button"
                  onClick={() => void handleStopRecording()}
                  className="bg-tag-5 text-ink-inverse inline-flex items-center gap-1 rounded-full px-3.5 py-1.5 text-[13px] font-semibold"
                >
                  <Square size={12} fill="currentColor" strokeWidth={0} />
                  <span>{mediaT("record.stop")}</span>
                </button>
              </div>
            </div>
          </div>
        ) : isNeedsRecordStart ? (
          <div className="flex flex-wrap items-center justify-between gap-2.5 py-2">
            {recordingStage === "recover" ? (
              <p className="text-ink-2 min-w-0 flex-1 text-[13px] font-medium">
                {mediaT("record.found")}
              </p>
            ) : (
              <span className="text-ink-2 text-[13.5px]">{mediaT("record.title")}</span>
            )}
            <div className="flex shrink-0 items-center gap-2">
              {recordingStage === "recover" && (
                <button
                  type="button"
                  onClick={() => setDiscardRecordingOpen(true)}
                  className="bg-hover text-ink-2 active:bg-press rounded-full px-3.5 py-2 text-[13px] font-semibold"
                >
                  {mediaT("record.discardAudio")}
                </button>
              )}
              <button
                type="button"
                disabled={
                  !noteItems.length || recordingStage === "starting" || recordingStage === "saving"
                }
                onClick={() =>
                  recordingStage === "recover"
                    ? void handleStopRecording()
                    : void beginLiveRecording()
                }
                className="bg-tag-5 text-ink-inverse inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[13px] font-semibold disabled:opacity-55"
              >
                <Mic size={14} />
                <span>
                  {recordingStage === "recover"
                    ? mediaT("record.recover")
                    : recordingStage === "saving"
                      ? mediaT("saving")
                      : recordingStage === "starting"
                        ? mediaT("record.preparing")
                        : mediaT("record.start")}
                </span>
              </button>
            </div>
          </div>
        ) : prep.status === "error" ? (
          <div className="bg-hover flex flex-wrap items-center gap-2 rounded-2xl px-3.5 py-3">
            <span className="text-ink-2 mr-auto text-[13px]">{prep.message}</span>
            <button
              type="button"
              onClick={retryPlayback}
              className="bg-accent-soft text-accent-text shrink-0 rounded-full px-3.5 py-1.5 text-[12.5px] font-semibold"
            >
              {mediaT("retry")}
            </button>
            {openRelink && (
              <button
                type="button"
                onClick={openRelink}
                className="bg-accent-soft text-accent-text shrink-0 rounded-full px-3.5 py-1.5 text-[12.5px] font-semibold"
              >
                {mediaT("relink.action")}
              </button>
            )}
          </div>
        ) : (
          <div className="flex flex-col">
            {audioPeaks.length > 0 ? (
              /* 真实音频波形轨道 + 笔记时间点竖针（支持触摸拖拽） */
              <div
                className="relative flex h-12 cursor-pointer touch-none items-center gap-[3px] px-4 pt-2 pb-1.5 select-none"
                {...scrubHandlers}
              >
                {audioPeaks.map((val, idx) => {
                  const barRatio = idx / audioPeaks.length;
                  const active = barRatio <= progressRatio;
                  return (
                    <span
                      key={idx}
                      className={`pointer-events-none flex-1 rounded-full transition-colors ${
                        active ? "bg-accent" : "bg-ink-3/30"
                      }`}
                      style={{ height: `${Math.max(18, Math.round(val * 100))}%` }}
                    />
                  );
                })}
                {durationSec > 0 &&
                  noteMarkerSecs.map(sec => {
                    const pct = Math.max(1, Math.min(99, (sec / durationSec) * 100));
                    return (
                      <span
                        key={`am-${sec}`}
                        title={mediaT("note.at", { value: formatTimestampSec(sec) })}
                        className="bg-info pointer-events-none absolute top-2 bottom-1.5 w-[2px] -translate-x-1/2 rounded-full"
                        style={{ left: `${pct}%` }}
                      />
                    );
                  })}
                {isScrubbing && (
                  <span
                    className="bg-ink-1 text-ink-inverse pointer-events-none absolute top-0.5 z-40 -translate-x-1/2 rounded-md px-1.5 py-0.5 font-mono text-[10.5px] font-semibold whitespace-nowrap tabular-nums shadow-xs"
                    style={{ left: `${Math.max(10, Math.min(90, progressRatio * 100))}%` }}
                  >
                    {formatTimestampSec(displayTimeSec)}
                  </span>
                )}
              </div>
            ) : (
              /* 无本地峰值时退化为贴边细进度条，不留空带 */
              <div
                className="relative z-10 -my-2.5 flex h-5 shrink-0 cursor-pointer touch-none items-center select-none"
                {...scrubHandlers}
              >
                <div
                  className={`bg-track/85 relative w-full transition-[height] duration-150 ${
                    isScrubbing ? "h-[5px]" : "h-[3px]"
                  }`}
                >
                  <div
                    className="bg-accent pointer-events-none absolute inset-y-0 left-0"
                    style={{ width: `${progressRatio * 100}%` }}
                  />
                  {durationSec > 0 &&
                    noteMarkerSecs.map(sec => {
                      const pct = Math.max(1, Math.min(99, (sec / durationSec) * 100));
                      return (
                        <span
                          key={`am-${sec}`}
                          title={mediaT("note.at", { value: formatTimestampSec(sec) })}
                          className="bg-info border-surface pointer-events-none absolute top-1/2 z-20 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full border"
                          style={{ left: `${pct}%` }}
                        />
                      );
                    })}
                </div>
                <span
                  className={`bg-accent border-surface pointer-events-none absolute top-1/2 z-30 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 shadow-xs transition-transform duration-150 ${
                    isScrubbing ? "scale-125" : "scale-90"
                  }`}
                  style={{ left: `${progressRatio * 100}%` }}
                />
                {isScrubbing && (
                  <span
                    className="bg-ink-1 text-ink-inverse pointer-events-none absolute top-5 z-40 -translate-x-1/2 rounded-md px-1.5 py-0.5 font-mono text-[10.5px] font-semibold whitespace-nowrap tabular-nums shadow-xs"
                    style={{ left: `${Math.max(8, Math.min(92, progressRatio * 100))}%` }}
                  >
                    {formatTimestampSec(displayTimeSec)}
                  </span>
                )}
              </div>
            )}

            {/* 与视频同源的轻量暖纸播放控制条 */}
            <div className="bg-hover/50 @container flex h-[44px] shrink-0 items-center justify-between gap-1.5 px-3 pt-0.5">
              <div className="flex min-w-0 items-center gap-0.5">
                <button
                  type="button"
                  disabled={prep.status !== "ready"}
                  onClick={togglePlay}
                  className="bg-hover text-ink-1 active:bg-press mr-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-full transition-colors disabled:opacity-45"
                  aria-label={playing ? mediaT("pause") : mediaT("play")}
                >
                  {prep.status === "loading" ? (
                    <Loader2 size={15} className="animate-spin" />
                  ) : playing ? (
                    <Pause size={15} fill="currentColor" strokeWidth={0} />
                  ) : (
                    <Play
                      size={15}
                      fill="currentColor"
                      strokeWidth={0}
                      className="translate-x-[1px]"
                    />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => seekBy(-15)}
                  className="text-ink-2 active:bg-press grid h-7 w-7 shrink-0 place-items-center rounded-lg transition-colors"
                  aria-label={mediaT("back15")}
                >
                  <RotateCcw size={15} />
                </button>
                <button
                  type="button"
                  onClick={() => seekBy(15)}
                  className="text-ink-2 active:bg-press grid h-7 w-7 shrink-0 place-items-center rounded-lg transition-colors"
                  aria-label={mediaT("forward15")}
                >
                  <RotateCw size={15} />
                </button>
                <span className="text-ink-2 ml-1 truncate font-mono text-[11.5px] font-medium tabular-nums">
                  {prep.status === "loading" ? (
                    prep.label
                  ) : (
                    <>
                      {formatTimestampSec(displayTimeSec)}
                      <span className="text-ink-3"> / {formatTimestampSec(durationSec)}</span>
                    </>
                  )}
                </span>
              </div>

              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  disabled={!canAnalyzeAudio}
                  aria-pressed={skipSilence}
                  onClick={() => {
                    const next = !skipSilence;
                    setSkipSilence(next);
                    toast({
                      type: "info",
                      text: next ? mediaT("skip.on") : mediaT("skip.off"),
                    });
                  }}
                  className={`inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11.5px] font-semibold transition-colors disabled:opacity-40 ${
                    skipSilence
                      ? "bg-hover text-ink-1"
                      : "text-ink-2 hover:bg-hover active:bg-press"
                  }`}
                >
                  <span>{mediaT("skip.action")}</span>
                  {skipSilence && <span className="bg-accent h-1.5 w-1.5 rounded-full" />}
                </button>
                <button
                  type="button"
                  onClick={cycleSpeed}
                  className={`active:bg-press h-7 min-w-8 rounded-lg px-1.5 font-mono text-[11.5px] font-semibold tabular-nums transition-colors ${
                    speed !== 1 ? "bg-hover text-ink-1" : "text-ink-2 hover:bg-hover"
                  }`}
                >
                  {speed}x
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  };

  const renderMiniPlayerBar = () => {
    if (!collapseToMiniPlayer || (showingChat && keyboard.viewportHeight < 240)) return null;
    return (
      <div className="bg-hover/50 border-line-2 relative flex h-[48px] shrink-0 items-center gap-2 border-b px-3">
        <button
          type="button"
          disabled={prep.status !== "ready"}
          onMouseDown={e => e.preventDefault()}
          onClick={togglePlay}
          className="bg-hover text-ink-1 active:bg-press grid h-8 w-8 shrink-0 place-items-center rounded-full transition-colors disabled:opacity-45"
          aria-label={playing ? mediaT("pause") : mediaT("play")}
        >
          {playing ? (
            <Pause size={14} fill="currentColor" strokeWidth={0} />
          ) : (
            <Play size={14} fill="currentColor" strokeWidth={0} className="translate-x-[1px]" />
          )}
        </button>

        <div className="min-w-0 flex-1">
          <div className="text-ink-1 truncate text-[12.5px] font-semibold">
            {entry?.title ?? ""}
          </div>
          <div className="text-ink-3 font-mono text-[11px] tabular-nums">
            {formatTimestampSec(displayTimeSec)} / {formatTimestampSec(durationSec)} · {speed}x
          </div>
        </div>

        <button
          type="button"
          onMouseDown={e => e.preventDefault()}
          onClick={() => seekBy(-10)}
          className="text-ink-2 active:bg-press grid h-8 w-8 shrink-0 place-items-center rounded-full"
          aria-label={mediaT("back10")}
        >
          <RotateCcw size={14} />
        </button>
        <button
          type="button"
          onClick={() => {
            if (document.activeElement instanceof HTMLElement) {
              document.activeElement.blur();
            }
          }}
          className="bg-hover text-ink-1 active:bg-press shrink-0 rounded-full px-2.5 py-1 text-[12px] font-semibold"
        >
          {mediaT("expand")}
        </button>

        {/* 底部细进度线 */}
        <div className="bg-hover absolute inset-x-0 bottom-0 h-[2px]">
          <div className="bg-accent h-full" style={{ width: `${progressRatio * 100}%` }} />
        </div>
      </div>
    );
  };

  if (isLoading && !entry) {
    return (
      <div className="bg-page flex h-full flex-col">
        <PageHeader title={mediaT("loading")} onBack={onBack} />
        <div className="text-ink-3 grid flex-1 place-items-center text-[14px]">
          {mediaT("loading")}
        </div>
      </div>
    );
  }

  if (!entry || !detail) {
    return (
      <div className="bg-page flex h-full flex-col">
        <PageHeader title={mediaT("library.title")} onBack={onBack} />
        <div className="text-ink-3 grid flex-1 place-items-center text-[14px]">
          <button onClick={() => void refetch()}>
            {String(detailError).includes("MEDIA_NOT_FOUND")
              ? mediaT("source.deleted")
              : mediaT("load.retry")}
          </button>
        </div>
      </div>
    );
  }

  const displayedNoteItems = missingTab && pinnedTab ? [...noteItems, pinnedTab] : noteItems;
  const activeNoteIndex = Math.max(
    0,
    displayedNoteItems.findIndex(item => item.id === activeNoteTabId)
  );
  const activeNoteItem = displayedNoteItems[activeNoteIndex];
  const activeNoteLabel = activeNoteItem
    ? (activeNoteTitleDraft?.id === activeNoteItem.id
        ? activeNoteTitleDraft.title.trim()
        : activeNoteItem.title?.trim()) || mediaT("note.number", { number: activeNoteIndex + 1 })
    : "";

  const openTranscript = async () => {
    if ((await editorHandleRef.current?.flush()) !== false) setActiveSubTab("transcript");
  };
  const openChat = async (input?: ChatInput, timeSec?: number) => {
    if (!MediaChat || recordingId) return;
    if (showingNotes && (await editorHandleRef.current?.flush()) === false) return;
    if (input && timeSec != null)
      chatState.promote(
        mediaChatInput(input, detail, timeSec, includeNote ? activeNoteItem : undefined)
      );
    setActiveSubTab("ai");
  };
  const getCurrentTime = () => mediaRef.current?.currentTime ?? currentTimeRef.current;
  const captureVideoScreenshot = () => {
    const target = editorHandleRef.current?.screenshotTarget();
    frames.capture(mediaRef.current, target);
  };
  const editorNode = (
    <MediaNoteEditor
      ref={editorHandleRef}
      kind={kind}
      stamp={stamp}
      onReady={onEditorReady}
      noteItems={displayedNoteItems}
      activeTabId={activeNoteTabId}
      onSelectTab={setActiveNoteTabId}
      onCreateTab={async () => {
        const created = await mutations.createNoteTab.mutateAsync({ kind, id });
        setActiveNoteTabId(created.id);
        setActiveSubTab("notes");
      }}
      onRenameTab={async (itemId, title) => {
        await mutations.renameNoteTab.mutateAsync({ kind, id, itemId, title });
      }}
      onDeleteTab={async itemId => {
        if ((recordingBusy.current || session.current) && noteItems[0]?.id === itemId) {
          toast({ type: "warning", text: mediaT("record.busy") });
          return;
        }
        const deleted = await mutations.deleteNoteTab.mutateAsync({ kind, id, itemId });
        if (!deleted) throw new Error("MEDIA_NOTE_DELETE_FAILED");
        if (itemId === activeNoteTabId) {
          setPinnedTab(undefined);
          setActiveNoteTabId(noteItems.find(tab => tab.id !== itemId)?.id ?? 0);
        }
      }}
      getCurrentTimeSec={getCurrentTime}
      currentTimeSec={displayTimeSec}
      canCaptureScreenshot={kind === "video" && showVideoFrame}
      onRequestScreenshot={captureVideoScreenshot}
      hasTranscript={entry.transcriptStatus === "ready"}
      onOpenTranscript={openTranscript}
      isWideTwoCol={isWideTwoCol}
      capturing={frames.saving}
      onSavingChange={setNoteSaving}
      onTitleDraftChange={setActiveNoteTitleDraft}
      onNoteMarkersChange={setNoteMarkerSecs}
    />
  );

  const transcriptNode = (
    <MediaTranscriptView
      transcript={detail.transcript}
      hasTranscript={entry.transcriptStatus === "ready"}
      segments={segments}
      chapters={chapters}
      speakers={speakers}
      currentTimeMs={displayTimeSec * 1000}
      canFetchCaptions={canFetchCaptions}
      fetchingCaptions={fetchingCaptions}
      onFetchCaptions={handleFetchCaptions}
      onImportTranscript={handleImportTranscript}
      onSeek={sec => seekTo(sec, true)}
      onQuote={noteItems.length ? handleQuoteFromTranscript : undefined}
      onAsk={
        MediaChat
          ? (text, timeSec) => void openChat({ text: mediaT("ai.askQuote", { text }) }, timeSec)
          : undefined
      }
    />
  );

  const subTabBar = (
    <div className="bg-surface flex h-[42px] shrink-0 items-center justify-between gap-2 px-3.5 pt-1.5 pb-0.5">
      <div className="flex min-w-0 items-center gap-1.5">
        {activeNoteItem ? (
          <button
            type="button"
            aria-label={mediaT("note.manage")}
            onClick={() => {
              if (!showingNotes) {
                setActiveSubTab("notes");
              } else {
                editorHandleRef.current?.openNoteManager();
              }
            }}
            className={`active:bg-press hover:bg-hover inline-flex h-[30px] max-w-[220px] min-w-0 items-center gap-1 rounded-lg px-1.5 transition-colors ${
              showingNotes ? "text-ink-1 font-bold" : "text-ink-3 font-semibold"
            }`}
          >
            <span className="truncate text-[14px]">{activeNoteLabel}</span>
            {displayedNoteItems.length > 1 && (
              <span className="bg-hover text-ink-3 inline-flex h-[18px] shrink-0 items-center rounded-full px-1.5 font-mono text-[11px] font-semibold tabular-nums">
                {activeNoteIndex + 1}/{displayedNoteItems.length}
              </span>
            )}
            <ChevronDown size={14} className="shrink-0 opacity-70" />
          </button>
        ) : !showingNotes ? (
          <button
            type="button"
            onClick={() => editorHandleRef.current?.createNote()}
            className="text-ink-2 hover:bg-hover active:bg-press inline-flex h-[30px] items-center gap-1 rounded-lg px-2 text-[13px] font-semibold transition-colors"
          >
            <Plus size={14} />
            <span>{mediaT("note.new")}</span>
          </button>
        ) : (
          <span className="text-ink-1 px-1.5 text-[14px] font-bold">{mediaT("notes")}</span>
        )}
        {noteSaving && showingNotes && (
          <span className="text-ink-3 shrink-0 text-[11px]">{mediaT("meta.saving")}</span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {isWideTwoCol && showingNotes && activeNoteItem && (
          <button
            type="button"
            onClick={() => editorHandleRef.current?.createNote()}
            disabled={mutations.createNoteTab.isPending}
            className="text-ink-2 active:bg-press inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium disabled:opacity-50"
          >
            <Plus size={13} />
            {mediaT("note.new")}
          </button>
        )}
        {!isWideTwoCol && !recordingId && (
          <button
            type="button"
            aria-pressed={activeSubTab === "transcript"}
            onClick={() => {
              if (activeSubTab === "transcript") {
                setActiveSubTab("notes");
              } else {
                void openTranscript();
              }
            }}
            className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-semibold transition-colors ${
              activeSubTab === "transcript"
                ? "bg-ink-1 text-ink-inverse"
                : "bg-hover text-ink-2 active:bg-press"
            }`}
          >
            <AlignLeft size={13} />
            <span>{mediaT("transcript")}</span>
            {segments.length > 0 && (
              <span className="font-mono text-[11px] tabular-nums opacity-75">
                {segments.length}
              </span>
            )}
          </button>
        )}
        {MediaChat && !recordingId && (
          <button
            type="button"
            aria-pressed={showingChat}
            onClick={() => (showingChat ? setActiveSubTab("notes") : void openChat())}
            className="bg-hover text-ink-2 active:bg-press aria-pressed:bg-ink-1 aria-pressed:text-ink-inverse inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-semibold transition-colors"
          >
            <Sparkles size={13} />
            AI
          </button>
        )}
      </div>
    </div>
  );

  const handleBackClick = () => {
    if (pageContext) onBack();
    else
      void beforeLeaveRef.current().then(allowed => {
        if (allowed) onBack();
      });
  };

  return (
    <div className="mobile-kb-screen bg-surface flex flex-col overflow-hidden">
      <PageHeader>
        <PageHeaderButton
          icon={<ChevronLeft size={22} strokeWidth={2.4} />}
          aria-label={mediaT("back")}
          onClick={handleBackClick}
        />
        <h1 className="text-ink-1 min-w-0 flex-1 truncate pr-1 text-[16px] font-bold">
          {entry.title}
        </h1>
        <div className="flex shrink-0 items-center">
          {recordingId ? (
            <PageHeaderTextButton
              tone="muted"
              className="!text-tag-5 font-semibold"
              onClick={() => setDiscardRecordingOpen(true)}
            >
              {mediaT("discard")}
            </PageHeaderTextButton>
          ) : (
            <MediaDetailMetaPill entry={entry} onClick={() => setMetaSheetOpen(true)} />
          )}
        </div>
      </PageHeader>

      {detailError && (
        <div className="bg-tag-5-soft text-tag-5 flex shrink-0 items-center justify-between gap-3 px-4 py-2 text-[12.5px] font-semibold">
          <span className="truncate">
            {String(detailError).includes("MEDIA_NOT_FOUND")
              ? mediaT("source.deleted")
              : mediaT("load.retry")}
          </span>
          <button
            type="button"
            onClick={() => void refetch()}
            className="bg-surface/80 text-tag-5 shrink-0 rounded-full px-3 py-1 text-[12px] font-semibold"
          >
            {mediaT("retry")}
          </button>
        </div>
      )}
      {autoCompletedBanner && (
        <div className="bg-accent-soft text-accent-text flex shrink-0 items-center justify-between px-4 py-2 text-[12.5px] font-semibold">
          <span>
            {mediaT("auto.mark")}
            {kind === "audio" ? mediaT("listened") : mediaT("watched")}
          </span>
          <button
            type="button"
            onClick={() => {
              setAutoCompletedBanner(false);
              void mutations.suppressAutoComplete.mutateAsync({ kind, id });
            }}
            className="inline-flex items-center gap-1 underline underline-offset-2"
          >
            <Undo2 size={13} />
            <span>{mediaT("undo")}</span>
          </button>
        </div>
      )}

      <div
        className={
          isWideTwoCol
            ? "flex min-h-0 flex-1 overflow-hidden"
            : "flex min-h-0 flex-1 flex-col overflow-hidden"
        }
      >
        <div
          className={
            isWideTwoCol
              ? "border-line-1 flex w-[46%] min-w-[340px] shrink-0 flex-col border-r"
              : "contents"
          }
        >
          {kind === "video" ? renderVideoPlayer() : renderAudioPlayer()}
          {renderMiniPlayerBar()}
          {!isWideTwoCol && !editingSingleColumn && subTabBar}
          {!recordingId && (isWideTwoCol || activeSubTab === "transcript") && transcriptNode}
        </div>
        <div
          className={
            isWideTwoCol || showingNotes || showingChat
              ? "flex min-h-0 min-w-0 flex-1 flex-col"
              : "hidden"
          }
        >
          {isWideTwoCol && subTabBar}
          <div className={showingNotes ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
            {editorNode}
          </div>
          {showingChat && MediaChat && (
            <div className="bg-surface flex min-h-0 flex-1 flex-col overflow-hidden pb-[var(--mobile-screen-safe-bottom)]">
              <Suspense fallback={null}>
                <MediaChat
                  state={chatState}
                  detail={detail}
                  note={activeNoteItem}
                  includeNote={includeNote}
                  onToggleNote={() => setIncludeNote(value => !value)}
                  currentTime={displayTimeSec}
                  getCurrentTime={getCurrentTime}
                  onSeek={seekTo}
                  onCapture={
                    kind === "video" && showVideoFrame ? captureVideoScreenshot : undefined
                  }
                />
              </Suspense>
            </div>
          )}
        </div>
      </div>

      {frames.frame && (
        <BottomSheet
          open
          title={mediaT("capture") + " · " + formatTimestampSec(frames.frame.time)}
          onClose={frames.close}
        >
          <img
            className="max-h-[40dvh] w-full rounded-xl object-contain"
            src={frames.frame.preview}
            alt={mediaT("capture")}
          />
          <div className="flex gap-2 py-3">
            {frames.frame.insert && (
              <button
                type="button"
                disabled={frames.saving}
                className="bg-hover text-ink-1 h-11 flex-1 rounded-xl font-semibold"
                onClick={() =>
                  void frames.save().then(saved => {
                    if (saved) setActiveSubTab("notes");
                  })
                }
              >
                {mediaT("ai.insert")}
              </button>
            )}
            <button
              type="button"
              disabled={frames.saving}
              className="bg-accent text-ink-inverse h-11 flex-1 rounded-xl font-semibold"
              onClick={() => {
                const frame = frames.frame;
                if (!frame) return;
                frames.close();
                void openChat({ text: mediaT("ai.askFrame"), images: [frame.preview] }, frame.time);
              }}
            >
              {mediaT("ai.ask")}
            </button>
          </div>
        </BottomSheet>
      )}

      <MediaMetaSheet
        onRelink={openRelink}
        download={
          cachedItem?.key === downloadKey && (cached ?? cachedItem.local)
            ? {
                label: mediaT("cache.remove"),
                onClick: () =>
                  void cachedItem
                    .clear()
                    .then(() => {
                      mobileVideoDownloads.cancel(downloadKey);
                      if (cachedItem.local) {
                        quality.firstPlay();
                        setPrepNonce(n => n + 1);
                      }
                    })
                    .catch(() => toast({ type: "error", text: mediaT("cache.clearFailed") })),
              }
            : save?.key === downloadKey
              ? {
                  label:
                    task?.state === "saving"
                      ? `${mediaT("cache.cancel")} · ${task.percent}%`
                      : mediaT(task?.state === "failed" ? "cache.retry" : "cache.action"),
                  disabled: task?.state === "done" && cached === undefined,
                  onClick: () =>
                    task?.state === "saving"
                      ? mobileVideoDownloads.cancel(downloadKey)
                      : save.start(false),
                }
              : undefined
        }
        open={metaSheetOpen}
        entry={entry}
        onClose={() => setMetaSheetOpen(false)}
        onUpdateMeta={async patch => {
          if (patch.addTags || patch.removeTags) {
            await mutations.batchUpdate.mutateAsync({
              refs: [{ kind, id }],
              addTags: patch.addTags,
              removeTags: patch.removeTags,
            });
            await refetch();
          } else await mutations.updateMeta.mutateAsync({ kind, id, ...patch });
        }}
        onOpenProject={onOpenProject}
        onDelete={async () => {
          if ((await editorHandleRef.current?.flush()) === false)
            throw new Error("MEDIA_SAVE_FAILED");
          await mutations.deleteBatch.mutateAsync([{ kind, id }]);
          toast({ type: "success", text: mediaT("deleted") });
          onBack();
        }}
      />

      {relinkTarget && relinkTarget === remoteSource && (
        <RemoteMediaRelinkDialog
          entry={entry}
          onClose={closeRelink}
          onSave={mutations.relinkRemote.mutateAsync}
        />
      )}

      <MobileConfirmDialog
        open={discardRecordingOpen}
        title={mediaT("record.confirm")}
        description={mediaT("record.warning")}
        confirmText={discardingRecording ? mediaT("processing") : mediaT("record.confirmDiscard")}
        cancelText={mediaT("record.continue")}
        danger
        loading={discardingRecording}
        onCancel={() => setDiscardRecordingOpen(false)}
        onConfirm={() => void handleConfirmDiscardRecording()}
      />
    </div>
  );
}

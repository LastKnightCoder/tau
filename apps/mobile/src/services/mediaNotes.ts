import {
  captureContentWriteContext,
  assertContentWriteContext,
  type ContentWriteContext,
} from "./content-write-context";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { Channel, invoke } from "@tauri-apps/api/core";
import { runLibraryRequest } from "./database-runtime";
import { prepareCreatedContent } from "./tauri";
import { requestContentPreparation } from "../features/cards/contentSyncBus";

export type MediaNoteKind = "video" | "audio";
export type MediaWatchStatus = "unwatched" | "watching" | "done" | "archived";

// 快速连续进出全屏时，退出必须在上一次转向完成后送达。
let fullscreenChange = Promise.resolve();
export function setVideoFullscreen(direction: "landscape" | "portrait" | null) {
  if (!import.meta.env.TAURI_ENV_PLATFORM) return;
  fullscreenChange = fullscreenChange
    .then(() =>
      invoke<void>("set_video_fullscreen", {
        enabled: direction !== null,
        landscape: direction === "landscape",
      })
    )
    .catch(error => console.warn("[media-notes] 无法切换全屏方向", error));
}

export interface MediaNoteRef {
  kind: MediaNoteKind;
  id: number;
}

export interface MediaLinkedProject {
  id: number;
  itemId: number;
  title: string;
}

export interface MediaNoteEntry {
  key: string;
  kind: MediaNoteKind;
  id: number;
  title: string;
  author: string;
  venue: string;
  memo: string;
  tags: string[];
  watchStatus: MediaWatchStatus;
  prevWatchStatus: Exclude<MediaWatchStatus, "archived">;
  autoCompleteSuppressed: boolean;
  durationMs: number | null;
  lastPositionMs: number;
  lastOpenTime: number | null;
  createTime: number;
  updateTime: number;
  sourceKind: "local" | "remote" | "plugin" | "recording";
  sourceLabel: string;
  sourcePath: string;
  coverPath: string;
  transcriptStatus: "none" | "ready";
  noteCount: number;
  speakers: string[];
  linkedProjects: MediaLinkedProject[];
}

export interface MediaNoteStatusCounts {
  all: number;
  unwatched: number;
  watching: number;
  done: number;
  archived: number;
}

export interface MediaNoteListResponse {
  items: MediaNoteEntry[];
  total: number;
  counts: MediaNoteStatusCounts;
  continueItems: MediaNoteEntry[];
}

export interface MediaNoteTabItem {
  id: number;
  contentId: number;
  title: string;
  createTime: number;
  updateTime: number;
}

export interface TranscriptSegmentItem {
  start: number;
  end: number;
  text: string;
  speakerId?: string;
}

export interface MediaChapterItem {
  start: number;
  title: string;
}

export interface MediaNoteDetailResponse {
  entry: MediaNoteEntry;
  metaInfo: Record<string, unknown> | null;
  revision: { updateTime: number; contentHash: string; sourceHash: string };
  transcript: string;
  transcriptSegments: TranscriptSegmentItem[];
  speakers: Record<string, string>;
  insights: { version: number; transcriptHash: string; chapters?: MediaChapterItem[] } | null;
  summary: string;
  noteItems: MediaNoteTabItem[];
}

export interface MediaNoteCreatePayload {
  kind: MediaNoteKind;
  title: string;
  metaInfo: Record<string, unknown>;
  author?: string;
  venue?: string;
  memo?: string;
  tags?: string[];
  durationMs?: number | null;
  coverPath?: string;
  initialNoteTitle?: string;
  context?: ContentWriteContext;
  checkActive?: () => void;
}

export interface MediaNoteUpdateMetaPayload {
  kind: MediaNoteKind;
  id: number;
  title?: string;
  author?: string;
  venue?: string;
  memo?: string;
  tags?: string[];
  watchStatus?: MediaWatchStatus | "unarchive";
  coverPath?: string;
  context?: ContentWriteContext;
  metaInfo?: Record<string, unknown>;
  durationMs?: number;
}

export interface MediaNoteBatchUpdatePayload {
  refs: MediaNoteRef[];
  watchStatus?: MediaWatchStatus | "unarchive";
  addTags?: string[];
  removeTags?: string[];
}

export interface MediaProgressPayload {
  kind: MediaNoteKind;
  id: number;
  positionMs: number;
  durationMs?: number | null;
  autoComplete?: boolean;
}

export interface MediaProgressResult {
  watchStatus: MediaWatchStatus;
  autoCompleted: boolean;
  autoCompleteSuppressed: boolean;
  durationMs: number | null;
  lastOpenTime: number;
  lastPositionMs: number;
}

export interface MediaNoteDeleteImpact {
  count: number;
  linkedProjectCount: number;
  noteCount: number;
}

export interface MediaCacheResult {
  localPath: string;
  fileSize: number;
  cached: boolean;
}

export interface MediaCacheProgress {
  stage: "downloading" | "muxing" | "ready" | string;
  percent: number;
}

export interface MediaStreamInput {
  url: string;
  headers?: Record<string, string>;
}

export interface MediaCacheIdentity {
  remote?: boolean;
  cacheKey: string;
  pluginId: string;
  mediaRef: Record<string, unknown>;
}

export interface MediaCachePreparePayload extends MediaCacheIdentity {
  kind: "file" | "split";
  stream?: MediaStreamInput;
  video?: MediaStreamInput;
  audio?: MediaStreamInput;
}

function invokeMedia<T>(
  command: string,
  args: Record<string, unknown> = {},
  fixed?: ContentWriteContext
): Promise<T> {
  return runLibraryRequest(command, async () => {
    const scope = fixed ?? (await captureContentWriteContext());
    assertContentWriteContext(scope);
    const { database, generation } = scope;
    if (!database || !generation) throw new Error("DATABASE_REPLACED");
    const result = await invoke<T>(command, { ...args, context: { database, generation } });
    assertContentWriteContext(scope);
    return result;
  });
}

export async function prepareMediaSource(entry: MediaNoteEntry) {
  const context = await captureContentWriteContext();
  const source = await invokeMedia<
    import("@tau/db-schema/content-identities").ContentEntityReference | null
  >(
    "prepare_content_entity_reference",
    {
      payload: {
        expectedDatabaseName: context.database,
        expectedGeneration: context.generation,
        kind: entry.kind + "-note",
        id: entry.id,
        createdAt: entry.createTime,
      },
    },
    context
  );
  if (!source) throw new Error("MEDIA_NOT_FOUND");
  return source;
}

export function listMediaNotes(): Promise<MediaNoteListResponse> {
  return invokeMedia("media_note_list");
}

export function getMediaNoteDetail(ref: MediaNoteRef): Promise<MediaNoteDetailResponse> {
  return invokeMedia("media_note_get", { payload: ref });
}

export function mediaNoteChats(ref: MediaNoteRef) {
  return invokeMedia<{ id: string; title: string; updateTime: number }[]>("media_note_chats", {
    payload: ref,
  });
}

export function linkMediaChat(
  { kind, id, createTime }: MediaNoteEntry,
  sessionId: string,
  context: ContentWriteContext
) {
  return invokeMedia<void>(
    "media_note_link_chat",
    { payload: { kind, id }, createdAt: createTime, sessionId },
    context
  );
}

export async function createMediaNote(
  payload: MediaNoteCreatePayload
): Promise<MediaNoteDetailResponse> {
  const { context: fixed, checkActive, ...input } = payload;
  const context = fixed ?? (await captureContentWriteContext());
  assertContentWriteContext(context);
  checkActive?.();
  const prepared = await prepareCreatedContent(
    [{ type: "paragraph", children: [{ type: "formatted", text: "" }] }],
    undefined,
    context
  );
  checkActive?.();
  const detail = await invokeMedia<MediaNoteDetailResponse>(
    "media_note_create",
    {
      payload: {
        ...input,
        content: prepared.content,
        contracts: prepared.contracts,
      },
    },
    context
  );
  const firstContentId = detail.noteItems[0]?.contentId;
  if (firstContentId) {
    requestContentPreparation(prepared.resourceScope.expectedDatabaseName, firstContentId);
  }
  return detail;
}

export function relinkRemoteMediaNote({
  context,
  ...payload
}: MediaNoteRef & {
  createTime: number;
  expectedUrl: string;
  url: string;
  context: ContentWriteContext;
}): Promise<void> {
  return invokeMedia("media_note_relink_remote", { payload }, context);
}

export function updateMediaNoteMeta(payload: MediaNoteUpdateMetaPayload): Promise<MediaNoteEntry> {
  const { context, ...input } = payload;
  return invokeMedia("media_note_update_meta", { payload: input }, context);
}

export function batchUpdateMediaNotes(payload: MediaNoteBatchUpdatePayload): Promise<number> {
  return invokeMedia("media_note_batch_update", { payload });
}

export function recordMediaNoteProgress(
  payload: MediaProgressPayload
): Promise<MediaProgressResult> {
  return invokeMedia("media_note_record_progress", { payload });
}

export function suppressMediaNoteAutoComplete(ref: MediaNoteRef): Promise<MediaNoteEntry> {
  return invokeMedia("media_note_suppress_autocomplete", { payload: ref });
}

export function saveMediaNoteTranscript(payload: {
  context: ContentWriteContext;
  signal?: AbortSignal;
  kind: MediaNoteKind;
  id: number;
  revision: { updateTime: number; contentHash: string; sourceHash: string };
  transcript: string;
  transcriptSegments: TranscriptSegmentItem[];
}): Promise<MediaNoteDetailResponse> {
  const { context, signal, ...input } = payload;
  signal?.throwIfAborted();
  return invokeMedia("media_note_save_transcript", { payload: input }, context);
}

export async function createMediaNoteTab(payload: {
  kind: MediaNoteKind;
  id: number;
  title?: string;
}): Promise<MediaNoteTabItem> {
  const context = await captureContentWriteContext();
  const prepared = await prepareCreatedContent(
    [{ type: "paragraph", children: [{ type: "formatted", text: "" }] }],
    undefined,
    context
  );
  const tab = await invokeMedia<MediaNoteTabItem>(
    "media_note_note_create",
    {
      payload: {
        ...payload,
        content: prepared.content,
        contracts: prepared.contracts,
      },
    },
    context
  );
  requestContentPreparation(prepared.resourceScope.expectedDatabaseName, tab.contentId);
  return tab;
}

export function renameMediaNoteTab(payload: {
  kind: MediaNoteKind;
  id: number;
  itemId: number;
  title: string;
}): Promise<MediaNoteTabItem> {
  return invokeMedia("media_note_note_rename", { payload });
}

export function deleteMediaNoteTab(payload: {
  kind: MediaNoteKind;
  id: number;
  itemId: number;
}): Promise<boolean> {
  return invokeMedia("media_note_note_delete", { payload });
}

export function getMediaNoteDeleteImpact(refs: MediaNoteRef[]): Promise<MediaNoteDeleteImpact> {
  return invokeMedia("media_note_delete_impact", { payload: { refs } });
}

export function deleteMediaNotesBatch(refs: MediaNoteRef[]): Promise<number> {
  return invokeMedia("media_note_delete_batch", { payload: { refs } });
}

export interface PlaybackStream extends MediaStreamInput {
  kind: "stream" | "hls";
  mimeType?: string;
  expiresAt?: number;
}

export interface OpenedMediaStream {
  sessionId: string;
  mode: PlaybackStream["kind"];
  url: string;
}

type RefreshRequest = { sessionId: string; requestId: string };
type RefreshStream = (signal: AbortSignal) => Promise<PlaybackStream>;
interface StreamBinding {
  context: ContentWriteContext;
  signal: AbortSignal;
  mode: PlaybackStream["kind"];
  refresh?: RefreshStream;
  onAbort: () => void;
  refreshing?: AbortController;
}

const streams = new Map<string, StreamBinding>();
let opening = 0;
let listener: Promise<UnlistenFn> | undefined;
let unlisten: UnlistenFn | undefined;

function detachListenerIfIdle() {
  if (opening || streams.size || !listener) return;
  listener = undefined;
  const stop = unlisten;
  unlisten = undefined;
  if (stop) void Promise.resolve(stop()).catch(() => undefined);
}

async function refreshRequested(request: RefreshRequest) {
  const binding = streams.get(request.sessionId);
  const controller = new AbortController();
  let settled = false;
  const reply = (next?: PlaybackStream) => {
    if (settled) return;
    settled = true;
    const payload = next
      ? {
          ...request,
          ok: true,
          url: next.url,
          headers: next.headers,
          mimeType: next.mimeType,
          expiresAt: next.expiresAt,
        }
      : { ...request, ok: false };
    void invoke("media_stream_resolve_refresh", { payload }).catch(() => {
      if (next)
        void invoke("media_stream_resolve_refresh", { payload: { ...request, ok: false } }).catch(
          () => undefined
        );
    });
  };
  if (!binding?.refresh) {
    reply();
    return;
  }
  binding.refreshing?.abort();
  binding.refreshing = controller;
  const deadline = setTimeout(() => controller.abort(), 14_500);
  const cancel = () => {
    clearTimeout(deadline);
    reply();
  };
  controller.signal.addEventListener("abort", cancel, { once: true });
  try {
    binding.signal.throwIfAborted();
    assertContentWriteContext(binding.context);
    const next = await binding.refresh(controller.signal);
    assertContentWriteContext(binding.context);
    if (
      !binding.signal.aborted &&
      streams.get(request.sessionId) === binding &&
      next.kind === binding.mode
    )
      reply(next);
  } catch {
    // 即使插件拒绝或已经停用，也要让等待签名的原生请求立即结束。
  } finally {
    clearTimeout(deadline);
    controller.signal.removeEventListener("abort", cancel);
    if (binding.refreshing === controller) binding.refreshing = undefined;
    reply();
  }
}

function releaseNativeStream(sessionId: string) {
  return runLibraryRequest(
    "media_stream_close",
    () => invoke<void>("media_stream_close", { sessionId }),
    { replacementControl: true }
  );
}

export async function openMediaStream(
  source: PlaybackStream,
  context: ContentWriteContext,
  signal: AbortSignal,
  refresh?: RefreshStream
): Promise<OpenedMediaStream> {
  signal.throwIfAborted();
  assertContentWriteContext(context);
  opening++;
  try {
    listener ??= listen<RefreshRequest>("media_stream_refresh_requested", event => {
      void refreshRequested(event.payload);
    });
    unlisten = await listener;
    return await runLibraryRequest("media_stream_open", async () => {
      signal.throwIfAborted();
      assertContentWriteContext(context);
      const { database, generation } = context;
      const opened = await invoke<OpenedMediaStream>("media_stream_open", {
        payload: {
          kind: source.kind,
          url: source.url,
          headers: source.headers,
          mimeType: source.mimeType,
          expiresAt: source.expiresAt,
          refreshable: !!refresh,
        },
        context: { database, generation },
      });
      try {
        signal.throwIfAborted();
        assertContentWriteContext(context);
        const onAbort = () => {
          void closeMediaStream(opened.sessionId).catch(() => undefined);
        };
        streams.set(opened.sessionId, { context, signal, mode: opened.mode, refresh, onAbort });
        signal.addEventListener("abort", onAbort, { once: true });
        return opened;
      } catch (error) {
        // 打开命令返回前页面可能已离开，仍需回收刚分配的 token。
        await releaseNativeStream(opened.sessionId);
        throw error;
      }
    });
  } finally {
    opening--;
    detachListenerIfIdle();
  }
}

export async function closeMediaStream(sessionId: string): Promise<void> {
  const binding = streams.get(sessionId);
  if (!binding) return;
  streams.delete(sessionId);
  binding.signal.removeEventListener("abort", binding.onAbort);
  binding.refreshing?.abort();
  detachListenerIfIdle();
  await releaseNativeStream(sessionId);
}

export async function checkMediaStreamHealth(sessionId: string): Promise<boolean> {
  const binding = streams.get(sessionId);
  if (!binding || binding.signal.aborted) return false;
  const alive = await invokeMedia<boolean>("media_stream_health", { sessionId }, binding.context);
  return alive && streams.get(sessionId) === binding && !binding.signal.aborted;
}

export function getMediaCacheStatus(
  identity: MediaCacheIdentity,
  context: ContentWriteContext,
  lease?: string
): Promise<MediaCacheResult | null> {
  return invokeMedia("media_cache_status", { payload: identity, lease }, context);
}

export const removeMediaCache = (
  identity: MediaCacheIdentity,
  context: ContentWriteContext,
  lease?: string
) => invokeMedia<void>("media_cache_remove", { payload: identity, lease }, context);
export const releaseMediaCache = (lease: string) => invoke<void>("media_cache_release", { lease });
export const manageMediaCache = (clear = false) => invoke<number>("media_cache_manage", { clear });

export async function prepareMediaCache(
  payload: MediaCachePreparePayload,
  context: ContentWriteContext,
  signal: AbortSignal,
  onProgress: (progress: MediaCacheProgress) => void
): Promise<MediaCacheResult> {
  signal.throwIfAborted();
  const taskId = crypto.randomUUID();
  const channel = new Channel<MediaCacheProgress>();
  channel.onmessage = msg => {
    if (!signal.aborted) onProgress(msg);
  };
  const cancel = () => {
    void invoke("media_cache_cancel", { taskId }).catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const result = await invokeMedia<MediaCacheResult>(
      "media_cache_prepare",
      { payload: { ...payload, taskId }, onProgress: channel },
      context
    );
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export function getMediaAudioPeaks(reference: string, buckets = 64): Promise<number[]> {
  return invokeMedia("media_audio_peaks", { payload: { reference, buckets } });
}

/** 解析常见 .srt / .vtt 字幕为标准时间轴分段（毫秒） */
export function parseSubtitleText(raw: string): TranscriptSegmentItem[] {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!normalized) return [];
  const blocks = normalized.split(/\n{2,}/);
  const out: TranscriptSegmentItem[] = [];

  const toMs = (stamp: string): number | null => {
    const cleaned = stamp.trim().replace(",", ".");
    const parts = cleaned.split(":");
    if (parts.length < 2 || parts.length > 3) return null;
    const nums = parts.map(Number);
    if (nums.some(n => !Number.isFinite(n) || n < 0)) return null;
    if (nums.length === 3) return Math.round((nums[0] * 3600 + nums[1] * 60 + nums[2]) * 1000);
    return Math.round((nums[0] * 60 + nums[1]) * 1000);
  };

  for (const block of blocks) {
    const lines = block
      .split("\n")
      .map(l => l.trim())
      .filter(Boolean);
    if (!lines.length || lines[0].startsWith("WEBVTT") || lines[0].startsWith("NOTE")) continue;
    const timeIdx = lines.findIndex(l => l.includes("-->"));
    if (timeIdx < 0) continue;
    const [startRaw, endRaw] = lines[timeIdx].split("-->");
    const start = toMs(startRaw ?? "");
    const end = toMs((endRaw ?? "").trim().split(/\s+/)[0] ?? "");
    if (start === null || end === null || end <= start) continue;
    const text = lines
      .slice(timeIdx + 1)
      .join(" ")
      .replace(/<[^>]+>/g, "")
      .trim();
    if (!text) continue;
    out.push({ start, end, text });
  }
  return out;
}

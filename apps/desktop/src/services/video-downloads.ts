import {
  VideoDownloads,
  useVideoDownload,
  useVideoCachePresence,
} from "@tau/shared/src/components/MediaPlayer/videoDownloads";
import { isEqual } from "lodash";
import { onlineVideoRef, isOnlineVideoType } from "@/types/online-video";
import {
  deleteOnlineVideoCache,
  getOnlineVideoCacheStatus,
  ensureOnlineVideo,
  type OnlineVideoTarget,
} from "@/commands/online-video-cache";
import {
  deleteRemoteVideoCacheEntry,
  getRemoteVideoCacheStatus,
  downloadRemoteVideoWithProgress,
} from "@/commands/remote-video-cache";
import { bindDatabaseCommands, currentCommandScope, subscribeWindowReads } from "./command-context";
import useSettingStore from "@/stores/useSettingStore";

const downloads = new VideoDownloads();
type Target = OnlineVideoTarget | string;
function keyOf(target: Target) {
  return JSON.stringify([
    currentCommandScope()?.connectionId,
    typeof target === "string" ? target : [target.providerId, target.ref],
  ]);
}

let watching = false;
export function downloadVideo(target: Target, automatic: boolean) {
  if (automatic && !useSettingStore.getState().setting.misc.video.autoCacheOnPlay) return;
  if (!watching) {
    watching = true;
    useSettingStore.subscribe((state, previous) => {
      if (previous.setting.misc.video.autoCacheOnPlay && !state.setting.misc.video.autoCacheOnPlay)
        downloads.stop(true);
      if (!isEqual(previous.setting.onlineVideo, state.setting.onlineVideo)) downloads.stop(false);
    });
    subscribeWindowReads(() => downloads.stop(false));
  }
  downloads.start(keyOf(target), automatic, async (signal, progress) => {
    if (typeof target === "string") {
      await downloadRemoteVideoWithProgress({ url: target }, p => progress(p.progress), signal);
      return;
    }
    await ensureOnlineVideo(
      { ...target, automatic },
      {
        signal,
        onProgress: p => {
          const total = (p.videoTotal ?? 0) + (p.audioTotal ?? 0);
          progress(
            p.percent ??
              (total ? (100 * ((p.videoDownloaded ?? 0) + (p.audioDownloaded ?? 0))) / total : 0)
          );
        },
      }
    );
  });
}

export function cancelAutomaticVideoDownload(target: OnlineVideoTarget) {
  downloads.cancelAutomatic(keyOf(target));
}

export function useVideoDownloadAction(
  meta: object | undefined,
  playbackRef?: OnlineVideoTarget["ref"],
  playback?: OnlineVideoTarget["playback"],
  menuOpen = false
) {
  const data = meta as Record<string, unknown> | undefined;
  const target =
    data && isOnlineVideoType(data.type)
      ? {
          providerId: String(data.type),
          playback,
          ref: playbackRef ?? onlineVideoRef(data),
          title: typeof data.title === "string" ? data.title : undefined,
        }
      : data?.type === "remote"
        ? String(data.url)
        : undefined;
  const key = target ? keyOf(target) : "";
  const task = useVideoDownload(downloads, key);
  const cached = useVideoCachePresence(
    key,
    menuOpen,
    task,
    target
      ? async () => {
          const status =
            typeof target === "string"
              ? await getRemoteVideoCacheStatus(target)
              : await getOnlineVideoCacheStatus(target);
          return !!status?.cached;
        }
      : undefined
  );
  const clear = async () => {
    if (!target) return;
    const commands = bindDatabaseCommands(
      {
        getRemoteVideoCacheStatus,
        getOnlineVideoCacheStatus,
        deleteOnlineVideoCache,
        deleteRemoteVideoCacheEntry,
      },
      currentCommandScope()
    );
    if (typeof target === "string") {
      const status = await commands.getRemoteVideoCacheStatus(target);
      if (status?.id) await commands.deleteRemoteVideoCacheEntry(status.id);
    } else {
      const status = await commands.getOnlineVideoCacheStatus(target);
      if (status?.id) await commands.deleteOnlineVideoCache(status.id);
    }
    downloads.cancel(key);
  };
  return {
    task,
    cached,
    clear,
    run: () => {
      if (target) downloadVideo(target, false);
    },
    cancel: () => downloads.cancel(key),
  };
}

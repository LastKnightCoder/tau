import { useEffect } from "react";
import { isDashSource } from "../../../video-stream";

/** 起播前也要读取初始化段，否则媒体元素无法就绪和定位。 */
export function useDashSource(video: HTMLVideoElement | null, src?: string) {
  const enabled = isDashSource(src);
  useEffect(() => {
    if (!video || !src || !enabled) return;
    let closed = false;
    let player: import("dashjs").MediaPlayerClass | undefined;
    const remote = video.disableRemotePlayback;
    const failed = () => {
      if (!closed) video.dispatchEvent(new Event("error"));
    };
    void import("dashjs")
      .then(({ MediaPlayer }) => {
        if (closed) return;
        if ("ManagedMediaSource" in window) video.disableRemotePlayback = true;
        player = MediaPlayer().create();
        player.updateSettings({
          debug: { logLevel: 0 },
          streaming: {
            buffer: {
              bufferTimeDefault: 8,
              bufferTimeAtTopQuality: 8,
              bufferTimeAtTopQualityLongForm: 8,
            },
          },
        });
        player.on(MediaPlayer.events.ERROR, failed);
        player.initialize(video, src.split("#")[0], false);
      })
      .catch(failed);
    return () => {
      closed = true;
      player?.destroy();
      video.disableRemotePlayback = remote;
    };
  }, [video, src, enabled]);
  return enabled;
}

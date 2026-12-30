import type { MediaCapabilities } from "../extensions/media";
import { v4 as getUuid } from "uuid";
import type { Board, VideoElement } from "../types";
import type { OnlineVideoMeta } from "../types/video";
import { videoSize } from "./videoLayout";

export class VideoUtil {
  private static insertCentered(
    board: Board,
    src: string,
    size: ReturnType<typeof videoSize>,
    metaInfo?: VideoElement["metaInfo"]
  ) {
    const { minX, minY, width, height } = board.viewPort;
    board.apply([
      {
        type: "insert_node",
        path: [board.children.length],
        node: {
          id: getUuid(),
          type: "video",
          src,
          x: minX + (width - size.width) / 2,
          y: minY + (height - size.height) / 2,
          ...size,
          ...(metaInfo && { metaInfo }),
        },
      },
    ]);
  }

  static async insertVideo(file: File, board: Board, media: MediaCapabilities) {
    const canSubmit = board.captureSubmission();
    if (!canSubmit()) return;
    const info = await media.videoInfo(file);
    const videoPath = await media.upload?.(file);
    if (videoPath && canSubmit()) this.insertCentered(board, videoPath, videoSize(info));
  }

  private static async getVideoSizeFromUrl(
    url: string
  ): Promise<{ width: number; height: number } | null> {
    if (typeof document === "undefined") return null;
    return new Promise(resolve => {
      const video = document.createElement("video");
      video.onloadedmetadata = () => {
        resolve({ width: video.videoWidth, height: video.videoHeight });
      };
      video.onerror = () => resolve(null);
      video.src = url;
    });
  }

  static async insertVideoFromPath(src: string, board: Board) {
    const canSubmit = board.captureSubmission();
    if (!canSubmit()) return;
    const info = await this.getVideoSizeFromUrl(src);
    if (canSubmit()) this.insertCentered(board, src, videoSize(info));
  }

  static async insertVideoFromUrl(url: string, board: Board) {
    return this.insertVideoFromMeta(board, { type: "remote", url }, url);
  }

  /** 插入视频插件提供的视频：src 保存原页面地址，播放由宿主按 meta 取源。 */
  static async insertVideoFromMeta(board: Board, meta: OnlineVideoMeta, pageUrl: string) {
    if (!board.captureSubmission()()) return;
    const size = videoSize({ width: 1920, height: 1080 }, 640);
    this.insertCentered(board, pageUrl, size, meta);
  }
}

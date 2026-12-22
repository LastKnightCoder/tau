import {
  unwrapRemoteVideoResponse,
  type RemoteVideoResponse,
} from "../../shared/remote-video-failure";
import type { MediaProgressSemantic } from "../../shared/media-progress";
import { invoke, on, off } from "@/electron";
import type { IpcRendererEvent } from "electron";

export interface RemoteVideoCacheEntry {
  id: string;
  url: string;
  localPath: string;
  fileName: string;
  fileSize: number;
  title?: string;
  createdAt: string;
  lastAccessed: string;
}

export interface RemoteVideoCacheProgress extends MediaProgressSemantic {
  requestId: number;
  clientId?: string;
  stage: "downloading" | "completed" | "error";
  progress: number;
  message: string;
  downloaded?: number;
  total?: number;
}

export interface RemoteVideoCacheStatus {
  id?: string;
  cached: boolean;
  localPath?: string;
  fileSize?: number;
}

export const addRemoteVideoCacheEntry = async (payload: {
  url: string;
  localPath: string;
  title?: string;
}): Promise<RemoteVideoCacheEntry> => {
  return unwrapRemoteVideoResponse(
    await invoke<RemoteVideoResponse<RemoteVideoCacheEntry>>("remote-video-cache:add", payload)
  );
};

export const listRemoteVideoCache = async (): Promise<RemoteVideoCacheEntry[]> => {
  return await invoke("remote-video-cache:list");
};

export const deleteRemoteVideoCacheEntry = async (id: string): Promise<boolean> => {
  return await invoke("remote-video-cache:delete", { id });
};

export const clearRemoteVideoCache = async (): Promise<void> => {
  return await invoke("remote-video-cache:clear");
};

export const downloadRemoteVideoWithProgress = async (
  payload: {
    url: string;
    fileName?: string;
  },
  onProgress?: (progress: RemoteVideoCacheProgress) => void,
  signal?: AbortSignal
): Promise<{ localPath: string; fileSize: number; cached: boolean; requestId: number }> => {
  let progressHandler:
    | ((event: IpcRendererEvent, data: RemoteVideoCacheProgress) => void)
    | undefined;

  signal?.throwIfAborted();
  const clientId = crypto.randomUUID();
  const cancel = () =>
    void invoke("remote-video-cache:cancel", { clientId }).catch(() => undefined);
  signal?.addEventListener("abort", cancel, { once: true });
  if (onProgress) {
    progressHandler = (_event: IpcRendererEvent, data: RemoteVideoCacheProgress) => {
      if (data.clientId === clientId) onProgress(data);
    };
    on("remote-video-cache-progress", progressHandler);
  }

  try {
    return unwrapRemoteVideoResponse(
      await invoke<
        RemoteVideoResponse<{
          localPath: string;
          fileSize: number;
          cached: boolean;
          requestId: number;
        }>
      >("remote-video-cache:download-with-progress", { ...payload, clientId })
    );
  } finally {
    signal?.removeEventListener("abort", cancel);
    const handler = progressHandler;
    if (handler) {
      setTimeout(() => {
        off("remote-video-cache-progress", handler);
      }, 100);
    }
  }
};

export const getRemoteVideoCacheStatus = async (
  url: string
): Promise<RemoteVideoCacheStatus | null> => {
  return await invoke("remote-video-cache:get-status", { url });
};

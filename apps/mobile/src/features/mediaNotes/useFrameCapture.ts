import { useState } from "react";
import { toast } from "../../components/toast";
import {
  assertContentWriteContext,
  captureContentWriteContext,
} from "../../services/content-write-context";
import { uploadResource } from "../../services/tauri";
import { chatImageDataUrl } from "../aiChat/attachments";
import { mediaT } from "./i18n";

type InsertFrame = (url: string, timeSec: number) => boolean;
interface Frame {
  time: number;
  canvas: HTMLCanvasElement;
  preview: string;
  insert?: InsertFrame;
}

export function useFrameCapture(id: number) {
  const [frame, setFrame] = useState<Frame>();
  const [saving, setSaving] = useState(false);

  const save = async (target = frame) => {
    if (saving || !target?.insert) return false;
    setSaving(true);
    try {
      const [context, blob] = await Promise.all([
        captureContentWriteContext(),
        new Promise<Blob | null>(resolve => target.canvas.toBlob(resolve, "image/jpeg", 0.88)),
      ]);
      if (!blob) throw new Error("FRAME_ENCODING_FAILED");
      assertContentWriteContext(context);
      const url = await uploadResource({
        database: context.database,
        fileName: `frame-${id}-${Math.floor(target.time)}.jpg`,
        mimeType: "image/jpeg",
        content: blob,
      });
      assertContentWriteContext(context);
      if (!target.insert(url, target.time)) throw new Error("MEDIA_EDITOR_CHANGED");
      setFrame(undefined);
      return true;
    } catch {
      toast.error(mediaT("save.failed"));
      return false;
    } finally {
      setSaving(false);
    }
  };

  function capture(el: HTMLMediaElement | null, insert?: InsertFrame) {
    if (saving) return;
    if (!(el instanceof HTMLVideoElement) || !el.videoWidth || !el.videoHeight) {
      toast({ type: "warning", text: mediaT("capture.notReady") });
      return;
    }
    try {
      const time = el.currentTime;
      const canvas = document.createElement("canvas");
      canvas.width = el.videoWidth;
      canvas.height = el.videoHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("CANVAS_UNAVAILABLE");
      ctx.drawImage(el, 0, 0, canvas.width, canvas.height);
      // 保留原尺寸供笔记插入，只有选了插入才写入资源库。
      if (__TAU_MOBILE_AI_ENABLED__)
        setFrame({ canvas, time, insert, preview: chatImageDataUrl(canvas) });
      else void save({ canvas, time, insert, preview: "" });
    } catch {
      toast({ type: "warning", text: mediaT("capture.blocked") });
    }
  }
  return { capture, frame, saving, save, close: () => setFrame(undefined) };
}

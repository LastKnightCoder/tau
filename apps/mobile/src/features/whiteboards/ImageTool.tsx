import { useRef, useState } from "react";
import { ImagePlus, LoaderCircle } from "lucide-react";
import { ImageUtil, SELECT_TOOL_ID, useWhiteboardAPI } from "@tau/whiteboard";
import { browserMediaInfo } from "@tau/whiteboard/extensions";
import { imageMimeFromBytes } from "@tau/collaboration";
import { toast } from "../../components/toast";
import { useMobileI18n } from "../../services/i18n-react";
import type { MobileBoardSession } from "./session";

export function ImageTool({ session }: { session: MobileBoardSession }) {
  const { t } = useMobileI18n();
  const board = useWhiteboardAPI();
  const input = useRef<HTMLInputElement>(null);
  const ready = useRef<() => boolean>(() => false);
  const [busy, setBusy] = useState(false);
  const add = async (file: File) => {
    const canSubmit = ready.current;
    setBusy(true);
    try {
      const mime = imageMimeFromBytes(new Uint8Array(await file.slice(0, 32).arrayBuffer()));
      if (!mime) throw new Error("图片格式不可用");
      const size = await browserMediaInfo.imageInfo(file);
      if (!size?.height || !size.width || !canSubmit()) throw new Error("图片或页面已失效");
      await session.insertImage(file, mime, src => {
        if (!canSubmit()) throw new Error("白板页面已切换");
        board.setActiveTool(SELECT_TOOL_ID);
        const id = ImageUtil.placeImage(board, src, size);
        board.select([id]);
      });
    } catch {
      if (!board.isDestroyed) toast.error(t("whiteboard.imageError"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <input
        hidden
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp,image/bmp,image/avif"
        onChange={e => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void add(file);
        }}
      />
      <button
        type="button"
        className="chrome-btn"
        disabled={busy}
        aria-label={t("whiteboard.image")}
        aria-busy={busy}
        onClick={() => {
          ready.current = board.captureSubmission();
          input.current?.click();
        }}
      >
        {busy ? <LoaderCircle className="animate-spin" /> : <ImagePlus />}
      </button>
    </>
  );
}

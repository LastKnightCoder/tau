import { useEffect } from "react";
import { useMemoizedFn } from "ahooks";
import { toast } from "@tau/ui";
import { whiteboardFeedback } from "../feedback-i18n";
import {
  DEFAULT_EXPORT_PADDING,
  defaultExportScale,
  resolveExportBackgroundColor,
  resolveExportElements,
} from "../utils/ExportImageUtil";
import { useBoard } from "./useBoard";
import { useBoardCapture, type CaptureBlob } from "./useBoardCapture";
import useTheme from "./useTheme";

export function useCopySelectionPng(captureBlob: CaptureBlob) {
  const board = useBoard();
  const { capture, layer } = useBoardCapture(board, captureBlob);
  const { isDark } = useTheme();
  const copy = useMemoizedFn(async (selectedElementIds: string[]) => {
    const valid = board.captureSubmission();
    const themeMode = isDark ? "dark" : "light";
    try {
      const elements = resolveExportElements({ board, action: "selection", selectedElementIds });
      const blob = await capture({
        elements,
        themeMode,
        backgroundColor: resolveExportBackgroundColor(themeMode),
        padding: DEFAULT_EXPORT_PADDING,
        dpr: defaultExportScale(),
        isolateSelection: true,
        requireImages: true,
        type: "png",
      });
      if (!valid() || !blob?.size || blob.type !== "image/png") throw new Error("选区截图不可用");
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      toast.success(whiteboardFeedback(board, "menus.media.imageCopied"));
    } catch {
      toast.error(whiteboardFeedback(board, "menus.media.copyImageFailed"));
    }
  });
  useEffect(() => {
    board.on("internal:copy-selection-png", copy);
    return () => board.off("internal:copy-selection-png", copy);
  }, [board, copy]);
  return layer;
}

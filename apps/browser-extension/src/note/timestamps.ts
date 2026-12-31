import { Editor, Path, Range, Transforms } from "slate";
import { wrapLink } from "@tau/editor/extensions/link";
import { buildTimestampUrl, formatTimestamp } from "../shared/media";

export function insertVideoTimestamp(editor: Editor, pageUrl: string, seconds: number): void {
  if (!Number.isFinite(seconds) || seconds < 0) return;
  const url = buildTimestampUrl(pageUrl, seconds);
  if (!url) return;
  Editor.withoutNormalizing(editor, () => {
    if (!editor.children.length)
      Transforms.insertNodes(
        editor,
        { type: "paragraph", children: [{ type: "formatted", text: "" }] },
        { at: [0] }
      );
    if (!editor.selection) Transforms.select(editor, Editor.end(editor, []));
    const voidEntry = Editor.void(editor);
    if (voidEntry) {
      const path = Path.next(voidEntry[1]);
      Transforms.insertNodes(
        editor,
        { type: "paragraph", children: [{ type: "formatted", text: "" }] },
        { at: path }
      );
      Transforms.select(editor, Editor.start(editor, path));
    }
    if (!editor.selection) return;
    if (Range.isExpanded(editor.selection)) Transforms.delete(editor);
    const selection = editor.selection;
    if (!selection) return;
    const start = Editor.pointRef(editor, selection.anchor, { affinity: "backward" });
    try {
      Transforms.insertText(editor, `⏱ ${formatTimestamp(seconds)}`);
      if (!start.current || !editor.selection) return;
      Transforms.select(editor, { anchor: start.current, focus: editor.selection.focus });
      const linkPath = wrapLink(editor, url);
      if (linkPath)
        Transforms.insertNodes(
          editor,
          { type: "formatted", text: " " },
          { at: Path.next(linkPath), select: true }
        );
    } finally {
      start.unref();
    }
  });
}

/** 插入带时间戳链接的视频截帧图片块 */
export function insertVideoFrame(
  editor: Editor,
  pageUrl: string,
  seconds: number,
  dataUrl: string,
  alt: string
): void {
  if (!dataUrl) return;
  const url = buildTimestampUrl(pageUrl, seconds);
  Editor.withoutNormalizing(editor, () => {
    insertVideoTimestamp(editor, pageUrl, seconds);
    const insertAt = editor.selection
      ? [editor.selection.focus.path[0] + 1]
      : [editor.children.length];
    Transforms.insertNodes(
      editor,
      [
        {
          type: "image",
          url: dataUrl,
          alt: alt || (url ? `Frame ${formatTimestamp(seconds)}` : "Frame"),
          children: [{ type: "formatted", text: "" }],
        } as never,
        {
          type: "paragraph",
          children: [{ type: "formatted", text: "" }],
        } as never,
      ],
      { at: insertAt }
    );
    Transforms.select(editor, Editor.start(editor, [insertAt[0] + 1]));
  });
}

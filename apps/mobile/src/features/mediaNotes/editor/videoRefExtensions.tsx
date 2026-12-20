import { formatTimestampSec } from "../../../services/mediaTime";
import { mediaT } from "../i18n";
import {
  isContentEntityReference,
  type ContentEntityReference,
} from "@tau/db-schema/content-identities";
import { useEffect, useState } from "react";
import { Editor, Node, Path, Transforms } from "slate";
import { ReactEditor } from "slate-react";
import { Play } from "lucide-react";
import { BUILTIN_CONTENT_RESOURCES } from "@tau/db-schema/content-resources";
import { defineElement, defineExtension, type ElementRenderProps, type Plugin } from "@tau/editor";
import { createParagraph } from "@tau/editor/api/paragraph";
import { resolveLocalMediaSource } from "../../../components/editor/localMedia";

export interface VideoTimestampElement {
  type: "video-timestamp";
  time: number;
  variant?: "bookmark";
  previewUrl?: string;
  source?: Record<string, unknown>;
  origin?: Record<string, unknown>;
  children: { type?: string; text: string }[];
}

export interface VideoScreenshotElement {
  type: "video-screenshot";
  url: string;
  time: number;
  caption?: string;
  source?: Record<string, unknown>;
  origin?: Record<string, unknown>;
  children: { type?: string; text: string }[];
}

type ActivePlayerHandler = (timeSec: number) => void;

const activePlayers = new Map<ActivePlayerHandler, ContentEntityReference>();

export function registerActiveMediaPlayer(
  source: ContentEntityReference,
  handler: ActivePlayerHandler
) {
  activePlayers.set(handler, source);
  return () => {
    activePlayers.delete(handler);
  };
}

export function seekActiveMediaPlayer(timeSec: number, source: unknown): boolean {
  if (!isContentEntityReference(source) || !Number.isFinite(timeSec)) return false;
  for (const [handler, active] of Array.from(activePlayers).reverse()) {
    if (
      active.kind === source.kind &&
      active.sourceId === source.sourceId &&
      active.entityId === source.entityId
    ) {
      handler(Math.max(0, timeSec));
      return true;
    }
  }
  return false;
}

const withInlineVoidPadding =
  (type: string): Plugin =>
  editor => {
    const { normalizeNode } = editor;
    const zws = "\uFEFF";
    editor.normalizeNode = entry => {
      const [node, path] = entry;
      if ((node as { type?: string }).type === type) {
        const parentNode = Node.parent(editor, path);
        const isFirst = !Path.hasPrevious(path);
        const isLast = path[path.length - 1] === parentNode.children.length - 1;
        const prevAdjacent =
          !isFirst && (Node.get(editor, Path.previous(path)) as { type?: string }).type === type;
        if (isLast) {
          Transforms.insertNodes(editor, { type: "formatted", text: zws } as never, {
            at: Path.next(path),
          });
        }
        if (isFirst || prevAdjacent) {
          Transforms.insertNodes(editor, { type: "formatted", text: zws } as never, { at: path });
        }
      }
      normalizeNode(entry);
    };
    return editor;
  };

function MobileVideoTimestampView({ attributes, element, children }: ElementRenderProps) {
  const tsElement = element as unknown as VideoTimestampElement;
  const time = typeof tsElement.time === "number" ? tsElement.time : 0;
  return (
    <span {...attributes} contentEditable={false} className="inline-block align-baseline">
      <button
        type="button"
        onMouseDown={event => event.preventDefault()}
        onClick={event => {
          event.stopPropagation();
          seekActiveMediaPlayer(time, tsElement.source);
        }}
        className="bg-info-soft text-info mx-0.5 inline-flex h-[22px] items-center gap-1 rounded-[6px] px-1.5 align-middle font-mono text-[12px] font-semibold"
      >
        <Play size={10} fill="currentColor" strokeWidth={0} aria-hidden="true" />
        <span>{formatTimestampSec(time)}</span>
      </button>
      {children}
    </span>
  );
}

function MobileVideoScreenshotView({ attributes, element, children }: ElementRenderProps) {
  const shot = element as unknown as VideoScreenshotElement;
  const time = typeof shot.time === "number" ? shot.time : 0;
  const [resolvedUrl, setResolvedUrl] = useState<string>("");

  useEffect(() => {
    let active = true;
    const raw = shot.url;
    if (!raw) {
      setResolvedUrl("");
      return;
    }
    if (/^(data:|blob:|https?:)/i.test(raw)) {
      setResolvedUrl(raw);
      return;
    }
    void resolveLocalMediaSource(raw)
      .then(url => {
        if (active) setResolvedUrl(url || "");
      })
      .catch(() => {
        if (active) setResolvedUrl("");
      });
    return () => {
      active = false;
    };
  }, [shot.url]);

  const caption =
    typeof shot.caption === "string" &&
    !/^视频截图 - \d{1,2}(:\d{2}){1,2}$/.test(shot.caption.trim())
      ? shot.caption.trim()
      : "";

  return (
    <div {...attributes} contentEditable={false} className="my-2.5 select-none">
      <figure
        onClick={() => seekActiveMediaPlayer(time, shot.source)}
        className="border-line-1 bg-surface overflow-hidden rounded-2xl border shadow-sm"
      >
        <div className="relative aspect-video w-full overflow-hidden bg-black/80">
          {resolvedUrl ? (
            <img
              src={resolvedUrl}
              alt={caption || formatTimestampSec(time)}
              className="size-full object-cover"
            />
          ) : (
            <div className="text-ink-3 grid size-full place-items-center text-xs">
              {mediaT("frame")}
              {formatTimestampSec(time)}
            </div>
          )}
          <span className="absolute top-2 left-2 inline-flex items-center gap-1 rounded-md bg-black/65 px-2 py-0.5 font-mono text-[11px] font-semibold text-white">
            <Play size={10} fill="currentColor" strokeWidth={0} aria-hidden="true" />
            {formatTimestampSec(time)}
          </span>
        </div>
        {caption && (
          <figcaption className="text-ink-2 px-3 py-2 text-xs leading-snug">{caption}</figcaption>
        )}
      </figure>
      {children}
    </div>
  );
}

export const mobileVideoTimestampExtension = defineExtension({
  id: "host.video-timestamp",
  elements: [
    defineElement({
      type: "video-timestamp",
      dataVersion: 1,
      kind: "inline",
      isVoid: true,
      render: props => <MobileVideoTimestampView {...props} />,
    }),
  ],
  plugins: [withInlineVoidPadding("video-timestamp")],
});

export const mobileVideoScreenshotExtension = defineExtension({
  id: "host.video-screenshot",
  elements: [
    defineElement({
      type: "video-screenshot",
      dataVersion: 1,
      resources: BUILTIN_CONTENT_RESOURCES["video-screenshot"],
      kind: "block",
      isVoid: true,
      render: props => <MobileVideoScreenshotView {...props} />,
    }),
  ],
});

function ensureSelection(editor: Editor) {
  if (!editor.selection) {
    Transforms.select(editor, Editor.end(editor, []));
  }
}

export function insertMobileVideoTimestamp(
  editor: Editor,
  timeSec: number,
  stamp: Record<string, unknown> = {}
) {
  ensureSelection(editor);
  Transforms.collapse(editor, { edge: "end" });
  const node: VideoTimestampElement = {
    type: "video-timestamp",
    time: Math.max(0, timeSec),
    ...stamp,
    children: [{ type: "formatted", text: "" }],
  };
  Transforms.insertNodes(editor, node as never);
  Transforms.insertNodes(editor, { type: "formatted", text: " " } as never);
  try {
    ReactEditor.focus(editor as ReactEditor);
  } catch {
    // 编辑器未挂载 DOM 时忽略焦点异常
  }
}

export function insertMobileVideoScreenshot(
  editor: Editor,
  url: string,
  timeSec: number,
  stamp: Record<string, unknown> = {}
) {
  ensureSelection(editor);
  const anchor = editor.selection?.anchor ?? Editor.end(editor, []);
  const blockPath = anchor.path.slice(0, 1);
  const node: VideoScreenshotElement = {
    type: "video-screenshot",
    url,
    time: Math.max(0, timeSec),
    caption: "",
    ...stamp,
    children: [{ type: "formatted", text: "" }],
  };
  const nextPath = Path.next(blockPath);
  Editor.withoutNormalizing(editor, () => {
    Transforms.insertNodes(editor, node as never, { at: nextPath });
    Transforms.insertNodes(editor, createParagraph(), { at: Path.next(nextPath) });
  });
  Transforms.select(editor, Editor.start(editor, Path.next(nextPath)));
}

export function insertMobileTranscriptQuote(
  editor: Editor,
  text: string,
  timeSec: number,
  stamp: Record<string, unknown> = {}
) {
  ensureSelection(editor);
  const anchor = editor.selection?.anchor ?? Editor.end(editor, []);
  const blockPath = anchor.path.slice(0, 1);
  const block = Node.get(editor, blockPath) as { type?: string };
  const replaceEmpty = block.type === "paragraph" && !Node.string(block as Node).trim();
  const quote = {
    type: "blockquote",
    children: [
      {
        type: "paragraph",
        children: [
          { type: "formatted", text: "" },
          {
            type: "video-timestamp",
            time: Math.max(0, timeSec),
            ...stamp,
            children: [{ type: "formatted", text: "" }],
          },
          { type: "formatted", text: ` ${text}` },
        ],
      },
    ],
  };
  const at = replaceEmpty ? blockPath : Path.next(blockPath);
  Editor.withoutNormalizing(editor, () => {
    Transforms.insertNodes(editor, quote as never, { at });
    if (!replaceEmpty) Transforms.insertNodes(editor, createParagraph(), { at: Path.next(at) });
  });
  Transforms.select(editor, Editor.start(editor, Path.next(at)));
}

export function insertMobileHeading(editor: Editor) {
  ensureSelection(editor);
  const anchor = editor.selection?.anchor ?? Editor.end(editor, []);
  const blockPath = anchor.path.slice(0, 1);
  const nextPath = Path.next(blockPath);
  Transforms.insertNodes(
    editor,
    { type: "header", level: 2, children: [{ type: "formatted", text: "" }] } as never,
    { at: nextPath, select: true }
  );
  try {
    ReactEditor.focus(editor as ReactEditor);
  } catch {
    // 忽略焦点异常
  }
}

export function toggleMobileBold(editor: Editor) {
  ensureSelection(editor);
  const marks = Editor.marks(editor) as Record<string, unknown> | null;
  if (marks?.bold) {
    Editor.removeMark(editor, "bold");
  } else {
    Editor.addMark(editor, "bold", true);
  }
  try {
    ReactEditor.focus(editor as ReactEditor);
  } catch {
    // 忽略焦点异常
  }
}

export function insertMobileWikiLinkTrigger(editor: Editor) {
  ensureSelection(editor);
  Editor.insertText(editor, "[[");
  try {
    ReactEditor.focus(editor as ReactEditor);
  } catch {
    // 忽略焦点异常
  }
}

/** 递归提取 Slate 正文中的所有音视频时间戳与截帧锚点（秒，升序去重）。 */
export function extractNoteTimestampSeconds(nodes: readonly unknown[]): number[] {
  const seen = new Set<number>();
  const walk = (list: readonly unknown[]) => {
    for (const raw of list) {
      if (!raw || typeof raw !== "object") continue;
      const node = raw as { type?: unknown; time?: unknown; children?: unknown };
      if (
        (node.type === "video-timestamp" || node.type === "video-screenshot") &&
        typeof node.time === "number" &&
        Number.isFinite(node.time) &&
        node.time >= 0
      ) {
        seen.add(Math.floor(node.time));
      }
      if (Array.isArray(node.children)) {
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return Array.from(seen).sort((a, b) => a - b);
}

/**
 * 输入条（聊天式输入）：停靠在纸底，左侧与日期列对齐「此刻 HH:mm」。
 * 复用与 MomentItem 相同的 `@tau/editor`（`getContentKit()`，隐藏块拖拽手柄）；
 * ↵ 发送、⇧↵ 硬换行（`insertBreak`，输入法组合及内嵌代码块等原生输入内不拦截）；
 * `#` 触发标签联想（↑↓ / ↵ / Tab / Esc），正文里残留的 `#词` 发送时也提取为标签；
 * 在标签频道里预置该标签。
 */

import { formatTime } from "../format";
import { useDiaryI18n } from "../i18n";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
} from "react";
import { useMemoizedFn } from "ahooks";
import {
  Editor as SlateEditor,
  Element as SlateElement,
  Node,
  Range,
  Text,
  Transforms,
  type Descendant,
  type Path,
} from "slate";
import { ReactEditor } from "slate-react";
import { Hash, Image as ImageIcon, Loader2, Paperclip, Plus, SendHorizontal } from "lucide-react";
import { Editor, type EditorRef, type IHotKeyConfig } from "@tau/editor";
import { allowsParagraphBlockInsertion } from "@tau/editor/api";
import {
  hasMediaUploading,
  openLocalMediaPicker,
  useHasMediaUploading,
} from "@tau/editor/extensions/media";
import { ErrorBoundary, IconButton, Tag, cn, type TagColor } from "@tau/ui";
import { uploadAndInsertFileAttachments } from "@/editor-extensions/file-attachment/utils";
import { getContentKit } from "@/services/editorKit";
import { getContentLength, isContentEmpty } from "@/utils/helper";
import { extractInlineTags, hashQueryAt, type DiaryTag } from "../model";
import { subscribeDiaryTagEvents } from "../queries";
import { TagPicker } from "./TagPicker";
import { TagDot } from "./bits";
import { DIARY_ROW_GRID } from "./layout";

export interface ComposerHandle {
  focus: () => void;
}

interface ComposerProps {
  now: number;
  tags: DiaryTag[];
  counts: Map<string, number>;
  /** 标签频道：预置进已选标签（输入条里看得见、可删，不再另起提示） */
  scopeTag: string | null;
  onSubmit: (input: { content: Descendant[]; tags: string[] }) => Promise<unknown>;
  onRenameTag: (name: string, nextName: string) => Promise<void>;
  onRecolor: (name: string, color: TagColor) => void;
  onClearTag: (name: string) => void;
  /** 输入条上方的一行（那年今日预告） */
  above?: React.ReactNode;
}

interface HashTarget {
  path: Path;
  start: number;
  end: number;
  query: string;
}

const createEmptyParagraph = (): Descendant =>
  ({ type: "paragraph", children: [{ type: "formatted", text: "" }] }) as unknown as Descendant;

const createEmptyContent = (): Descendant[] => [createEmptyParagraph()];

const EMPTY_CONTENT = createEmptyContent();

/** 媒体/附件插入依赖允许插块的段落内折叠选区；不满足时落到顶层末尾段落。 */
function ensureParagraphInsertionPoint(editor: SlateEditor) {
  if (editor.selection) {
    if (!Range.isCollapsed(editor.selection)) {
      Transforms.collapse(editor, { edge: "end" });
    }
    const currentSelection = editor.selection;
    const inParagraph =
      currentSelection &&
      SlateEditor.above(editor, {
        at: currentSelection.anchor,
        match: node => SlateElement.isElement(node) && node.type === "paragraph",
      });
    if (inParagraph && allowsParagraphBlockInsertion(editor)) return;
  }

  const lastIndex = editor.children.length - 1;
  const lastNode = lastIndex >= 0 ? editor.children[lastIndex] : undefined;
  if (lastNode && SlateElement.isElement(lastNode) && lastNode.type === "paragraph") {
    Transforms.select(editor, SlateEditor.end(editor, [lastIndex]));
    return;
  }
  const nextIndex = editor.children.length;
  Transforms.insertNodes(editor, createEmptyParagraph(), { at: [nextIndex] });
  Transforms.select(editor, SlateEditor.start(editor, [nextIndex]));
}

/** 插图/附件后保证光标落在可输入的段落里：末尾为 void 块时补空段，否则若光标停在 void 块上则移至后续段落。 */
function ensureTrailingTypingParagraph(editor: SlateEditor) {
  const lastIndex = editor.children.length - 1;
  const lastNode = lastIndex >= 0 ? editor.children[lastIndex] : undefined;
  if (lastNode && SlateElement.isElement(lastNode) && SlateEditor.isVoid(editor, lastNode)) {
    const nextIndex = editor.children.length;
    Transforms.insertNodes(editor, createEmptyParagraph(), { at: [nextIndex] });
    Transforms.select(editor, SlateEditor.start(editor, [nextIndex]));
    return;
  }

  const selection = editor.selection;
  const inVoid =
    selection &&
    SlateEditor.above(editor, {
      at: selection.anchor,
      match: node => SlateElement.isElement(node) && SlateEditor.isVoid(editor, node),
    });
  if (inVoid) {
    const nextIndex = inVoid[1][0] + 1;
    const nextNode = editor.children[nextIndex];
    if (nextNode && SlateElement.isElement(nextNode) && nextNode.type === "paragraph") {
      Transforms.select(editor, SlateEditor.start(editor, [nextIndex]));
    } else if (lastNode && SlateElement.isElement(lastNode) && lastNode.type === "paragraph") {
      Transforms.select(editor, SlateEditor.end(editor, [lastIndex]));
    }
  }
}

function isEmptyTopParagraph(node: Descendant): boolean {
  return (
    SlateElement.isElement(node) &&
    node.type === "paragraph" &&
    node.children.every(child => Text.isText(child) && child.text.trim() === "")
  );
}

/** 去掉仅为辅助续写而留在文末的空段落，避免纯图/纯附件条目底部多出空白行。 */
function trimTrailingEmptyParagraphs(content: Descendant[]): Descendant[] {
  let end = content.length;
  while (end > 1 && isEmptyTopParagraph(content[end - 1])) {
    end -= 1;
  }
  return end === content.length ? content : content.slice(0, end);
}

const SKIP_HASH_ANCESTOR_TYPES = new Set(["link", "code-block", "inline-math", "math"]);

/** 代码块 / 公式 / 图片说明等块内自带原生输入或非编辑区，不接管其回车与标签联想 */
function isNestedNativeInput(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLElement && Boolean(target.closest('[contenteditable="false"]')))
  );
}

function hashTargetAt(editor: SlateEditor | undefined): HashTarget | null {
  if (!editor?.selection || !Range.isCollapsed(editor.selection)) return null;
  const { path, offset } = editor.selection.anchor;
  if (!Node.has(editor, path)) return null;
  const node = Node.get(editor, path);
  if (!Text.isText(node) || (node as { code?: boolean }).code) return null;
  const skipAncestor = SlateEditor.above(editor, {
    at: path,
    match: n => SlateElement.isElement(n) && SKIP_HASH_ANCESTOR_TYPES.has(n.type),
  });
  if (skipAncestor) return null;
  const match = hashQueryAt(node.text, offset);
  if (!match) return null;
  return { path, start: match.start, end: offset, query: match.query };
}

export const Composer = forwardRef<ComposerHandle, ComposerProps>(function Composer(
  { now, tags, counts, scopeTag, onSubmit, onRenameTag, onRecolor, onClearTag, above },
  ref
) {
  const { t, locale } = useDiaryI18n();
  const composerBoxRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<EditorRef>(null);
  const [activeEditor, setActiveEditor] = useState<SlateEditor | undefined>(undefined);
  const [content, setContent] = useState<Descendant[]>(createEmptyContent);
  const contentRef = useRef<Descendant[]>(content);
  const [editorRevision, setEditorRevision] = useState(0);
  const restoreFocusRef = useRef(false);
  const [chosen, setChosen] = useState<string[]>(scopeTag ? [scopeTag] : []);
  const prevScopeTagRef = useRef<string | null>(scopeTag);
  const renamedScopeTargetRef = useRef<string | null>(null);
  const [hash, setHash] = useState<HashTarget | null>(null);
  const [suggestIndex, setSuggestIndex] = useState(0);
  const [suggestClosed, setSuggestClosed] = useState(false);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const [uploadingAttachments, setUploadingAttachments] = useState(0);
  const uploadingAttachmentsRef = useRef(0);

  useImperativeHandle(ref, () => ({ focus: () => editorRef.current?.focus() }), []);

  // 切换频道：预置标签跟着换（不清正文）；若仅因当前频道标签改名而变化，保留用户额外选中的标签
  useEffect(() => {
    const prev = prevScopeTagRef.current;
    prevScopeTagRef.current = scopeTag;
    if (prev === scopeTag) return;
    if (renamedScopeTargetRef.current && renamedScopeTargetRef.current === scopeTag) {
      renamedScopeTargetRef.current = null;
      if (prev && scopeTag) {
        setChosen(list =>
          list.includes(prev)
            ? [...new Set(list.map(item => (item === prev ? scopeTag : item)))]
            : list
        );
      }
      return;
    }
    setChosen(scopeTag ? [scopeTag] : []);
  }, [scopeTag]);

  // 监听侧栏 / 条目 / 输入条任意入口触发的标签改名与清理，防止草稿残留旧名并在发布时复活
  useEffect(
    () =>
      subscribeDiaryTagEvents(event => {
        if (event.kind === "rename") {
          if (prevScopeTagRef.current === event.from) {
            renamedScopeTargetRef.current = event.to;
          }
          setChosen(prev =>
            prev.includes(event.from)
              ? [...new Set(prev.map(item => (item === event.from ? event.to : item)))]
              : prev
          );
        } else {
          setChosen(prev =>
            prev.includes(event.name) ? prev.filter(item => item !== event.name) : prev
          );
        }
      }),
    []
  );

  const suggestions = useMemo(() => {
    if (!hash || suggestClosed) return [];
    const q = hash.query.toLowerCase();
    const hits = tags
      .filter(tag => !chosen.includes(tag.name) && tag.name.toLowerCase().includes(q))
      .slice(0, 6)
      .map(tag => ({ name: tag.name, color: tag.color, create: false }));
    const creatable = hash.query && !tags.some(tag => tag.name === hash.query);
    return creatable
      ? [...hits, { name: hash.query, color: "gray" as TagColor, create: true }]
      : hits;
  }, [hash, suggestClosed, tags, chosen]);
  const suggestOpen = suggestions.length > 0;
  const active = Math.min(suggestIndex, Math.max(0, suggestions.length - 1));

  const syncHash = useMemoizedFn(() => {
    setHash(hashTargetAt(editorRef.current?.getEditor()));
  });

  const handleChange = useMemoizedFn((value: Descendant[], editor: SlateEditor) => {
    contentRef.current = value;
    setContent(value);
    setSuggestClosed(false);
    setHash(hashTargetAt(editor));
  });

  const handleInit = useMemoizedFn((editor: SlateEditor) => {
    setActiveEditor(editor);
    if (!restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    editorRef.current?.focus();
  });

  const handleFocus = useMemoizedFn(() => {
    setSuggestClosed(false);
    syncHash();
  });

  const handleBlur = useMemoizedFn(() => {
    setSuggestClosed(true);
  });

  const pick = useMemoizedFn((name: string) => {
    const editor = editorRef.current?.getEditor();
    if (!editor || !hash) return;
    Transforms.delete(editor, {
      at: {
        anchor: { path: hash.path, offset: hash.start },
        focus: { path: hash.path, offset: hash.end },
      },
    });
    setChosen(prev => (prev.includes(name) ? prev : [...prev, name]));
    setSuggestIndex(0);
    setHash(null);
    requestAnimationFrame(() => {
      const current = editorRef.current?.getEditor();
      if (current) ReactEditor.focus(current);
    });
  });

  const restoreEditorFocus = useMemoizedFn((target: SlateEditor) => {
    requestAnimationFrame(() => {
      const current = editorRef.current?.getEditor();
      if (current !== target) return;
      const focused = document.activeElement;
      // 慢速上传期间用户若已切到搜索框或其它条目编辑，不抢回焦点
      if (
        focused &&
        focused !== document.body &&
        focused !== document.documentElement &&
        !composerBoxRef.current?.contains(focused)
      ) {
        return;
      }
      ReactEditor.focus(current);
    });
  });

  const handleInsertImage = useMemoizedFn(() => {
    if (sendingRef.current) return;
    const editor = editorRef.current?.getEditor();
    if (!editor) return;
    setSuggestClosed(true);
    ensureParagraphInsertionPoint(editor);
    openLocalMediaPicker(editor, "image", undefined, {
      onComplete: () => {
        if (editorRef.current?.getEditor() === editor) {
          ensureTrailingTypingParagraph(editor);
        }
        restoreEditorFocus(editor);
      },
    });
  });

  const handlePickAttachment = useMemoizedFn(() => {
    if (sendingRef.current || uploadingAttachmentsRef.current > 0) return;
    const input = attachmentInputRef.current;
    if (!input) return;
    setSuggestClosed(true);
    input.value = "";
    input.click();
  });

  const handleAttachmentChange = useMemoizedFn(async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (!files.length || sendingRef.current) return;
    const editor = editorRef.current?.getEditor();
    if (!editor) return;
    ensureParagraphInsertionPoint(editor);
    uploadingAttachmentsRef.current += 1;
    setUploadingAttachments(uploadingAttachmentsRef.current);
    try {
      const inserted = await uploadAndInsertFileAttachments(editor, files);
      if (inserted && editorRef.current?.getEditor() === editor) {
        ensureTrailingTypingParagraph(editor);
      }
    } finally {
      uploadingAttachmentsRef.current = Math.max(0, uploadingAttachmentsRef.current - 1);
      setUploadingAttachments(uploadingAttachmentsRef.current);
      restoreEditorFocus(editor);
    }
  });

  const mediaUploading = useHasMediaUploading(activeEditor);

  const submit = useMemoizedFn(async () => {
    const currentEditor = editorRef.current?.getEditor();
    if (
      sendingRef.current ||
      uploadingAttachmentsRef.current > 0 ||
      hasMediaUploading(currentEditor)
    ) {
      return;
    }
    const { content: extracted, tags: inline } = extractInlineTags(contentRef.current);
    const cleaned = trimTrailingEmptyParagraphs(extracted);
    if (isContentEmpty(cleaned)) return;
    const wasFocused = editorRef.current?.isFocus() ?? false;
    sendingRef.current = true;
    setSending(true);
    try {
      await onSubmit({ content: cleaned, tags: [...new Set([...chosen, ...inline])] });
      const empty = createEmptyContent();
      contentRef.current = empty;
      restoreFocusRef.current = wasFocused;
      setContent(empty);
      setChosen(scopeTag ? [scopeTag] : []);
      setHash(null);
      setSuggestClosed(false);
      setSuggestIndex(0);
      setEditorRevision(revision => revision + 1);
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  });

  const hotkeyConfigs = useMemo<IHotKeyConfig[]>(
    () => [
      {
        hotKey: ["enter", "mod+enter"],
        action: (_editor, event) => {
          if (isNestedNativeInput(event.target)) return;
          event.preventDefault();
          void submit();
        },
      },
      {
        hotKey: "shift+enter",
        action: (editor, event) => {
          if (isNestedNativeInput(event.target)) return;
          event.preventDefault();
          editor.insertBreak();
        },
      },
    ],
    [submit]
  );

  const handleSuggestKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!suggestOpen || e.nativeEvent.isComposing || isNestedNativeInput(e.target)) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      const step = e.key === "ArrowDown" ? 1 : -1;
      setSuggestIndex((active + step + suggestions.length) % suggestions.length);
      return;
    }
    if (
      (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) ||
      e.key === "Tab"
    ) {
      e.preventDefault();
      e.stopPropagation();
      pick(suggestions[active].name);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setSuggestClosed(true);
    }
  };

  const hasContent = useMemo(() => !isContentEmpty(content), [content]);
  const canSend = hasContent && !sending && uploadingAttachments === 0 && !mediaUploading;
  const count = useMemo(() => getContentLength(content), [content]);

  return (
    <div className={DIARY_ROW_GRID}>
      <div className={cn("min-w-0", above ? "pt-[46px]" : "pt-2.5")}>
        <b className="text-tau-body block font-semibold">{t("composer.now")}</b>
        <span className="text-tau-meta text-ink-3 font-tau-mono tabular-nums">
          {formatTime(now, locale)}
        </span>
      </div>
      <div className="min-w-0">
        {/* 预告行：有内容才占位（多数日子没有往年同日，不留空行） */}
        {above && <div className="-mx-3.5 mb-1.5">{above}</div>}
        <div
          ref={composerBoxRef}
          className={cn(
            "bg-surface ease-tau-out relative -mx-3.5 rounded-[14px] px-3.5 pb-2 pt-2.5 shadow-[0_0_0_1px_var(--tau-line-1)] transition-[box-shadow] duration-[160ms]",
            "focus-within:shadow-[0_0_0_1px_var(--tau-accent),var(--tau-focus-ring)]"
          )}
        >
          {suggestOpen && (
            <div
              role="listbox"
              aria-label={t("composer.suggestions")}
              className="bg-surface border-line-1 shadow-float rounded-tau-md absolute bottom-full left-0 z-10 mb-2 min-w-[200px] p-1.5"
            >
              <div className="text-tau-sm text-ink-3 px-2 pt-0.5 pb-1">{t("tag.label")}</div>
              {suggestions.map((s, i) => (
                <div
                  key={s.name + s.create}
                  role="option"
                  aria-selected={i === active}
                  onMouseDown={e => {
                    e.preventDefault();
                    pick(s.name);
                  }}
                  onMouseEnter={() => setSuggestIndex(i)}
                  className={cn(
                    "text-tau-body flex h-8 cursor-pointer items-center gap-2.5 rounded-[8px] px-2",
                    i === active && "bg-hover",
                    s.create && "text-accent-text"
                  )}
                >
                  {s.create ? (
                    <Plus className="size-[14px]" strokeWidth={1.75} />
                  ) : (
                    <TagDot color={s.color} />
                  )}
                  <span className="min-w-0 flex-1 truncate">
                    {s.create ? t("tag.create", { name: s.name }) : s.name}
                  </span>
                  {!s.create && (
                    <span className="text-tau-sm text-ink-3 tabular-nums">
                      {(counts.get(s.name) ?? 0).toLocaleString(locale)}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
          <div
            onKeyDownCapture={handleSuggestKeyDown}
            className="max-h-[200px] overflow-x-hidden overflow-y-auto overscroll-contain"
          >
            <ErrorBoundary>
              <Editor
                key={editorRevision}
                ref={editorRef}
                kit={getContentKit()}
                initValue={EMPTY_CONTENT}
                readonly={false}
                showDragHandle={false}
                ariaLabel={t("composer.input")}
                placeHolder={t("composer.placeholder")}
                hotkeyConfigs={hotkeyConfigs}
                onInit={handleInit}
                onChange={handleChange}
                onSelectionChange={syncHash}
                onFocus={handleFocus}
                onBlur={handleBlur}
                className="text-tau-body-lg overflow-hidden leading-[1.8] outline-none"
              />
            </ErrorBoundary>
          </div>
          <div className="mt-1.5 flex min-h-7 items-center gap-1.5">
            <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
              {chosen.map(name => (
                <Tag
                  key={name}
                  color={tags.find(tag => tag.name === name)?.color ?? "gray"}
                  onRemove={() => setChosen(prev => prev.filter(item => item !== name))}
                >
                  {name}
                </Tag>
              ))}
              <TagPicker
                placement="top-start"
                selected={chosen}
                onChange={setChosen}
                tags={tags}
                counts={counts}
                onRename={onRenameTag}
                onRecolor={onRecolor}
                onClear={onClearTag}
                trigger={
                  <button
                    type="button"
                    className="text-tau-sm text-ink-3 border-line-1 hover:text-ink-1 hover:border-ink-3 inline-flex h-[22px] shrink-0 items-center gap-1 rounded-[7px] border border-dashed px-2"
                  >
                    <Hash className="size-3" strokeWidth={1.75} />
                    {t("tag.label")}
                  </button>
                }
              />
            </div>
            {count > 0 && (
              <span className="text-tau-sm text-ink-3 tabular-nums">
                {t("summary.words", { count, amount: count.toLocaleString(locale) })}
              </span>
            )}
            <IconButton
              title={t("composer.insertImage")}
              aria-label={t("composer.insertImage")}
              disabled={sending}
              onMouseDown={e => e.preventDefault()}
              onClick={handleInsertImage}
              className="text-ink-3 size-7 shrink-0 rounded-[8px]"
            >
              <ImageIcon className="size-[15px]" strokeWidth={1.75} />
            </IconButton>
            <IconButton
              title={t("composer.insertAttachment")}
              aria-label={t("composer.insertAttachment")}
              disabled={sending || uploadingAttachments > 0}
              onMouseDown={e => e.preventDefault()}
              onClick={handlePickAttachment}
              className="text-ink-3 size-7 shrink-0 rounded-[8px]"
            >
              {uploadingAttachments > 0 ? (
                <Loader2 className="size-[15px] animate-spin" strokeWidth={1.75} />
              ) : (
                <Paperclip className="size-[15px]" strokeWidth={1.75} />
              )}
            </IconButton>
            <span aria-hidden className="bg-line-1 mx-0.5 h-3.5 w-px shrink-0" />
            <IconButton
              title={t("composer.send")}
              disabled={!canSend}
              onClick={() => void submit()}
              className={cn(
                "size-7 shrink-0 rounded-[9px]",
                canSend ? "bg-accent text-ink-inverse hover:bg-accent-hover" : "text-ink-3"
              )}
            >
              <SendHorizontal className="size-[15px]" strokeWidth={1.75} />
            </IconButton>
            <input
              ref={attachmentInputRef}
              type="file"
              multiple
              tabIndex={-1}
              aria-hidden="true"
              className="hidden"
              onChange={e => void handleAttachmentChange(e)}
            />
          </div>
        </div>
        <div className="text-tau-sm text-ink-3 -mx-3.5 px-0.5 pt-1.5">
          <span>{t("composer.hint")}</span>
        </div>
      </div>
    </div>
  );
});

import { useLongPress } from "../../hooks/useLongPress";
import { conversationT } from "./conversation.binding";
import { useConversationI18n } from "./conversation.i18n";
import { useWorkspaceI18n } from "./workspace.i18n";
import type { WorkspaceMessageKey } from "./workspace.messages";
// 消息列表：与桌面、浏览器扩展同一套 MessageView（用户气泡、助手通栏、思考与工具按原序）。
// 触屏没有悬停：工具逐条进时间线（features/aiChat/tools），操作行只常显在最后一条回答下，其余操作靠长按菜单。
// 生成中用户上滑阅读时停止跟随，出现「回到最新」。

import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ArrowDown,
  BookmarkPlus,
  BookOpen,
  Play,
  Copy,
  Ellipsis,
  FileText,
  RefreshCw,
  TextQuote,
  X,
} from "lucide-react";
import {
  getAssistantContentBlocks,
  Role,
  type ChatSessionMessage,
  type MentionRef,
  type MediaChatSource,
  type TextContent,
  type ResponseMessage,
} from "@tau/shared/chat-core";
import {
  getDisplayTextFromBlocks,
  type ContentBlock,
  type ToolCallExecutionState,
} from "@tau/shared/chat-renderers";
import { MarkdownRenderer, MessageView } from "@tau/chat-ui/conversation";
import { useThemeStore } from "@tau/themes/react";
import { cn } from "@tau/ui";
import { ChatToolContext, type ChatToolHost } from "./tools/context";
import { ReasoningRow } from "./tools/ToolRow";
import { ToolTimeline } from "./tools/ToolTimeline";
import { formatTimestampSec } from "../../services/mediaTime";
import remarkPdfCitation from "@tau/shared/src/book-tools/remark-pdf-citation";
import remarkEbookCitation from "@tau/shared/src/book-tools/remark-ebook-citation";
import { remarkMediaTime } from "./remarkMediaTime";
import { createReferenceSpan } from "./ReferencePill";
import { resolveChatReference } from "./references";
import { useAppContext } from "../../app/AppContext";
import { dispatchBookReferenceJump } from "../ebooks/editor/bookReference";
import { toast } from "../../components/toast";
import { ContentLinkPreviewSheet } from "../cards/editorExtensions/ContentLinkPreviewSheet";
import type { ContentLinkTarget } from "../cards/editorExtensions/contentLinkModel";

const FOLLOW_SLOP_PX = 80;

function userText(content: ChatSessionMessage["content"]) {
  if (typeof content === "string") return content;
  return content
    .map(part => (part.type === "text" ? part.text : ""))
    .join("")
    .trim();
}

function userParts(content: ChatSessionMessage["content"]) {
  if (typeof content === "string") return { mentions: [], images: [], reading: undefined };
  return {
    reading: content.find(item => item.type === "text")?.reading,
    mentions: content.flatMap(part => (part.type === "text" ? (part.mentions ?? []) : [])),
    images: content.flatMap(part => (part.type === "image" ? [{ url: part.image }] : [])),
  };
}

/** 用户消息上方的引用：选中片段显示原文两行，整篇与 @ 笔记显示标题 */
export function MentionQuote(props: { mention: MentionRef; onRemove?: () => void }) {
  const { t } = useWorkspaceI18n();
  const { mention } = props;
  return (
    <div className="bg-surface text-tau-sm text-ink-2 flex max-w-full items-start gap-2 rounded-xl px-2.5 py-1.5">
      <span className="bg-accent mt-[3px] h-[13px] w-[2px] shrink-0 rounded-full" aria-hidden />
      <span className="min-w-0 flex-1">
        {mention.quote ? (
          <span className="line-clamp-2 leading-snug">{mention.previewText}</span>
        ) : (
          <span className="block truncate">
            <span className="text-ink-3">
              {t(MENTION_KIND_KEYS[mention.entityType] ?? "mention.note")} ·{" "}
            </span>
            {mention.title || t("source.untitled")}
          </span>
        )}
      </span>
      {props.onRemove && (
        <button
          type="button"
          aria-label={t("mention.remove")}
          onClick={props.onRemove}
          className="text-ink-3 -mr-1 grid h-5 w-5 shrink-0 place-items-center"
        >
          <X size={13} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

/** 输入框里待发送的引用：一行可删的小签，选中片段显示原文开头，整篇显示标题 */
export function MentionChip(props: { mention: MentionRef; onRemove(): void }) {
  const { t } = useWorkspaceI18n();
  const { mention } = props;
  const Icon = mention.quote ? TextQuote : FileText;
  return (
    <span className="bg-page text-ink-2 text-tau-sm flex h-[34px] max-w-[240px] shrink-0 items-center gap-1.5 rounded-[12px] pr-1 pl-2.5">
      <Icon size={14} className="text-accent shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate">
        {mention.quote
          ? mention.previewText
          : `${mention.title || t("source.untitled")} · ${t(MENTION_KIND_KEYS[mention.entityType] ?? "mention.note")}`}
      </span>
      <button
        type="button"
        aria-label={t("mention.remove")}
        onClick={props.onRemove}
        className="text-ink-3 grid h-6 w-6 shrink-0 place-items-center rounded-full"
      >
        <X size={13} aria-hidden="true" />
      </button>
    </span>
  );
}

const MENTION_KIND_KEYS: Record<string, WorkspaceMessageKey> = {
  card: "mention.card",
  article: "mention.article",
  "project-item": "mention.project-item",
  diary: "mention.diary",
};

export type ChatMessageAction = "copy" | "select" | "card" | "regenerate" | "delete";

const ChatMessage = memo(function ChatMessage(props: {
  message: ChatSessionMessage;
  index: number;
  streaming: boolean;
  isDark: boolean;
  /** 最后一条回答：常显操作行（其余消息靠长按） */
  showActions: boolean;
  onAction?(action: ChatMessageAction, index: number, text: string): void;
  onMenu?(index: number, text: string): void;
  source?: TextContent;
  onMediaTime?(source: MediaChatSource, seconds: number): void;
  onReference?(id: number, type: string, text: string): void;
}) {
  const { t } = useConversationI18n();
  const { message, index, streaming, isDark, onAction } = props;
  const isUser = message.role === Role.User;
  const blocks = useMemo(
    () => (isUser ? [] : (getAssistantContentBlocks(message as ResponseMessage) as ContentBlock[])),
    [isUser, message]
  );
  const plainText = isUser ? userText(message.content) : getDisplayTextFromBlocks(blocks);
  const renderToolCall = useCallback(
    (execution: ToolCallExecutionState) => (
      <ToolTimeline executions={[execution]} isDark={isDark} />
    ),
    [isDark]
  );
  const press = useLongPress(() => props.onMenu?.(index, plainText));
  const { onReference, source, onMediaTime } = props;
  const media = source?.media;
  const markdownComponents = useMemo(
    () =>
      onReference
        ? {
            span: createReferenceSpan(
              onReference,
              media && onMediaTime ? time => onMediaTime(media, time) : undefined,
              source?.reading
            ),
          }
        : undefined,
    [onReference, media, onMediaTime, source?.reading]
  );
  const parts = isUser ? userParts(message.content) : null;
  const reading = parts?.reading;
  return (
    <div
      className={cn(isUser ? "mt-6 first:mt-3" : "mt-3.5")}
      {...(props.onMenu && plainText.trim() ? press : {})}
    >
      {isUser && media && onMediaTime && (
        <button
          type="button"
          onClick={() => onMediaTime(media, media.positionMs / 1000)}
          className="bg-accent-soft text-accent-text text-tau-sm mb-1.5 ml-auto flex max-w-[85%] items-center gap-1.5 rounded-xl px-2.5 py-1.5"
        >
          <Play size={14} className="shrink-0" />
          <span className="truncate">{media.title}</span>
          <span className="font-mono">{formatTimestampSec(media.positionMs / 1000)}</span>
        </button>
      )}
      {reading && (
        <button
          type="button"
          onClick={() => dispatchBookReferenceJump(reading)}
          className="bg-accent-soft text-accent-text text-tau-sm mb-1.5 ml-auto flex max-w-[85%] items-center gap-1.5 rounded-xl px-2.5 py-1.5"
        >
          <BookOpen size={14} className="shrink-0" />
          <span className="truncate">{reading.label}</span>
        </button>
      )}
      {parts?.mentions.length ? (
        <div className="mb-1.5 ml-auto flex max-w-[85%] flex-col items-end gap-1">
          {parts.mentions.map((mention, mentionIndex) => (
            <MentionQuote key={mentionIndex} mention={mention} />
          ))}
        </div>
      ) : null}
      <MessageView
        role={isUser ? "user" : "assistant"}
        messageIndex={index}
        userText={isUser ? userText(message.content) : undefined}
        images={parts?.images}
        assistantBlocks={blocks}
        hideActions
        userBubbleClassName="bg-[color-mix(in_srgb,var(--tau-accent)_16%,var(--tau-bg-surface))] text-tau-body-lg rounded-[18px_18px_5px_18px] px-[13px] py-2 max-w-[80%]"
        renderMarkdown={({ content, blockIndex }) => (
          <MarkdownRenderer
            content={content}
            isDark={isDark}
            enableDocumentReference
            remarkPlugins={
              isUser
                ? undefined
                : [remarkPdfCitation, remarkEbookCitation, ...(media ? [remarkMediaTime] : [])]
            }
            components={markdownComponents}
            className={
              isUser
                ? undefined
                : blockIndex === undefined
                  ? REASONING_TYPOGRAPHY
                  : ANSWER_TYPOGRAPHY
            }
          />
        )}
        renderImage={(image, imageIndex, className) => (
          <img key={imageIndex} src={image.url} alt={image.alt ?? ""} className={className} />
        )}
        renderToolCall={renderToolCall}
        renderToolGroup={executions => <ToolTimeline executions={executions} isDark={isDark} />}
        renderReasoning={(block, content) => (
          <ReasoningRow
            startTime={block.startTime}
            endTime={block.endTime}
            duration={block.duration}
          >
            {content}
          </ReasoningRow>
        )}
      />
      {streaming && !isUser && blocks.length === 0 && (
        <span className="bg-accent inline-block h-2 w-2 animate-pulse rounded-full" />
      )}
      {props.showActions && onAction && (
        <div className="mt-3 flex items-center gap-2">
          <button
            type="button"
            onClick={() => onAction("card", index, plainText)}
            className={cn(ANSWER_PILL, "bg-accent-soft text-accent-text gap-1.5 pr-3.5 pl-3")}
          >
            <BookmarkPlus size={15} aria-hidden="true" />
            {t("action.card")}
          </button>
          <button
            type="button"
            onClick={() => onAction("copy", index, plainText)}
            className={cn(ANSWER_PILL, "gap-1.5 pr-3.5 pl-3")}
          >
            <Copy size={15} aria-hidden="true" />
            {t("action.copy")}
          </button>
          <button
            type="button"
            aria-label={t("action.regenerate")}
            onClick={() => onAction("regenerate", index, plainText)}
            className={cn(ANSWER_PILL, "w-[34px]")}
          >
            <RefreshCw size={15} aria-hidden="true" />
          </button>
          {props.onMenu && (
            <button
              type="button"
              aria-label={t("action.more")}
              onClick={() => props.onMenu?.(index, plainText)}
              className={cn(ANSWER_PILL, "w-[34px]")}
            >
              <Ellipsis size={16} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </div>
  );
});

/** 回答正文排版：手机上读长回答，字号行距比桌面稍大、段距拉开 */
const ANSWER_TYPOGRAPHY =
  "text-[15.5px] leading-[1.75] [&_h1]:text-[17px] [&_h2]:text-[16px] [&_h3]:text-[15.5px] [&_h4]:text-[15.5px] [&_li]:my-1 [&_p]:my-2.5";

/** 思考内容：比正文小一档、淡墨，展开在思考行下 */
const REASONING_TYPOGRAPHY = "text-tau-meta leading-[1.7] [&_p]:my-1.5";

/** 回答下方的文字胶囊：手指好点，意思一眼能懂 */
const ANSWER_PILL =
  "bg-surface text-ink-2 text-tau-sm flex h-[34px] shrink-0 items-center justify-center rounded-full font-medium transition-transform active:scale-95";

export function ChatMessages(props: {
  messages: ChatSessionMessage[];
  pending?: ChatSessionMessage;
  header?: ReactNode;
  footer?: ReactNode;
  running: boolean;
  /** 列表为空时的内容（建议问题） */
  empty?: ReactNode;
  /** 回答下方操作与长按菜单；不传则只读 */
  onAction?(action: ChatMessageAction, index: number, text: string): void;
  onMenu?(index: number, text: string): void;
  onOpenModelPicker?(): void;
  onMediaTime?(source: MediaChatSource, seconds: number): void;
}) {
  const { t } = useConversationI18n();
  const scrollRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const [detached, setDetached] = useState(false);
  const isDark = useThemeStore(state => state.mode === "dark");
  const databaseName = useAppContext().syncSettings.safeSetting?.database?.active ?? "";
  const [preview, setPreview] = useState<ContentLinkTarget | null>(null);
  const openReference = useCallback(
    (id: number, type: string, text: string) => {
      resolveChatReference(databaseName, id, type, text)
        .then(target =>
          target ? setPreview(target) : toast.info(conversationT("reference.missing"))
        )
        .catch(() => toast.error(conversationT("reference.failed")));
    },
    [databaseName]
  );
  const toolHost = useMemo<ChatToolHost>(
    () => ({ openReference, openModelPicker: props.onOpenModelPicker, isDark }),
    [openReference, props.onOpenModelPicker, isDark]
  );

  const pending =
    props.pending && !props.messages.some(item => item.clientId === props.pending?.clientId)
      ? props.pending
      : undefined;
  const messages = useMemo(
    () => (pending ? [...props.messages, pending] : props.messages),
    [pending, props.messages]
  );
  const messageSources = useMemo(() => {
    let source: TextContent | undefined;
    return messages.map(message => {
      if (message.role === Role.User)
        source = Array.isArray(message.content)
          ? message.content.find(part => part.type === "text")
          : undefined;
      return source;
    });
  }, [messages]);
  useLayoutEffect(() => {
    if (pending) {
      followRef.current = true;
      setDetached(false);
    }
    const node = scrollRef.current;
    if (node && followRef.current) node.scrollTop = messages.length ? node.scrollHeight : 0;
  }, [props.messages, pending, messages.length]);
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (followRef.current && messages.length) node.scrollTop = node.scrollHeight;
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [messages.length]);

  const onScroll = () => {
    const node = scrollRef.current;
    if (!node) return;
    const atBottom = node.scrollHeight - node.scrollTop - node.clientHeight < FOLLOW_SLOP_PX;
    followRef.current = atBottom;
    setDetached(!atBottom);
  };
  const toLatest = () => {
    const node = scrollRef.current;
    if (!node) return;
    followRef.current = true;
    setDetached(false);
    node.scrollTo({ top: node.scrollHeight, behavior: "smooth" });
  };

  return (
    <ChatToolContext.Provider value={toolHost}>
      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          onScroll={onScroll}
          data-allow-touchmove="true"
          className="h-full overflow-y-auto overscroll-contain px-[18px] pb-2"
        >
          {props.header}
          {messages.length === 0
            ? props.empty
            : messages.map((message, index) => (
                <ChatMessage
                  key={message.clientId ?? index}
                  message={message}
                  index={index}
                  isDark={isDark}
                  streaming={props.running && index === messages.length - 1}
                  showActions={
                    !props.running && index === messages.length - 1 && message.role !== Role.User
                  }
                  onAction={props.onAction}
                  onMenu={message === pending ? undefined : props.onMenu}
                  onReference={openReference}
                  source={messageSources[index]}
                  onMediaTime={props.onMediaTime}
                />
              ))}
          {props.footer}
        </div>
        {detached && messages.length > 0 && (
          <button
            type="button"
            onClick={toLatest}
            className="bg-surface text-ink-2 shadow-float text-tau-sm absolute bottom-3 left-1/2 flex h-8 -translate-x-1/2 items-center gap-1 rounded-full px-3 font-semibold"
          >
            <ArrowDown size={13} aria-hidden="true" />
            {props.running ? t("scroll.latest") : t("scroll.bottom")}
          </button>
        )}
        <ContentLinkPreviewSheet
          open={preview !== null}
          target={preview}
          onClose={() => setPreview(null)}
        />
      </div>
    </ChatToolContext.Provider>
  );
}

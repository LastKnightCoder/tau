// 反馈对话页：原始反馈、开发者与用户的往来回复、状态变化事件，底部是回复框（跟随键盘抬起）。
// 数据只带当前对外状态，事件线由可确定的线索还原（见 eventsAfter）；打开即标为已读，
// 未发送的回复在离开前确认。

import {
  Activity,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  Image as ImageIcon,
  ImagePlus,
  LoaderCircle,
  Paperclip,
  ScrollText,
  type LucideIcon,
} from "lucide-react";
import { Textarea, cn } from "@tau/ui";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MobileConfirmDialog } from "../../../components/MobileConfirmDialog";
import { PageHeader } from "../../../components/PageHeader";
import { useEdgeFade } from "../../../hooks/useScrollState";
import { useNavigator } from "../../../router";
import { usePageGuard } from "../../../router/pageLifecycle";
import { formatDateTimeCompact } from "../../../utils/formatTime";
import {
  APP_FEEDBACK_LIMITS,
  markFeedbackSeen,
  replyFeedback,
  type AppFeedbackAttachmentKind,
  type AppFeedbackReply,
} from "../../../services/appFeedback";
import type { FeedbackIssue } from "./errors";
import {
  feedbackIssueText,
  feedbackText,
  feedbackTranslator,
  useFeedbackI18n,
  type FeedbackMessageKey,
} from "./i18n";
import { formatFeedbackSize } from "./format";
import {
  applyInboxSnapshot,
  isNativeRuntime,
  loadFeedbackInbox,
  useFeedbackInboxStore,
  type InboxItem,
} from "./inboxStore";
import { KindLabel, StatusTag } from "./InboxParts";
import { eventsAfter, openRequests } from "./inboxLogic";
import { ScreenshotTile } from "./ScreenshotTile";
import { useReplyDraft } from "./useReplyDraft";

const ORIGIN_COLLAPSE_PX = 210;

const ATTACHMENT: Record<AppFeedbackAttachmentKind, [LucideIcon, FeedbackMessageKey]> = {
  image: [ImageIcon, "attachment.image"],
  log: [ScrollText, "logs.app"],
  perf: [Activity, "logs.perf"],
};

function AttachmentChip({
  kind,
  size,
  label,
  className,
}: {
  kind: AppFeedbackAttachmentKind;
  size?: number;
  label?: string;
  className?: string;
}) {
  const { locale } = useFeedbackI18n();
  const [Icon, messageKey] = ATTACHMENT[kind];
  return (
    <span
      className={cn(
        "bg-surface text-ink-1 inline-flex h-[24px] items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium",
        className
      )}
    >
      <Icon size={12} strokeWidth={1.9} aria-hidden="true" />
      {label ?? feedbackTranslator.t(messageKey)}
      {size !== undefined && (
        <span className="font-tau-mono text-tau-tiny text-ink-3">
          {formatFeedbackSize(size, locale)}
        </span>
      )}
    </span>
  );
}

function OriginMessageCard({ item }: { item: InboxItem }) {
  const bodyRef = useRef<HTMLParagraphElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setExpanded(false);
  }, [item.id]);

  // 超过约八行时默认柔化折叠，避免粘贴大片日志把后续回复顶出首屏
  useLayoutEffect(() => {
    const node = bodyRef.current;
    if (!node) return;
    const measure = () => setOverflowing(node.scrollHeight > ORIGIN_COLLAPSE_PX + 12);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [item.message]);

  const collapsed = overflowing && !expanded;

  return (
    <article className="bg-surface shadow-card shrink-0 rounded-[20px] px-4 py-3.5">
      <div className="text-ink-3 mb-2 flex items-center gap-2 text-[12px]">
        <span className="text-ink-2 font-medium">
          <KindLabel kind={item.kind} />
        </span>
        <span aria-hidden="true">·</span>
        <span>{formatDateTimeCompact(Date.parse(item.createdAt))}</span>
        {item.imageCount > 0 && (
          <span className="ml-auto flex items-center gap-1">
            <ImageIcon size={12} strokeWidth={1.9} aria-hidden="true" />
            {feedbackText("thread.images", { count: item.imageCount })}
          </span>
        )}
      </div>
      <div className="relative">
        <p
          ref={bodyRef}
          className={cn(
            "text-ink-1 text-[15px] leading-[1.6] whitespace-pre-wrap [overflow-wrap:anywhere]",
            collapsed && "max-h-[210px] overflow-hidden"
          )}
        >
          {item.message}
        </p>
        {collapsed && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-14"
            style={{
              background: "linear-gradient(to bottom, transparent 0%, var(--tau-bg-surface) 78%)",
            }}
          />
        )}
      </div>
      {overflowing && (
        <button
          type="button"
          onClick={() => setExpanded(prev => !prev)}
          className="text-accent-text mt-2 inline-flex items-center gap-1 text-[13px] font-semibold transition-opacity active:opacity-70"
        >
          {feedbackTranslator.t(collapsed ? "thread.expand" : "thread.collapse")}
          {collapsed ? (
            <ChevronDown size={14} strokeWidth={2.2} aria-hidden="true" />
          ) : (
            <ChevronUp size={14} strokeWidth={2.2} aria-hidden="true" />
          )}
        </button>
      )}
    </article>
  );
}

function ReplyBubble({ reply, time }: { reply: AppFeedbackReply; time: string }) {
  const staff = reply.author === "staff";
  return (
    <div
      className={cn(
        "flex max-w-[86%] flex-col gap-1",
        !staff ? "items-end self-end" : "items-start"
      )}
    >
      <div
        className={cn(
          "text-ink-3 flex items-center gap-1.5 text-[11.5px]",
          staff ? "pl-1" : "pr-1"
        )}
      >
        {staff ? (
          <>
            <span className="text-accent-text inline-flex items-center gap-1 font-medium">
              <span className="bg-accent size-1.5 rounded-full" aria-hidden="true" />
              {feedbackTranslator.t("thread.staff")}
            </span>
            <span aria-hidden="true">·</span>
          </>
        ) : (
          <span className="sr-only">{feedbackTranslator.t("thread.you")}</span>
        )}
        <span>{time}</span>
      </div>
      <div
        className={cn(
          "text-ink-1 shadow-card rounded-[18px] px-3.5 py-2.5 text-[15px] leading-[1.58]",
          staff
            ? "rounded-tl-[6px] bg-[color-mix(in_srgb,var(--tau-accent)_4.5%,var(--tau-bg-surface))] ring-1 ring-inset ring-[color-mix(in_srgb,var(--tau-accent)_14%,transparent)] dark:bg-[color-mix(in_srgb,var(--tau-accent)_9%,var(--tau-bg-surface))] dark:ring-[color-mix(in_srgb,var(--tau-accent)_20%,transparent)]"
            : "bg-surface rounded-tr-[6px]"
        )}
      >
        {reply.body && <p className="[overflow-wrap:anywhere] whitespace-pre-wrap">{reply.body}</p>}
        {reply.requests.length > 0 && (
          <div className="text-ink-3 mt-2.5 flex flex-wrap items-center gap-1.5 text-[12px]">
            <span className="inline-flex items-center gap-1">
              <Paperclip size={12} strokeWidth={1.9} aria-hidden="true" />
              {feedbackTranslator.t("thread.requested")}
            </span>
            {reply.requests.map(kind => (
              <AttachmentChip
                key={kind}
                kind={kind}
                className="shadow-[0_0_0_1px_var(--tau-line-2)]"
              />
            ))}
          </div>
        )}
        {reply.attachments.length > 0 && (
          <div className={cn("flex flex-wrap gap-1.5", reply.body && "mt-2")}>
            {reply.attachments.map(attachment => (
              <AttachmentChip
                key={attachment.id}
                kind={attachment.kind}
                size={attachment.size}
                className="bg-hover text-ink-2 h-[26px] font-normal"
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function EventLine({ messageKey }: { messageKey: FeedbackMessageKey }) {
  return (
    <p className="text-ink-3 py-1.5 text-center text-[12px]">{feedbackTranslator.t(messageKey)}</p>
  );
}

// 回复框随内容增高，最高三行左右
function fitReplyHeight(node: HTMLTextAreaElement) {
  node.style.height = "auto";
  node.style.height = `${Math.min(node.scrollHeight, 92)}px`;
}

export function FeedbackThreadPage({ feedbackId }: { feedbackId: string }) {
  useFeedbackI18n();
  const navigator = useNavigator();
  const item = useFeedbackInboxStore(state => state.items.find(entry => entry.id === feedbackId));
  const loaded = useFeedbackInboxStore(state => state.loaded);
  // 开发者请求附带的日志默认勾上
  const draft = useReplyDraft(feedbackId, {
    includeLogs: (item ? openRequests(item) : []).includes("log"),
  });
  const [sending, setSending] = useState(false);
  const [issue, setIssue] = useState<FeedbackIssue | null>(null);
  const [leave, setLeave] = useState<{ resolve(value: boolean): void }>();
  const fileInput = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  useEdgeFade(scrollRef);
  const composeRef = useRef<HTMLTextAreaElement>(null);
  // 守卫与异步回调读取最新状态，不重建注册
  const state = useRef({ sending, dirty: draft.dirty });
  state.current = { sending, dirty: draft.dirty };

  // 冷启动点通知进对话时收件箱可能还没加载
  useEffect(() => {
    void loadFeedbackInbox();
  }, []);

  // 打开对话、以及正看着的对话来了新回复，都算看过
  const updatedAt = item?.publicUpdatedAt;
  useEffect(() => {
    if (!isNativeRuntime() || !updatedAt) return;
    void markFeedbackSeen(feedbackId)
      .then(applyInboxSnapshot)
      .catch(() => undefined);
  }, [feedbackId, updatedAt]);

  usePageGuard(() =>
    !state.current.dirty && !state.current.sending
      ? true
      : new Promise<boolean>(resolve => setLeave({ resolve }))
  );

  const replyCount = item?.replies.length ?? 0;
  useEffect(() => {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [replyCount]);

  useEffect(() => {
    if (composeRef.current) fitReplyHeight(composeRef.current);
  }, [draft.body]);

  const send = async () => {
    if (!draft.ready || state.current.sending) return;
    setSending(true);
    setIssue(null);
    try {
      const input = draft.toReply();
      const result = await replyFeedback(input);
      if (result.ok) {
        // Rust 已并入这条回复并标为已读，回读缓存即可
        draft.resetSubmitted(input.clientRequestId, input.imageIds);
        void loadFeedbackInbox();
      } else {
        setIssue({ kind: "response", response: result });
      }
    } catch (error) {
      setIssue({ kind: "cause", cause: error, fallback: "error.reply" });
    } finally {
      setSending(false);
    }
  };

  const full = draft.images.length >= APP_FEEDBACK_LIMITS.images;
  const imageChipLabel =
    draft.images.length > 0
      ? `${feedbackTranslator.t("attachment.image")} ${draft.images.length}/${APP_FEEDBACK_LIMITS.images}`
      : feedbackTranslator.t("attachment.image");
  return (
    <div className="mobile-kb-screen bg-page fixed inset-0 z-50 flex flex-col">
      <PageHeader
        title={feedbackTranslator.t("thread.title")}
        onBack={() => void navigator.goBack("ui")}
        actions={item ? <StatusTag status={item.status} /> : undefined}
      />
      {/* 底部安全区由常显的回复卡承载，滚动区末尾只留呼吸 */}
      <div
        ref={scrollRef}
        data-page-footer
        className="edge-fade-scroll mobile-page-scroll flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-3.5 pt-2.5"
      >
        {item ? (
          <>
            <OriginMessageCard item={item} />
            {item.replies.map((reply, index) => (
              <div key={reply.id} className="contents">
                <ReplyBubble
                  reply={reply}
                  time={formatDateTimeCompact(Date.parse(reply.createdAt))}
                />
                {eventsAfter(item, index).map(messageKey => (
                  <EventLine key={messageKey} messageKey={messageKey} />
                ))}
              </div>
            ))}
            {!item.replies.length && <EventLine messageKey="thread.received" />}
          </>
        ) : loaded ? (
          // 快照到达前不下结论：冷启动点通知进对话时收件箱还在读
          <p className="text-ink-3 px-8 py-10 text-center text-[12.5px]">
            {feedbackTranslator.t("thread.missing")}
          </p>
        ) : null}
      </div>
      <div
        data-kb-optout="true"
        className="bg-page shrink-0 px-3 pt-1"
        style={{ paddingBottom: "calc(var(--mobile-screen-safe-bottom) + 10px)" }}
      >
        {item?.status === "waiting_user" && (
          <div className="bg-warn-soft mb-2 flex items-center gap-2 rounded-[14px] px-3 py-2 text-[12.5px]">
            <span className="bg-warn size-1.5 shrink-0 rounded-full" aria-hidden="true" />
            <span className="text-ink-1">{feedbackTranslator.t("thread.ask")}</span>
          </div>
        )}
        {issue && (
          <p role="alert" className="text-danger mb-2 px-1 text-[12.5px]">
            {feedbackIssueText(issue)}
          </p>
        )}
        <div className="bg-surface shadow-card rounded-[24px] px-3.5 pt-3 pb-2.5">
          {draft.images.length > 0 && (
            <div className="scrollbar-hide mb-2.5 flex items-center gap-2 overflow-x-auto pb-0.5">
              {draft.images.map(image => (
                <ScreenshotTile key={image.id} image={image} onRemove={draft.removeImage} compact />
              ))}
            </div>
          )}
          <Textarea
            data-unstyled
            ref={composeRef}
            aria-label={feedbackTranslator.t("reply.label")}
            rows={1}
            maxLength={APP_FEEDBACK_LIMITS.reply}
            placeholder={feedbackTranslator.t(
              item?.status === "done" ? "reply.placeholderDone" : "reply.placeholder"
            )}
            value={draft.body}
            onInput={event => fitReplyHeight(event.currentTarget)}
            onChange={event => draft.setBody(event.target.value)}
            onKeyDown={event => {
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                void send();
              }
            }}
            className="text-ink-1 placeholder:text-ink-3 block max-h-[92px] min-h-[24px] w-full resize-none bg-transparent text-[16px] leading-[1.45] outline-none"
          />
          {draft.imageError && (
            <p className="text-warn mt-1.5 text-[12px]">{feedbackIssueText(draft.imageError)}</p>
          )}
          <div className="mt-2.5 flex items-center gap-1.5">
            <button
              type="button"
              aria-label={feedbackTranslator.t("reply.addImage")}
              disabled={full || draft.processing > 0}
              onClick={() => fileInput.current?.click()}
              className={cn(
                "flex h-[32px] items-center gap-1.5 rounded-full px-2.5 text-[12.5px] font-medium transition-transform active:scale-95 disabled:opacity-40",
                draft.images.length > 0 ? "bg-accent-soft text-accent-text" : "bg-hover text-ink-2"
              )}
            >
              <ImagePlus size={14} strokeWidth={2} aria-hidden="true" />
              <span>{imageChipLabel}</span>
            </button>
            <button
              type="button"
              aria-pressed={draft.includeLogs}
              onClick={() => draft.setIncludeLogs(!draft.includeLogs)}
              className={cn(
                "flex h-[32px] items-center gap-1.5 rounded-full px-2.5 text-[12.5px] font-medium transition-transform active:scale-95",
                draft.includeLogs ? "bg-accent-soft text-accent-text" : "bg-hover text-ink-2"
              )}
            >
              <ScrollText size={14} strokeWidth={2} aria-hidden="true" />
              <span>{feedbackTranslator.t("reply.includeLogs")}</span>
              {draft.includeLogs && <Check size={13} strokeWidth={2.4} aria-hidden="true" />}
            </button>
            <span className="flex-1" />
            <button
              type="button"
              aria-label={feedbackTranslator.t("reply.send")}
              disabled={!draft.ready || sending}
              onClick={() => void send()}
              className={cn(
                "grid size-[34px] shrink-0 place-items-center rounded-full transition-transform active:scale-90",
                draft.ready || sending
                  ? "bg-accent text-ink-inverse disabled:opacity-75"
                  : "bg-hover text-ink-3"
              )}
            >
              {sending ? (
                <LoaderCircle size={17} className="animate-spin" aria-hidden="true" />
              ) : (
                <ArrowUp size={18} strokeWidth={2.4} aria-hidden="true" />
              )}
            </button>
          </div>
        </div>
      </div>
      <input
        ref={fileInput}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        multiple
        hidden
        onChange={async event => {
          const files = [...(event.target.files ?? [])];
          event.target.value = "";
          for (const file of files) await draft.addImage(file);
        }}
      />
      <MobileConfirmDialog
        open={!!leave}
        title={feedbackTranslator.t("reply.discardTitle")}
        confirmText={feedbackTranslator.t("reply.discardAction")}
        danger
        onCancel={() => {
          leave?.resolve(false);
          setLeave(undefined);
        }}
        onConfirm={() => {
          draft.reset();
          leave?.resolve(true);
          setLeave(undefined);
        }}
      />
    </div>
  );
}

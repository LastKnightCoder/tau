import { useWorkspaceI18n } from "./workspace.i18n";
// 全屏与嵌入式聊天共用会话、消息和输入区，宿主负责提供来源和可用高度。

import { useEffect, useState, type ReactNode } from "react";
import { useMemoizedFn } from "ahooks";
import type { MentionRef, MediaChatSource } from "@tau/shared/chat-core";
import { ChevronDown, CircleAlert, History, SquarePen, GitBranch } from "lucide-react";
import { PortalScope } from "@tau/ui";
import "./ChatWorkspace.css";
import { PageHeader, PageHeaderButton } from "../../components/PageHeader";
import { useNavigator, usePageInstanceContext } from "../../router";
import { modelLabel } from "../../services/ai-settings";
import {
  stopRun,
  switchChatBranch,
  useChatStore,
  type ChatInput,
} from "../../services/aiChat/chatController";
import { BottomSheet } from "../../components/BottomSheet";
import { toast } from "../../components/toast";
import { ModelPickerSheet } from "../settings/ai/AiUi";
import { ChatComposer, type ChatDrafts } from "./ChatComposer";
import { ChatEmpty, ChatSetup } from "./ChatEmpty";
import { ChatMessages } from "./ChatMessages";
import { describeChatError } from "./chatErrors";
import {
  CONTENT_KIND_TITLE_KEYS,
  mentionOf,
  QUOTE_PROMPTS,
  WHOLE_PROMPTS,
  type ContentChatTarget,
} from "./contentChat";
import { useMessageActions } from "./MessageActions";
import { SourceBar } from "./SourceBar";
import { workspaceErrorText } from "./workspace-errors";
import { useChatSession } from "./useChatSession";

export interface ChatHandoff {
  input: ChatInput;
  consume(): void;
  status?: "sending" | "failed" | "sent";
}

export interface EmbeddedChat {
  drafts: ChatDrafts;
  source: ReactNode;
  empty(send: (text: string) => Promise<boolean>): ReactNode;
  prepareInput(input: ChatInput): ChatInput;
  onMediaTime?(source: MediaChatSource, seconds: number): void;
  onAccepted(sessionId: string): void;
  onHistory(): void;
  onNew(): void;
}

export function ChatWorkspace(props: {
  sessionId: string;
  isNew: boolean;
  handoff?: ChatHandoff;
  content?: ContentChatTarget;
  embedded?: EmbeddedChat;
}) {
  const { t } = useWorkspaceI18n();
  const navigator = useNavigator();
  const { content, embedded, handoff } = props;
  const { phase } = usePageInstanceContext();
  const {
    databaseName,
    chat,
    providers,
    model,
    modelInfo,
    running,
    pending,
    ready,
    loadError,
    reload,
    thinking,
    send,
    pickModel,
  } = useChatSession({
    sessionId: props.sessionId,
    isNew: props.isNew,
    onAccepted: embedded?.onAccepted,
    ...(content && {
      domain: { ...content, title: content.title || "未命名" },
    }),
  });
  const [mentions, setMentions] = useState<MentionRef[]>(() =>
    content ? [mentionOf(content)] : []
  );
  const [picking, setPicking] = useState(false);
  const [branchPicker, setBranchPicker] = useState(false);
  const actions = useMessageActions(props.sessionId, thinking.level);

  const onAction = useMemoizedFn(actions.onAction);
  const onMenu = useMemoizedFn(actions.onMenu);
  const openMedia = useMemoizedFn(async (source: MediaChatSource, seconds: number) => {
    if (embedded?.onMediaTime) return embedded.onMediaTime(source, seconds);
    try {
      const { getMediaNoteDetail } = await import("../../services/mediaNotes");
      const { kind, id, createdAt } = source;
      const detail = await getMediaNoteDetail({ kind, id });
      if (detail.entry.createTime !== createdAt) throw new Error("MEDIA_SOURCE_CHANGED");
      if (phase === "active") navigator.push("mediaNoteDetail", { kind, id, at: seconds });
    } catch {
      toast.error(t("error.load"));
    }
  });
  const busy = running || !!pending;
  const [failed, setFailed] = useState<ChatHandoff>();
  const needsVision =
    !!handoff?.input.media &&
    !!handoff.input.images?.length &&
    !!model &&
    !modelInfo?.input.includes("image");
  const sendPresetPrompt = useMemoizedFn(async () => {
    if (
      !handoff ||
      needsVision ||
      !model ||
      !ready ||
      busy ||
      handoff.status === "sending" ||
      handoff.status === "sent"
    )
      return;
    handoff.status = "sending";
    setFailed(undefined);
    const accepted = await send(handoff.input).catch(() => false);
    handoff.status = accepted ? "sent" : "failed";
    if (accepted) handoff.consume();
    else setFailed(handoff);
  });
  useEffect(() => {
    if (handoff && !handoff.status && phase === "active" && model && ready && !busy)
      void sendPresetPrompt();
  }, [handoff, phase, model, needsVision, ready, busy, sendPresetPrompt]);

  const inPanel = !!embedded;
  useEffect(() => {
    if (!inPanel || phase !== "active") return;
    useChatStore.setState({ embeddedSessionId: props.sessionId });
    return () => {
      if (useChatStore.getState().embeddedSessionId === props.sessionId)
        useChatStore.setState({ embeddedSessionId: undefined });
    };
  }, [inPanel, phase, props.sessionId]);

  const openSettings = () => navigator.push("settingsModule", { module: "ai-models" });
  const error = chat?.error ? describeChatError(chat.error, t) : null;
  const modelButton = (
    <button
      type="button"
      disabled={!providers.length}
      onClick={() => setPicking(true)}
      className="flex max-w-full flex-col items-center"
    >
      {(!embedded || !model) && (
        <span className="text-ink-1 max-w-full truncate text-[16px] font-bold">
          {content ? t(CONTENT_KIND_TITLE_KEYS[content.entityType]) : chat?.title || t("chat.new")}
        </span>
      )}
      {model && (
        <span className="text-ink-2 text-tau-sm flex max-w-full items-center gap-1">
          <span className="bg-ok h-1.5 w-1.5 shrink-0 rounded-full" aria-hidden="true" />
          <span className="truncate">{modelInfo ? modelLabel(modelInfo) : model.modelId}</span>
          <ChevronDown size={12} className="shrink-0" aria-hidden="true" />
        </span>
      )}
    </button>
  );
  const toolbar = (
    <>
      {(chat?.branches?.length ?? 0) > 1 && (
        <PageHeaderButton
          icon={<GitBranch size={20} />}
          aria-label={t("chat.branches")}
          disabled={busy}
          onClick={() => setBranchPicker(true)}
        />
      )}
      <PageHeaderButton
        icon={<History size={20} />}
        aria-label={t("chat.history")}
        className="text-ink-2 [&_svg]:stroke-2"
        onClick={embedded?.onHistory ?? (() => navigator.push("aiChatHistory", {}))}
      />
      {!content && (
        <PageHeaderButton
          icon={<SquarePen size={19} />}
          className="text-ink-2 [&_svg]:stroke-2"
          disabled={!!pending || !chat?.messages.length}
          aria-label={t("chat.new")}
          onClick={
            embedded?.onNew ??
            (() => navigator.replace("aiChat", { sessionId: crypto.randomUUID(), isNew: "1" }))
          }
        />
      )}
    </>
  );
  const panelHeader = embedded && (
    <div className="mobile-chat-heading bg-surface sticky top-0 z-10">
      <div className="flex items-center justify-between gap-1">
        <div className="min-w-0 flex-1">{modelButton}</div>
        {toolbar}
      </div>
      {embedded.source}
    </div>
  );
  const notices = (
    <>
      {!pending && (error || loadError) && (
        <div
          role="alert"
          className="bg-danger-soft text-tau-meta mb-1 flex items-start gap-2.5 rounded-2xl px-3.5 py-2.5"
        >
          <CircleAlert size={16} className="text-danger mt-0.5 shrink-0" aria-hidden="true" />
          <span className="text-ink-2 min-w-0 flex-1 leading-relaxed">
            <b className="text-ink-1 text-tau-body block font-semibold">
              {error?.title ?? t("error.load")}
            </b>
            {error?.detail ?? workspaceErrorText(loadError)}
          </span>
          {loadError && !ready && (
            <button
              type="button"
              className="text-accent-text self-center font-semibold"
              onClick={reload}
            >
              {t("action.retry")}
            </button>
          )}
          {error?.action === "settings" && (
            <button
              type="button"
              onClick={openSettings}
              className="text-accent-text self-center font-semibold"
            >
              {t("error.check")}
            </button>
          )}
          {error?.action === "model" && (
            <button
              type="button"
              onClick={() => setPicking(true)}
              className="text-accent-text self-center font-semibold"
            >
              {t("error.changeModel")}
            </button>
          )}
        </div>
      )}
      {handoff && needsVision && (
        <div className="text-ink-2 mx-4 mb-2 flex items-center gap-2 text-[13px]">
          <button
            type="button"
            className="text-accent-text text-left"
            onClick={() => setPicking(true)}
          >
            {t("composer.imageUnsupported")}
          </button>
          <button type="button" className="shrink-0" onClick={handoff.consume}>
            {t("action.cancel")}
          </button>
        </div>
      )}
      {handoff && !needsVision && (failed === handoff || handoff.status === "failed") && (
        <button
          type="button"
          disabled={busy}
          onClick={() => void sendPresetPrompt()}
          className="text-accent-text mx-4 mb-2 self-start font-semibold"
        >
          {t("action.retry")}
        </button>
      )}
    </>
  );
  return (
    <PortalScope>
      <div className={embedded ? "mobile-chat-panel flex min-h-0 flex-1 flex-col" : "contents"}>
        {!embedded && (
          <PageHeader
            onBack={() => void navigator.goBack("ui")}
            center={modelButton}
            actions={toolbar}
          />
        )}
        <BottomSheet
          open={branchPicker}
          title={t("chat.branches")}
          onClose={() => setBranchPicker(false)}
        >
          <div className="flex flex-col px-5 pb-6">
            {chat?.branches?.map(branch => (
              <button
                key={branch.id}
                type="button"
                disabled={busy || branch.active}
                aria-current={branch.active ? "true" : undefined}
                className="text-ink-1 min-h-12 py-3 text-left disabled:opacity-50"
                onClick={() =>
                  void switchChatBranch(props.sessionId, branch.id)
                    .then(changed => {
                      if (changed) setBranchPicker(false);
                    })
                    .catch(error =>
                      toast.error(error instanceof Error ? error.message : t("error.load"))
                    )
                }
              >
                {branch.title || t("chat.new")}
              </button>
            ))}
          </div>
        </BottomSheet>
        {content && (
          <SourceBar contentId={content.contentId} title={content.title} quote={content.quote} />
        )}
        {!model ? (
          <div className="flex-1 overflow-y-auto px-4">
            {panelHeader}
            <ChatSetup hasProvider={providers.length > 0} onSetup={openSettings} />
          </div>
        ) : (
          <>
            <ChatMessages
              onMediaTime={openMedia}
              header={
                <>
                  {panelHeader}
                  {!chat?.messages.length && notices}
                </>
              }
              footer={chat?.messages.length ? notices : undefined}
              pending={pending}
              messages={chat?.messages ?? []}
              running={busy}
              empty={
                !ready ? null : embedded ? (
                  embedded.empty(text => send(embedded.prepareInput({ text })))
                ) : content ? (
                  <p className="text-ink-3 text-tau-meta px-6 pt-10 text-center leading-relaxed">
                    {content.quote ? t("content.quoteHint") : t("content.wholeHint")}
                  </p>
                ) : (
                  <ChatEmpty
                    databaseName={databaseName}
                    onPick={text => void send(text)}
                    onOpenSession={sessionId => navigator.replace("aiChat", { sessionId })}
                    onOpenHistory={() => navigator.push("aiChatHistory", {})}
                  />
                )
              }
              onAction={onAction}
              onMenu={onMenu}
              onOpenModelPicker={() => setPicking(true)}
            />
            <ChatComposer
              key={databaseName}
              sessionId={props.sessionId}
              drafts={embedded?.drafts}
              databaseName={databaseName}
              running={running}
              embedded={inPanel}
              prepareInput={embedded?.prepareInput}
              disabled={!ready || !!pending}
              imageInput={!!modelInfo?.input.includes("image")}
              {...(thinking.level && {
                thinking: {
                  level: thinking.level,
                  options: thinking.options,
                  onPick: thinking.pick,
                },
              })}
              {...(content && {
                placeholder: t("content.placeholder"),
                mentions,
                onMentionsChange: setMentions,
                quickPrompts: (content.quote ? QUOTE_PROMPTS : WHOLE_PROMPTS).map(prompt => ({
                  id: prompt.id,
                  label: t(prompt.labelKey),
                  text: prompt.text,
                })),
              })}
              onSend={send}
              onStop={() => void stopRun(props.sessionId)}
            />
          </>
        )}
        {actions.sheets}
        <ModelPickerSheet
          open={picking}
          title={t("chat.modelTitle")}
          description={t("chat.modelHint")}
          providers={providers}
          value={model}
          clearable={false}
          onSelect={next => {
            pickModel(next);
            setPicking(false);
          }}
          onOpenProvider={providerId => {
            setPicking(false);
            navigator.push("aiProvider", { providerId });
          }}
          onClose={() => setPicking(false)}
        />
      </div>
    </PortalScope>
  );
}

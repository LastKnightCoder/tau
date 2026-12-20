// 对话页（含就近对话）：模型（默认分配 + 会话内临时切换）、思考强度、读取 / 首发建会话、发送。

import { useEffect, useMemo, useState } from "react";
import { Role } from "@tau/shared/chat-core";
import type { ModelUsageConfig } from "@tau/ai/models";
import { useAppContext } from "../../app/AppContext";
import { trackAiSubmission } from "../../services/ai/lifecycle";
import { findAssignedModel } from "../../services/ai-settings";
import {
  buildMessage,
  createChat,
  openChat,
  sendMessage,
  setChatModel,
  useChatStore,
  type ChatInput,
} from "../../services/aiChat/chatController";
import { ensureChatInteractions } from "./interactions";
import { WorkspaceError } from "./workspace-errors";
import { useThinkingLevel } from "./useThinkingLevel";
import type { ContentChatTarget } from "../../services/aiChat/chatStore";

export function useChatSession(options: {
  sessionId: string;
  /** 会话尚未建：首条消息发出时才建 */
  isNew: boolean;
  /** 就近对话的来源内容；建会话时记入作用域 */
  domain?: ContentChatTarget;
  onAccepted?(sessionId: string): void;
}) {
  const setting = useAppContext().syncSettings.safeSetting;
  const databaseName = setting?.database?.active ?? "";
  const providers = useMemo(() => setting?.llmProviders ?? [], [setting?.llmProviders]);
  const assigned = findAssignedModel(setting, "chat");
  const defaultModel = useMemo(
    () => (assigned ? { providerId: assigned.provider.id, modelId: assigned.model.id } : null),
    [assigned]
  );
  const { sessionId } = options;
  const stored = useChatStore(state => state.chats[sessionId]);
  const chat = stored?.databaseName === databaseName ? stored : undefined;
  const outgoing = useChatStore(state => state.pending[sessionId]);
  const pending = outgoing?.databaseName === databaseName ? outgoing.message : undefined;
  const [loadError, setLoadError] = useState<Error | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const created = !options.isNew || !!chat?.revision;
  const ready = !created || !!chat?.revision;
  // 会话建好前临时选的模型；建好后以会话状态里的为准
  const [override, setOverride] = useState<ModelUsageConfig | null>(null);
  const model = chat?.model ?? override ?? defaultModel;
  const modelInfo = useMemo(() => {
    const provider = providers.find(item => item.id === model?.providerId);
    return provider?.models.find(item => item.id === model?.modelId);
  }, [providers, model]);
  const thinking = useThinkingLevel(providers, model, modelInfo?.thinkingLevel);

  useEffect(() => {
    ensureChatInteractions();
  }, []);
  useEffect(() => {
    setLoadError(null);
    if (!databaseName || (options.isNew && !useChatStore.getState().chats[sessionId]?.revision))
      return;
    let active = true;
    const previous = useChatStore.getState().chats[sessionId]?.revision;
    openChat(databaseName, sessionId, defaultModel, options.domain).catch(error => {
      if (!active) return;
      const current = useChatStore.getState().chats[sessionId];
      if (
        current?.databaseName === databaseName &&
        current.revision &&
        current.revision !== previous
      )
        return;
      setLoadError(
        error instanceof Error ? error : new WorkspaceError("error.load", "对话读取失败")
      );
    });
    return () => {
      active = false;
    };
    // 只在会话变化时读取一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, options.isNew, databaseName, reloadKey]);
  useEffect(() => {
    if (chat?.databaseName === databaseName && chat.revision) setLoadError(null);
  }, [databaseName, chat?.databaseName, chat?.revision]);

  const send = async (input: ChatInput | string) => {
    const state = useChatStore.getState();
    if (
      !model ||
      !databaseName ||
      !ready ||
      state.pending[sessionId] ||
      state.chats[sessionId]?.runId
    )
      return false;
    const prepared = typeof input === "string" ? { text: input } : input;
    const content = buildMessage(prepared);
    if (!content.length) return false;
    const clientId = crypto.randomUUID();
    const message = { role: Role.User, content, clientId };
    useChatStore.setState({
      pending: { ...state.pending, [sessionId]: { databaseName, message } },
    });
    setLoadError(null);
    try {
      const accepted = await trackAiSubmission(async ticket => {
        if (!created) await createChat(databaseName, sessionId, model, options.domain, ticket);
        return sendMessage(sessionId, prepared, thinking.level, ticket, clientId);
      });
      if (accepted) options.onAccepted?.(sessionId);
      return accepted;
    } catch (error) {
      setLoadError(error instanceof Error ? error : new WorkspaceError("error.create", "发送失败"));
      return false;
    } finally {
      useChatStore.setState(current => {
        if (
          current.pending[sessionId]?.message !== message ||
          current.chats[sessionId]?.runId === clientId
        )
          return current;
        const pending = { ...current.pending };
        delete pending[sessionId];
        return { pending };
      });
    }
  };

  const pickModel = (next: ModelUsageConfig | null) => {
    if (!next) return;
    if (chat) setChatModel(sessionId, next);
    else setOverride(next);
  };

  return {
    databaseName,
    chat,
    providers,
    model,
    modelInfo,
    running: !!chat?.runId,
    pending,
    reload: () => setReloadKey(key => key + 1),
    ready,
    loadError: loadError?.message ? loadError : null,
    thinking,
    send,
    pickModel,
  };
}

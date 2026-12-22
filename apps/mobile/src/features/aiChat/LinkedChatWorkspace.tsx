import { useEffect, useState } from "react";
import { useAppContext } from "../../app/AppContext";
import { BottomSheet } from "../../components/BottomSheet";
import { toast } from "../../components/toast";
import { activeDatabase, databaseReplacementState } from "../../services/database-runtime";
import {
  captureContentWriteContext,
  type ContentWriteContext,
} from "../../services/content-write-context";
import { ChatWorkspace, type EmbeddedChat } from "./ChatWorkspace";
import { useWorkspaceI18n } from "./workspace.i18n";
import type { LinkedChatState } from "../../hooks/useLinkedChatState";

export function LinkedChatWorkspace(props: {
  chats?: { id: string; title: string }[];
  state: LinkedChatState;
  failed: boolean;
  reload(): void;
  link(id: string, context: ContentWriteContext): Promise<void>;
  refresh(): Promise<unknown>;
  historyTitle: string;
  linkFailed: string;
  embedded: Pick<EmbeddedChat, "prepareInput" | "source" | "empty" | "onMediaTime">;
}) {
  const { chats, state } = props;
  const { selection, select, openNew } = state;
  const { t } = useWorkspaceI18n();
  const database = useAppContext().syncSettings.safeSetting?.database?.active ?? "";
  const version = databaseReplacementState(database).version;
  const [historyOpen, setHistoryOpen] = useState(false);

  useEffect(() => {
    if (!chats) return;
    if (selection) {
      const linked = chats.some(chat => chat.id === selection.id);
      if (linked && selection.isNew) select(selection.id);
      if (selection.isNew || linked) return;
    }
    if (chats[0]) select(chats[0].id);
    else openNew();
  }, [chats, selection, select, openNew]);

  const checkLibrary = () => {
    const replacement = databaseReplacementState(database);
    if (
      !database ||
      activeDatabase() !== database ||
      replacement.active ||
      replacement.version !== version
    )
      throw new Error(t("error.libraryTitle"));
  };
  const link = async (id: string) => {
    checkLibrary();
    const context = await captureContentWriteContext(database);
    checkLibrary();
    await props.link(id, context);
    checkLibrary();
    await props.refresh();
  };
  const linkAccepted = (id: string) => {
    state.accepted(id);
    if (chats?.some(chat => chat.id === id)) return;
    void link(id).catch(() => {
      toast({
        type: "error",
        text: props.linkFailed,
        action: { label: t("action.retry"), onClick: () => linkAccepted(id) },
      });
    });
  };

  if (!selection || !chats)
    return (
      <div className="text-ink-2 flex min-h-0 flex-1 items-center justify-center">
        {props.failed ? (
          <button type="button" onClick={props.reload}>
            {t("error.load")} · {t("action.retry")}
          </button>
        ) : (
          t("source.loading")
        )}
      </div>
    );
  return (
    <>
      <ChatWorkspace
        key={selection.id}
        sessionId={selection.id}
        isNew={selection.isNew}
        handoff={state.handoffs.get(selection.id)}
        embedded={{
          drafts: state.drafts,
          onHistory: () => setHistoryOpen(true),
          onNew: openNew,
          onAccepted: linkAccepted,
          ...props.embedded,
        }}
      />
      <BottomSheet
        open={historyOpen}
        title={props.historyTitle}
        onClose={() => setHistoryOpen(false)}
      >
        <div className="flex flex-col">
          {chats.length === 0 && (
            <p className="text-ink-3 py-4 text-center">{t("history.empty")}</p>
          )}
          {chats.map(chat => (
            <button
              type="button"
              key={chat.id}
              aria-current={chat.id === selection.id ? "true" : undefined}
              className="text-ink-1 aria-current:text-accent-text min-h-12 truncate text-left"
              onClick={() => {
                select(chat.id);
                setHistoryOpen(false);
              }}
            >
              {chat.title || t("chat.new")}
            </button>
          ))}
        </div>
      </BottomSheet>
    </>
  );
}

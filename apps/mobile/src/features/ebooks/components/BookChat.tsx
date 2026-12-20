import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Highlighter } from "lucide-react";
import { useAppContext } from "../../../app/AppContext";
import { BottomSheet } from "../../../components/BottomSheet";
import { toast } from "../../../components/toast";
import { activeDatabase, databaseReplacementState } from "../../../services/database-runtime";
import { captureContentWriteContext } from "../../../services/content-write-context";
import {
  linkBookRelated,
  type BookAnnotationRecord,
  type BookRelatedResponse,
  type UnifiedBookEntry,
} from "../../../services/ebooks";
import { ChatWorkspace } from "../../aiChat/ChatWorkspace";
import { useWorkspaceI18n } from "../../aiChat/workspace.i18n";
import { bookChatSource, readingLabel, type ReadingPosition } from "../bookChatSource";
import { ebooksT } from "../i18n";
import { ebooksQueryKeys, refreshBookQueries } from "../queries";
import type { BookChatState } from "../useBookChatState";

export function BookChat(props: {
  book: UnifiedBookEntry;
  position: ReadingPosition;
  annotations: BookAnnotationRecord[];
  includeAnnotations: boolean;
  toggleAnnotations(): void;
  chats?: BookRelatedResponse["chats"];
  failed: boolean;
  reload(): void;
  state: BookChatState;
}) {
  const { book, position, chats, state } = props;
  const { selection, select, openNew } = state;
  const { t } = useWorkspaceI18n();
  const client = useQueryClient();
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
    await linkBookRelated(book.kind, book.id, "chat-session", id, "discussed_in", {
      origin: {
        createdAt: book.createTime,
        updatedAt: book.updateTime,
        parseOptions: book.parseOptions ?? null,
      },
      context,
    });
    checkLibrary();
    await refreshBookQueries(client, { queryKey: ebooksQueryKeys.related(book.kind, book.id) });
  };
  const linkAccepted = (id: string) => {
    state.accepted(id);
    if (chats?.some(chat => chat.id === id)) return;
    void link(id).catch(() => {
      toast({
        type: "error",
        text: ebooksT("reading.chatLinkFailed"),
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
  const label = readingLabel(book, position);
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
          prepareInput: input => ({
            ...input,
            reading:
              input.reading ??
              bookChatSource(book, position, props.includeAnnotations ? props.annotations : []),
          }),
          source: (
            <div className="text-ink-2 flex min-w-0 items-center gap-2 pb-2 text-[12px]">
              <span className="min-w-0 flex-1 truncate">{label}</span>
              <button
                type="button"
                className="bg-hover aria-pressed:bg-accent-soft aria-pressed:text-accent-text inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-1"
                aria-pressed={props.includeAnnotations}
                onClick={props.toggleAnnotations}
              >
                <Highlighter size={13} />
                {ebooksT("reading.includeMine", { count: props.annotations.length })}
              </button>
            </div>
          ),
          empty: send => (
            <div className="flex flex-col gap-2 py-4">
              <p className="text-ink-3 py-2 text-center text-[13px]">
                {ebooksT("reading.bookPrompt", { title: book.title })}
              </p>
              {(["reading.connectMarks", "reading.answerNotes", "reading.quiz"] as const).map(
                key => (
                  <button
                    type="button"
                    className="border-line-1 text-ink-2 rounded-xl border px-3 py-2.5 text-left text-[13px]"
                    key={key}
                    onClick={() => void send(ebooksT(key))}
                  >
                    {ebooksT(key)}
                  </button>
                )
              )}
            </div>
          ),
        }}
      />
      <BottomSheet
        open={historyOpen}
        title={ebooksT("reading.history")}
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

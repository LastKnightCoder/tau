import { useQueryClient } from "@tanstack/react-query";
import { Highlighter } from "lucide-react";
import {
  linkBookRelated,
  type BookAnnotationRecord,
  type BookRelatedResponse,
  type UnifiedBookEntry,
} from "../../../services/ebooks";
import { LinkedChatWorkspace } from "../../aiChat/LinkedChatWorkspace";
import type { LinkedChatState } from "../../../hooks/useLinkedChatState";
import { bookChatSource, readingLabel, type ReadingPosition } from "../bookChatSource";
import { ebooksT } from "../i18n";
import { ebooksQueryKeys, refreshBookQueries } from "../queries";
export function BookChat(props: {
  book: UnifiedBookEntry;
  position: ReadingPosition;
  annotations: BookAnnotationRecord[];
  includeAnnotations: boolean;
  toggleAnnotations(): void;
  chats?: BookRelatedResponse["chats"];
  failed: boolean;
  reload(): void;
  state: LinkedChatState;
}) {
  const { book, position, chats, state } = props;
  const client = useQueryClient();
  const label = readingLabel(book, position);
  return (
    <LinkedChatWorkspace
      state={state}
      chats={chats}
      failed={props.failed}
      reload={props.reload}
      historyTitle={ebooksT("reading.history")}
      linkFailed={ebooksT("reading.chatLinkFailed")}
      link={(id, context) =>
        linkBookRelated(book.kind, book.id, "chat-session", id, "discussed_in", {
          origin: {
            createdAt: book.createTime,
            updatedAt: book.updateTime,
            parseOptions: book.parseOptions ?? null,
          },
          context,
        })
      }
      refresh={() =>
        refreshBookQueries(client, { queryKey: ebooksQueryKeys.related(book.kind, book.id) })
      }
      embedded={{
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
            {(["reading.connectMarks", "reading.answerNotes", "reading.quiz"] as const).map(key => (
              <button
                type="button"
                className="border-line-1 text-ink-2 rounded-xl border px-3 py-2.5 text-left text-[13px]"
                key={key}
                onClick={() => void send(ebooksT(key))}
              >
                {ebooksT(key)}
              </button>
            ))}
          </div>
        ),
      }}
    />
  );
}

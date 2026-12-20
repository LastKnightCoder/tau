import { Camera, NotebookPen } from "lucide-react";
import { LinkedChatWorkspace } from "../../aiChat/LinkedChatWorkspace";
import type { LinkedChatState } from "../../../hooks/useLinkedChatState";
import {
  linkMediaChat,
  type MediaNoteDetailResponse,
  type MediaNoteTabItem,
} from "../../../services/mediaNotes";
import { formatTimestampSec } from "../../../services/mediaTime";
import { toast } from "../../../components/toast";
import { mediaT } from "../i18n";
import { useMediaNoteChats } from "../queries";
import { mediaChatInput } from "../mediaChatInput";

export default function MediaChat(props: {
  state: LinkedChatState;
  detail: MediaNoteDetailResponse;
  note?: MediaNoteTabItem;
  includeNote: boolean;
  onToggleNote(): void;
  currentTime: number;
  getCurrentTime(): number;
  onSeek(time: number): void;
  onCapture?: () => void;
}) {
  const { state, detail, note, includeNote } = props;
  const { entry } = detail;
  const { query, refresh } = useMediaNoteChats(entry);
  const prompts: ("ai.summary" | "ai.plainSummary" | "ai.explain" | "ai.quiz")[] = [];
  if (detail.transcriptSegments?.length) prompts.push("ai.summary", "ai.explain");
  else if (detail.transcript) prompts.push("ai.plainSummary");
  if (includeNote && note) prompts.push("ai.quiz");
  return (
    <LinkedChatWorkspace
      state={state}
      chats={query.data}
      failed={query.isError}
      reload={() => void query.refetch()}
      historyTitle={mediaT("ai.history")}
      linkFailed={mediaT("ai.linkFailed")}
      link={(id, context) => linkMediaChat(entry, id, context)}
      refresh={refresh}
      embedded={{
        prepareInput: input =>
          mediaChatInput(input, detail, props.getCurrentTime(), includeNote ? note : undefined),
        onMediaTime(source, time) {
          if (
            source.kind !== entry.kind ||
            source.id !== entry.id ||
            source.createdAt !== entry.createTime
          ) {
            toast.error(mediaT("source.unavailable"));
            return;
          }
          props.onSeek(time);
        },
        source: (
          <div className="text-ink-2 flex min-w-0 items-center gap-2 pb-2 text-[12px]">
            <span className="min-w-0 flex-1 truncate">{entry.title}</span>
            <span className="font-mono tabular-nums">{formatTimestampSec(props.currentTime)}</span>
            {note && (
              <button
                type="button"
                aria-pressed={includeNote}
                onClick={props.onToggleNote}
                className="bg-hover aria-pressed:bg-accent-soft aria-pressed:text-accent-text inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-1"
              >
                <NotebookPen size={13} />
                {mediaT("ai.note")}
              </button>
            )}
            {props.onCapture && (
              <button
                type="button"
                onClick={props.onCapture}
                className="bg-hover inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-1"
              >
                <Camera size={13} />
                {mediaT("capture")}
              </button>
            )}
          </div>
        ),
        empty: send => (
          <div className="flex flex-col gap-2 py-4">
            {!detail.transcriptSegments?.length && !detail.transcript && (
              <p className="text-ink-3 py-2 text-center text-[13px]">{mediaT("ai.noTranscript")}</p>
            )}
            {prompts.map(key => (
              <button
                type="button"
                key={key}
                onClick={() => void send(mediaT(key))}
                className="border-line-1 text-ink-2 rounded-xl border px-3 py-2.5 text-left text-[13px]"
              >
                {mediaT(key)}
              </button>
            ))}
          </div>
        ),
      }}
    />
  );
}

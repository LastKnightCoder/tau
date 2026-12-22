import type { ChatInput } from "../../services/aiChat/chatController";
import type { MediaNoteDetailResponse, MediaNoteTabItem } from "../../services/mediaNotes";

export function mediaChatInput(
  input: ChatInput,
  detail: MediaNoteDetailResponse,
  positionSec: number,
  note?: MediaNoteTabItem
): ChatInput {
  const { entry, transcriptSegments } = detail;
  const mentions = input.mentions ?? [];
  return {
    ...input,
    media: {
      kind: entry.kind,
      id: entry.id,
      title: entry.title,
      createdAt: entry.createTime,
      positionMs: Math.max(0, Math.round(positionSec * 1000)),
      durationMs: entry.durationMs ?? undefined,
      transcriptEndMs: transcriptSegments?.at(-1)?.end,
      ...(!transcriptSegments?.length &&
        detail.transcript && { transcriptLength: detail.transcript.length }),
    },
    ...(note &&
      !mentions.some(item => item.contentId === note.contentId) && {
        mentions: [
          ...mentions,
          {
            entityType: entry.kind === "audio" ? "audio-note-item" : "video-note-item",
            entityId: note.id,
            contentId: note.contentId,
            title: note.title || entry.title,
            previewText: "",
          },
        ],
      }),
  };
}

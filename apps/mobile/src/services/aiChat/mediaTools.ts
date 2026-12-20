import { Role, type ChatSessionMessage } from "@tau/shared/chat-core";
import type { AiToolExecutionContext } from "@tau/ai/contracts";
import { activeDatabase } from "../database-runtime";
import {
  getMediaNoteDetail,
  type MediaNoteDetailResponse,
  type TranscriptSegmentItem,
} from "../mediaNotes";
import { formatTimestampSec } from "../mediaTime";
import { failure, integer, objectSchema, ok, text, type HostTool } from "./tool";

const identity = {
  media: { type: "string", enum: ["audio", "video"] },
  noteId: { type: "integer", minimum: 1 },
};
const milliseconds = { type: "number", minimum: 0, description: "毫秒" };
const maxLength = 12000;

function excerpts(
  detail: MediaNoteDetailResponse,
  segments: TranscriptSegmentItem[],
  limit: number
) {
  const results = [];
  let remaining = maxLength;
  for (const segment of segments) {
    if (results.length >= limit || (results.length && segment.text.length > remaining)) break;
    const { start, end, text, speakerId } = segment;
    results.push({
      start,
      end,
      timestamp: formatTimestampSec(start / 1000),
      speaker: speakerId ? (detail.speakers[speakerId] ?? speakerId) : undefined,
      text: text.slice(0, remaining),
    });
    remaining -= text.length;
  }
  return ok({
    success: true,
    results,
    truncated: remaining < 0 || results.length < segments.length,
    nextStartTime: segments[results.length]?.start,
  });
}

type ReadMessages = (context: AiToolExecutionContext) => readonly ChatSessionMessage[];

export function createMediaTools(readMessages: ReadMessages = () => []): HostTool[] {
  function withTranscript(
    read: (detail: MediaNoteDetailResponse, input: Record<string, unknown>) => ReturnType<typeof ok>
  ): HostTool["execute"] {
    return async (input, context) => {
      const user = [...readMessages(context)].reverse().find(item => item.role === Role.User);
      const source = Array.isArray(user?.content)
        ? user.content.find(block => block.type === "text")?.media
        : undefined;
      if (
        !source ||
        source.kind !== input.media ||
        source.id !== input.noteId ||
        context.session.databaseName !== activeDatabase()
      )
        return failure("MEDIA_CONTEXT_CHANGED", "只能读取本轮提问关联的音视频转录");
      try {
        const detail = await getMediaNoteDetail({ kind: source.kind, id: source.id });
        if (detail.entry.createTime !== source.createdAt)
          return failure("MEDIA_CONTEXT_CHANGED", "原音视频已变化");
        return read(detail, input);
      } catch {
        return failure("MEDIA_READ_FAILED", "无法读取当前转录");
      }
    };
  }
  return [
    {
      name: "search_media_transcript",
      risk: "read",
      description: "在本轮关联的音视频转录中按关键词查找原文和时间位置。多个关键词用空格分隔。",
      inputSchema: objectSchema(
        {
          ...identity,
          query: { type: "string", minLength: 1 },
          limit: { type: "integer", minimum: 1, maximum: 10 },
        },
        ["media", "noteId", "query"]
      ),
      execute: withTranscript((detail, input) => {
        const terms = text(input, "query")?.trim().toLowerCase().split(/\s+/).slice(0, 12);
        if (!terms?.[0]) return failure("INVALID_ARGUMENT", "请输入关键词");
        if (!detail.transcriptSegments?.length) {
          const value = detail.transcript.toLowerCase();
          const offsets = terms.map(term => value.indexOf(term)).filter(index => index >= 0);
          const results = [...new Set(offsets)]
            .slice(0, integer(input, "limit") ?? 5)
            .map(offset => ({
              offset,
              text: detail.transcript.slice(Math.max(0, offset - 120), offset + 120),
            }));
          return ok({ success: true, results });
        }
        const matches = detail.transcriptSegments
          .map(segment => {
            const line = segment.text.toLowerCase();
            return { segment, score: terms.filter(term => line.includes(term)).length };
          })
          .filter(hit => hit.score)
          .sort((a, b) => b.score - a.score);
        return excerpts(
          detail,
          matches.map(hit => hit.segment),
          Math.min(10, Math.max(1, integer(input, "limit") ?? 5))
        );
      }),
    },
    {
      name: "read_media_transcript_range",
      risk: "read",
      description:
        "按 startTime/endTime 毫秒区间读取本轮关联转录，含说话人，续读用 nextStartTime。无时间戳的纯文本转录改用 offset 字符偏移，续读用 nextOffset。",
      inputSchema: objectSchema(
        {
          ...identity,
          offset: { type: "integer", minimum: 0 },
          startTime: milliseconds,
          endTime: milliseconds,
          maxSegments: { type: "integer", minimum: 1, maximum: 500 },
        },
        ["media", "noteId"]
      ),
      execute: withTranscript((detail, input) => {
        if (!detail.transcriptSegments?.length) {
          const offset = Math.max(0, integer(input, "offset") ?? 0);
          const end = offset + maxLength;
          return ok({
            success: true,
            text: detail.transcript.slice(offset, end),
            nextOffset: end < detail.transcript.length ? end : undefined,
          });
        }
        const { startTime, endTime } = input;
        if (
          typeof startTime !== "number" ||
          typeof endTime !== "number" ||
          !Number.isFinite(startTime) ||
          !Number.isFinite(endTime) ||
          startTime < 0 ||
          endTime <= startTime
        )
          return failure("INVALID_ARGUMENT", "请提供有效的起止时间（毫秒）");
        const segments = detail.transcriptSegments.filter(
          item => item.end > startTime && item.start < endTime
        );
        return excerpts(
          detail,
          segments,
          Math.min(500, Math.max(1, integer(input, "maxSegments") ?? 200))
        );
      }),
    },
  ];
}

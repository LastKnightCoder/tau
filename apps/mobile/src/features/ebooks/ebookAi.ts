import { ebooksT } from "./i18n";
import {
  compileSafeChapterRegex,
  normalizeTxtParseOptions,
  sampleTxtForAi,
  type TxtParseOptions,
} from "@tau/epub-engine/txt";
import { MOBILE_AI_ENABLED } from "../../config/aiFeature";
import { findAssignedModel } from "../../services/ai-settings";
import type { SettingCompat } from "../../types";

const loadMobileAi = () =>
  __TAU_MOBILE_AI_ENABLED__
    ? import("../../services/ai").then(m => m.getMobileAiService())
    : Promise.reject(new Error("AI_DISABLED"));

export type QuickBookAiAction = "explain" | "translate" | "summarize";

export interface BookChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  thought?: string;
  refLabel?: string;
  refCfi?: string;
  refPage?: number;
}

export interface BookAiImageInput {
  data: string;
  mimeType: string;
}

/** 将 dataURL 转为 AiGenerationRequest 所需的 base64 + mimeType */
export function dataUrlToAiImage(dataUrl: string): BookAiImageInput | null {
  const match = /^data:([^;]+);base64,(.+)$/i.exec(dataUrl.trim());
  if (!match) return null;
  return { mimeType: match[1] || "image/png", data: match[2] };
}

/** 将 blob:/data:/http(s): 图片 URL 转为 base64 图片供多模态 AI 使用 */
export async function imageSrcToAiImage(
  src: string,
  signal?: AbortSignal
): Promise<{
  aiImage: BookAiImageInput;
  bytes: Uint8Array;
  mimeType: string;
} | null> {
  try {
    const res = await fetch(src, { signal });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob.size || (blob.type && !blob.type.startsWith("image/"))) return null;
    const mimeType = blob.type || "image/png";
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
    if (signal?.aborted) return null;
    const aiImage = dataUrlToAiImage(dataUrl);
    if (!aiImage) return null;
    return { aiImage, bytes, mimeType };
  } catch {
    return null;
  }
}

function resolveChatModel(setting: SettingCompat | null | undefined) {
  if (!MOBILE_AI_ENABLED) {
    throw new Error(ebooksT("reading.aiOff"));
  }
  const databaseName = setting?.database?.active;
  const assigned = findAssignedModel(setting, "chat");
  if (!assigned || !databaseName) {
    throw new Error(ebooksT("reading.configure"));
  }
  return {
    databaseName,
    model: { providerId: assigned.provider.id, modelId: assigned.model.id },
  };
}

export async function runBookStreamGeneration(params: {
  setting: SettingCompat | null | undefined;
  system: string;
  messages: Array<
    | { role: "user"; content: string; images?: BookAiImageInput[] }
    | { role: "assistant"; content: string }
  >;
  onDelta: (text: string) => void;
  signal?: AbortSignal;
}): Promise<string> {
  const { databaseName, model } = resolveChatModel(params.setting);
  params.signal?.throwIfAborted();
  const service = await loadMobileAi();
  params.signal?.throwIfAborted();
  const handle = await service.generation.start(
    {
      requestId: crypto.randomUUID(),
      databaseName,
      model,
      system: params.system,
      messages: params.messages,
    },
    response => {
      if (!params.signal?.aborted) {
        params.onDelta(response.content);
      }
    }
  );
  const onAbort = () => handle.abort();
  if (params.signal?.aborted) onAbort();
  else params.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const result = await handle.result;
    params.signal?.throwIfAborted();
    if (result.outcome !== "completed") {
      throw new Error(result.error?.message || ebooksT("reading.incomplete"));
    }
    return result.response?.content ?? "";
  } finally {
    params.signal?.removeEventListener("abort", onAbort);
  }
}

export async function runQuickBookAi(params: {
  setting: SettingCompat | null | undefined;
  bookTitle: string;
  chapterTitle?: string;
  quote: string;
  action: QuickBookAiAction;
  images?: BookAiImageInput[];
  onDelta: (text: string) => void;
  signal?: AbortSignal;
}): Promise<string> {
  const hasImages = Boolean(params.images && params.images.length > 0);
  const instruction = hasImages
    ? params.action === "translate"
      ? ebooksT("reading.translateImage")
      : params.action === "summarize"
        ? ebooksT("reading.summaryImage")
        : ebooksT("reading.explainPicture")
    : params.action === "translate"
      ? ebooksT("reading.translateQuote")
      : params.action === "summarize"
        ? ebooksT("reading.summaryQuote")
        : ebooksT("reading.explainQuote");

  const userText = hasImages
    ? `${instruction}${params.quote.trim() ? ebooksT("reading.additional", { detail: params.quote.trim() }) : ""}`
    : ebooksT("reading.sourceQuote", { instruction: instruction, quote: params.quote });

  return runBookStreamGeneration({
    setting: params.setting,
    system: ebooksT("reading.system", {
      title: params.bookTitle,
      chapter: params.chapterTitle ? `（${params.chapterTitle}）` : "",
    }),
    messages: [
      {
        role: "user",
        content: userText,
        ...(hasImages ? { images: params.images } : {}),
      },
    ],
    onDelta: params.onDelta,
    signal: params.signal,
  });
}

export async function runBookCompanionChat(params: {
  setting: SettingCompat | null | undefined;
  bookTitle: string;
  chapterTitle?: string;
  annotationsContext?: string;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  images?: BookAiImageInput[];
  onDelta: (text: string) => void;
  signal?: AbortSignal;
}): Promise<string> {
  const annSection = params.annotationsContext?.trim()
    ? ebooksT("reading.context", { annotations: params.annotationsContext })
    : "";
  const system = ebooksT("reading.chatSystem", {
    title: params.bookTitle,
    location: params.chapterTitle
      ? ebooksT("reading.location", { location: params.chapterTitle })
      : "",
    annotations: annSection,
  });

  return runBookStreamGeneration({
    setting: params.setting,
    system,
    messages: params.history.map((m, i) =>
      i === params.history.length - 1 && m.role === "user" && params.images?.length
        ? { ...m, role: "user" as const, images: params.images }
        : m
    ),
    onDelta: params.onDelta,
    signal: params.signal,
  });
}

export async function suggestTxtSplitRuleWithAi(params: {
  setting: SettingCompat | null | undefined;
  fileName: string;
  rawText: string;
  currentOptions: TxtParseOptions;
  userInstruction?: string;
  signal?: AbortSignal;
}): Promise<{ options: TxtParseOptions; reason: string }> {
  const sample = sampleTxtForAi(params.rawText);
  const headText = sample.headExcerpt.slice(0, 1400);
  const candidates = sample.candidateLines.slice(0, 40).join("\n");

  const userPrompt = [
    ebooksT("reading.file", { fileName: params.fileName }),
    params.userInstruction?.trim()
      ? ebooksT("reading.instructions", { instructions: params.userInstruction.trim() })
      : ebooksT("reading.detect"),
    "",
    ebooksT("reading.sample"),
    headText,
    "",
    ebooksT("reading.candidates"),
    candidates || ebooksT("reading.noCandidates"),
    "",
    ebooksT("reading.json"),
  ].join("\n");

  const raw = await runBookStreamGeneration({
    setting: params.setting,
    system: ebooksT("reading.patternSystem"),
    messages: [{ role: "user", content: userPrompt }],
    signal: params.signal,
    onDelta: () => undefined,
  });

  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error(ebooksT("reading.invalidRule"));
  }
  const parsed = JSON.parse(match[0]) as { chapterPattern?: string; reason?: string };
  const pattern = (parsed.chapterPattern ?? "").trim();
  if (!pattern) {
    throw new Error(ebooksT("reading.emptyRule"));
  }
  const checked = compileSafeChapterRegex(pattern);
  if (checked.error) {
    throw new Error(ebooksT("reading.badRule", { error: checked.error }));
  }
  return {
    options: normalizeTxtParseOptions({
      ...params.currentOptions,
      chapterPattern: pattern,
      ruleLabel: ebooksT("reading.aiSplit"),
      ruleExplanation: parsed.reason?.trim() || ebooksT("reading.ruleReady"),
    }),
    reason: parsed.reason?.trim() || ebooksT("reading.ruleReady"),
  };
}

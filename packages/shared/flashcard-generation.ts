/** AI 制卡参数、候选去重与保留学习状态的内容合并。 */
import { isPersistentResourceUrl } from "@tau/db-schema/content-resources";
import { RESOURCE_REFERENCE_PREFIX, resourceReferenceId } from "@tau/db-schema/replication";
import { parseClozeTextSegments, type ParsedClozeSegment } from "./flashcard-cloze";

export const flashcardMathHelp =
  "题干、补充说明、问答题参考答案和解析可用 TeX。行内公式用 $...$，独立成行的公式用 $$...$$。填空标记写在公式外。";

const formatted = (text: string) => ({ type: "formatted" as const, text });
const inlineMath = (tex: string) => ({
  type: "inline-math" as const,
  tex,
  children: [formatted("")],
});
const blockMath = (tex: string) => ({
  type: "block-math" as const,
  tex,
  children: [formatted("")],
});

function inlineContent(text: string) {
  const parts: Array<ReturnType<typeof formatted | typeof inlineMath>> = [];
  let start = 0;
  // 金额之间的空格、转义的美元符和未闭合的定界符都按普通文本保留。
  for (const match of text.matchAll(
    /(?<![\\$])\$(?![\s$])((?:\\.|[^$\\\n])+?)(?<!\s)\$(?![\d$])|\\\((.+?)\\\)/g
  )) {
    const tex = (match[1] ?? match[2]).trim();
    if (!tex) continue;
    parts.push(formatted(text.slice(start, match.index)), inlineMath(tex));
    start = match.index + match[0].length;
  }
  parts.push(formatted(text.slice(start)));
  return parts;
}

function blank(segment: ParsedClozeSegment) {
  const answer = segment.answer ?? segment.text;
  return {
    type: "flashcard-blank" as const,
    blankId: crypto.randomUUID(),
    answer,
    placeholder: segment.placeholder ?? "",
    alternativeAnswers: [],
    group: segment.group ?? 1,
    children: [formatted(answer)],
  };
}

function flashcardParagraph(line: string, cloze: boolean, math: boolean) {
  const segments: ParsedClozeSegment[] = cloze
    ? parseClozeTextSegments(line)
    : [{ kind: "text", text: line }];
  const children = segments.flatMap<
    ReturnType<typeof blank | typeof inlineMath | typeof formatted>
  >(segment => {
    if (segment.kind === "blank") return [blank(segment)];
    return math ? inlineContent(segment.text) : [formatted(segment.text)];
  });
  if (children[0]?.type !== "formatted") children.unshift(formatted(""));
  if (children.at(-1)?.type !== "formatted") children.push(formatted(""));
  return { type: "paragraph" as const, children };
}

export function textToPromptNodes(raw: string, cloze = false) {
  return raw.split("\n").map(line => flashcardParagraph(line, cloze, false));
}

/** 只在识别到公式时生成富文本，普通题干和答案保持原有存储。 */
export function parseFlashcardMath(raw?: string, cloze = false) {
  if (!raw || (!raw.includes("$") && !raw.includes("\\(") && !raw.includes("\\["))) return;
  const nodes: Array<ReturnType<typeof flashcardParagraph | typeof blockMath>> = [];
  const append = (text: string) => {
    if (!text) return;
    for (const line of text.split(/\r?\n/)) nodes.push(flashcardParagraph(line, cloze, true));
  };
  let start = 0;
  for (const match of raw.matchAll(/(?<!\\)\$\$([\s\S]+?)(?<!\\)\$\$|\\\[([\s\S]+?)\\\]/g)) {
    const tex = (match[1] ?? match[2]).trim();
    if (!tex) continue;
    append(raw.slice(start, match.index).trim());
    nodes.push(blockMath(tex));
    start = match.index + match[0].length;
  }
  append(start ? raw.slice(start).trim() : raw);
  if (
    start ||
    nodes.some(
      node => node.type === "paragraph" && node.children.some(child => child.type === "inline-math")
    )
  )
    return nodes;
}

export function flashcardMathAnswers(
  data: { answer?: string; explanation?: string },
  plainText: (nodes: NonNullable<ReturnType<typeof parseFlashcardMath>>) => string
) {
  const answerRich = parseFlashcardMath(data.answer);
  const explanationRich = parseFlashcardMath(data.explanation);
  return {
    ...(answerRich ? { answerRich, answer: plainText(answerRich).trim() } : {}),
    ...(explanationRich ? { explanationRich, explanation: plainText(explanationRich).trim() } : {}),
  };
}

export const flashcardPromptImageHelp =
  "题干可用 ![说明](图片地址) 插图。原样复制 get_content_markdown 返回的 image 或 inline-image 节点的 previewUrl 或 url。可以直接复用库内 tau-resource: 地址或长期有效的 HTTP(S) 外链。";

function promptImage(url: string, alt: string) {
  return { type: "image" as const, url, alt, children: [formatted("")] };
}

/** 按原位置插入图片，避免把图片地址中的符号当作公式或填空。 */
export function parseFlashcardPrompt<T>(prompt: string, parseText: (text: string) => T[]) {
  const images = prompt.matchAll(/(?<!\\)!\[([^\]\n]*)\]\(((?:[^()\n]|\([^()\n]*\))*)\)/g);
  const nodes: Array<T | ReturnType<typeof promptImage>> = [];
  let start = 0;
  for (const match of images) {
    const before = prompt.slice(start, match.index).trim();
    if (before) nodes.push(...parseText(before));
    const url = match[2].trim();
    if (url.startsWith(RESOURCE_REFERENCE_PREFIX)) resourceReferenceId(url);
    else if (!isPersistentResourceUrl(url)) throw new Error("题干图片需要有效的库内资源或持久外链");
    nodes.push(promptImage(url, match[1]));
    start = match.index + match[0].length;
  }
  const after = start ? prompt.slice(start).trim() : prompt;
  if (after) nodes.push(...parseText(after));
  return nodes;
}

export type AiFlashcardGranularity = "concise" | "standard" | "deep";
export type AiFlashcardStyle = "contrast" | "reasoning" | "exam" | "formula";
export interface AiFlashcardGenerationOptions {
  granularity: AiFlashcardGranularity;
  types: Array<"qa" | "cloze" | "reversible" | "single-choice" | "multiple-choice" | "boolean">;
  style: AiFlashcardStyle;
  extraInstruction?: string;
  enableDedup: boolean;
}
export const DEFAULT_AI_GENERATION_OPTIONS: AiFlashcardGenerationOptions = {
  granularity: "standard",
  types: ["qa", "cloze", "single-choice", "boolean"],
  style: "reasoning",
  extraInstruction: "",
  enableDedup: true,
};
export type DedupVerdict = "new" | "similar" | "duplicate";
export type DedupResolution = "add" | "merge" | "skip";
export interface DedupExistingCardLike {
  id: number;
  deckId: number;
  promptText: string;
  answerText: string;
  stability: number | null;
  reviewCount: number;
}
export interface DedupMatchResult {
  verdict: DedupVerdict;
  /** 0..100 整数相似度百分比 */
  similarityPct: number;
  lexicalScore: number;
  semanticScore: number | null;
  matchedCard: DedupExistingCardLike | null;
  defaultResolution: DedupResolution;
}

function normalizeForDedup(raw: string): string {
  return raw
    .replace(/\{\{(?:c[1-6]::|blank:)([^}]+)\}\}/gi, (_m, inner: string) =>
      (inner.split("::")[0] ?? "").trim()
    )
    .replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .toLowerCase()
    .replace(/[，,。．.；;：:！!？?、"'`‘’“”()（）【】[\]<>《》\-_/\\|@#%^&*+=~]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildFeatureSet(text: string): Set<string> {
  const norm = normalizeForDedup(text);
  const set = new Set<string>();
  if (!norm) return set;

  // 英文/数字词元
  const words = norm.match(/[a-z0-9]{2,}/g) ?? [];
  for (const w of words) set.add(`w:${w}`);

  // 中日韩与无空格字符 2-gram
  const compact = norm.replace(/\s+/g, "");
  if (compact.length <= 2) {
    if (compact) set.add(`g:${compact}`);
  } else {
    for (let i = 0; i < compact.length - 1; i++) {
      set.add(`g:${compact.slice(i, i + 2)}`);
    }
  }
  return set;
}

function setSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const token of small) {
    if (large.has(token)) inter += 1;
  }
  if (inter === 0) return 0;
  const jaccard = inter / (a.size + b.size - inter);
  const containment = inter / Math.min(a.size, b.size);
  // 兼顾短句覆盖长句与精确重合
  return jaccard * 0.65 + containment * 0.35;
}
export function computeCardLexicalSimilarity(
  aPrompt: string,
  aAnswer: string,
  bPrompt: string,
  bAnswer: string
): number {
  const normAP = normalizeForDedup(aPrompt);
  const normBP = normalizeForDedup(bPrompt);
  if (!normAP || !normBP) return 0;
  if (normAP === normBP) return 1;

  const promptSim = setSimilarity(buildFeatureSet(normAP), buildFeatureSet(normBP));
  const combinedA = buildFeatureSet(`${aPrompt} ${aAnswer}`);
  const combinedB = buildFeatureSet(`${bPrompt} ${bAnswer}`);
  const combinedSim = setSimilarity(combinedA, combinedB);
  return Math.min(1, Math.max(promptSim, promptSim * 0.7 + combinedSim * 0.3));
}
export function fuseDedupScore(
  lexicalScore: number,
  semanticScore?: number | null
): {
  score: number;
  verdict: DedupVerdict;
  defaultResolution: DedupResolution;
} {
  const lex = Math.max(0, Math.min(1, lexicalScore));
  const sem =
    typeof semanticScore === "number" && Number.isFinite(semanticScore)
      ? Math.max(0, Math.min(1, semanticScore))
      : null;

  let score = lex;
  if (sem !== null) {
    // 词面与向量任一强命中均可召回；两者均中等时给予小幅协同加权
    score = Math.min(1, Math.max(lex, sem, lex * 0.55 + sem * 0.55));
  }

  const verdict: DedupVerdict = score >= 0.88 ? "duplicate" : score >= 0.56 ? "similar" : "new";
  return {
    score,
    verdict,
    defaultResolution: verdict === "new" ? "add" : "skip",
  };
}
export function matchCandidateAgainstExisting(
  candidate: { promptText: string; answerText: string },
  existingCards: readonly DedupExistingCardLike[],
  semanticScoreByCardId?: ReadonlyMap<number, number>
): DedupMatchResult {
  let bestCard: DedupExistingCardLike | null = null;
  let bestScore = 0;
  let bestLex = 0;
  let bestSem: number | null = null;
  let bestVerdict: DedupVerdict = "new";
  let bestRes: DedupResolution = "add";

  for (const existing of existingCards) {
    const lex = computeCardLexicalSimilarity(
      candidate.promptText,
      candidate.answerText,
      existing.promptText,
      existing.answerText
    );
    const sem = semanticScoreByCardId?.get(existing.id) ?? null;
    const fused = fuseDedupScore(lex, sem);
    if (fused.score > bestScore) {
      bestScore = fused.score;
      bestLex = lex;
      bestSem = sem;
      bestCard = existing;
      bestVerdict = fused.verdict;
      bestRes = fused.defaultResolution;
    }
  }

  return {
    verdict: bestVerdict,
    similarityPct: Math.round(bestScore * 100),
    lexicalScore: bestLex,
    semanticScore: bestSem,
    matchedCard: bestScore >= 0.35 ? bestCard : null,
    defaultResolution: bestRes,
  };
}

/**
 * 合并 AI 候选内容到已有卡片时，严格保留原有 `srs` 状态（FSRS 进度由表列与 data.srs 共同承载），
 * 仅补充更完整的答案/解析/提示、出处锚点与合并标签。
 */
export function mergeFlashcardDataPreservingSrs<TData extends Record<string, unknown>>(
  existingData: TData,
  incomingData: Partial<TData>,
  existingTags: readonly string[],
  incomingTags: readonly string[]
): { data: TData; tags: string[] } {
  const next: Record<string, unknown> = { ...existingData };

  const mergeTextField = (key: "answer" | "explanation" | "hint" | "referenceNotes") => {
    const oldVal =
      typeof existingData[key] === "string" ? (existingData[key] as string).trim() : "";
    const newVal =
      typeof incomingData[key] === "string" ? (incomingData[key] as string).trim() : "";
    if (!newVal) return;
    if (!oldVal) {
      next[key] = newVal;
    } else if (!oldVal.includes(newVal) && !newVal.includes(oldVal)) {
      next[key] = `${oldVal}\n\n---\n${newVal}`;
    } else if (newVal.length > oldVal.length) {
      next[key] = newVal;
    }
    if (key !== "answer" && key !== "explanation") return;
    const richKey = `${key}Rich`;
    const oldRich = existingData[richKey];
    const newRich = incomingData[richKey];
    const paragraph = (text: string) => ({
      type: "paragraph",
      children: [{ type: "formatted", text }],
    });
    const oldNodes =
      Array.isArray(oldRich) && oldRich.length
        ? structuredClone(oldRich)
        : oldVal
          ? [paragraph(oldVal)]
          : [];
    const newNodes =
      Array.isArray(newRich) && newRich.length ? structuredClone(newRich) : [paragraph(newVal)];
    if (!oldVal || (newVal.includes(oldVal) && newVal.length > oldVal.length)) {
      next[richKey] = newNodes;
    } else if (!oldVal.includes(newVal) && !newVal.includes(oldVal)) {
      next[richKey] = [...oldNodes, paragraph("---"), ...newNodes];
    }
  };

  mergeTextField("answer");
  mergeTextField("explanation");
  mergeTextField("hint");
  mergeTextField("referenceNotes");

  if (!existingData.sourceAnchor && incomingData.sourceAnchor) {
    next.sourceAnchor = incomingData.sourceAnchor;
  }

  // 显式守护：原卡片的 srs / siblingGroupId / clozeGroup / reversiblePair 绝不被覆盖
  if ("srs" in existingData) next.srs = existingData.srs;
  if ("siblingGroupId" in existingData) next.siblingGroupId = existingData.siblingGroupId;
  if ("clozeGroup" in existingData) next.clozeGroup = existingData.clozeGroup;
  if ("reversiblePair" in existingData) next.reversiblePair = existingData.reversiblePair;

  const tags = [...new Set([...existingTags, ...incomingTags].map(t => t.trim()).filter(Boolean))];
  return { data: next as TData, tags };
}

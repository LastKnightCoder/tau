export type DiaryCollapseMode = "off" | "lines" | "words";

export interface DiaryCollapseSetting {
  mode: DiaryCollapseMode;
  lines: number;
  words: number;
  wordPreviewLines: number;
}

export const DIARY_COLLAPSE_LINES_MIN = 2;
export const DIARY_COLLAPSE_LINES_MAX = 50;
export const DIARY_COLLAPSE_WORDS_MIN = 50;
export const DIARY_COLLAPSE_WORDS_MAX = 5000;
export const DIARY_COLLAPSE_WORDS_STEP = 50;
export const DIARY_COLLAPSE_LINE_PRESETS = [3, 6, 10] as const;
export const DIARY_COLLAPSE_WORD_PRESETS = [150, 200, 400] as const;
export const DIARY_COLLAPSE_WORD_PREVIEW_OPTIONS = [4, 6, 8, 10] as const;

/** 行数模式下仅比阈值多出 1–2 行时不折，避免展开后只多出半行 */
export const DIARY_COLLAPSE_GRACE_LINES = 2;
/** 桌面日记正文基准行高（13.5px * 1.8），实测不到样式时作兜底 */
export const DIARY_DEFAULT_LINE_HEIGHT_PX = 24.3;

export const DEFAULT_DIARY_COLLAPSE: DiaryCollapseSetting = {
  mode: "off",
  lines: 6,
  words: 200,
  wordPreviewLines: 6,
};

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

export function normalizeDiaryCollapse(value: unknown): DiaryCollapseSetting {
  if (!value || typeof value !== "object") return { ...DEFAULT_DIARY_COLLAPSE };
  const raw = value as Partial<Record<keyof DiaryCollapseSetting, unknown>>;
  const mode: DiaryCollapseMode =
    raw.mode === "lines" || raw.mode === "words" || raw.mode === "off"
      ? raw.mode
      : DEFAULT_DIARY_COLLAPSE.mode;
  const lines = clampInt(
    raw.lines,
    DIARY_COLLAPSE_LINES_MIN,
    DIARY_COLLAPSE_LINES_MAX,
    DEFAULT_DIARY_COLLAPSE.lines
  );
  const words = clampInt(
    raw.words,
    DIARY_COLLAPSE_WORDS_MIN,
    DIARY_COLLAPSE_WORDS_MAX,
    DEFAULT_DIARY_COLLAPSE.words
  );
  const wordPreviewLines = clampInt(
    raw.wordPreviewLines,
    DIARY_COLLAPSE_LINES_MIN,
    DIARY_COLLAPSE_LINES_MAX,
    DEFAULT_DIARY_COLLAPSE.wordPreviewLines
  );
  return { mode, lines, words, wordPreviewLines };
}

export function resolveCollapsePreviewLines(pref: DiaryCollapseSetting): number | null {
  if (pref.mode === "lines") return pref.lines;
  if (pref.mode === "words") return pref.wordPreviewLines;
  return null;
}

export function computeCollapsePreviewHeight(
  pref: DiaryCollapseSetting,
  lineHeightPx: number = DIARY_DEFAULT_LINE_HEIGHT_PX
): number | null {
  const previewLines = resolveCollapsePreviewLines(pref);
  if (previewLines == null) return null;
  const safeLineHeight =
    Number.isFinite(lineHeightPx) && lineHeightPx > 0 ? lineHeightPx : DIARY_DEFAULT_LINE_HEIGHT_PX;
  return Math.round(previewLines * safeLineHeight);
}

/**
 * 判断一条日记是否满足折叠条件：
 * - lines 模式：实测内容高度超过「设定行数 + 2 行容差」
 * - words 模式：正文字数超过阈值，且实测高度至少超出预览高度 1 行（避免视觉上根本没裁掉却挂展开按钮）
 */
export function shouldCollapseMoment(params: {
  pref: DiaryCollapseSetting;
  words: number;
  contentHeightPx: number;
  lineHeightPx?: number;
}): boolean {
  const { pref, words, contentHeightPx } = params;
  if (pref.mode === "off") return false;
  if (!Number.isFinite(contentHeightPx) || contentHeightPx <= 0) return false;
  const lineHeightPx =
    params.lineHeightPx && Number.isFinite(params.lineHeightPx) && params.lineHeightPx > 0
      ? params.lineHeightPx
      : DIARY_DEFAULT_LINE_HEIGHT_PX;
  const previewHeight = computeCollapsePreviewHeight(pref, lineHeightPx);
  if (previewHeight == null) return false;
  if (pref.mode === "lines") {
    return contentHeightPx > previewHeight + Math.round(DIARY_COLLAPSE_GRACE_LINES * lineHeightPx);
  }
  return words > pref.words && contentHeightPx > previewHeight + Math.round(lineHeightPx);
}

/** 供虚拟列表估算折叠态的估算行数，减少初渲染与跳转时的高度校正 */
export function estimateMomentVisibleLines(
  pref: DiaryCollapseSetting,
  fullLines: number,
  words: number
): number {
  const safeLines = Math.max(1, fullLines);
  if (pref.mode === "off") return safeLines;
  if (pref.mode === "lines") {
    return safeLines > pref.lines + DIARY_COLLAPSE_GRACE_LINES ? pref.lines : safeLines;
  }
  return words > pref.words && safeLines > pref.wordPreviewLines + 1
    ? pref.wordPreviewLines
    : safeLines;
}

import { describe, expect, it } from "vitest";
import {
  DEFAULT_DIARY_COLLAPSE,
  DIARY_COLLAPSE_LINES_MAX,
  DIARY_COLLAPSE_LINES_MIN,
  DIARY_COLLAPSE_WORDS_MAX,
  DIARY_COLLAPSE_WORDS_MIN,
  computeCollapsePreviewHeight,
  estimateMomentVisibleLines,
  normalizeDiaryCollapse,
  shouldCollapseMoment,
} from "../diaryCollapse";

describe("diaryCollapse 归一化与边界判定", () => {
  it("非法或残缺输入回退默认值，超界数值按范围夹紧", () => {
    expect(normalizeDiaryCollapse(undefined)).toEqual(DEFAULT_DIARY_COLLAPSE);
    expect(normalizeDiaryCollapse("bad")).toEqual(DEFAULT_DIARY_COLLAPSE);
    expect(
      normalizeDiaryCollapse({
        mode: "unknown",
        lines: -5,
        words: 99999,
        wordPreviewLines: 1.4,
      })
    ).toEqual({
      mode: "off",
      lines: DIARY_COLLAPSE_LINES_MIN,
      words: DIARY_COLLAPSE_WORDS_MAX,
      wordPreviewLines: DIARY_COLLAPSE_LINES_MIN,
    });
    expect(
      normalizeDiaryCollapse({
        mode: "lines",
        lines: 200,
        words: 10,
        wordPreviewLines: 100,
      })
    ).toEqual({
      mode: "lines",
      lines: DIARY_COLLAPSE_LINES_MAX,
      words: DIARY_COLLAPSE_WORDS_MIN,
      wordPreviewLines: DIARY_COLLAPSE_LINES_MAX,
    });
  });

  it("按行数模式包含 2 行容差：刚好 7–8 行不折，超过 8 行才折", () => {
    const pref = normalizeDiaryCollapse({ mode: "lines", lines: 6 });
    const lineH = 24;
    // 6 行预览 = 144px，2 行容差 = 48px，边界 = 192px
    expect(computeCollapsePreviewHeight(pref, lineH)).toBe(144);
    expect(
      shouldCollapseMoment({ pref, words: 120, contentHeightPx: 192, lineHeightPx: lineH })
    ).toBe(false);
    expect(
      shouldCollapseMoment({ pref, words: 120, contentHeightPx: 193, lineHeightPx: lineH })
    ).toBe(true);
  });

  it("按字数模式须同时满足字数超阈值与视觉高度溢出，避免无内容可折", () => {
    const pref = normalizeDiaryCollapse({ mode: "words", words: 200, wordPreviewLines: 6 });
    const lineH = 24;
    // 6 行预览 = 144px，视觉溢出守卫 = +24px => 168px
    expect(
      shouldCollapseMoment({ pref, words: 200, contentHeightPx: 300, lineHeightPx: lineH })
    ).toBe(false);
    expect(
      shouldCollapseMoment({ pref, words: 260, contentHeightPx: 160, lineHeightPx: lineH })
    ).toBe(false);
    expect(
      shouldCollapseMoment({ pref, words: 260, contentHeightPx: 169, lineHeightPx: lineH })
    ).toBe(true);
  });

  it("关闭模式永不折叠且估算行数保持原值", () => {
    const pref = normalizeDiaryCollapse({ mode: "off", lines: 3 });
    expect(shouldCollapseMoment({ pref, words: 999, contentHeightPx: 2000 })).toBe(false);
    expect(estimateMomentVisibleLines(pref, 20, 999)).toBe(20);
  });
});

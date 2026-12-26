/*
 * 贯穿全稿的数学推导真实手写笔迹样本（非印刷斜体！）
 * 题目：已知 f(x) = x² − 2x，在 x = 3 处求曲线的切线方程。
 * 抛物线经过 (0, 0)、(2, 0)、(3, 3)，顶点 (1, -1)。
 * 推导：
 *   f'(x) = 2x − 2
 *   f'(3) = 4      ← 斜率 k = 4
 *   f(3) = 9 − 6 = 5  (→ 局部擦掉 5 → 改为 3)
 *   [套索向下挪开两行后补写] 切点 (3, 3)
 *   y − 3 = 4(x − 3)
 *   y = 4x − 9     (荧光笔划重点)
 */
window.TAU_STROKES_DATA = (() => {
  /**
   * 字符手写骨架库：每个字符由 1~3 条自然压感笔迹构成，归一化坐标在 x:[0,1], y:[0,1]
   * 压感值 p ∈ [0.22, 0.96] 模拟真实起笔轻、下行重、转折顿、收笔提。
   */
  const GLYPHS = {
    f: [
      [
        [0.78, 0.06, 0.3],
        [0.6, 0.04, 0.55],
        [0.46, 0.2, 0.85],
        [0.38, 0.55, 0.9],
        [0.31, 0.92, 0.72],
        [0.22, 1.06, 0.35],
      ],
      [
        [0.18, 0.44, 0.45],
        [0.45, 0.41, 0.78],
        [0.76, 0.39, 0.35],
      ],
    ],
    "'": [
      [
        [0.55, 0.02, 0.78],
        [0.44, 0.24, 0.32],
      ],
    ],
    "(": [
      [
        [0.72, 0.08, 0.36],
        [0.44, 0.3, 0.78],
        [0.38, 0.58, 0.88],
        [0.48, 0.84, 0.72],
        [0.72, 0.98, 0.34],
      ],
    ],
    ")": [
      [
        [0.28, 0.08, 0.36],
        [0.54, 0.3, 0.78],
        [0.6, 0.58, 0.88],
        [0.5, 0.84, 0.72],
        [0.28, 0.98, 0.34],
      ],
    ],
    x: [
      [
        [0.2, 0.34, 0.42],
        [0.46, 0.58, 0.86],
        [0.78, 0.88, 0.45],
      ],
      [
        [0.76, 0.34, 0.4],
        [0.48, 0.58, 0.82],
        [0.18, 0.89, 0.38],
      ],
    ],
    y: [
      [
        [0.18, 0.35, 0.45],
        [0.32, 0.65, 0.84],
        [0.52, 0.74, 0.66],
      ],
      [
        [0.78, 0.34, 0.55],
        [0.58, 0.68, 0.88],
        [0.38, 0.96, 0.72],
        [0.22, 1.12, 0.3],
      ],
    ],
    k: [
      [
        [0.26, 0.08, 0.65],
        [0.23, 0.52, 0.88],
        [0.2, 0.92, 0.62],
      ],
      [
        [0.74, 0.36, 0.42],
        [0.44, 0.58, 0.76],
        [0.26, 0.64, 0.84],
        [0.52, 0.78, 0.82],
        [0.8, 0.92, 0.38],
      ],
    ],
    "=": [
      [
        [0.14, 0.44, 0.45],
        [0.5, 0.42, 0.78],
        [0.86, 0.41, 0.42],
      ],
      [
        [0.14, 0.65, 0.45],
        [0.5, 0.64, 0.78],
        [0.88, 0.62, 0.4],
      ],
    ],
    "-": [
      [
        [0.15, 0.54, 0.48],
        [0.52, 0.52, 0.82],
        [0.86, 0.51, 0.42],
      ],
    ],
    ",": [
      [
        [0.54, 0.78, 0.85],
        [0.48, 0.92, 0.65],
        [0.38, 1.02, 0.28],
      ],
    ],
    2: [
      [
        [0.18, 0.28, 0.42],
        [0.4, 0.14, 0.72],
        [0.7, 0.2, 0.88],
        [0.74, 0.4, 0.85],
        [0.46, 0.66, 0.78],
        [0.16, 0.88, 0.84],
        [0.52, 0.87, 0.78],
        [0.84, 0.85, 0.4],
      ],
    ],
    3: [
      [
        [0.22, 0.22, 0.42],
        [0.5, 0.14, 0.75],
        [0.74, 0.26, 0.86],
        [0.58, 0.46, 0.72],
        [0.38, 0.5, 0.68],
        [0.68, 0.56, 0.88],
        [0.78, 0.74, 0.9],
        [0.54, 0.9, 0.78],
        [0.22, 0.86, 0.38],
      ],
    ],
    4: [
      [
        [0.62, 0.14, 0.48],
        [0.36, 0.48, 0.84],
        [0.16, 0.66, 0.82],
        [0.52, 0.64, 0.78],
        [0.88, 0.62, 0.42],
      ],
      [
        [0.64, 0.2, 0.65],
        [0.6, 0.56, 0.92],
        [0.57, 0.92, 0.55],
      ],
    ],
    5: [
      [
        [0.76, 0.18, 0.45],
        [0.44, 0.19, 0.74],
        [0.28, 0.22, 0.82],
        [0.24, 0.48, 0.84],
        [0.52, 0.45, 0.86],
        [0.78, 0.56, 0.92],
        [0.74, 0.78, 0.88],
        [0.46, 0.92, 0.76],
        [0.18, 0.85, 0.36],
      ],
    ],
    6: [
      [
        [0.68, 0.14, 0.42],
        [0.4, 0.26, 0.76],
        [0.22, 0.56, 0.9],
        [0.24, 0.82, 0.88],
        [0.52, 0.92, 0.84],
        [0.76, 0.78, 0.86],
        [0.72, 0.56, 0.78],
        [0.46, 0.52, 0.68],
        [0.24, 0.64, 0.36],
      ],
    ],
    9: [
      [
        [0.74, 0.28, 0.55],
        [0.54, 0.14, 0.78],
        [0.26, 0.24, 0.84],
        [0.24, 0.46, 0.82],
        [0.48, 0.54, 0.76],
        [0.74, 0.38, 0.84],
        [0.68, 0.66, 0.9],
        [0.56, 0.94, 0.45],
      ],
    ],
    "←": [
      [
        [0.88, 0.52, 0.42],
        [0.48, 0.52, 0.74],
        [0.14, 0.52, 0.78],
      ],
      [
        [0.36, 0.32, 0.52],
        [0.14, 0.52, 0.85],
        [0.38, 0.72, 0.48],
      ],
    ],
    /* 汉字手写骨架：斜、率、切、点（清晰手写节奏，保证一眼可读） */
    斜: [
      [
        [0.28, 0.12, 0.55],
        [0.18, 0.28, 0.76],
        [0.08, 0.4, 0.36],
      ],
      [
        [0.28, 0.16, 0.5],
        [0.38, 0.28, 0.74],
        [0.48, 0.36, 0.4],
      ],
      [
        [0.16, 0.44, 0.48],
        [0.42, 0.42, 0.74],
      ],
      [
        [0.1, 0.6, 0.48],
        [0.48, 0.57, 0.78],
      ],
      [
        [0.29, 0.44, 0.64],
        [0.28, 0.88, 0.82],
        [0.2, 0.84, 0.38],
      ],
      [
        [0.18, 0.7, 0.55],
        [0.11, 0.82, 0.35],
      ],
      [
        [0.39, 0.7, 0.55],
        [0.47, 0.8, 0.38],
      ],
      [
        [0.56, 0.26, 0.6],
        [0.64, 0.34, 0.42],
      ],
      [
        [0.55, 0.44, 0.6],
        [0.63, 0.52, 0.42],
      ],
      [
        [0.52, 0.68, 0.48],
        [0.92, 0.56, 0.78],
      ],
      [
        [0.74, 0.14, 0.68],
        [0.74, 0.54, 0.88],
        [0.73, 0.94, 0.52],
      ],
    ],
    率: [
      [
        [0.46, 0.08, 0.68],
        [0.52, 0.16, 0.45],
      ],
      [
        [0.16, 0.22, 0.48],
        [0.5, 0.2, 0.78],
        [0.84, 0.19, 0.42],
      ],
      [
        [0.48, 0.24, 0.56],
        [0.36, 0.38, 0.78],
        [0.56, 0.37, 0.72],
      ],
      [
        [0.58, 0.3, 0.56],
        [0.38, 0.54, 0.82],
        [0.62, 0.52, 0.72],
      ],
      [
        [0.6, 0.48, 0.55],
        [0.66, 0.58, 0.42],
      ],
      [
        [0.18, 0.34, 0.58],
        [0.26, 0.42, 0.42],
      ],
      [
        [0.16, 0.56, 0.52],
        [0.28, 0.48, 0.42],
      ],
      [
        [0.78, 0.32, 0.56],
        [0.7, 0.4, 0.42],
      ],
      [
        [0.72, 0.48, 0.55],
        [0.84, 0.56, 0.42],
      ],
      [
        [0.14, 0.72, 0.48],
        [0.5, 0.7, 0.82],
        [0.88, 0.69, 0.42],
      ],
      [
        [0.5, 0.6, 0.68],
        [0.5, 0.95, 0.62],
      ],
    ],
    切: [
      [
        [0.1, 0.46, 0.48],
        [0.44, 0.36, 0.76],
      ],
      [
        [0.24, 0.16, 0.65],
        [0.23, 0.76, 0.86],
        [0.42, 0.66, 0.45],
      ],
      [
        [0.5, 0.28, 0.48],
        [0.86, 0.24, 0.82],
        [0.83, 0.62, 0.88],
        [0.76, 0.88, 0.76],
        [0.64, 0.8, 0.38],
      ],
      [
        [0.67, 0.27, 0.62],
        [0.6, 0.6, 0.84],
        [0.44, 0.88, 0.38],
      ],
    ],
    点: [
      [
        [0.48, 0.1, 0.66],
        [0.48, 0.44, 0.82],
      ],
      [
        [0.49, 0.27, 0.48],
        [0.76, 0.25, 0.72],
      ],
      [
        [0.26, 0.46, 0.6],
        [0.28, 0.7, 0.78],
      ],
      [
        [0.27, 0.46, 0.5],
        [0.72, 0.44, 0.8],
        [0.7, 0.68, 0.78],
      ],
      [
        [0.29, 0.68, 0.48],
        [0.7, 0.67, 0.74],
      ],
      [
        [0.18, 0.8, 0.62],
        [0.13, 0.92, 0.38],
      ],
      [
        [0.39, 0.8, 0.62],
        [0.41, 0.91, 0.42],
      ],
      [
        [0.59, 0.8, 0.62],
        [0.63, 0.91, 0.42],
      ],
      [
        [0.78, 0.79, 0.64],
        [0.87, 0.91, 0.42],
      ],
    ],
  };

  /** 把字符串转换为带轻微人类书写起伏与斜度的独立笔迹数组 */
  function writeLine({
    idPrefix,
    group,
    text,
    x,
    y,
    size = 28,
    tracking = 0.72,
    brushKind = "pen",
    colorId = "neutral",
    width = 3.2,
    opacity = 1,
    thinning = 0.66,
    seed = 1,
  }) {
    const strokes = [];
    let cursorX = x;
    let sIdx = 0;

    // 确定性伪随机，保证每次打开笔迹自然但完全稳定
    const jitter = n => {
      const v = Math.sin(seed * 93.7 + n * 41.3) * 10000;
      return (v - Math.floor(v) - 0.5) * 2;
    };

    for (let ci = 0; ci < text.length; ci++) {
      const ch = text[ci];
      if (ch === " ") {
        cursorX += size * 0.36;
        continue;
      }
      const glyph = GLYPHS[ch];
      const isCJK = /[\u4e00-\u9fa5]/.test(ch);
      const charW = isCJK
        ? size * 0.96
        : ch === "'" || ch === ","
          ? size * 0.34
          : ch === "(" || ch === ")"
            ? size * 0.46
            : size * 0.68;
      const charH = isCJK ? size * 0.96 : size * 0.92;
      const baselineWave = jitter(ci * 3 + 1) * 1.4;

      if (glyph) {
        glyph.forEach((poly, pi) => {
          const pts = poly.map(([gx, gy, gp], k) => {
            // 轻微手写右倾（italic slant）+ 自然抖动
            const slant = (0.5 - gy) * (isCJK ? 0.05 : 0.14);
            const px = cursorX + (gx + slant) * charW + jitter(sIdx * 11 + k) * 0.45;
            const py = y + baselineWave + gy * charH + jitter(sIdx * 13 + k) * 0.45;
            return [Number(px.toFixed(1)), Number(py.toFixed(1)), gp];
          });
          strokes.push({
            id: `${idPrefix}-${ci}-${pi}`,
            group,
            charTag: ch,
            brushKind,
            colorId,
            width,
            opacity,
            thinning,
            points: pts,
            dx: 0,
            dy: 0,
            cuts: [],
          });
          sIdx++;
        });
      }
      cursorX += charW * (isCJK ? 1.06 : tracking + 0.24);
    }
    return strokes;
  }

  /** 构建贯穿全稿的基础笔迹集合（支持按 5 个故事步骤直接激活/展示） */
  function createStoryStrokes() {
    // 1. 已有推导第 1 行：f'(x) = 2x - 2
    const line1 = writeLine({
      idPrefix: "l1",
      group: "derivation-top",
      text: "f'(x) = 2x - 2",
      x: 512,
      y: 126,
      size: 30,
      width: 3.1,
      colorId: "neutral",
      seed: 11,
    });

    // 2. 已有推导第 2 行：f'(3) = 4
    const line2 = writeLine({
      idPrefix: "l2",
      group: "derivation-top",
      text: "f'(3) = 4",
      x: 512,
      y: 176,
      size: 30,
      width: 3.1,
      colorId: "neutral",
      seed: 23,
    });

    // 3. 历史旧白板纯轮廓笔迹（无中心线，演示“打开即适配，可移/改色/擦除，但混选不可安全改宽”）
    const legacyTick = {
      id: "legacy-bracket-1",
      group: "derivation-top",
      brushKind: "pen",
      colorId: "neutral",
      width: 2.8,
      opacity: 0.9,
      thinning: 0.55,
      legacyOutlineOnly: true,
      points: [
        [490, 132, 0.4],
        [484, 152, 0.78],
        [486, 186, 0.82],
        [493, 204, 0.36],
      ],
      dx: 0,
      dy: 0,
      cuts: [],
    };

    // 4. 蓝色等宽笔小注释：← 斜率 k = 4
    const noteSlope = writeLine({
      idPrefix: "note1",
      group: "note-slope",
      text: "← 斜率 k = 4",
      x: 690,
      y: 181,
      size: 23,
      brushKind: "mono",
      width: 2.2,
      colorId: "primary",
      opacity: 0.95,
      seed: 37,
    });

    // 5. 第 3 行前半段：f(3) = 9 - 6 =
    const line3Prefix = writeLine({
      idPrefix: "l3p",
      group: "derivation-mid",
      text: "f(3) = 9 - 6 =",
      x: 512,
      y: 262,
      size: 30,
      width: 3.1,
      colorId: "neutral",
      seed: 41,
    });

    // 6. 误写的错误结果 "5"（紧贴等号，用于步骤 2 局部擦除留真实缺口演示）
    const wrongFive = writeLine({
      idPrefix: "l3w5",
      group: "wrong-five",
      text: "5",
      x: 752,
      y: 262,
      size: 30,
      width: 3.1,
      colorId: "neutral",
      seed: 53,
    });

    // 7. 擦掉 5 后改写的正确结果 "3"
    const rightThree = writeLine({
      idPrefix: "l3r3",
      group: "right-three",
      text: "3",
      x: 754,
      y: 262,
      size: 30,
      width: 3.2,
      colorId: "neutral",
      seed: 59,
    });

    // 8. 套索腾出空间后补写的：切点 (3, 3)
    const tangentPoint = writeLine({
      idPrefix: "l4pt",
      group: "tangent-point",
      text: "切点 (3, 3)",
      x: 512,
      y: 316,
      size: 26,
      brushKind: "pen",
      width: 2.9,
      colorId: "primary",
      seed: 67,
    });

    // 9. 下方两行公式（初始位于 y=322 / y=378，步骤 3 套索下挪 dy=+76 腾出充足空间）
    const bottomLine1 = writeLine({
      idPrefix: "b1",
      group: "bottom-eq",
      text: "y - 3 = 4(x - 3)",
      x: 512,
      y: 322,
      size: 30,
      width: 3.1,
      colorId: "neutral",
      seed: 73,
    });
    const bottomLine2 = writeLine({
      idPrefix: "b2",
      group: "bottom-eq",
      text: "y = 4x - 9",
      x: 512,
      y: 378,
      size: 31,
      width: 3.3,
      colorId: "neutral",
      seed: 89,
    });

    // 10. 荧光笔划重点：划在 y = 4x - 9 处（渲染在深色笔迹底层）
    const highlightAns = {
      id: "hl-ans-1",
      group: "highlight-ans",
      brushKind: "high",
      colorId: "warning",
      width: 20,
      opacity: 0.34,
      thinning: 0,
      points: [
        [505, 394, 0.8],
        [582, 392, 0.8],
        [660, 394, 0.8],
        [724, 392, 0.8],
      ],
      dx: 0,
      dy: 0,
      cuts: [],
    };

    // 11. 在题目摘录卡小坐标图上的轻微圈注（证明摘录卡可画白板笔迹，且擦除不删题图）
    const excerptMark = {
      id: "excerpt-circle-1",
      group: "excerpt-mark",
      brushKind: "pen",
      colorId: "error",
      width: 2.2,
      opacity: 0.88,
      thinning: 0.55,
      points: [
        [379, 133, 0.45],
        [388, 128, 0.72],
        [394, 135, 0.82],
        [390, 144, 0.76],
        [380, 145, 0.65],
        [375, 138, 0.4],
      ],
      dx: 0,
      dy: 0,
      cuts: [],
    };

    return {
      line1,
      line2,
      legacyTick,
      noteSlope,
      line3Prefix,
      wrongFive,
      rightThree,
      tangentPoint,
      bottomLine1,
      bottomLine2,
      highlightAns,
      excerptMark,
    };
  }

  /**
   * 题目摘录卡内的精确数学坐标系 SVG：
   * 抛物线 f(x) = x² - 2x，精确经过 (0, 0)、(2, 0)、(3, 3)，顶点 (1, -1)
   * 视口 132×116：映射 x ∈ [-0.8, 3.8], y ∈ [-1.6, 3.8]
   */
  function buildParabolaSvg() {
    const mapX = x => 26 + x * 24;
    const mapY = y => 78 - y * 16;

    // 采样抛物线 x ∈ [-0.55, 3.45]
    const curvePts = [];
    for (let x = -0.55; x <= 3.45; x += 0.1) {
      const y = x * x - 2 * x;
      if (y <= 3.9) curvePts.push(`${mapX(x).toFixed(1)},${mapY(y).toFixed(1)}`);
    }

    const p00 = [mapX(0), mapY(0)];
    const p20 = [mapX(2), mapY(0)];
    const p33 = [mapX(3), mapY(3)];
    // 切线 y = 4x - 9 在 x=2.05 (y=-0.8) 到 x=3.25 (y=4.0) 的虚线参考
    const tA = [mapX(2.15), mapY(4 * 2.15 - 9)];
    const tB = [mapX(3.2), mapY(4 * 3.2 - 9)];

    return `
      <svg viewBox="0 0 132 116" width="132" height="116" aria-label="抛物线 f(x) = x² - 2x 坐标图">
        <!-- 轻网格 -->
        <line x1="8" y1="${mapY(0)}" x2="124" y2="${mapY(0)}" stroke="#A89A85" stroke-width="1" />
        <line x1="${mapX(0)}" y1="108" x2="${mapX(0)}" y2="10" stroke="#A89A85" stroke-width="1" />
        <!-- 坐标轴箭头 -->
        <path d="M 121 ${mapY(0) - 2.5} L 125 ${mapY(0)} L 121 ${mapY(0) + 2.5}" fill="none" stroke="#A89A85" stroke-width="1" />
        <path d="M ${mapX(0) - 2.5} 13 L ${mapX(0)} 9 L ${mapX(0) + 2.5} 13" fill="none" stroke="#A89A85" stroke-width="1" />
        <text x="120" y="${mapY(0) + 11}" font-size="8.5" fill="#A89A85" font-style="italic" font-family="Georgia,serif">x</text>
        <text x="${mapX(0) + 5}" y="14" font-size="8.5" fill="#A89A85" font-style="italic" font-family="Georgia,serif">y</text>

        <!-- (3,3) 辅助虚线 -->
        <line x1="${p33[0]}" y1="${p33[1]}" x2="${p33[0]}" y2="${mapY(0)}" stroke="#D6CBB8" stroke-width="0.9" stroke-dasharray="2.5 2" />
        <line x1="${p33[0]}" y1="${p33[1]}" x2="${mapX(0)}" y2="${p33[1]}" stroke="#D6CBB8" stroke-width="0.9" stroke-dasharray="2.5 2" />

        <!-- 切线示意淡虚线 -->
        <line x1="${tA[0].toFixed(1)}" y1="${tA[1].toFixed(1)}" x2="${tB[0].toFixed(1)}" y2="${tB[1].toFixed(1)}" stroke="hsl(22 58% 42%)" stroke-width="1" stroke-dasharray="3 2.5" opacity="0.55" />

        <!-- 抛物线主体 -->
        <polyline points="${curvePts.join(" ")}" fill="none" stroke="#43392C" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" />

        <!-- 三个关键点：(0,0)、(2,0)、(3,3) -->
        <circle cx="${p00[0]}" cy="${p00[1]}" r="2.4" fill="#FFFDF9" stroke="#43392C" stroke-width="1.3" />
        <circle cx="${p20[0]}" cy="${p20[1]}" r="2.4" fill="#FFFDF9" stroke="#43392C" stroke-width="1.3" />
        <circle cx="${p33[0]}" cy="${p33[1]}" r="2.8" fill="hsl(22 58% 42%)" />

        <text x="${p00[0] - 12}" y="${p00[1] + 11}" font-size="8" fill="#6A5C49" font-family="var(--font-mono)">O</text>
        <text x="${p20[0] - 4}" y="${p20[1] + 11}" font-size="8" fill="#6A5C49" font-family="var(--font-mono)">2</text>
        <text x="${p33[0] - 18}" y="${p33[1] - 6}" font-size="8.2" fill="#A05236" font-weight="600" font-family="var(--font-mono)">(3,3)</text>
      </svg>
    `;
  }

  return {
    createStoryStrokes,
    buildParabolaSvg,
  };
})();

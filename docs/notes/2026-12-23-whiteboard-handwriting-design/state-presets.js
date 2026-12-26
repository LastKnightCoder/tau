/* 场景预设、初始画布状态与关键状态触发器 */
window.TAU_STATE_PRESETS = (() => {
  function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function createDefaultBrushes() {
    return {
      pen: {
        kind: "pen",
        label: "压感笔",
        kbd: "1",
        colorId: "neutral",
        width: 3.2,
        opacity: 1,
        thinning: 0.66,
        smoothing: 0.55,
        streamline: 0.48,
      },
      mono: {
        kind: "mono",
        label: "等宽笔",
        kbd: "2",
        colorId: "primary",
        width: 2.2,
        opacity: 0.95,
        thinning: 0,
        smoothing: 0.58,
        streamline: 0.52,
      },
      high: {
        kind: "high",
        label: "荧光笔",
        kbd: "3",
        colorId: "warning",
        width: 20,
        opacity: 0.34,
        thinning: 0,
        smoothing: 0.5,
        streamline: 0.6,
      },
    };
  }

  function createDefaultCards() {
    return {
      excerpt: {
        id: "card-excerpt",
        x: 56,
        y: 112,
        width: 396,
        height: 204,
        locked: true,
      },
      doc: {
        id: "card-doc",
        x: 116,
        y: 344,
        width: 248,
        height: 126,
        locked: false,
      },
    };
  }

  /** 按步骤号 1~5 生成完全自洽的画布快照（保留同一份内容与物体位置关系） */
  function buildScenarioSnapshot(stepId) {
    const raw = window.TAU_STROKES_DATA.createStoryStrokes();
    // 精确校准摘录卡小坐标图 (3,3) 处的红圈批注位置（卡片 x=56, y=112，图框 x=304..436, y=156..272）
    raw.excerptMark.points = [
      [393, 180, 0.42],
      [402, 174, 0.72],
      [412, 181, 0.84],
      [409, 192, 0.76],
      [397, 194, 0.65],
      [390, 186, 0.38],
    ];

    const brushes = createDefaultBrushes();
    const cards = createDefaultCards();

    // 基础状态配置
    const base = {
      stepId,
      mainMode: "handwrite", // "pointer" | "hand" | "handwrite"
      lastPointerMode: "pointer",
      inkTool: "pen", // "pen" | "mono" | "high" | "eraser" | "lasso"
      lastPenTool: "pen",
      brushes,
      eraser: { mode: "partial", diameter: 20, autoReturn: false },
      lassoMode: "replace", // "replace" | "add" | "subtract"
      ipadFingerDraw: false, // 默认仅 Apple Pencil 写、单指平移；可一键开启手指书写兜底
      cards,
      strokes: [],
      selectedStrokeIds: [],
      selectedCardId: null,
      lassoOverlayPolygon: null,
      openPopover: null, // null | "brush" | "eraser" | "overflow" | "pointer-menu" | "sel-color" | "sel-width"
      readonly: false,
      writeFailedStrokeId: null,
      showLegacyWidthNote: false,
      toast: null,
    };

    if (stepId === "normal") {
      base.mainMode = "pointer";
      base.strokes = [
        ...raw.line1,
        ...raw.line2,
        raw.legacyTick,
        ...raw.line3Prefix,
        ...raw.wrongFive,
        raw.excerptMark,
      ];
      return clone(base);
    }

    if (stepId === "step1") {
      // 步骤 1：从正常白板进入手写，用压感笔写推导，并切蓝色等宽笔补写注释
      base.mainMode = "handwrite";
      base.inkTool = "mono";
      base.lastPenTool = "mono";
      base.strokes = [
        ...raw.line1,
        ...raw.line2,
        raw.legacyTick,
        ...raw.noteSlope,
        ...raw.line3Prefix,
        ...raw.wrongFive,
        raw.excerptMark,
      ];
      return clone(base);
    }

    if (stepId === "step2") {
      // 步骤 2：局部擦除错误的 5（在中腹留出清晰可见的真实物理缺口！），并换回压感笔在旁改写 3
      const cutWrongFive = raw.wrongFive.map(s => ({
        ...s,
        cuts: [
          {
            id: "cut-step2-5",
            radius: 7.2,
            points: [
              [757, 276],
              [766, 281],
            ],
          },
        ],
      }));
      base.mainMode = "handwrite";
      base.inkTool = "eraser";
      base.lastPenTool = "pen";
      base.eraser = { mode: "partial", diameter: 20, autoReturn: false };
      base.strokes = [
        ...raw.line1,
        ...raw.line2,
        raw.legacyTick,
        ...raw.noteSlope,
        ...raw.line3Prefix,
        ...cutWrongFive,
        ...raw.rightThree.map(s => ({ ...s, dx: 28 })),
        raw.excerptMark,
      ];
      return clone(base);
    }

    if (stepId === "step3") {
      // 步骤 3：套索圈住下方两行公式（套索刻意穿过文档卡边缘），下移 dy=78 腾出充足空间后补写「切点 (3, 3)」
      const movedB1 = raw.bottomLine1.map(s => ({ ...s, dy: 78 }));
      const movedB2 = raw.bottomLine2.map(s => ({ ...s, dy: 78 }));
      base.mainMode = "handwrite";
      base.inkTool = "lasso";
      base.lastPenTool = "pen";
      base.strokes = [
        ...raw.line1,
        ...raw.line2,
        raw.legacyTick,
        ...raw.noteSlope,
        ...raw.line3Prefix,
        ...raw.rightThree,
        ...raw.tangentPoint,
        ...movedB1,
        ...movedB2,
        raw.excerptMark,
      ];
      base.selectedStrokeIds = [...movedB1, ...movedB2].map(s => s.id);
      base.lassoOverlayPolygon = [
        [342, 390],
        [508, 386],
        [814, 392],
        [820, 496],
        [492, 502],
        [338, 468],
      ];
      return clone(base);
    }

    if (stepId === "step4") {
      // 步骤 4：完整写出 y - 3 = 4(x - 3) 与 y = 4x - 9，用荧光笔划重点，并切回普通指针可正常移动文档卡
      const movedB1 = raw.bottomLine1.map(s => ({ ...s, dy: 78 }));
      const movedB2 = raw.bottomLine2.map(s => ({ ...s, dy: 78 }));
      const movedHl = { ...raw.highlightAns, dy: 78 };
      base.mainMode = "pointer";
      base.inkTool = "high";
      base.lastPenTool = "high";
      base.selectedCardId = "card-doc";
      base.strokes = [
        movedHl,
        ...raw.line1,
        ...raw.line2,
        raw.legacyTick,
        ...raw.noteSlope,
        ...raw.line3Prefix,
        ...raw.rightThree,
        ...raw.tangentPoint,
        ...movedB1,
        ...movedB2,
        raw.excerptMark,
      ];
      return clone(base);
    }

    if (stepId === "step5") {
      // 步骤 5：选中一组已有笔迹（多色 + 含旧轮廓笔）修改颜色；顶部笔盒清晰指示「下一笔仍为压感笔 · 绿色」
      const movedB1 = raw.bottomLine1.map(s => ({ ...s, dy: 78 }));
      const movedB2 = raw.bottomLine2.map(s => ({ ...s, dy: 78 }));
      const movedHl = { ...raw.highlightAns, dy: 78 };
      base.mainMode = "handwrite";
      base.inkTool = "lasso";
      base.lastPenTool = "pen";
      base.brushes.pen.colorId = "success";
      base.strokes = [
        movedHl,
        ...raw.line1,
        ...raw.line2,
        raw.legacyTick,
        ...raw.noteSlope,
        ...raw.line3Prefix,
        ...raw.rightThree,
        ...raw.tangentPoint,
        ...movedB1,
        ...movedB2,
        raw.excerptMark,
      ];
      // 选中第 2 行 f'(3)=4 + 蓝色注释 + 历史纯轮廓括号；旧笔改宽禁用说明改为按需点击展开，不挡下方公式
      base.selectedStrokeIds = [
        raw.legacyTick.id,
        ...raw.line2.map(s => s.id),
        ...raw.noteSlope.map(s => s.id),
      ];
      base.showLegacyWidthNote = false;
      return clone(base);
    }

    return clone(base);
  }

  /** 首屏默认载入完整的连续手写演算现场（第 1 步已写好基础推导，等待立即书写或一键演练） */
  function createInitialState() {
    const snap = buildScenarioSnapshot("step1");
    snap.inkTool = "pen";
    snap.lastPenTool = "pen";
    return snap;
  }

  const VIEWPORT_DEFAULTS = {
    desktop: { zoom: 1, panX: 0, panY: 0, label: "桌面 1440×900" },
    ipad: { zoom: 0.96, panX: 0, panY: 6, label: "iPad 1194×834" },
    split: { zoom: 0.74, panX: -12, panY: 18, label: "分屏 680px" },
  };

  return {
    createDefaultBrushes,
    createDefaultCards,
    buildScenarioSnapshot,
    createInitialState,
    VIEWPORT_DEFAULTS,
  };
})();

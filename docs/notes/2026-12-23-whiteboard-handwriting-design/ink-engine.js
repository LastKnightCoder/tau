/* 轻量化手写笔迹渲染与编辑引擎（原型模拟层：压感丝带轮廓、局部掩膜切口、套索与命中检测） */
window.TAU_INK_ENGINE = (() => {
  const TAU_COLORS = [
    { id: "neutral", label: "深炭黑", hex: "#1F1F1F" },
    { id: "primary", label: "蓝色", hex: "#3B82F6" },
    { id: "error", label: "红色", hex: "#EF4444" },
    { id: "success", label: "绿色", hex: "#10B981" },
    { id: "warning", label: "琥珀黄", hex: "#F59E0B" },
    { id: "purple", label: "紫色", hex: "#9333EA" },
    { id: "pink", label: "粉色", hex: "#DB2777" },
    { id: "indigo", label: "靛蓝", hex: "#4F46E5" },
    { id: "cyan", label: "青色", hex: "#06B6D4" },
    { id: "orange", label: "橙色", hex: "#EA580C" },
    { id: "lime", label: "柠檬绿", hex: "#65A30D" },
    { id: "gray", label: "灰色", hex: "#6B7280" },
  ];

  const QUICK_PEN_COLORS = ["neutral", "primary", "error", "success"];
  const QUICK_HIGH_COLORS = ["warning", "success", "primary", "error"];

  function getColorHex(id) {
    const found = TAU_COLORS.find(c => c.id === id);
    return found ? found.hex : id || "#1F1F1F";
  }

  function getColorLabel(id) {
    const found = TAU_COLORS.find(c => c.id === id);
    return found ? found.label : "自定义";
  }

  /** 将采样点 Catmull-Rom 细分为平滑曲线，保留压感插值 */
  function densifyPoints(rawPoints, subdivisions = 3) {
    if (!rawPoints || rawPoints.length < 2) return rawPoints || [];
    if (rawPoints.length === 2) {
      const [a, b] = rawPoints;
      const out = [];
      for (let i = 0; i <= subdivisions; i++) {
        const t = i / subdivisions;
        out.push([
          a[0] + (b[0] - a[0]) * t,
          a[1] + (b[1] - a[1]) * t,
          (a[2] ?? 0.5) + ((b[2] ?? 0.5) - (a[2] ?? 0.5)) * t,
        ]);
      }
      return out;
    }
    const pts = [];
    for (let i = 0; i < rawPoints.length - 1; i++) {
      const p0 = rawPoints[Math.max(0, i - 1)];
      const p1 = rawPoints[i];
      const p2 = rawPoints[i + 1];
      const p3 = rawPoints[Math.min(rawPoints.length - 1, i + 2)];
      const steps = i === rawPoints.length - 2 ? subdivisions + 1 : subdivisions;
      for (let s = 0; s < steps; s++) {
        const t = s / subdivisions;
        const t2 = t * t;
        const t3 = t2 * t;
        const x =
          0.5 *
          (2 * p1[0] +
            (-p0[0] + p2[0]) * t +
            (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
            (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
        const y =
          0.5 *
          (2 * p1[1] +
            (-p0[1] + p2[1]) * t +
            (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
            (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);
        const pr = (p1[2] ?? 0.55) * (1 - t) + (p2[2] ?? 0.55) * t;
        pts.push([x, y, pr]);
      }
    }
    return pts;
  }

  /**
   * 生成压感笔的变宽丝带闭合 SVG path（表现起笔入锋、行笔轻重、转折顿笔、收笔出锋）
   */
  function buildPressureRibbonPath(rawPoints, baseWidth, thinning = 0.62) {
    if (!rawPoints || rawPoints.length === 0) return "";
    if (rawPoints.length === 1) {
      const [x, y] = rawPoints[0];
      const r = Math.max(1.2, baseWidth * 0.5);
      return `M ${(x - r).toFixed(2)} ${y.toFixed(2)} a ${r.toFixed(2)} ${r.toFixed(2)} 0 1 0 ${(r * 2).toFixed(2)} 0 a ${r.toFixed(2)} ${r.toFixed(2)} 0 1 0 ${(-r * 2).toFixed(2)} 0 Z`;
    }

    const pts = densifyPoints(rawPoints, 3);
    const n = pts.length;
    const left = [];
    const right = [];

    for (let i = 0; i < n; i++) {
      const prev = pts[Math.max(0, i - 1)];
      const next = pts[Math.min(n - 1, i + 1)];
      let dx = next[0] - prev[0];
      let dy = next[1] - prev[1];
      const len = Math.hypot(dx, dy) || 1;
      dx /= len;
      dy /= len;
      const nx = -dy;
      const ny = dx;

      const u = i / (n - 1);
      // 起收笔自然收尖
      const startTaper = Math.min(1, u / 0.14);
      const endTaper = Math.min(1, (1 - u) / 0.16);
      const taper = 0.34 + 0.66 * Math.min(startTaper, endTaper);

      const pressure = pts[i][2] ?? 0.55;
      const pressureFactor = 1 - thinning * 0.55 + thinning * pressure;
      const radius = Math.max(0.45, baseWidth * 0.5 * taper * pressureFactor);

      left.push([pts[i][0] + nx * radius, pts[i][1] + ny * radius]);
      right.push([pts[i][0] - nx * radius, pts[i][1] - ny * radius]);
    }

    let d = `M ${left[0][0].toFixed(2)} ${left[0][1].toFixed(2)}`;
    for (let i = 1; i < left.length; i++) {
      d += ` L ${left[i][0].toFixed(2)} ${left[i][1].toFixed(2)}`;
    }
    // 末端圆头衔接
    const tail = pts[n - 1];
    d += ` Q ${tail[0].toFixed(2)} ${tail[1].toFixed(2)} ${right[n - 1][0].toFixed(2)} ${right[n - 1][1].toFixed(2)}`;
    for (let i = right.length - 2; i >= 0; i--) {
      d += ` L ${right[i][0].toFixed(2)} ${right[i][1].toFixed(2)}`;
    }
    const head = pts[0];
    d += ` Q ${head[0].toFixed(2)} ${head[1].toFixed(2)} ${left[0][0].toFixed(2)} ${left[0][1].toFixed(2)} Z`;
    return d;
  }

  /** 生成等宽笔或荧光笔的平滑中心线 SVG path */
  function buildCenterlinePath(rawPoints) {
    if (!rawPoints || rawPoints.length === 0) return "";
    if (rawPoints.length === 1) {
      const [x, y] = rawPoints[0];
      return `M ${x.toFixed(2)} ${y.toFixed(2)} L ${(x + 0.1).toFixed(2)} ${y.toFixed(2)}`;
    }
    const pts = densifyPoints(rawPoints, 2);
    let d = `M ${pts[0][0].toFixed(2)} ${pts[0][1].toFixed(2)}`;
    for (let i = 1; i < pts.length; i++) {
      d += ` L ${pts[i][0].toFixed(2)} ${pts[i][1].toFixed(2)}`;
    }
    return d;
  }

  /** 计算单笔（含平移 dx/dy）的包围盒 */
  function getStrokeBBox(stroke) {
    const dx = stroke.dx || 0;
    const dy = stroke.dy || 0;
    const pad = (stroke.width || 3) * 0.8 + 2;
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const p of stroke.points) {
      const x = p[0] + dx;
      const y = p[1] + dy;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    if (!isFinite(minX)) return { x: 0, y: 0, width: 0, height: 0 };
    return {
      x: minX - pad,
      y: minY - pad,
      width: maxX - minX + pad * 2,
      height: maxY - minY + pad * 2,
    };
  }

  /** 计算多笔联合包围盒 */
  function getGroupBBox(strokes) {
    if (!strokes.length) return null;
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const s of strokes) {
      const b = getStrokeBBox(s);
      if (b.x < minX) minX = b.x;
      if (b.y < minY) minY = b.y;
      if (b.x + b.width > maxX) maxX = b.x + b.width;
      if (b.y + b.height > maxY) maxY = b.y + b.height;
    }
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
  }

  /** 点到线段距离 */
  function distToSegment(px, py, ax, ay, bx, by) {
    const abx = bx - ax;
    const aby = by - ay;
    const lenSq = abx * abx + aby * aby;
    if (lenSq === 0) return Math.hypot(px - ax, py - ay);
    let t = ((px - ax) * abx + (py - ay) * aby) / lenSq;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (ax + t * abx), py - (ay + t * aby));
  }

  /** 判断局部坐标点是否落在已擦除切口内（切口内不再被点选或命中） */
  function isPointInsideCut(lx, ly, cuts) {
    if (!cuts || !cuts.length) return false;
    for (const cut of cuts) {
      const r = cut.radius;
      const pts = cut.points;
      if (pts.length === 1) {
        if (Math.hypot(lx - pts[0][0], ly - pts[0][1]) <= r) return true;
      } else {
        for (let i = 0; i < pts.length - 1; i++) {
          if (distToSegment(lx, ly, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]) <= r) {
            return true;
          }
        }
      }
    }
    return false;
  }

  /** 命中测试：检查屏幕/画布点 (wx, wy) 是否命中笔迹剩余可见部分 */
  function hitTestStroke(stroke, wx, wy, tolerance = 6) {
    const lx = wx - (stroke.dx || 0);
    const ly = wy - (stroke.dy || 0);
    if (isPointInsideCut(lx, ly, stroke.cuts)) return false;
    const pts = stroke.points;
    const threshold = (stroke.width || 3) * 0.55 + tolerance;
    if (pts.length === 1) {
      return Math.hypot(lx - pts[0][0], ly - pts[0][1]) <= threshold;
    }
    for (let i = 0; i < pts.length - 1; i++) {
      if (distToSegment(lx, ly, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]) <= threshold) {
        return true;
      }
    }
    return false;
  }

  /** 射线法：点是否在套索多边形内部 */
  function pointInPolygon(x, y, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i][0],
        yi = poly[i][1];
      const xj = poly[j][0],
        yj = poly[j][1];
      const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-9) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  }

  /** 套索命中测试：仅检查未被擦空的可见采样点 */
  function strokeIntersectsLasso(stroke, polygon) {
    if (!polygon || polygon.length < 3) return false;
    const dx = stroke.dx || 0;
    const dy = stroke.dy || 0;
    let visibleCount = 0;
    let hitCount = 0;
    const pts = densifyPoints(stroke.points, 2);
    for (const p of pts) {
      if (isPointInsideCut(p[0], p[1], stroke.cuts)) continue;
      visibleCount++;
      if (pointInPolygon(p[0] + dx, p[1] + dy, polygon)) hitCount++;
    }
    if (visibleCount === 0) return false;
    return hitCount > 0 && hitCount / visibleCount >= 0.28;
  }

  /** 生成笔刷详情浮层中的真实起收笔预览 SVG */
  function buildBrushPreviewSvg(brush) {
    const color = getColorHex(brush.colorId);
    const w = brush.width;
    const op = brush.opacity;
    // 一条自然 S 型波浪带起笔提按、折角、收笔轻提的真实示例采样
    const sample = [
      [24, 34, 0.28],
      [48, 22, 0.65],
      [78, 17, 0.88],
      [108, 26, 0.52],
      [134, 36, 0.92],
      [166, 26, 0.68],
      [194, 16, 0.78],
      [224, 24, 0.56],
      [246, 30, 0.22],
    ];
    if (brush.kind === "pen") {
      const d = buildPressureRibbonPath(sample, Math.min(w * 1.45, 16), brush.thinning ?? 0.65);
      return `<svg viewBox="0 0 270 54"><path d="${d}" fill="${color}" fill-opacity="${op}" /></svg>`;
    }
    if (brush.kind === "mono") {
      const d = buildCenterlinePath(sample);
      return `<svg viewBox="0 0 270 54"><path d="${d}" fill="none" stroke="${color}" stroke-width="${Math.min(w * 1.3, 14)}" stroke-opacity="${op}" stroke-linecap="round" stroke-linejoin="round" /></svg>`;
    }
    // highlighter
    const hSample = [
      [28, 30, 0.8],
      [96, 27, 0.8],
      [168, 28, 0.8],
      [242, 26, 0.8],
    ];
    const d = buildCenterlinePath(hSample);
    return `<svg viewBox="0 0 270 54"><path d="${d}" fill="none" stroke="${color}" stroke-width="${Math.min(w, 22)}" stroke-opacity="${op}" stroke-linecap="butt" stroke-linejoin="round" /></svg>`;
  }

  return {
    TAU_COLORS,
    QUICK_PEN_COLORS,
    QUICK_HIGH_COLORS,
    getColorHex,
    getColorLabel,
    buildPressureRibbonPath,
    buildCenterlinePath,
    getStrokeBBox,
    getGroupBBox,
    hitTestStroke,
    strokeIntersectsLasso,
    isPointInsideCut,
    buildBrushPreviewSvg,
  };
})();

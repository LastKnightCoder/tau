import { createFilter } from "./wasm.mjs";
import { brushForTool, usesContour, checkShortLine } from "./brush.mjs";
import { strokeGeometry } from "./geometry.mjs";

export {
  fixedOutlinePath,
  prepareFixedStroke,
  createFixedStroke,
  adjustFixedWidth,
} from "./fixed.mjs";
export { strokeBounds, strokeGeometry } from "./geometry.mjs";
export {
  naturalBrush,
  motionBrush,
  highlighterOpacity,
  brushForTool,
  checkShortLine,
  usesContour,
} from "./brush.mjs";
export { createLasso, adjustSelection } from "./lasso.mjs";
export { createSvgPreview, svgPath, detailLevel, svgScale } from "./svg.mjs";

export function createStroke(rows, tool, color, scale, source) {
  if (!rows.length || rows.length % 4) throw Error("空笔或采样批次不完整");
  return { rows: new Float32Array(rows), tool, color, scale, source, dx: 0, dy: 0, cuts: [] };
}

// 一份编译模块可挂载多个编辑面。整笔计算与进行中的每次接触分别拥有滤波状态。
export function createInkEngine(source) {
  const module = source instanceof WebAssembly.Module ? source : new WebAssembly.Module(source);
  const filter = createFilter(module);
  // 只复用短笔的一个空闲实例，超长笔的 Wasm 线性内存随实例归还。
  let spare;
  return {
    filter,
    geometry(stroke) {
      return strokeGeometry(stroke, filter, stroke.brush);
    },
    warmPreview() {
      spare ??= filter.fork();
    },
    releasePreview() {
      spare = undefined;
    },
    beginStroke(tool, brush) {
      const config = brushForTool(brush, tool);
      const contour = usesContour(config.mode, tool);
      let live = spare ?? filter.fork();
      spare = undefined;
      let consumed = 0;
      let anchored = false;
      const close = () => {
        if (live && consumed <= 4096 * 4) spare ??= live;
        live = undefined;
      };
      return {
        // 宿主保留原始采样，只把增长部分送入 Wasm。返回的切片由调用方持有。
        append(raw) {
          if (!live) throw Error("笔迹预览已结束");
          if (raw.length === consumed && consumed) return null;
          const start = anchored ? 4 : 0;
          try {
            const { rows, stable } = live.preview(raw, consumed, config, contour);
            consumed = raw.length;
            anchored = stable > 0;
            return { rows: rows.slice(), stable, start };
          } catch (error) {
            // 校验失败前 Wasm 可能已按本批长度扩容，不回收到短笔池。
            live = undefined;
            throw error;
          }
        },
        close,
      };
    },
    // 仅对新落笔做短划修正。已有笔迹始终按保存的参数重放。
    completedBrush(raw, tool, brush, pen, filtered) {
      if (!pen || !checkShortLine(brush.mode, tool) || raw.at(-2) !== 0) return brush;
      return filter.shortenedLine(raw, filtered, brushForTool(brush, tool))
        ? { ...brush, mode: 0 }
        : brush;
    },
  };
}

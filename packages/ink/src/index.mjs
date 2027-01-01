import { bindFilter, createFilter } from "./wasm.mjs";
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
export { createShapeHold, shapeBrush, shapePath } from "./shape.mjs";

export function createStroke(rows, tool, color, scale, source) {
  if (!rows.length || rows.length % 4) throw Error("空笔或采样批次不完整");
  return { rows: new Float32Array(rows), tool, color, scale, source, dx: 0, dy: 0, cuts: [] };
}

// 一份编译模块可挂载多个编辑面。整笔计算与进行中的每次接触分别拥有滤波状态。
export function createInkEngine(source) {
  const filter = createFilter(source);
  return inkEngine(filter, filter.fork);
}

// 部分 WebView 禁止在主线程同步实例化，连落笔和超长笔重绘也必须复用已就绪的实例。
export async function createInkEngineAsync(module) {
  const instantiate = async () => bindFilter(await WebAssembly.instantiate(module));
  let [filter, preview] = await Promise.all([instantiate(), instantiate()]);
  // 长笔用过的线性内存不能缩小，替换实例就绪前仍可同步绘制。
  let refreshing = false;
  async function refreshGeometry() {
    if (refreshing) return;
    refreshing = true;
    try {
      filter = await instantiate();
    } catch {
      // 回收失败时继续使用原实例。
    } finally {
      refreshing = false;
    }
  }
  const geometry = (rows, brush, reset) => filter(rows, brush, reset);
  geometry.shortenedLine = (...args) => filter.shortenedLine(...args);
  geometry.fitShape = (...args) => filter.fitShape(...args);
  geometry.envelope = (...args) => filter.envelope(...args);
  geometry.fork = () => {
    void refreshGeometry();
    return filter;
  };
  let owner;
  return inkEngine(geometry, () => {
    const token = {};
    return {
      preview(raw, offset, brush, refine) {
        // 同一书写面交错落笔时，切回原笔先还原其滤波状态。
        if (owner !== token && offset) {
          owner = undefined;
          preview.preview(raw, 0, brush, refine, offset);
        }
        owner = token;
        return preview.preview(raw, offset, brush, refine);
      },
      discard() {
        if (owner !== token) return;
        void instantiate()
          .then(next => {
            if (owner === token) {
              owner = undefined;
              preview = next;
            }
          })
          .catch(() => undefined);
      },
    };
  });
}

function inkEngine(filter, createPreview) {
  // 只复用短笔的一个空闲实例，超长笔的 Wasm 线性内存随实例归还。
  let spare;
  return {
    filter,
    fitShape: filter.fitShape,
    geometry(stroke) {
      return strokeGeometry(stroke, filter, stroke.brush);
    },
    warmPreview() {
      spare ??= createPreview();
    },
    releasePreview() {
      spare = undefined;
    },
    beginStroke(tool, brush) {
      const config = brushForTool(brush, tool);
      const contour = usesContour(config.mode, tool);
      let live = spare ?? createPreview();
      spare = undefined;
      let consumed = 0;
      let anchored = false;
      const close = () => {
        if (live && consumed <= 4096 * 4) spare ??= live;
        else live?.discard?.();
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
            live.discard?.();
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

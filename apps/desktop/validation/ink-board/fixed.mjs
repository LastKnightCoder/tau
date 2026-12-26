import { createHandwriteReader, toHandwriteLocal } from "@tau/whiteboard/extensions";
import { createLasso } from "../../../../packages/ink/src/index.mjs";
import { board, ctx, palette, readCuts } from "./geometry.mjs";

export const fixedType = "handwrite";
export const segmentType = "host.whiteboard.stroke-segment";
export function createFixedReader() {
  const reader = createHandwriteReader();
  const shapes = new WeakMap();

  // 同一原笔的颜色和切口可以改变，不必为此重新生成轮廓路径。
  function fixedInk(node, projected = false, dark = false) {
    const data = node.data;
    const box = projected ? node : node.geometry;
    const source = projected ? reader.projected(node) : reader.read(node);
    const { width, height } = box;
    const factor = (data.tipWidth ?? source.style.size) / source.style.size;
    let cached = shapes.get(source.outline);
    if (!cached || cached.width !== width || cached.height !== height || cached.factor !== factor) {
      const { frame, outline } = reader.fit(source, box, factor);
      const geometry = board.fixedShape(outline, width, height, source.style.opacity, []);
      cached = { width, height, factor, geometry, frame };
      shapes.set(source.outline, cached);
    }
    if (cached.data !== data) {
      const cuts = readCuts(data, cached.frame);
      cached.stroke = { ...cached.geometry.stroke, cuts };
      cached.data = data;
    }
    const fill =
      data.tint === undefined ? (dark ? source.darkFill : source.fill) : palette[data.tint];
    return {
      ...cached.geometry,
      stroke: cached.stroke,
      frame: cached.frame,
      fill,
      opacity: data.inkOpacity ?? source.style.opacity,
    };
  }

  function resizeFixed(node, width) {
    const source = reader.read(node);
    const size = source.style.size;
    return reader.resize(source, node, (node.data.tipWidth ?? size) / size, width / size);
  }

  return { fixedInk, resizeFixed, projectFixed: reader.read, forget: reader.forget };
}

export const currentHandwrite = createFixedReader();
export const { fixedInk, resizeFixed, projectFixed } = currentHandwrite;

export function fixedContact(node, gesture, tap, lasso) {
  const { mode, points, radius, zoom } = gesture;
  const { x, y, width, height, rotation } = node.geometry;
  if (lasso && !rotation && !node.data.flipX && !node.data.flipY) {
    const covered = lasso.covers(x, y, x + width, y + height);
    if (
      covered === false ||
      (covered && !Object.keys(node.data).some(key => key.startsWith("cut-")))
    )
      return covered;
    return board.selected(ctx, fixedInk(node), lasso, x, y);
  }
  const shape = fixedInk(node);
  const local = points.map(p => toHandwriteLocal(node, p));
  if (tap) return board.hit(ctx, shape, local[0][0], local[0][1]);
  if (mode === "lasso") return board.selected(ctx, shape, createLasso(local), 0, 0);
  const contact = board.eraserContact(ctx, shape, local, radius, zoom);
  if (!contact) return null;
  return mode === "cut" ? JSON.stringify({ ...contact, frame: shape.frame }) : true;
}

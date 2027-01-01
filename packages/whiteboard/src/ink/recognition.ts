import { paintStroke } from "@tau/ink/canvas";
import { selectionPng, type InkSelectionSource } from "@tau/ink/selection";
import type Board from "../Board";
import { buildRichTextElement } from "../extensions/creators/text";
import { embeddedTextOptions } from "../extensions/text";
import { boxCenter, flipScale } from "../utils/tilt";
import { boundsOf } from "./input";
import type { InkModel, InkTarget } from "./model";

export function recognitionSource(
  board: Board,
  model: InkModel,
  selection: InkTarget[]
): InkSelectionSource {
  const visible = selection.filter(target => target.view.opacity > 0);
  const { minX, minY, maxX, maxY } = boundsOf(visible);
  const valid = board.captureSubmission();
  const ids = new Set(selection.map(t => t.node.id));
  const current = () => {
    if (!valid() || board.document?.ink?.model !== model || !visible.length) return false;
    const entries = board.selection.selectedElements;
    if (entries.length !== ids.size || entries.some(el => !ids.has(el.id))) return false;
    const targets = model.selected(ids);
    return (
      targets.length === selection.length && targets.every((t, i) => t.node === selection[i].node)
    );
  };
  return {
    current,
    png() {
      if (!current()) throw new Error("INK_SELECTION_CHANGED");
      return selectionPng([minX, minY, maxX, maxY], (ctx, scratch) => {
        for (const { node, view } of visible) {
          const { shape, sx, sy } = view;
          const { stroke, left, top, width, height } = shape;
          const g = node.geometry;
          const center = boxCenter(g);
          const flip = flipScale({ type: node.type, ...node.data });
          ctx.save();
          ctx.globalAlpha = view.opacity;
          ctx.translate(center.x, center.y);
          ctx.rotate((g.rotation * Math.PI) / 180);
          ctx.scale(flip.x, flip.y);
          ctx.translate(-g.width / 2, -g.height / 2);
          ctx.scale(sx, sy);
          ctx.translate(-left, -top);
          paintStroke(
            ctx,
            scratch,
            model.engine.outline(shape),
            [left, top, left + width, top + height],
            { color: "#000", cuts: stroke.cuts }
          );
          ctx.restore();
        }
      });
    },
    async insert(text) {
      if (!current()) throw new Error("INK_SELECTION_CHANGED");
      const element = await buildRichTextElement(maxX + 20, minY, embeddedTextOptions, board);
      if (!current()) throw new Error("INK_SELECTION_CHANGED");
      element.content = text.split(/\r?\n/).map(line => ({
        type: "paragraph" as const,
        children: [{ type: "formatted" as const, text: line }],
      }));
      element.autoFocus = false;
      board.apply({ type: "insert_node", path: [board.children.length], node: element });
      if (!board.children.some(item => item.id === element.id))
        throw new Error("INK_INSERT_FAILED");
    },
  };
}

import type { PdfInkEdit, PdfInkErasure, PdfInkPage, PdfInkStroke } from "./contract";

export function newId() {
  return crypto.randomUUID();
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareStrokes(a: PdfInkStroke, b: PdfInkStroke) {
  return a.createdAt - b.createdAt || compare(a.id, b.id);
}

function compareErasures(a: PdfInkErasure, b: PdfInkErasure) {
  return compare(a.strokeId, b.strokeId) || compare(a.id, b.id);
}

/** 复制通知可能早于本机回执。同一操作投影两次仍只有一笔或一个切口。 */
export function project(page: PdfInkPage, edit: PdfInkEdit): PdfInkPage {
  switch (edit.kind) {
    case "add": {
      const { stroke } = edit;
      if (page.strokes.some(s => s.id === stroke.id)) return page;
      const item = { ...stroke, dx: 0, dy: 0, placement: stroke.id };
      const strokes = [...page.strokes, item];
      const last = page.strokes.at(-1);
      if (last && compareStrokes(last, item) > 0) strokes.sort(compareStrokes);
      return { ...page, strokes };
    }
    case "erase": {
      const removed = new Set(page.erasures.map(e => e.id));
      const additions = edit.erasures.filter(e => !removed.has(e.id));
      if (!additions.length) return page;
      return { ...page, erasures: [...page.erasures, ...additions].sort(compareErasures) };
    }
    case "restore": {
      const remove = new Set(edit.targets.map(e => e.id));
      return { ...page, erasures: page.erasures.filter(e => !remove.has(e.id)) };
    }
    case "move": {
      const moves = new Map(edit.moves.map(m => [m.strokeId, m]));
      if (page.erasures.some(e => e.mask === null && moves.has(e.strokeId))) return page;
      let matched = 0;
      const strokes = page.strokes.map(s => {
        const move = moves.get(s.id);
        if (!move || move.expected !== s.placement) return s;
        matched++;
        return { ...s, dx: move.dx, dy: move.dy, placement: move.placement };
      });
      return matched === moves.size ? { ...page, strokes } : page;
    }
  }
}

export interface HistoryStep {
  pageIndex: number;
  edit: PdfInkEdit;
  reverse: PdfInkEdit;
}

function eraseStep(pageIndex: number, erasures: PdfInkErasure[]): HistoryStep {
  return {
    pageIndex,
    edit: { kind: "erase", erasures },
    reverse: { kind: "restore", targets: erasures.map(({ id, strokeId }) => ({ id, strokeId })) },
  };
}

export function opposite(step: HistoryStep): HistoryStep {
  const { pageIndex, reverse } = step;
  // 已移除的复制身份不能复用，重做每次生成新的切口。
  if (reverse.kind === "erase") {
    return eraseStep(
      pageIndex,
      reverse.erasures.map(item => ({ ...item, id: newId() }))
    );
  }
  return { pageIndex, edit: reverse, reverse: step.edit };
}

export function undoStep(page: PdfInkPage, edit: PdfInkEdit): HistoryStep | undefined {
  const { pageIndex } = page;
  switch (edit.kind) {
    case "add":
      return eraseStep(pageIndex, [{ id: newId(), strokeId: edit.stroke.id, mask: null }]);
    case "erase":
      return opposite(eraseStep(pageIndex, edit.erasures));
    case "restore": {
      const targets = new Set(edit.targets.map(t => t.id));
      const erased = page.erasures.filter(e => targets.has(e.id));
      if (erased.length !== targets.size) return;
      return eraseStep(
        pageIndex,
        erased.map(e => ({ ...e, id: newId() }))
      );
    }
    case "move": {
      const originals = new Map(page.strokes.map(s => [s.id, s]));
      const inverse = [];
      for (const move of edit.moves) {
        const prior = originals.get(move.strokeId);
        if (!prior || prior.placement !== move.expected) return;
        inverse.push({
          strokeId: prior.id,
          expected: move.placement,
          dx: prior.dx,
          dy: prior.dy,
          placement: prior.placement,
        });
      }
      return { pageIndex, edit: { kind: "move", moves: inverse }, reverse: edit };
    }
  }
}

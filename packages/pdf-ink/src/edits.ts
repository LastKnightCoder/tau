import {
  transformId,
  type PdfInkEdit,
  type PdfInkErasure,
  type PdfInkPage,
  type PdfInkStroke,
  type PdfInkMove,
  type PdfInkTransformEdit,
} from "./contract";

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

function matches(stroke: PdfInkStroke, item: PdfInkMove | PdfInkTransformEdit) {
  return (
    item.expected === stroke.placement &&
    (item.expectedTransform ?? null) === transformId(stroke.transform)
  );
}

function projectPlacement<T extends PdfInkMove | PdfInkTransformEdit>(
  page: PdfInkPage,
  changes: T[],
  apply: (stroke: PdfInkStroke, change: T) => PdfInkStroke
) {
  const targets = new Map(changes.map(item => [item.strokeId, item]));
  if (page.erasures.some(e => e.mask === null && targets.has(e.strokeId))) return page;
  let matched = 0;
  const strokes = page.strokes.map(stroke => {
    const change = targets.get(stroke.id);
    if (!change || !matches(stroke, change)) return stroke;
    matched++;
    return apply(stroke, change);
  });
  return matched === targets.size ? { ...page, strokes } : page;
}

/** 复制通知可能早于本机回执。同一操作投影两次仍只有一笔或一个切口。 */
export function project(page: PdfInkPage, edit: PdfInkEdit): PdfInkPage {
  switch (edit.kind) {
    case "add": {
      const { stroke } = edit;
      if (page.strokes.some(s => s.id === stroke.id)) return page;
      const item = { ...stroke, dx: 0, dy: 0, placement: stroke.id, transform: null };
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
    case "move":
      return projectPlacement(page, edit.moves, (s, { dx, dy, placement }) => ({
        ...s,
        dx,
        dy,
        placement,
      }));
    case "transform":
      return projectPlacement(page, edit.transforms, (s, { transform }) => ({ ...s, transform }));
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
        if (!prior || !matches(prior, move)) return;
        inverse.push({
          strokeId: prior.id,
          expected: move.placement,
          expectedTransform: move.expectedTransform,
          dx: prior.dx,
          dy: prior.dy,
          placement: prior.placement,
        });
      }
      return { pageIndex, edit: { kind: "move", moves: inverse }, reverse: edit };
    }
    case "transform": {
      const originals = new Map(page.strokes.map(s => [s.id, s]));
      const transforms: PdfInkTransformEdit[] = [];
      for (const item of edit.transforms) {
        const prior = originals.get(item.strokeId);
        if (!prior || !matches(prior, item)) return;
        transforms.push({
          strokeId: prior.id,
          expected: prior.placement,
          expectedTransform: transformId(item.transform),
          transform: prior.transform ?? null,
        });
      }
      return { pageIndex, edit: { kind: "transform", transforms }, reverse: edit };
    }
  }
}

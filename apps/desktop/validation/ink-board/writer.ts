import { createLasso, adjustSelection } from "../../../../packages/ink/src/index.mjs";
import { eraseBounds } from "../../../../packages/ink/src/canvas.mjs";
import {
  WHITEBOARD_LIMITS,
  whiteboardEditingFields,
  type WhiteboardModelCommand,
} from "@tau/collaboration";
import type { WhiteboardAPI } from "@tau/whiteboard/author";
import type { createWhiteboardBinding } from "@tau/whiteboard/collaboration";
import {
  eraserRadius,
  hit,
  inLasso,
  ink,
  intersects,
  packet,
  type previewPath,
  type as strokeType,
} from "./geometry.mjs";
import { fixedType, fixedContact } from "./fixed.mjs";
import { editableInk } from "./selection";
import { splitOriginal } from "./original.mjs";
import type { Reader } from "./compatibility";
import type { Settings } from "./extension";

type Binding = ReturnType<typeof createWhiteboardBinding>;
type Point = [number, number];
export interface Gesture extends Settings {
  id: string;
  source: string;
  origin: Point;
  rows: number[];
  points: Point[];
  zoom: number;
}
type Draft = { gesture: Gesture; targets?: string[] };
type Pending = { draft: Draft; message: string; volatile: boolean };

type Preview = ReturnType<ReturnType<typeof previewPath>["update"]>;
type Observed = ReturnType<WhiteboardAPI["getSnapshot"]>;
function signature(node: Observed["children"][number]) {
  // 旧笔的样本可能在子段中，重试必须同时核对分段和外观。
  if (node.type === fixedType) return JSON.stringify(node);
  const { x, y, width, height, rotation } = node.geometry;
  const fields = Object.keys(node.data)
    .sort()
    .map(key =>
      key === "tint" || key === "tipWidth" || key === "inkOpacity" ? [key, node.data[key]] : key
    );
  return JSON.stringify([node.id, x, y, width, height, rotation, fields]);
}
function matching(snapshot: Observed, gesture: Gesture, fixedEnabled: boolean) {
  const { mode, zoom, points } = gesture;
  const radius = eraserRadius(mode, zoom, gesture.eraserSize);
  const [left, top, right, bottom] = eraseBounds(points, radius);
  const tap = mode === "lasso" && Math.max(right - left, bottom - top) * zoom <= 3;
  const lasso = mode === "lasso" && !tap ? createLasso(points) : null;
  const result = [];
  let payload = 0;
  for (let i = 0; i < snapshot.children.length; i++) {
    const node = snapshot.children[tap ? snapshot.children.length - 1 - i : i];
    const fixed = fixedEnabled && node.type === fixedType;
    if ((!fixed && node.type !== strokeType) || whiteboardEditingFields(node.style ?? {}).locked)
      continue;
    const { x, y, width, height } = node.geometry;
    if (
      !node.geometry.rotation &&
      (x > right || y > bottom || x + width < left || y + height < top)
    )
      continue;
    if (tap && !fixed) {
      if (hit(node.data, points[0][0] - x, points[0][1] - y)) return [{ node, contact: true }];
      continue;
    }
    const contact = fixed
      ? fixedContact(node, { mode, points, radius, zoom }, tap, lasso)
      : lasso
        ? inLasso(node.data, lasso, x, y, width, height)
        : intersects(
            node.data,
            points.map(([u, v]) => [u - x, v - y]),
            radius,
            zoom,
            mode === "cut"
          );
    if (!contact) continue;
    if (tap) return [{ node, contact: true }];
    // JSON 切口只含 ASCII。密集重叠时不要先给每笔复制一份可能超过整板预算的路径。
    if (typeof contact === "string") {
      payload += contact.length;
      if (payload > WHITEBOARD_LIMITS.documentBytes)
        throw Error("切口总量超过白板预算，请先导出手势");
    }
    result.push({ node, contact });
  }
  return result;
}

// 只保留模型尚未接纳的输入。接纳后的落盘、重试和回放都由原文档客户端负责。
export function createWriter(
  binding: Binding,
  getApi: () => WhiteboardAPI,
  scope: string,
  kib: 32 | 48,
  reader: Reader
) {
  const pageId = binding.page;
  const key = "ink-board:rejected:" + scope;
  const listeners = new Set<() => void>();
  let pending: Pending | null = null;
  try {
    const stored = sessionStorage.getItem(key);
    if (stored) {
      const draft = JSON.parse(stored);
      if (draft?.gesture?.id) pending = { draft, message: "上次输入尚未写入", volatile: false };
    }
  } catch {
    /* 存储受限时仍允许在内存中试写。 */
  }
  function change(value: Pending | null) {
    pending = value;
    for (const listener of listeners) listener();
  }
  function clear() {
    try {
      sessionStorage.removeItem(key);
    } catch {
      /* 原始输入可能只在内存中。 */
    }
    change(null);
  }
  function submit(draft: Draft, retry: boolean, observed?: Observed, live?: Preview) {
    const api = getApi();
    const { gesture } = draft;
    const { id, mode, color, width, source, origin, rows } = gesture;
    const catalog = binding.options.catalog;
    const entry = catalog?.current(strokeType);
    if (
      !entry ||
      entry.access !== "edit" ||
      !catalog?.owns("lab.ink", entry) ||
      binding.board?.extensions?.authorOfType(strokeType) !== "lab.ink" ||
      binding.options.canEditContract?.(entry) === false ||
      binding.page !== pageId ||
      api.readonly ||
      !api.captureSubmission()()
    )
      throw Error("白板不可编辑或页面已变化");
    if (mode === "pen" || mode === "mono" || mode === "high") {
      if (binding.model.readElementIdentity(id, { includeRemoved: true }))
        throw Error("此笔已处理，请勿重复提交");
      const legacy = reader === "a";
      const shape = ink(rows, source, mode, mode === "high" ? 5 : color, width, reader, live);
      const body = packet(shape.stroke, legacy, shape);
      const [first, ...rest] = legacy ? [body] : splitOriginal(body, kib);
      const commands: WhiteboardModelCommand[] = [
        {
          type: "create",
          id,
          contractId: entry.id,
          parent: { kind: "page", id: pageId },
          geometry: {
            x: origin[0] + shape.left,
            y: origin[1] + shape.top,
            width: shape.width,
            height: shape.height,
            rotation: 0,
          },
          data: { ink: first },
        },
      ];
      rest.forEach((part, i) =>
        commands.push({ type: "set_data", id, patch: { ["part-" + i]: part } })
      );
      binding.submit(commands, id);
      return;
    }
    const current = api.getSnapshot();
    const hits = matching(observed ?? current, gesture, reader === "current");
    // 落笔后到达的笔不能被旧手势圈选或擦除。目标消失、移动或锁定时整次作废。
    const targets = mode === "lasso" ? [] : hits.map(({ node }) => signature(node)).sort();
    if (observed && current !== observed) {
      draft.targets = targets;
      const latest = new Map(current.children.map(node => [node.id, node]));
      if (
        current.pageId !== observed.pageId ||
        hits.some(({ node }) => {
          const next = latest.get(node.id);
          return (
            !next ||
            whiteboardEditingFields(next.style ?? {}).locked ||
            signature(next) !== signature(node) ||
            (node.type !== fixedType &&
              Object.keys(node.data).some(key => node.data[key] !== next.data[key]))
          );
        })
      )
        throw Error("编辑期间目标已变化，请保留原手势");
    }
    const ids = hits.map(({ node }) => node.id);
    if (mode === "lasso") {
      const tool = api.activeTool;
      const prior = gesture.selection;
      const existing = prior
        ? new Set(
            current.children
              .filter(
                node =>
                  (node.type === strokeType || (reader === "current" && node.type === fixedType)) &&
                  !whiteboardEditingFields(node.style ?? {}).locked
              )
              .map(node => node.id)
          )
        : null;
      const next = prior
        ? Array.from(
            adjustSelection(
              prior.ids.filter(id => existing?.has(id)),
              ids,
              prior.action
            )
          )
        : ids;
      queueMicrotask(() => {
        if (
          api.activeTool === tool &&
          !api.readonly &&
          binding.page === pageId &&
          api.setActiveTool("tau.select")
        )
          api.select(next);
      });
      return;
    }
    if (mode !== "cut" && mode !== "remove") throw Error("未知的编辑手势");
    if (
      retry &&
      (!draft.targets ||
        targets.length !== draft.targets.length ||
        targets.some((key, index) => key !== draft.targets?.[index]))
    )
      throw Error("编辑目标已变化，已阻止重放");
    draft.targets = targets;
    if (!ids.length) return;
    if (hits.some(({ node }) => !editableInk(binding, node))) throw Error("目标笔迹契约已变化");
    if (mode === "remove") {
      api.submit([{ type: "remove_nodes", ids }], { historyGroup: id });
      return;
    }
    const commands: WhiteboardModelCommand[] = hits.map(({ node, contact }) => ({
      type: "set_data",
      id: node.id,
      patch: { ["cut-" + id]: contact },
    }));
    binding.submit(commands, id);
  }

  function apply(draft: Draft, retry: boolean, observed?: Observed, live?: Preview) {
    try {
      submit(draft, retry, observed, live);
      if (retry) clear();
    } catch (error) {
      if (draft.gesture.mode === "lasso") throw error;
      let volatile = false;
      try {
        sessionStorage.setItem(key, JSON.stringify(draft));
      } catch {
        volatile = true;
      }
      change({ draft, message: String(error), volatile });
    }
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => pending,
    commit(gesture: Gesture, observed?: Observed, live?: Preview) {
      if (pending) throw Error("请先处理尚未写入的输入");
      apply({ gesture }, false, observed, live);
    },
    retry() {
      if (pending) apply(pending.draft, true);
    },
    discard() {
      if (pending && window.confirm("确定放弃尚未写入的手势？")) clear();
    },
    download() {
      if (!pending) return;
      const file = new Blob([JSON.stringify(pending.draft)], { type: "application/json" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(file);
      link.download = "ink-gesture-" + pending.draft.gesture.id + ".json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    },
  };
}
export type InkWriter = ReturnType<typeof createWriter>;

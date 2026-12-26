import { useSyncExternalStore } from "react";
import { createStore, type StoreApi } from "zustand/vanilla";
import type Board from "../../../Board";
import { TEXT_COLORS, TEXT_TONES, resolveTextStyle } from "../../../constants";
import type { MindThemeStyle } from "../../../constants/mind-themes";
import { DEFAULT_ARROW_COLOR_ID } from "../../../constants/theme-colors";
import { colorOf } from "../../../ink/preferences";
import type { GeometryElement, RichTextElement } from "../../../plugins";
import {
  COLUMN_COLOR_OPTIONS,
  type ArrowElement,
  type BoardElement,
  type ColumnElement,
  type FrameElement,
} from "../../../types";
import { framePaint, geometryPaint } from "../../../utils/drawingColor";
import type { MindLayoutId } from "../../../utils/mind-layout";

export type TouchSubPanel =
  | "style"
  | "endpoints"
  | "more"
  | "align"
  | "mind-layout"
  | "mind-theme"
  | null;

export interface MindPreviewBaseline {
  rootId: string;
  layout: MindLayoutId;
  themeId: string;
  themeStyle: MindThemeStyle;
  dirty: boolean;
}

export interface TouchSelectionStoreState {
  multi: boolean;
  panel: TouchSubPanel;
  docked: boolean;
  mindBaseline: MindPreviewBaseline | null;
  setMulti(multi: boolean): void;
  setPanel(panel: TouchSubPanel): void;
  togglePanel(panel: Exclude<TouchSubPanel, null>): void;
  setDocked(docked: boolean): void;
  setMindBaseline(baseline: MindPreviewBaseline | null): void;
}

const STORES = new WeakMap<Board, StoreApi<TouchSelectionStoreState>>();

export function touchSelectionStoreOf(board: Board): StoreApi<TouchSelectionStoreState> {
  let store = STORES.get(board);
  if (!store) {
    store = createStore<TouchSelectionStoreState>((set, get) => ({
      multi: false,
      panel: null,
      docked: false,
      mindBaseline: null,
      setMulti: multi => {
        board.additiveSelection = multi;
        set({ multi });
      },
      setPanel: panel => set({ panel }),
      togglePanel: next => set({ panel: get().panel === next ? null : next }),
      setDocked: docked => set({ docked }),
      setMindBaseline: mindBaseline => set({ mindBaseline }),
    }));
    STORES.set(board, store);
  }
  return store;
}

export function useTouchSelectionStore<T>(
  board: Board,
  selector: (state: TouchSelectionStoreState) => T
): T {
  const store = touchSelectionStoreOf(board);
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getState()),
    () => selector(store.getState())
  );
}

export function elementAccentSwatch(
  board: Board,
  elements: BoardElement[],
  isDark: boolean
): string | undefined {
  if (elements.length !== 1) return undefined;
  const el = elements[0];
  if (el.type === "geometry") {
    const p = geometryPaint(el as GeometryElement, isDark);
    return p.fill && p.fill !== "none" && p.fill !== "transparent"
      ? p.fill
      : p.stroke && p.stroke !== "transparent" && p.stroke !== "currentColor"
        ? p.stroke
        : "var(--tau-ink-1)";
  }
  if (el.type === "richtext") {
    const style = resolveTextStyle(el as RichTextElement);
    const tone = TEXT_TONES.find(item => item.value === style.tone);
    return tone ? tone.solid : style.variant === "plain" ? TEXT_COLORS.surface : "var(--tau-ink-3)";
  }
  if (el.type === "arrow") {
    const id = (el as ArrowElement).themeColorId || DEFAULT_ARROW_COLOR_ID;
    return colorOf(id, isDark);
  }
  if (el.type === "handwrite") {
    const ink = board.document?.ink;
    const targets = ink?.model.selected(new Set([el.id])) ?? [];
    if (targets.length) return colorOf(targets[0].view.color, isDark);
  }
  if (el.type === "frame") {
    return framePaint(el as FrameElement, isDark).borderColor;
  }
  if (el.type === "column") {
    return COLUMN_COLOR_OPTIONS.find(o => o.value === (el as ColumnElement).color)?.token;
  }
  return undefined;
}

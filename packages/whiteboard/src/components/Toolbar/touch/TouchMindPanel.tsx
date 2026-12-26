import { useEffect, useMemo, useRef, useState } from "react";
import { useMemoizedFn } from "ahooks";
import { produce } from "immer";
import { Checkbox } from "@tau/ui";
import { attributeOption } from "../../../attribute-labels";
import { useAttributeI18n, type AttributeTranslate } from "../../../attributes-i18n";
import { BOARD_TO_CONTAINER } from "../../../constants";
import {
  MIND_PALETTES,
  MIND_THEME_STYLES,
  getPaletteById,
  type MindThemeStyle,
} from "../../../constants/mind-themes";
import { useBoard } from "../../../hooks";
import { useMindMode, useMindThemePreviewStore } from "../../../hooks/useMindTheme";
import { useWhiteboardI18n } from "../../../i18n";
import { ViewPortTransforms } from "../../../transforms";
import type { MindNodeElement, ViewPort } from "../../../types";
import { BoardUtil, MindThemeUtil, MindUtil, PathUtil } from "../../../utils";
import { resolveMindLayoutId, type MindLayoutId } from "../../../utils/mind-layout";
import LayoutThumbnail from "../../AttributeSetter/MindMapSetter/LayoutThumbnail";
import ThemeThumbnail from "../../AttributeSetter/MindMapSetter/ThemeThumbnail";
import { touchSelectionStoreOf } from "./touchSelectionState";

const LAYOUT_OPTIONS = (ta: AttributeTranslate): Array<{ value: MindLayoutId; label: string }> => [
  { value: "mind", label: ta("attributes.layout.mind") },
  { value: "logic", label: ta("attributes.layout.logic") },
  { value: "org", label: ta("attributes.layout.org") },
  { value: "tree", label: ta("attributes.layout.tree") },
];

export interface MindPreviewActions {
  dirty: boolean;
  revert(): void;
  apply(): void;
}

export function TouchMindPanel({
  element,
  tab,
  compact,
  docked,
  bindActions,
}: {
  element: MindNodeElement;
  tab: "mind-layout" | "mind-theme";
  compact: boolean;
  docked: boolean;
  bindActions?: (actions: MindPreviewActions | null) => void;
}) {
  const board = useBoard();
  const { t: ta } = useAttributeI18n();
  const { t } = useWhiteboardI18n();
  const mode = useMindMode();
  const setPreview = useMindThemePreviewStore(s => s.setPreview);
  const setLayoutPreview = useMindThemePreviewStore(s => s.setLayoutPreview);

  const root = useMemo(() => MindUtil.getRoot(board, element), [board, element]);
  const rootId = root?.id ?? "";
  const themePreview = useMindThemePreviewStore(s => (rootId ? s.previews[rootId] : undefined));
  const layoutPreview = useMindThemePreviewStore(s => (rootId ? s.layouts[rootId] : undefined));

  const actualTheme = MindThemeUtil.getThemeOf(root);
  const actualPalette = getPaletteById(actualTheme.themeId).id;
  const actualStyle = MindThemeUtil.resolveStyle(actualTheme.themeStyle);
  const actualLayout = resolveMindLayoutId(root?.layout);

  const effectiveLayout = layoutPreview?.layout ?? actualLayout;
  const effectiveThemeId = themePreview ? getPaletteById(themePreview.themeId).id : actualPalette;
  const effectiveStyle = themePreview
    ? MindThemeUtil.resolveStyle(themePreview.themeStyle)
    : actualStyle;
  const dirty = Boolean(rootId && (themePreview || layoutPreview));

  const [asDefault, setAsDefault] = useState(false);
  const asDefaultRef = useRef(asDefault);
  asDefaultRef.current = asDefault;

  const commitCurrent = useMemoizedFn(() => {
    if (!rootId) return;
    const state = board.mindThemePreviewStore.getState();
    const pendingTheme = state.previews[rootId];
    const pendingLayout = state.layouts[rootId];
    if (!pendingTheme && !pendingLayout) return;

    setPreview(rootId, null);
    setLayoutPreview(rootId, null);

    const latestRoot = BoardUtil.getElementById(board, rootId) as MindNodeElement | null;
    if (!latestRoot || board.readonly) return;
    const rootPath = PathUtil.getPathByElement(board, latestRoot);
    if (!rootPath) return;

    const curTheme = MindThemeUtil.getThemeOf(latestRoot);
    const basePalette = getPaletteById(curTheme.themeId).id;
    const baseStyle = MindThemeUtil.resolveStyle(curTheme.themeStyle);
    const baseLayout = resolveMindLayoutId(latestRoot.layout);

    const nextThemeId = pendingTheme ? getPaletteById(pendingTheme.themeId).id : basePalette;
    const nextStyle = pendingTheme
      ? MindThemeUtil.resolveStyle(pendingTheme.themeStyle)
      : baseStyle;
    const nextLayout = pendingLayout ? pendingLayout.layout : baseLayout;

    const layoutChanged = nextLayout !== baseLayout;
    const themeChanged = nextThemeId !== basePalette || nextStyle !== baseStyle;
    if (!layoutChanged && !themeChanged) return;

    const updated = produce(latestRoot, draft => {
      draft.themeId = nextThemeId;
      draft.themeStyle = nextStyle;
      draft.layout = nextLayout;
    });
    const nextRoot = layoutChanged ? MindUtil.layout(updated) : updated;
    const ops = BoardUtil.diffNode(latestRoot, nextRoot, rootPath);
    BoardUtil.normalizeOperations(ops);
    if (ops.length) board.apply(ops);
    if (asDefaultRef.current) {
      MindThemeUtil.saveDefault(nextThemeId, nextStyle, nextLayout);
    }
  });

  const revertCurrent = useMemoizedFn(() => {
    if (!rootId) return;
    setPreview(rootId, null);
    setLayoutPreview(rootId, null);
  });

  useEffect(() => {
    const store = touchSelectionStoreOf(board);
    store.getState().setMindBaseline(
      rootId
        ? {
            rootId,
            layout: actualLayout,
            themeId: actualPalette,
            themeStyle: actualStyle,
            dirty,
          }
        : null
    );
    bindActions?.({
      dirty,
      revert: revertCurrent,
      apply: () => {
        commitCurrent();
        if (!docked) store.getState().setPanel(null);
      },
    });
    return () => {
      bindActions?.(null);
    };
  }, [
    actualLayout,
    actualPalette,
    actualStyle,
    bindActions,
    board,
    commitCurrent,
    dirty,
    docked,
    revertCurrent,
    rootId,
  ]);

  useEffect(() => {
    return () => {
      if (!rootId) return;
      commitCurrent();
      touchSelectionStoreOf(board).getState().setMindBaseline(null);
    };
  }, [board, commitCurrent, rootId]);

  // 手机底部半屏面板展开或切换导图布局时，按面板真实顶边自动上移视口，关闭时平滑归位
  const panOriginRef = useRef<{ rootId: string; before: ViewPort; after: ViewPort } | null>(null);

  useEffect(() => {
    return () => {
      const record = panOriginRef.current;
      panOriginRef.current = null;
      if (!record) return;
      const cur = board.viewPort;
      if (
        Math.abs(cur.minX - record.after.minX) < 1 &&
        Math.abs(cur.minY - record.after.minY) < 1
      ) {
        void ViewPortTransforms.animateToViewport(board, cur, record.before, 220);
      }
    };
  }, [board]);

  useEffect(() => {
    if (docked || !compact || !rootId) return;
    const raf = window.requestAnimationFrame(() => {
      const currentRoot = BoardUtil.getElementById(board, rootId) as MindNodeElement | null;
      const container = BOARD_TO_CONTAINER.get(board);
      if (!container || !currentRoot) return;

      const preview = board.mindThemePreviewStore.getState().layouts[rootId];
      let bounds = board.getBounds(currentRoot);
      if (preview && preview.nodes.size > 0) {
        let minX = Infinity,
          minY = Infinity,
          maxX = -Infinity,
          maxY = -Infinity;
        for (const node of preview.nodes.values()) {
          minX = Math.min(minX, node.x);
          minY = Math.min(minY, node.y);
          maxX = Math.max(maxX, node.x + node.width);
          maxY = Math.max(maxY, node.y + node.height);
        }
        if (Number.isFinite(minX)) bounds = { minX, minY, maxX, maxY };
      }
      if (!bounds) return;

      const ch = container.clientHeight;
      const cw = container.clientWidth;
      const cRect = container.getBoundingClientRect();
      const pRect = container
        .querySelector<HTMLElement>(".touch-subpanel")
        ?.getBoundingClientRect();
      const panelTop = pRect && pRect.height > 0 ? pRect.top - cRect.top : Math.max(180, ch - 468);
      const safeBottom = panelTop - 16;
      const safeTop = 64;
      if (safeBottom <= safeTop + 40) return;

      const cur = board.viewPort;
      const scale = cur.width > 0 && cw > 0 ? cw / cur.width : cur.zoom;
      const treeTop = (bounds.minY - cur.minY) * scale;
      const treeBottom = (bounds.maxY - cur.minY) * scale;
      const availH = safeBottom - safeTop;
      const treeH = treeBottom - treeTop;

      let shiftPx = 0;
      if (treeH <= availH) {
        if (treeBottom > safeBottom) {
          shiftPx = treeBottom - safeBottom;
        } else if (treeTop < safeTop) {
          shiftPx = treeTop - safeTop;
        }
      } else {
        const focusNode = preview?.nodes.get(element.id) ?? element;
        const focusTop = (focusNode.y - cur.minY) * scale;
        const focusBottom = (focusNode.y + focusNode.height - cur.minY) * scale;
        if (focusBottom > safeBottom || focusTop < safeTop) {
          shiftPx = (focusTop + focusBottom) / 2 - (safeTop + safeBottom) / 2;
        }
      }

      if (Math.abs(shiftPx) < 10) return;
      const origin =
        panOriginRef.current && panOriginRef.current.rootId === rootId
          ? panOriginRef.current.before
          : cur;
      const after: ViewPort = { ...cur, minY: cur.minY + shiftPx / scale };
      panOriginRef.current = { rootId, before: origin, after };
      void ViewPortTransforms.animateToViewport(board, cur, after, 220);
    });
    return () => window.cancelAnimationFrame(raf);
  }, [board, compact, docked, effectiveLayout, element, rootId, tab]);

  if (!root) return null;

  const pickLayout = (nextLayout: MindLayoutId) => {
    setLayoutPreview(
      root.id,
      nextLayout === actualLayout ? null : MindUtil.previewLayout(root, nextLayout)
    );
  };

  const pickTheme = (patch: { themeId?: string; themeStyle?: MindThemeStyle }) => {
    const nextThemeId = patch.themeId ?? effectiveThemeId;
    const nextStyle = patch.themeStyle ?? effectiveStyle;
    if (nextThemeId === actualPalette && nextStyle === actualStyle) {
      setPreview(root.id, null);
    } else {
      setPreview(root.id, { themeId: nextThemeId, themeStyle: nextStyle });
    }
  };

  if (tab === "mind-layout") {
    return (
      <div className="touch-panel-section">
        <div className="touch-section-head">
          <span>{ta("attributes.layout")}</span>
          {dirty && (
            <button type="button" className="touch-inline-link" onClick={revertCurrent}>
              {t("touch.revertPreview")}
            </button>
          )}
        </div>
        <div className="touch-grid-2">
          {LAYOUT_OPTIONS(ta).map(opt => {
            const on = effectiveLayout === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={on}
                onClick={() => pickLayout(opt.value)}
                className="touch-thumb-card"
              >
                <LayoutThumbnail
                  layout={opt.value}
                  themeId={effectiveThemeId}
                  themeStyle={effectiveStyle}
                  mode={mode}
                />
                <span className="truncate">{opt.label}</span>
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="touch-panel-section">
        <div className="touch-section-head">
          <span>{ta("attributes.themeStyle")}</span>
          {dirty && (
            <button type="button" className="touch-inline-link" onClick={revertCurrent}>
              {t("touch.revertPreview")}
            </button>
          )}
        </div>
        <div className="touch-seg-bar">
          {MIND_THEME_STYLES.map(opt => (
            <button
              key={opt.value}
              type="button"
              aria-pressed={effectiveStyle === opt.value}
              onClick={() => pickTheme({ themeStyle: opt.value })}
              className="touch-seg-btn"
            >
              {attributeOption("mindStyle", opt.value, opt.label, ta)}
            </button>
          ))}
        </div>
      </div>

      <div className="touch-panel-section">
        <div className="touch-section-head">
          <span>{ta("attributes.palette")}</span>
          <span>
            {attributeOption(
              "mindPalette",
              effectiveThemeId,
              getPaletteById(effectiveThemeId).label,
              ta
            )}
          </span>
        </div>
        <div className={compact && !docked ? "touch-grid-4" : "touch-grid-2"}>
          {MIND_PALETTES.map(palette => {
            const on = palette.id === effectiveThemeId;
            return (
              <button
                key={palette.id}
                type="button"
                aria-pressed={on}
                onClick={() => pickTheme({ themeId: palette.id })}
                className="touch-thumb-card"
              >
                <ThemeThumbnail themeId={palette.id} themeStyle={effectiveStyle} mode={mode} />
                <span className="truncate">
                  {attributeOption("mindPalette", palette.id, palette.label, ta)}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="touch-panel-divider">
        <Checkbox
          label={ta("attributes.mind.default")}
          checked={asDefault}
          onChange={e => {
            const on = e.target.checked;
            setAsDefault(on);
            if (on) {
              MindThemeUtil.saveDefault(effectiveThemeId, effectiveStyle, effectiveLayout);
            }
          }}
        />
      </div>
    </>
  );
}

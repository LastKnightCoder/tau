import {
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignHorizontalDistributeCenter,
  AlignStartHorizontal,
  AlignStartVertical,
  AlignVerticalDistributeCenter,
  ArrowDown,
  ArrowUp,
  BringToFront,
  ChevronsDownUp,
  ChevronsUpDown,
  ClipboardPaste,
  Copy,
  ExternalLink,
  FilePlus,
  FileSearch,
  FlipHorizontal2,
  FlipVertical2,
  Group,
  Link2,
  Lock,
  LockOpen,
  MoveHorizontal,
  MoveVertical,
  Network,
  Palette,
  RotateCcw,
  Scan,
  SendToBack,
  Sparkles,
  Trash2,
  Ungroup,
  Unlink,
} from "lucide-react";
import { produce } from "immer";
import { useAttributeI18n } from "../../../attributes-i18n";
import { useBoard, usePageSketch } from "../../../hooks";
import { useWhiteboardI18n } from "../../../i18n";
import type { BoardElement, ColumnElement, FrameElement, MindNodeElement } from "../../../types";
import {
  BoardUtil,
  ColumnUtil,
  FrameUtil,
  MindUtil,
  PathUtil,
  alignElements,
  canMatchSize,
  commitElementChanges,
  distributeElements,
  getArrangeTargets,
  getLockTargets,
  isElementLocked,
  matchElementsSize,
  type AlignKind,
} from "../../../utils";
import {
  buildSketchOps,
  getSketchTargets,
  patchSketch,
  resolveSketch,
} from "../../../utils/sketch";
import { touchSelectionStoreOf } from "./touchSelectionState";

const ALIGN_ITEMS: readonly {
  kind: AlignKind;
  labelKey: string;
  Icon: typeof AlignStartVertical;
}[] = [
  { kind: "left", labelKey: "menus.edit.alignLeft", Icon: AlignStartVertical },
  { kind: "hcenter", labelKey: "menus.edit.alignHCenter", Icon: AlignCenterVertical },
  { kind: "right", labelKey: "menus.edit.alignRight", Icon: AlignEndVertical },
  { kind: "top", labelKey: "menus.edit.alignTop", Icon: AlignStartHorizontal },
  { kind: "vcenter", labelKey: "menus.edit.alignVCenter", Icon: AlignCenterHorizontal },
  { kind: "bottom", labelKey: "menus.edit.alignBottom", Icon: AlignEndHorizontal },
];

export function TouchAlignPanel({ elements }: { elements: BoardElement[] }) {
  const board = useBoard();
  const { t } = useWhiteboardI18n();
  const { t: ta } = useAttributeI18n();
  const targets = getArrangeTargets(board, elements);
  const canAlign = targets.length > 1;
  const canDistribute = targets.length >= 3;
  const canMatch = canMatchSize(targets);

  return (
    <>
      <div className="touch-panel-section">
        <div className="touch-section-head">
          <span>{ta("attributes.align")}</span>
        </div>
        <div className="touch-grid-3">
          {ALIGN_ITEMS.map(({ kind, labelKey, Icon }) => (
            <button
              key={kind}
              type="button"
              disabled={!canAlign}
              className="touch-grid-tile"
              onClick={() => {
                const moved = alignElements(board, targets, kind);
                if (moved.length) commitElementChanges(board, moved, targets);
              }}
            >
              <Icon size={17} />
              <span className="truncate">{t(labelKey as "menus.edit.alignLeft")}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="touch-panel-section">
        <div className="touch-section-head">
          <span>{t("menus.edit.distributeAndSize")}</span>
        </div>
        <div className="touch-grid-2">
          <button
            type="button"
            disabled={!canDistribute}
            className="touch-grid-tile"
            onClick={() => {
              const moved = distributeElements(board, targets, "horizontal");
              if (moved.length) commitElementChanges(board, moved, targets);
            }}
          >
            <AlignHorizontalDistributeCenter size={17} />
            <span>{ta("attributes.distribute.horizontal")}</span>
          </button>
          <button
            type="button"
            disabled={!canDistribute}
            className="touch-grid-tile"
            onClick={() => {
              const moved = distributeElements(board, targets, "vertical");
              if (moved.length) commitElementChanges(board, moved, targets);
            }}
          >
            <AlignVerticalDistributeCenter size={17} />
            <span>{ta("attributes.distribute.vertical")}</span>
          </button>
          <button
            type="button"
            disabled={!canMatch}
            className="touch-grid-tile"
            onClick={() => {
              const resized = matchElementsSize(targets, "width");
              if (resized.length) commitElementChanges(board, resized, targets);
            }}
          >
            <MoveHorizontal size={17} />
            <span>{t("menus.edit.matchWidth")}</span>
          </button>
          <button
            type="button"
            disabled={!canMatch}
            className="touch-grid-tile"
            onClick={() => {
              const resized = matchElementsSize(targets, "height");
              if (resized.length) commitElementChanges(board, resized, targets);
            }}
          >
            <MoveVertical size={17} />
            <span>{t("menus.edit.matchHeight")}</span>
          </button>
        </div>
      </div>
    </>
  );
}

export function TouchMorePanel({
  elements,
  onClose,
}: {
  elements: BoardElement[];
  onClose(): void;
}) {
  const board = useBoard();
  const { t } = useWhiteboardI18n();
  const { t: ta } = useAttributeI18n();
  const pageSketch = usePageSketch();
  const runtime = board.extensions;
  if (!runtime || !elements.length) return null;

  const store = touchSelectionStoreOf(board);
  const first = elements[0];
  const single = elements.length === 1;
  const allMind = elements.every(el => el.type === "mind-node");
  const exec = (cmd: string, closeAfter = false) => {
    if (!runtime.isCommandEnabled(cmd)) return;
    void runtime.execute(cmd);
    if (closeAfter) onClose();
  };

  if (allMind) {
    const mindNode = first as MindNodeElement;
    const isRoot = single && MindUtil.isRoot(mindNode);
    const root = MindUtil.getRoot(board, mindNode);
    const sketchTargets = root ? [root] : [];
    const sketchOn =
      sketchTargets.length > 0 &&
      resolveSketch(pageSketch, sketchTargets[0], undefined, runtime.supportsSketch("mind-node"))
        .enabled;

    const relayoutMind = () => {
      if (!root) return;
      const rootPath = PathUtil.getPathByElement(board, root);
      if (!rootPath) return;
      const next = MindUtil.layout(root);
      const ops = BoardUtil.diffNode(root, next, rootPath);
      BoardUtil.normalizeOperations(ops);
      if (ops.length) board.apply(ops);
    };

    return (
      <>
        {!isRoot && (
          <div className="touch-panel-section">
            <div className="touch-section-head">
              <span>
                {ta("attributes.layout")} & {ta("attributes.palette")}
              </span>
            </div>
            <div className="touch-grid-2">
              <button
                type="button"
                className="touch-grid-tile"
                onClick={() => store.getState().setPanel("mind-layout")}
              >
                <Network size={17} />
                <span>{t("touch.mindLayout")}</span>
              </button>
              <button
                type="button"
                className="touch-grid-tile"
                onClick={() => store.getState().setPanel("mind-theme")}
              >
                <Palette size={17} />
                <span>{t("touch.mindTheme")}</span>
              </button>
            </div>
          </div>
        )}

        <div className="touch-panel-section">
          <div className="touch-section-head">
            <span>{t("toolbar.mind")}</span>
          </div>
          <div className="touch-grid-3">
            {single && !isRoot && mindNode.children.length > 0 ? (
              <button
                type="button"
                className="touch-grid-tile"
                disabled={!runtime.isCommandEnabled("tau.mind.key.mod-")}
                onClick={() => exec("tau.mind.key.mod-")}
              >
                {MindUtil.isCollapsed(mindNode) ? (
                  <ChevronsUpDown size={17} />
                ) : (
                  <ChevronsDownUp size={17} />
                )}
                <span>
                  {t(MindUtil.isCollapsed(mindNode) ? "menus.mind.expand" : "menus.mind.collapse")}
                </span>
              </button>
            ) : (
              <button
                type="button"
                className="touch-grid-tile"
                disabled={!runtime.isCommandEnabled("tau.mind.key.mod-shift-")}
                onClick={() => exec("tau.mind.key.mod-shift-")}
              >
                <ChevronsUpDown size={17} />
                <span>{t("menus.mind.expandAll")}</span>
              </button>
            )}
            <button
              type="button"
              className="touch-grid-tile"
              disabled={!runtime.isCommandEnabled("tau.mind.key.mod-l")}
              onClick={() => exec("tau.mind.key.mod-l", true)}
            >
              <Link2 size={17} />
              <span>{t("menus.mind.relation")}</span>
            </button>
            <button
              type="button"
              className="touch-grid-tile"
              disabled={!runtime.isCommandEnabled("tau.mind.multi.mod-shift-s")}
              onClick={() => exec("tau.mind.multi.mod-shift-s", true)}
            >
              <Group size={17} />
              <span>{t("menus.mind.summary")}</span>
            </button>
            <button
              type="button"
              className="touch-grid-tile"
              disabled={!runtime.isCommandEnabled("tau.mind.multi.mod-shift-b")}
              onClick={() => exec("tau.mind.multi.mod-shift-b", true)}
            >
              <Scan size={17} />
              <span>{t("menus.mind.boundary")}</span>
            </button>
            <button
              type="button"
              aria-pressed={sketchOn}
              className="touch-grid-tile"
              onClick={() => {
                if (!root) return;
                const ops = buildSketchOps(board, [root], el => ({
                  sketch: patchSketch(el.sketch, { mode: sketchOn ? "normal" : "sketch" }),
                }));
                if (ops.length) board.apply(ops);
              }}
            >
              <Sparkles size={17} />
              <span>{ta("attributes.sketch.mode.sketch")}</span>
            </button>
            <button type="button" className="touch-grid-tile" onClick={relayoutMind}>
              <RotateCcw size={17} />
              <span>{t("menus.mind.relayout")}</span>
            </button>
          </div>
        </div>

        {single && (
          <div className="touch-panel-section">
            <div className="touch-section-head">
              <span>{ta("attributes.note")}</span>
            </div>
            <div className="touch-row-list">
              {mindNode.contentId ? (
                <>
                  <button
                    type="button"
                    className="touch-row-action"
                    onClick={() => {
                      board.emit("tau.note.open", mindNode.contentId, mindNode.contentTitle);
                      onClose();
                    }}
                  >
                    <ExternalLink size={16} />
                    <span>{ta("attributes.note.open")}</span>
                  </button>
                  <button
                    type="button"
                    className="touch-row-action"
                    onClick={() => {
                      board.emit("tau.mind.select-note", mindNode.id);
                      onClose();
                    }}
                  >
                    <FileSearch size={16} />
                    <span>{ta("attributes.note.replace")}</span>
                  </button>
                  <button
                    type="button"
                    className="touch-row-action is-danger"
                    onClick={() => {
                      board.emit("tau.mind.confirm-unlink-note", mindNode.id);
                      onClose();
                    }}
                  >
                    <Unlink size={16} />
                    <span>{ta("attributes.note.unlink")}</span>
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="touch-row-action"
                    onClick={() => {
                      board.emit("tau.mind.create-note", mindNode.id);
                      onClose();
                    }}
                  >
                    <FilePlus size={16} />
                    <span>{ta("attributes.note.create")}</span>
                  </button>
                  <button
                    type="button"
                    className="touch-row-action"
                    onClick={() => {
                      board.emit("tau.mind.select-note", mindNode.id);
                      onClose();
                    }}
                  >
                    <FileSearch size={16} />
                    <span>{ta("attributes.note.select")}</span>
                  </button>
                </>
              )}
            </div>
          </div>
        )}

        <div className="touch-row-list">
          {single && runtime.isCommandEnabled("tau.mind.key.mod-d") && (
            <button
              type="button"
              className="touch-row-action"
              onClick={() => exec("tau.mind.key.mod-d", true)}
            >
              <Copy size={16} />
              <span>{t("menus.edit.duplicate")}</span>
            </button>
          )}
          {isRoot && runtime.isCommandEnabled("tau.selection.toggle-lock") && (
            <button
              type="button"
              className="touch-row-action"
              onClick={() => exec("tau.selection.toggle-lock", true)}
            >
              <Lock size={16} />
              <span>{t("menus.edit.lock")}</span>
            </button>
          )}
          <button
            type="button"
            className="touch-row-action is-danger"
            onClick={() => exec(single ? "tau.mind.key.delete" : "tau.selection.delete", true)}
          >
            <Trash2 size={16} />
            <span>{t("menus.clipboard.deleteSelected")}</span>
          </button>
        </div>
      </>
    );
  }

  const lockTargets = getLockTargets(board, elements);
  const allLocked = lockTargets.length > 0 && lockTargets.every(isElementLocked);
  const canUngroup = runtime.isCommandEnabled("tau.selection.ungroup");
  const canGroup = runtime.isCommandEnabled("tau.selection.group");
  const canFlipH = runtime.isCommandEnabled("tau.arrange.flip-horizontal");
  const canFlipV = runtime.isCommandEnabled("tau.arrange.flip-vertical");
  const sketchTargets = getSketchTargets(board, elements);

  return (
    <>
      <div className="touch-panel-section">
        <div className="touch-section-head">
          <span>{t("touch.layerOrder")}</span>
        </div>
        <div className="touch-grid-4">
          <button
            type="button"
            className="touch-grid-tile"
            disabled={!runtime.isCommandEnabled("tau.arrange.order-top")}
            onClick={() => exec("tau.arrange.order-top")}
          >
            <BringToFront size={16} />
            <span>{t("touch.toFront")}</span>
          </button>
          <button
            type="button"
            className="touch-grid-tile"
            disabled={!runtime.isCommandEnabled("tau.arrange.order-up")}
            onClick={() => exec("tau.arrange.order-up")}
          >
            <ArrowUp size={16} />
            <span>{t("touch.moveUp")}</span>
          </button>
          <button
            type="button"
            className="touch-grid-tile"
            disabled={!runtime.isCommandEnabled("tau.arrange.order-down")}
            onClick={() => exec("tau.arrange.order-down")}
          >
            <ArrowDown size={16} />
            <span>{t("touch.moveDown")}</span>
          </button>
          <button
            type="button"
            className="touch-grid-tile"
            disabled={!runtime.isCommandEnabled("tau.arrange.order-bottom")}
            onClick={() => exec("tau.arrange.order-bottom")}
          >
            <SendToBack size={16} />
            <span>{t("touch.toBack")}</span>
          </button>
        </div>
      </div>

      {(canFlipH || canFlipV) && (
        <div className="touch-panel-section">
          <div className="touch-section-head">
            <span>{t("touch.flipAndEdit")}</span>
          </div>
          <div className="touch-grid-2">
            <button
              type="button"
              className="touch-grid-tile"
              disabled={!canFlipH}
              onClick={() => exec("tau.arrange.flip-horizontal")}
            >
              <FlipHorizontal2 size={16} />
              <span>{t("menus.edit.flipHorizontal")}</span>
            </button>
            <button
              type="button"
              className="touch-grid-tile"
              disabled={!canFlipV}
              onClick={() => exec("tau.arrange.flip-vertical")}
            >
              <FlipVertical2 size={16} />
              <span>{t("menus.edit.flipVertical")}</span>
            </button>
          </div>
        </div>
      )}

      <div className="touch-row-list">
        {runtime.isCommandEnabled("tau.clipboard.duplicate") && (
          <button
            type="button"
            className="touch-row-action"
            onClick={() => exec("tau.clipboard.duplicate", true)}
          >
            <Copy size={16} />
            <span>{t("menus.edit.duplicate")}</span>
          </button>
        )}
        {canUngroup && (
          <button
            type="button"
            className="touch-row-action"
            onClick={() => exec("tau.selection.ungroup", true)}
          >
            <Ungroup size={16} />
            <span>{t("menus.edit.ungroup")}</span>
          </button>
        )}
        {!canUngroup && canGroup && (
          <button
            type="button"
            className="touch-row-action"
            onClick={() => exec("tau.selection.group", true)}
          >
            <Group size={16} />
            <span>{t("menus.edit.group")}</span>
          </button>
        )}
        {runtime.isCommandEnabled("tau.selection.toggle-lock") && (
          <button
            type="button"
            className="touch-row-action"
            onClick={() => exec("tau.selection.toggle-lock", true)}
          >
            {allLocked ? <LockOpen size={16} /> : <Lock size={16} />}
            <span>{t(allLocked ? "menus.edit.unlock" : "menus.edit.lock")}</span>
          </button>
        )}
        {runtime.isCommandEnabled("tau.style.copy") && (
          <button
            type="button"
            className="touch-row-action"
            onClick={() => exec("tau.style.copy", true)}
          >
            <Palette size={16} />
            <span>{t("menus.edit.copyStyle")}</span>
          </button>
        )}
        {runtime.isCommandEnabled("tau.style.paste") && (
          <button
            type="button"
            className="touch-row-action"
            onClick={() => exec("tau.style.paste", true)}
          >
            <ClipboardPaste size={16} />
            <span>{t("menus.edit.pasteStyle")}</span>
          </button>
        )}
        {single && first.type === "frame" && (
          <>
            <button
              type="button"
              className="touch-row-action"
              onClick={() => {
                const frame = first as FrameElement;
                const b = FrameUtil.calculateFrameFitBounds(board, frame);
                commitElementChanges(
                  board,
                  [
                    produce(frame, d => {
                      d.x = b.x;
                      d.y = b.y;
                      d.width = b.width;
                      d.height = b.height;
                    }),
                  ],
                  [frame]
                );
                onClose();
              }}
            >
              <Scan size={16} />
              <span>{ta("attributes.fit")}</span>
            </button>
            <button
              type="button"
              className="touch-row-action"
              onClick={() => {
                FrameUtil.unwrapFrame(board, first as FrameElement);
                onClose();
              }}
            >
              <Ungroup size={16} />
              <span>{ta("attributes.frame.dissolve")}</span>
            </button>
          </>
        )}
        {single && first.type === "column" && (
          <>
            <button
              type="button"
              className="touch-row-action"
              onClick={() => {
                ColumnUtil.toggleCollapsed(board, first as ColumnElement);
                onClose();
              }}
            >
              {(first as ColumnElement).collapsed ? (
                <ChevronsUpDown size={16} />
              ) : (
                <ChevronsDownUp size={16} />
              )}
              <span>
                {ta(
                  (first as ColumnElement).collapsed ? "attributes.expand" : "attributes.collapse"
                )}
              </span>
            </button>
            <button
              type="button"
              className="touch-row-action"
              onClick={() => {
                ColumnUtil.dissolveColumn(board, first as ColumnElement);
                runtime.api.select([]);
                onClose();
              }}
            >
              <Ungroup size={16} />
              <span>{ta("attributes.column.dissolve")}</span>
            </button>
          </>
        )}
        {sketchTargets.length > 0 && (
          <button
            type="button"
            className="touch-row-action"
            onClick={() => {
              const allSketch = sketchTargets.every(
                el =>
                  resolveSketch(pageSketch, el, undefined, runtime.supportsSketch(el.type)).enabled
              );
              const ops = buildSketchOps(board, sketchTargets, el => ({
                sketch: patchSketch(el.sketch, { mode: allSketch ? "normal" : "sketch" }),
              }));
              if (ops.length) board.apply(ops);
            }}
          >
            <Sparkles size={16} />
            <span>{ta("attributes.sketch.mode.sketch")}</span>
          </button>
        )}
        {runtime.isCommandEnabled("tau.selection.delete") && (
          <button
            type="button"
            className="touch-row-action is-danger"
            onClick={() => exec("tau.selection.delete", true)}
          >
            <Trash2 size={16} />
            <span>{t("menus.clipboard.deleteSelected")}</span>
          </button>
        )}
      </div>
    </>
  );
}

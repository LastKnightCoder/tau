import React, {
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useInsertionEffect,
  memo,
} from "react";
import { useReadOnly } from "slate-react";
import { Maximize2, Minimize2, PanelTopClose, PanelTopOpen } from "lucide-react";
import { createPortal } from "react-dom";
import { ReactEditor, useSlateStatic } from "slate-react";
import { Transforms } from "slate";
import { ChromeBar, ChromeButton } from "@tau/whiteboard";
import { AddParagraph, useIsLastElement, type ElementRenderProps } from "@tau/editor/api";
import { useMemoizedFn } from "ahooks";
import { BoardCanvas } from "@/features/whiteboards/components/BoardCanvas";
import { DesktopEditorOverlayDismiss } from "@/services/editorOverlayDismiss";
import { whiteboardEmbedPageId } from "@/entity/whiteboard-refs";
import type { ContentEntityTarget } from "@tau/db-schema/content-identities";
import type { WhiteboardElement } from "../../types";
import { useWhiteboardEmbedI18n } from "../../i18n";

type IWhiteboardProps = ElementRenderProps<WhiteboardElement>;

const Whiteboard: React.FC<React.PropsWithChildren<IWhiteboardProps>> = memo(props => {
  const { attributes, children, element } = props;
  const readOnly = useReadOnly();
  const editor = useSlateStatic();
  const resizeStartYRef = useRef(0);
  const startHeightRef = useRef(0);
  const isLast = useIsLastElement(element);

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isPresenting, setIsPresenting] = useState(false);
  const [canvasHost] = useState(() => {
    const host = document.createElement("div");
    host.className = "h-full w-full";
    return host;
  });
  const inlineRef = useRef<HTMLDivElement>(null);
  const fullscreenRef = useRef<HTMLDivElement>(null);
  const { height } = element;
  const toolbarCollapsed = Boolean(element.toolbarCollapsed);
  const rawPageId = whiteboardEmbedPageId(element);
  const embeddedPageId =
    typeof rawPageId === "number" && Number.isSafeInteger(rawPageId) && rawPageId > 0
      ? rawPageId
      : undefined;
  const target: ContentEntityTarget | undefined = element.entityRef ?? embeddedPageId;
  const hasTarget = target !== undefined;

  useLayoutEffect(() => {
    const container = isFullscreen ? fullscreenRef.current : inlineRef.current;
    if (container && canvasHost.parentNode !== container) container.appendChild(canvasHost);
  }, [canvasHost, isFullscreen, hasTarget]);
  // Activity 隐藏会停驻布局 effect；稳定容器只在真正卸载时移除。
  useInsertionEffect(() => () => canvasHost.remove(), [canvasHost]);

  const toggleFullscreen = useMemoizedFn(() => {
    setIsFullscreen(prev => !prev);
  });

  const exitFullscreen = useMemoizedFn(() => {
    setIsFullscreen(false);
  });

  const toggleToolbar = useMemoizedFn(() => {
    if (readOnly) return;

    try {
      const path = ReactEditor.findPath(editor, element);
      Transforms.setNodes(editor, { toolbarCollapsed: !toolbarCollapsed }, { at: path });
    } catch (error) {
      console.error("切换白板工具栏状态失败:", error);
    }
  });

  const updateWhiteboardHeight = useMemoizedFn((nextHeight: number) => {
    if (readOnly) return;

    try {
      const path = ReactEditor.findPath(editor, element);
      Transforms.setNodes(editor, { height: nextHeight }, { at: path });
    } catch (error) {
      console.error("更新白板高度失败:", error);
    }
  });

  const handleResizeMove = useMemoizedFn((e: MouseEvent) => {
    const deltaY = e.clientY - resizeStartYRef.current;
    const newHeight = Math.max(200, Math.min(800, startHeightRef.current + deltaY));
    updateWhiteboardHeight(newHeight);
  });

  const handleResizeEnd = useMemoizedFn(() => {
    document.removeEventListener("mousemove", handleResizeMove);
    document.removeEventListener("mouseup", handleResizeEnd);
  });

  const handleResizeStart = useMemoizedFn((e: React.MouseEvent) => {
    if (readOnly) return;
    e.preventDefault();
    resizeStartYRef.current = e.clientY;
    startHeightRef.current = height;

    document.addEventListener("mousemove", handleResizeMove);
    document.addEventListener("mouseup", handleResizeEnd);
  });

  useEffect(() => {
    return () => {
      document.removeEventListener("mousemove", handleResizeMove);
      document.removeEventListener("mouseup", handleResizeEnd);
    };
  }, [handleResizeMove, handleResizeEnd]);

  const missingFallback = (
    <div className="flex h-full w-full items-center justify-center">
      <p className="text-ink-3 text-sm">
        <MissingWhiteboard />
      </p>
    </div>
  );

  if (target === undefined) {
    return (
      <div className="relative">
        <div {...attributes} contentEditable={false}>
          <div className="flex w-full items-center justify-center" style={{ height }}>
            {missingFallback}
          </div>
          {children}
          {!(readOnly && isLast) && <AddParagraph element={element} />}
        </div>
      </div>
    );
  }

  return (
    <div className="relative">
      <div {...attributes} contentEditable={false}>
        <div className="border-line-1 relative my-[0.625em] w-full overflow-hidden rounded-[0.5em] border border-solid">
          <div ref={inlineRef} className="relative w-full overflow-hidden" style={{ height }} />
        </div>
        {children}
        {createPortal(
          <div className="relative h-full w-full" contentEditable={false}>
            <BoardCanvas
              id={target}
              standalone={false}
              readonly={readOnly}
              showToolbar={isFullscreen ? undefined : toolbarCollapsed ? false : undefined}
              showStatusBar={isFullscreen ? true : !toolbarCollapsed}
              toolbarRightInset={isFullscreen ? undefined : 92}
              onPresentationModeChange={setIsPresenting}
              errorFallback={missingFallback}
            />
            {!readOnly && !isFullscreen && !isPresenting && (
              <div
                className="absolute bottom-0 left-0 z-10 flex h-[10px] w-full cursor-row-resize items-center justify-center"
                onMouseDown={handleResizeStart}
              >
                <div className="bg-line-1 h-[0.25em] w-[2em] rounded-[1em]" />
              </div>
            )}
            {!isPresenting && (
              <EmbedCornerControls
                fullscreen={isFullscreen}
                readOnly={readOnly}
                toolbarCollapsed={toolbarCollapsed}
                onToggleToolbar={toggleToolbar}
                onToggleFullscreen={toggleFullscreen}
              />
            )}
          </div>,
          canvasHost
        )}
        <DesktopEditorOverlayDismiss open={isFullscreen} onDismiss={exitFullscreen} />
        {isFullscreen &&
          createPortal(
            <div
              className="fixed inset-0 z-[1000] flex items-center justify-center bg-[rgba(0,0,0,0.5)]"
              onClick={exitFullscreen}
            >
              <div
                ref={fullscreenRef}
                className="bg-page relative h-[90%] w-[90%] overflow-hidden rounded-[0.5em]"
                onClick={e => e.stopPropagation()}
              />
            </div>,
            document.body
          )}
        {!(readOnly && isLast) && <AddParagraph element={element} />}
      </div>
    </div>
  );
});

function MissingWhiteboard() {
  const { t } = useWhiteboardEmbedI18n();
  return t("missing");
}

function EmbedCornerControls({
  fullscreen,
  readOnly,
  toolbarCollapsed,
  onToggleToolbar,
  onToggleFullscreen,
}: {
  fullscreen: boolean;
  readOnly: boolean;
  toolbarCollapsed: boolean;
  onToggleToolbar: () => void;
  onToggleFullscreen: () => void;
}) {
  const { t } = useWhiteboardEmbedI18n();
  return (
    <ChromeBar className="top-3 right-3 z-10">
      {!fullscreen && !readOnly && (
        <ChromeButton
          label={t(toolbarCollapsed ? "toolbar.expand" : "toolbar.collapse")}
          active={!toolbarCollapsed}
          onClick={onToggleToolbar}
        >
          {toolbarCollapsed ? (
            <PanelTopOpen strokeWidth={1.75} />
          ) : (
            <PanelTopClose strokeWidth={1.75} />
          )}
        </ChromeButton>
      )}
      <ChromeButton
        label={t(fullscreen ? "fullscreen.exit" : "fullscreen.enter")}
        onClick={onToggleFullscreen}
      >
        {fullscreen ? <Minimize2 strokeWidth={1.75} /> : <Maximize2 strokeWidth={1.75} />}
      </ChromeButton>
    </ChromeBar>
  );
}

export default Whiteboard;

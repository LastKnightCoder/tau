import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMemoizedFn } from "ahooks";
import { cn } from "@tau/ui";
import { ChromeBar, ChromeGap, ToolbarContext } from "../../chrome";
import { useActiveTool, useBoard } from "../../hooks";
import usePresentationState from "../../hooks/usePresentationState";
import { HANDWRITE_TOOL_ID } from "../../constants/tools";
import PointerModeButton from "./PointerModeButton";
import ExtensionTools from "./ExtensionTools";

/** tau 命名空间工具直接上工具栏；第三方工具收进「扩展工具」菜单 */
const isTauTool = (id: string) => id.startsWith("tau.");

interface IndicatorState {
  left: number;
  width: number;
  opacity: number;
}

type ToolbarProps = {
  compact?: boolean;
  more?: React.ReactNode;
  loadingInk?: boolean;
  rightInset?: number;
};

const HIDDEN_INDICATOR: IndicatorState = { left: 0, width: 0, opacity: 0 };

/**
 * 画布顶部工具栏：激活工具由滑动指示块（accent-soft 底块）标注，
 * 按钮本体只改文字色（ChromeButton 经 ToolbarContext 感知此语境）。
 */
const Toolbar = memo(({ compact = false, more, loadingInk = false, rightInset }: ToolbarProps) => {
  const board = useBoard();
  const { isPresentationMode } = usePresentationState();
  const activeTool = useActiveTool();
  const barRef = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const [indicator, setIndicator] = useState<IndicatorState>(HIDDEN_INDICATOR);

  const tools = useMemo(() => board.extensions?.tools ?? [], [board.extensions]);
  const barTools = useMemo(() => tools.filter(tool => isTauTool(tool.id)), [tools]);
  const modes = barTools.filter(tool => tool.group === "base");
  const otherTools = barTools.filter(
    tool => tool.group !== "base" && (!compact || tool.id === HANDWRITE_TOOL_ID)
  );
  const hasExternalTools = useMemo(() => tools.some(tool => !isTauTool(tool.id)), [tools]);

  // 切换工具和画框收纳可能在同一提交内，实时读取按钮偏移会强制重排整个画布。
  const positions = useRef(new Map<HTMLElement, IndicatorState>());
  const updateIndicator = useMemoizedFn(() => {
    for (const [button, next] of positions.current) {
      const active = isTauTool(activeTool)
        ? button.dataset.toolId === activeTool
        : button.hasAttribute("data-extension-tools-entry");
      if (active) {
        setIndicator(prev =>
          prev.left === next.left && prev.width === next.width && prev.opacity ? prev : next
        );
        return;
      }
    }
    setIndicator(prev => (prev.opacity ? { ...prev, opacity: 0 } : prev));
  });
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const buttons = bar.querySelectorAll<HTMLElement>(
      "[data-tool-id], [data-extension-tools-entry]"
    );
    const cache = positions.current;
    const measure = () => {
      for (const button of buttons)
        cache.set(button, { left: button.offsetLeft, width: button.offsetWidth, opacity: 1 });
      updateIndicator();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    buttons.forEach(button => observer.observe(button));
    return () => {
      observer.disconnect();
      cache.clear();
    };
  }, [isPresentationMode, tools, updateIndicator, compact]);
  useLayoutEffect(updateIndicator, [activeTool, updateIndicator]);

  // 首次定位不带过渡：首帧之后（rAF）再让指示块进入过渡态
  useEffect(() => {
    const raf = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  if (isPresentationMode) return null;
  return (
    <ToolbarContext value={true}>
      <ChromeBar
        ref={barRef}
        className={cn(
          "top-3",
          rightInset != null
            ? "mx-auto w-fit overflow-x-auto [scrollbar-width:none]"
            : "left-1/2 -translate-x-1/2"
        )}
        style={
          rightInset != null
            ? { left: 12, right: rightInset, maxWidth: `calc(100% - ${rightInset + 12}px)` }
            : undefined
        }
      >
        <span
          aria-hidden
          className={cn(
            "bg-accent-soft pointer-events-none absolute top-1 h-[30px] rounded-[8px]",
            ready &&
              "ease-tau-out transition-[left,width,opacity] duration-[180ms] motion-reduce:transition-opacity"
          )}
          style={{ left: indicator.left, width: indicator.width, opacity: indicator.opacity }}
        />
        {modes.length > 0 && (
          <span className="inline-flex shrink-0 inert:opacity-50" inert={loadingInk}>
            <PointerModeButton modes={modes} activeTool={activeTool} />
          </span>
        )}
        {modes.length > 0 && otherTools.length > 0 && <ChromeGap />}
        {otherTools.map((tool, index) => (
          <Fragment key={tool.id}>
            {index > 0 && otherTools[index - 1].group !== tool.group && <ChromeGap />}
            <span
              data-tool-id={tool.id}
              inert={loadingInk && tool.id !== HANDWRITE_TOOL_ID}
              className="relative z-[1] inline-flex shrink-0 inert:opacity-50"
            >
              {tool.component ? (
                <tool.component run={payload => board.extensions?.runTool(tool, payload)} />
              ) : null}
            </span>
          </Fragment>
        ))}
        {more}
        {!compact && hasExternalTools && (
          <>
            <ChromeGap />
            <span className="inline-flex shrink-0 inert:opacity-50" inert={loadingInk}>
              <ExtensionTools />
            </span>
          </>
        )}
      </ChromeBar>
    </ToolbarContext>
  );
});
export default Toolbar;

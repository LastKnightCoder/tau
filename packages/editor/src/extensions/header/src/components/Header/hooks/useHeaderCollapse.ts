import { useEffect, useRef, useState } from "react";
import { type Editor, Node, type Path, Transforms } from "slate";
import { ReactEditor } from "slate-react";
import { useMemoizedFn } from "ahooks";
import { getCommandElementPath } from "@tau/editor/api";
import { headerSectionEnd } from "../../../operations";
import type { HeaderElement } from "../../../types";

interface UseHeaderCollapseParams {
  editor: Editor;
  element: HeaderElement;
  disabled?: boolean;
  readOnly?: boolean;
}

const useHeaderCollapse = ({
  editor,
  element,
  disabled = false,
  readOnly = false,
}: UseHeaderCollapseParams) => {
  const { level } = element;
  const [viewCollapsed, setViewCollapsed] = useState<boolean>();
  const collapsed =
    !disabled && (readOnly ? (viewCollapsed ?? !!element.collapsed) : !!element.collapsed);
  useEffect(() => setViewCollapsed(undefined), [element.collapsed, readOnly]);

  // Store references to hidden nodes for cleanup
  const hiddenNodesRef = useRef<Array<HTMLElement>>([]);
  // 上一次生效的折叠状态：挂载时为 null。展开动画只在「折叠 → 展开」时播放，
  // 否则挂载时会给整节写上内联样式，压过宿主对这些块的样式（如聚焦模式的 opacity）
  const appliedRef = useRef<boolean | null>(null);

  const getCurrentPath = useMemoizedFn((): Path | null => {
    try {
      return ReactEditor.findPath(editor, element);
    } catch (e) {
      return null;
    }
  });

  const setCollapsed = useMemoizedFn((collapsed: boolean) => {
    if (disabled) return;
    if (readOnly) {
      setViewCollapsed(collapsed);
      return;
    }
    const currentPath = getCommandElementPath(editor, { element });
    if (!currentPath) return;
    Transforms.setNodes(editor, { collapsed }, { at: currentPath });
  });

  // Toggle collapse/expand state
  const toggleCollapse = useMemoizedFn((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setCollapsed(!collapsed);
  });

  const getDomNodesToToggle = useMemoizedFn(() => {
    const domNodes: HTMLElement[] = [];
    const path = getCurrentPath();
    if (!path) return { domNodes };

    try {
      const { children } = Node.parent(editor, path);
      const index = path[path.length - 1];
      const end = headerSectionEnd(children, index, level);
      for (let i = index + 1; i < end; i++) {
        try {
          const domNode = ReactEditor.toDOMNode(editor, children[i]);
          if (domNode instanceof HTMLElement) domNodes.push(domNode);
        } catch {
          // 节点可能还没有挂载。
        }
      }
    } catch (e) {
      console.error("Header node processing failed:", e);
    }

    return { domNodes };
  });

  useEffect(() => {
    return () => {
      // Reset all node styles on component unmount
      hiddenNodesRef.current.forEach(node => {
        if (node) {
          node.style.display = "";
          node.style.height = "";
          node.style.opacity = "";
          node.style.overflow = "";
          node.style.transition = "";
          node.style.marginTop = "";
          node.style.marginBottom = "";
          node.style.paddingTop = "";
          node.style.paddingBottom = "";
        }
      });
      hiddenNodesRef.current = [];
    };
  }, []);

  // Apply collapse/expand effects
  useEffect(() => {
    const timers: ReturnType<typeof setTimeout>[] = [];
    const previous = appliedRef.current;
    appliedRef.current = collapsed;
    if (previous === collapsed || (previous === null && !collapsed)) return;
    const { domNodes } = getDomNodesToToggle();

    // Apply collapse/expand effects to all nodes in the section
    domNodes.forEach(domNode => {
      // Save node reference
      hiddenNodesRef.current.push(domNode);

      // Smooth transition effects
      if (collapsed) {
        // Collapse process
        // 1. Record current height
        domNode.style.height = `${domNode.offsetHeight}px`;
        // 2. Force reflow
        void domNode.offsetHeight;
        // 3. Set transition effect and shrink to 0
        domNode.style.height = "0";
        domNode.style.opacity = "0";
        domNode.style.overflow = "hidden";
        domNode.style.transition = "height 0.25s ease, opacity 0.25s ease";
        domNode.style.marginTop = "0";
        domNode.style.marginBottom = "0";
        domNode.style.paddingTop = "0";
        domNode.style.paddingBottom = "0";

        // 4. Set display:none after transition completes
        timers.push(
          setTimeout(() => {
            domNode.style.display = "none";
          }, 250)
        );
      } else {
        // Expand process
        // 1. Initialize with 0 height but visible
        domNode.style.height = "0";
        domNode.style.opacity = "0";
        domNode.style.display = "";
        domNode.style.overflow = "hidden";
        domNode.style.transition = "height 0.25s ease, opacity 0.25s ease";

        // 2. Force reflow
        void domNode.offsetHeight;

        // 3. Restore all styles
        domNode.style.height = "";
        domNode.style.opacity = "1";
        domNode.style.marginTop = "";
        domNode.style.marginBottom = "";
        domNode.style.paddingTop = "";
        domNode.style.paddingBottom = "";

        // 4. Clean up styles after transition completes
        timers.push(
          setTimeout(() => {
            domNode.style.overflow = "";
            domNode.style.transition = "";
            domNode.style.height = "";
            // opacity 也要清：残留的内联值会一直压着外部样式
            domNode.style.opacity = "";
          }, 250)
        );
      }
    });
    return () => timers.forEach(clearTimeout);
  }, [collapsed, getDomNodesToToggle]);

  return {
    collapsed,
    toggleCollapse,
  };
};

export default useHeaderCollapse;

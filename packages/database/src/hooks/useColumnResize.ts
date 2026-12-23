import { useState, useEffect } from "react";
import { useMemoizedFn } from "ahooks";

function useColumnResize(
  viewId: number | null,
  onResize: (columnId: string, width: number) => void
) {
  const [resizing, setResizing] = useState<{
    columnId: string;
    startX: number;
    startWidth: number;
    viewId: number | null;
  } | null>(null);
  const [preview, setPreview] = useState<{ columnId: string; width: number } | null>(null);

  const startResize = useMemoizedFn((columnId: string, startX: number, startWidth: number) => {
    setResizing({ columnId, startX, startWidth, viewId });
    setPreview(null);
  });
  const commit = useMemoizedFn(onResize);

  useEffect(() => {
    if (!resizing) return;
    const { columnId, startX, startWidth } = resizing;
    const clear = () => {
      setResizing(null);
      setPreview(null);
    };
    if (resizing.viewId !== viewId) {
      clear();
      return;
    }

    // 拖动只预览，避免每个鼠标事件都重算投影并提交表和视图。
    let width = startWidth;
    const move = (event: MouseEvent) => {
      const next = Math.max(50, startWidth + event.clientX - startX);
      if (width === next) return;
      width = next;
      setPreview({ columnId, width });
    };
    const finish = () => {
      clear();
      if (width !== startWidth) {
        commit(columnId, width);
        width = startWidth;
      }
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", finish);
    window.addEventListener("blur", finish);
    return () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", finish);
      window.removeEventListener("blur", finish);
    };
  }, [resizing, viewId, commit]);

  return {
    isResizing: !!resizing,
    startResize,
    resizePreview: resizing?.viewId === viewId ? preview : null,
  };
}

export default useColumnResize;

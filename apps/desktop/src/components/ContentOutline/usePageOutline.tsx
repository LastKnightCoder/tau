import { create } from "zustand";
import { persist } from "zustand/middleware";
import { usePageMarginOutlineFits } from "@/hooks/usePageMargin";
import { getPageGridStyle } from "@/utils/pageMargin";
import { PageOutline, type PageOutlineContent } from "./PageOutline";

const STORAGE_KEY = "tau-page-outline";

/** 只记住主动收起的选择。窗口宽度、专注模式和标题栏显隐都不改写它。 */
const useOutlinePreferences = create(
  persist<{ collapsed: boolean }>(() => ({ collapsed: false }), { name: STORAGE_KEY })
);

window.addEventListener("storage", event => {
  if (event.key === STORAGE_KEY) void useOutlinePreferences.persist.rehydrate();
});

export function usePageOutline({ enabled, ...content }: PageOutlineContent & { enabled: boolean }) {
  const collapsed = useOutlinePreferences(state => state.collapsed);
  const fits = usePageMarginOutlineFits(content.scrollEl);
  const visible = enabled && content.headers.length > 0;
  const mode = !fits ? "compact" : collapsed ? "collapsed" : "expanded";
  return {
    gridStyle: getPageGridStyle(visible && mode === "expanded"),
    outline: visible && (
      <PageOutline
        {...content}
        mode={mode}
        onToggle={() => useOutlinePreferences.setState({ collapsed: !collapsed })}
      />
    ),
  };
}

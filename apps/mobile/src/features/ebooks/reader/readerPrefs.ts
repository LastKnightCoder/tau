import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { EbookTypographyPrefs } from "@tau/epub-engine";
import type { BookHighlightColor, BookMarkupStyle } from "../../../services/ebooks";

export type ReaderLeftTab = "toc" | "annotations" | "bookmarks" | "related";
export type ReaderRightTab = "note" | "ai";

export const DEFAULT_MOBILE_TYPOGRAPHY: EbookTypographyPrefs = {
  flow: "paginated",
  spread: true,
  pageTheme: "paper",
  fontFamily: "serif",
  fontSize: 16,
  lineHeight: 1.75,
  paragraphSpacing: 0.75,
  columnWidth: "medium",
  justify: true,
};

interface MobileEbookReaderPrefsState {
  typography: EbookTypographyPrefs;
  continuousHighlight: boolean;
  lastColor: BookHighlightColor;
  lastStyle: BookMarkupStyle;
  marginOpen: boolean;
  leftTab: ReaderLeftTab;
  rightTab: ReaderRightTab;
  aiIncludeAnnotations: boolean;
  showTabletRailInReader: boolean;
  patchTypography: (patch: Partial<EbookTypographyPrefs>) => void;
  resetTypography: () => void;
  setContinuousHighlight: (enabled: boolean) => void;
  toggleContinuousHighlight: () => void;
  setLastColor: (color: BookHighlightColor) => void;
  setLastStyle: (style: BookMarkupStyle) => void;
  setMarginOpen: (open: boolean) => void;
  toggleMarginOpen: () => void;
  setLeftTab: (tab: ReaderLeftTab) => void;
  setRightTab: (tab: ReaderRightTab) => void;
  toggleAiIncludeAnnotations: () => void;
  toggleTabletRailInReader: () => void;
}

export const useMobileEbookPrefs = create<MobileEbookReaderPrefsState>()(
  persist(
    set => ({
      typography: { ...DEFAULT_MOBILE_TYPOGRAPHY },
      continuousHighlight: false,
      lastColor: "yellow",
      lastStyle: "highlight",
      marginOpen: false,
      leftTab: "toc",
      rightTab: "note",
      aiIncludeAnnotations: true,
      showTabletRailInReader: false,
      patchTypography: patch => set(state => ({ typography: { ...state.typography, ...patch } })),
      resetTypography: () => set({ typography: { ...DEFAULT_MOBILE_TYPOGRAPHY } }),
      setContinuousHighlight: continuousHighlight => set({ continuousHighlight }),
      toggleContinuousHighlight: () =>
        set(state => ({ continuousHighlight: !state.continuousHighlight })),
      setLastColor: lastColor => set({ lastColor }),
      setLastStyle: lastStyle => set({ lastStyle }),
      setMarginOpen: marginOpen => set({ marginOpen }),
      toggleMarginOpen: () => set(state => ({ marginOpen: !state.marginOpen })),
      setLeftTab: leftTab => set({ leftTab }),
      setRightTab: rightTab => set({ rightTab }),
      toggleAiIncludeAnnotations: () =>
        set(state => ({ aiIncludeAnnotations: !state.aiIncludeAnnotations })),
      toggleTabletRailInReader: () =>
        set(state => ({ showTabletRailInReader: !state.showTabletRailInReader })),
    }),
    {
      name: "tau-mobile-ebook-prefs-v1",
      partialize: state => ({
        typography: state.typography,
        lastColor: state.lastColor,
        lastStyle: state.lastStyle,
        marginOpen: state.marginOpen,
        aiIncludeAnnotations: state.aiIncludeAnnotations,
        showTabletRailInReader: state.showTabletRailInReader,
      }),
    }
  )
);

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { PageContextValue } from "@embedpdf/react/runtime";
import type { PdfAnnotation } from "@/types";
import { ReaderContext, type ReaderContextValue } from "../../readerContext";
import { MarginColumn } from "../MarginColumn";

vi.mock("@/services/editorKit", () => ({ getDescriptionKit: () => ({}) }));
vi.mock("@/page/PageProvider", () => ({ useOverlayDismiss: () => undefined }));
vi.mock("@tau/editor", () => ({ Editor: () => null }));

function margin(id: number, y: number): PdfAnnotation {
  return {
    id,
    pdfId: 1,
    type: "margin",
    createTime: 0,
    updateTime: 0,
    annotation: {
      id: String(id),
      type: 0,
      pageIndex: 1,
      rect: { origin: { x: 300, y }, size: { width: 0, height: 0 } },
    },
    notes: [
      {
        id: String(id),
        note: [{ type: "paragraph", children: [{ type: "formatted", text: String(id) }] }],
      },
    ],
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

// 页底的批注被折叠后没有可点击的预览，列表跳转是重新编辑它的入口。
it.each([
  { firstHeight: 120, action: "edit" },
  { firstHeight: 30, action: "pin" },
])(
  "跨页跳转等前一条批注测量完，折叠时打开编辑、可见时保留定位（前一条高 $firstHeight）",
  ({ firstHeight, action }) => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const observed: HTMLElement[] = [];
    let measure!: (index: number, height: number) => void;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(notify: (entries: { target: HTMLElement }[]) => void) {
          measure = (index, height) => {
            const target = observed[index];
            Object.defineProperty(target, "offsetHeight", { value: height, configurable: true });
            act(() => notify([{ target }]));
          };
        }
        observe(element: HTMLElement) {
          observed.push(element);
        }
        disconnect() {
          observed.length = 0;
        }
      }
    );
    const actions: [string, number | null][] = [];
    const reader = {
      records: [margin(1, 300), margin(2, 310)],
      pinned: 2,
      pendingMarginJump: true,
      noteTarget: null,
      setPinned: id => {
        actions.push(["pin", id]);
      },
      openNote: note => {
        actions.push(["edit", note.id]);
      },
    } as ReaderContextValue;
    const page = {
      pageIndex: 1,
      frame: { right: 260 },
      transform: { viewHeight: 420, pageToViewRect: <T,>(rect: T) => rect },
    } as PageContextValue;
    try {
      act(() =>
        root.render(
          <ReaderContext.Provider value={reader}>
            <MarginColumn page={page} paper={null} />
          </ReaderContext.Provider>
        )
      );
      measure(1, 40);
      expect(actions).toEqual([]);
      measure(0, firstHeight);
      expect(actions).toEqual([[action, 2]]);
    } finally {
      act(() => root.unmount());
    }
  }
);

import { createStore } from "zustand/vanilla";
import type { CanvasBinding } from "../collaboration/binding";
import type { HandwriteSurface, HandwriteElement } from "../plugins/HandwritePlugin";
import { InkModel } from "./model";
import type { BoardElement, ViewPort } from "../types";
import { getThemeColorById } from "../constants/theme-colors";
import { InkSheet } from "./Sheet";
import { InkLayer } from "./InkLayer";
import { PlacedStroke } from "./Painted";
import type { CutPreview } from "./input";

export interface InkWorkspace {
  model: InkModel;
  surface: HandwriteSurface;
  Layer: typeof InkLayer;
  previewCuts(cuts: CutPreview): void;
  erasing(active: boolean): void;
  sheet(elements: BoardElement[], viewport: ViewPort): React.ReactNode;
  keyDown?: (event: KeyboardEvent) => boolean;
}

export function createInkWorkspace(source: WebAssembly.Module) {
  return (binding: CanvasBinding): InkWorkspace => {
    const model = new InkModel(binding, source);
    const preview = createStore<CutPreview>(() => null);
    const erasing = createStore<boolean>(() => false);
    const eligible = new WeakSet<BoardElement>();
    return {
      erasing: active => erasing.setState(active, true),
      sheet(elements, viewport) {
        const contractId = binding.options.types.handwrite?.contractId;
        if (!contractId || binding.options.catalog?.get(contractId)) return null;
        // 只批绘已由本绑定校验过的内置笔迹。视口变化不应重新读取每笔的协作记录。
        if (
          !elements.every((element): element is HandwriteElement => {
            if (element.contractId !== contractId || element.type !== "handwrite") return false;
            if (eligible.has(element)) return true;
            if (
              element.rotation ||
              element.flipX ||
              element.flipY ||
              element.children?.length ||
              binding.board?.extensions?.unknownElementReason(element)
            )
              return false;
            const view = model.placed(element as HandwriteElement);
            if (!view || !getThemeColorById(view.color)) return false;
            eligible.add(element);
            return true;
          })
        )
          return null;
        return (
          <InkSheet
            elements={elements}
            viewport={viewport}
            surface={this.surface}
            model={model}
            preview={preview}
            erasing={erasing}
          />
        );
      },
      model,
      Layer: InkLayer,
      previewCuts: cuts => preview.setState(cuts, true),
      surface: {
        render(element, dark) {
          const view = model.placed(element);
          if (!view)
            return (
              <rect
                data-ink-unavailable={element.id}
                x={element.x}
                y={element.y}
                width={element.width}
                height={element.height}
                fill="none"
                stroke="var(--tau-danger)"
                strokeDasharray="4 3"
              />
            );
          return (
            <g data-wb-stroke={element.id} transform={`translate(${element.x} ${element.y})`}>
              <PlacedStroke id={element.id} view={view} dark={dark} preview={preview} />
            </g>
          );
        },
        hit(element, x, y) {
          const view = model.placed(element);
          return !!view && model.hit(view, x, y);
        },
      },
    };
  };
}

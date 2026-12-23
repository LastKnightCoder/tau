import { createStore } from "zustand/vanilla";
import type { CanvasBinding } from "../collaboration/binding";
import type { HandwriteSurface } from "../plugins/HandwritePlugin";
import { InkModel } from "./model";
import { InkLayer } from "./InkLayer";
import { PlacedStroke } from "./Painted";
import type { CutPreview } from "./input";

export interface InkWorkspace {
  model: InkModel;
  surface: HandwriteSurface;
  Layer: typeof InkLayer;
  previewCuts(cuts: CutPreview): void;
  keyDown?: (event: KeyboardEvent) => boolean;
}

export function createInkWorkspace(source: WebAssembly.Module) {
  return (binding: CanvasBinding): InkWorkspace => {
    const model = new InkModel(binding, source);
    const preview = createStore<CutPreview>(() => null);
    return {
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

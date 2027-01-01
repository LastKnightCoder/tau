import { createStore } from "zustand/vanilla";
import type { InkSelectionSource } from "@tau/ink/selection";
import { createInkEngineAsync } from "@tau/ink";
import type { CanvasBinding } from "../collaboration/binding";
import type { HandwriteSurface, HandwriteElement } from "../plugins/HandwritePlugin";
import { InkModel } from "./model";
import type { BoardElement, ViewPort } from "../types";
import { getThemeColorById } from "../constants/theme-colors";
import { InkSheet } from "./Sheet";
import { InkLayer } from "./InkLayer";
import { AwaitingStroke, PlacedStroke, unavailableInk } from "./Painted";
import type { CutPreview, FingerSample } from "./input";

export interface PenSurface {
  element: HTMLElement;
  zoom: number;
  rgb: number;
  alpha: number;
  brush: import("@tau/ink").InkBrush;
  refine: boolean;
  checkShortLine: boolean;
  holdToShape: boolean;
  finger(sample: FingerSample): void;
  contact(active: boolean): void;
  commit(samples: Float32Array, fitted?: boolean): boolean;
}
export type AttachPen = (surface: PenSurface) => () => void;

export interface InkWorkspace {
  attachPen?: AttachPen;
  recognize?: (source: InkSelectionSource) => void;
  model: InkModel;
  dismissPanel?: () => boolean;
  editSelection?: InkModel["change"];
  surface: HandwriteSurface;
  Layer: typeof InkLayer;
  previewCuts(cuts: CutPreview): void;
  erasing(active: boolean): void;
  sheet(elements: BoardElement[], viewport: ViewPort): React.ReactNode;
  keyDown?: (event: KeyboardEvent) => boolean;
}

export async function prepareInkWorkspace(module: WebAssembly.Module) {
  return { module, engine: await createInkEngineAsync(module) };
}

export function createInkWorkspace(
  source: WebAssembly.Module | Awaited<ReturnType<typeof prepareInkWorkspace>>,
  attachPen?: AttachPen
) {
  return (binding: CanvasBinding, recognize?: InkWorkspace["recognize"]): InkWorkspace => {
    const model =
      "engine" in source
        ? new InkModel(binding, source.module, source.engine)
        : new InkModel(binding, source);
    const preview = createStore<CutPreview>(() => null);
    const erasing = createStore<boolean>(() => false);
    const eligible = new WeakSet<BoardElement>();
    return {
      attachPen,
      recognize,
      erasing: active => erasing.setState(active, true),
      sheet(elements, viewport) {
        const contractId = binding.options.types.handwrite?.contractId;
        if (!contractId || binding.options.catalog?.get(contractId)) return null;
        const batch = model.inlineBatch(elements, viewport);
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
            if (batch?.pending.has(element) || model.blocks.waiting(element.id)) return true;
            const view = model.placed(element as HandwriteElement);
            if (!view || !getThemeColorById(view.color)) return false;
            eligible.add(element);
            return true;
          })
        )
          return null;
        return (
          <InkSheet
            batch={batch}
            elements={elements}
            viewport={viewport}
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
          if (model.blocks.waiting(element.id))
            return <AwaitingStroke {...{ model, element, dark, preview }} />;
          const view = model.placed(element);
          if (!view) return unavailableInk(element);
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

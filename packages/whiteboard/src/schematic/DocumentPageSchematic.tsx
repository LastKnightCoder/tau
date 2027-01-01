import { memo, useMemo, type ComponentProps } from "react";
import { whiteboardEditingFields, type WhiteboardElementSnapshot } from "@tau/collaboration";
import type { WhiteboardBindingOptions } from "../collaboration/binding";
import { canvasFields } from "../collaboration/builtins";
import { matchesCanvasContract } from "../collaboration/types";
import type { BoardElement } from "../types";
import { PageSchematic } from "./PageSchematic";

type Props = Pick<ComponentProps<typeof PageSchematic>, "aspect" | "className" | "definitions"> & {
  elements?: readonly (BoardElement | WhiteboardElementSnapshot)[];
  types?: WhiteboardBindingOptions["types"];
  catalog?: WhiteboardBindingOptions["catalog"];
};

// 列表投影和文档页都使用声明的精确契约，缩略图无需挂载画布或激活插件。
export const DocumentPageSchematic = memo(function DocumentPageSchematic({
  elements,
  types,
  catalog,
  ...props
}: Props) {
  const projected = useMemo(() => {
    const project = (node: BoardElement | WhiteboardElementSnapshot): BoardElement => ({
      ...node,
      ...(node.geometry ?? {}),
      ...(node.contractId && node.data
        ? canvasFields(
            { contractId: node.contractId, data: node.data, body: node.body },
            types?.[node.type]
          )
        : {}),
      ...(node.style ? whiteboardEditingFields(node.style) : {}),
      children: node.children?.map(project),
    });
    return elements?.map(project);
  }, [elements, types]);
  return (
    <PageSchematic
      {...props}
      elements={projected}
      isBuiltin={element => matchesCanvasContract(types?.[element.type], element.contractId)}
      resolveDefinition={element => {
        const entry = catalog?.get(element.contractId);
        return entry?.access !== "none" ? entry?.element : undefined;
      }}
    />
  );
});

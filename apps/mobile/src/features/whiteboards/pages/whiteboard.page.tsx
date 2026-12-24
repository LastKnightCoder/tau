/* eslint-disable react-refresh/only-export-components -- 页面声明由宿主 glob 注册。 */
import { lazy, Suspense } from "react";
import {
  createPageSchema,
  definePage,
  paramOneOf,
  paramOptional,
  paramString,
  usePage,
} from "../../../router";
import type { BoardTarget } from "../target";

const BoardPage = lazy(() => import("../WhiteboardPage"));
const schema = createPageSchema({
  kind: paramOneOf("room", "document", "page", "reference", "project"),
  id: paramString(),
  source: paramOptional(paramString()),
});

function BoardScreen() {
  const { params } = usePage<typeof schema.type>();
  const { kind, id, source } = params;
  const target: BoardTarget =
    kind === "reference"
      ? { kind, entity: id, source: source ?? "" }
      : kind === "document" || kind === "room"
        ? { kind, id }
        : { kind, id: Number(id) };
  return (
    <Suspense fallback={null}>
      <BoardPage target={target} />
    </Suspense>
  );
}

export default definePage({
  key: "whiteboard",
  params: schema.schema,
  match: "params",
  getId: p => JSON.stringify([p.kind, p.source, p.id]),
  component: BoardScreen,
});

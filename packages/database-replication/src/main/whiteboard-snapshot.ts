import * as Y from "yjs";
import {
  collectWhiteboardRelations,
  type WhiteboardModel,
  type WhiteboardSnapshot,
  type WhiteboardElementSnapshot,
} from "@tau/collaboration";
import type { WhiteboardDocumentIdentity } from "./whiteboard-types";

const canvasNode = (node: WhiteboardElementSnapshot): unknown => ({
  ...node,
  ...node.geometry,
  children: node.children.map(canvasNode),
});

const utf8 = new TextEncoder();
const comma = utf8.encode(",");
const open = utf8.encode("[");
const close = utf8.encode("]");

function join(parts: Uint8Array[]) {
  const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

/** 仅拼接本地序列化器生成的片段，所有属性名和数据都经过 JSON.stringify 转义。 */
function encodeRecord(record: object, fields: ReadonlyMap<string, Uint8Array[]>) {
  const parts: Uint8Array[] = [];
  for (const [key, value] of Object.entries(record)) {
    const nested = fields.get(key);
    const plain = nested ? undefined : JSON.stringify(value);
    if (!nested && plain === undefined) continue;
    parts.push(utf8.encode((parts.length ? "," : "{") + JSON.stringify(key) + ":" + (plain ?? "")));
    if (nested) parts.push(...nested);
  }
  parts.push(utf8.encode(parts.length ? "}" : "{}"));
  return parts;
}

/** 单个已验证候选内，只为变化的顶层元素生成新的 UTF-8 片段。 */
export class ProjectionCache {
  private readonly snapshotNodes = new WeakMap<WhiteboardElementSnapshot, Uint8Array>();
  private readonly canvasNodes = new WeakMap<WhiteboardElementSnapshot, Uint8Array>();
  private encodeNodes(nodes: readonly WhiteboardElementSnapshot[], canvas: boolean) {
    const cache = canvas ? this.canvasNodes : this.snapshotNodes;
    const parts: Uint8Array[] = [open];
    for (const node of nodes) {
      let bytes = cache.get(node);
      if (!bytes) {
        bytes = utf8.encode(JSON.stringify(canvas ? canvasNode(node) : node));
        cache.set(node, bytes);
      }
      if (parts.length > 1) parts.push(comma);
      parts.push(bytes);
    }
    parts.push(close);
    return parts;
  }
  page(
    page: {
      children: readonly WhiteboardElementSnapshot[];
      recovery: readonly WhiteboardElementSnapshot[];
    },
    canvas: boolean
  ) {
    return encodeRecord(
      page,
      new Map([
        ["children", this.encodeNodes(page.children, canvas)],
        ["recovery", this.encodeNodes(page.recovery, canvas)],
      ])
    );
  }
  snapshot(value: WhiteboardSnapshot) {
    const pages: Uint8Array[] = [open];
    for (const page of value.pages) {
      if (pages.length > 1) pages.push(comma);
      pages.push(...this.page(page, false));
    }
    pages.push(close);
    return join(encodeRecord(value, new Map([["pages", pages]])));
  }
}

export function prepareProjection(
  identity: Pick<WhiteboardDocumentIdentity, "documentId" | "epoch">,
  model: WhiteboardModel,
  revision: number,
  state = Y.encodeStateAsUpdate(model.doc),
  reuse?: {
    snapshot: WhiteboardSnapshot;
    relations: ReturnType<typeof collectWhiteboardRelations>;
    cache: ProjectionCache;
  }
) {
  const snapshot = reuse?.snapshot ?? model.read();
  const visible = new Map(snapshot.pages.map((page, index) => [page.id, { page, index }]));
  const pages = Array.from(model.pages, ([pageId, record]) => {
    const selected = visible.get(pageId);
    const projection = {
      version: 3,
      documentKind: "whiteboard",
      documentId: identity.documentId,
      pageId,
      epoch: identity.epoch,
      revision,
      children: selected?.page.children ?? [],
      recovery: selected?.page.recovery ?? [],
      sketch: selected?.page.sketch,
      presentationSequences: snapshot.presentations ?? [],
    };
    return {
      pageId,
      title: String(record.get("title")),
      index: selected?.index ?? -1,
      data: reuse
        ? join(reuse.cache.page(projection, true))
        : JSON.stringify({
            ...projection,
            children: projection.children.map(canvasNode),
            recovery: projection.recovery.map(canvasNode),
          }),
    };
  });
  return {
    pages,
    title: snapshot.title,
    contracts: JSON.stringify(model.contracts.toJSON()),
    snapshot: reuse ? reuse.cache.snapshot(snapshot) : JSON.stringify(snapshot),
    state,
    relations: reuse?.relations ?? collectWhiteboardRelations(model),
  };
}
type Projection = ReturnType<typeof prepareProjection>;
export type PreparedProjection<T = string | Uint8Array> = Omit<Projection, "snapshot" | "pages"> & {
  snapshot: T;
  pages: (Omit<Projection["pages"][number], "data"> & { data: T })[];
};

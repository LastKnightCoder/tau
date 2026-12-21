import * as Y from "yjs";
import type { JournalDocument } from "@tau/database-replication/main/whiteboard-types";
import type { PreparedProjection } from "@tau/database-replication/main/whiteboard-snapshot";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import {
  assertWhiteboardBudget,
  assertWhiteboardGeometry,
  validateNodeTreeWithContracts,
  type WhiteboardGeometry,
  collectWhiteboardRelations,
  type WhiteboardSnapshot,
} from "@tau/collaboration";
import {
  prepareCandidate,
  prepareValidatedAppend,
  checkpointFacts,
  type AppendInput,
  type PreparedAppend,
} from "./prepare-append";
import {
  IsolatedWhiteboardCandidate,
  reachedWhiteboardByteThreshold,
} from "@tau/collaboration/whiteboard-checkpoint";
import { sqlValue } from "@tau/db-schema/replication";
import { validateContentContractsSync } from "@tau/db-schema/content-contracts-node";
import { checkReplicaEnvelope, type WhiteboardWriteDelta } from "@tau/collaboration/replication";
import { collectBoardResources } from "./resource-references";
import { AppendCheckpointEncoder } from "./append-checkpoint-encoder";
import {
  prepareProjection,
  ProjectionCache,
} from "@tau/database-replication/main/whiteboard-snapshot";

interface Candidate {
  canonical?: string;
  resources?: ReturnType<typeof collectBoardResources>;
  encoder: AppendCheckpointEncoder;
  facts: PreparedAppend["facts"];
  bytes: number;
  cache: ProjectionCache;
  hash: string;
  model: IsolatedWhiteboardCandidate;
  snapshot: WhiteboardSnapshot;
  retained: PreparedAppend["retained"];
  relations: PreparedAppend["projection"]["relations"];
}

const digest = (state: Uint8Array) => createHash("sha256").update(state).digest("hex");

/** 新线程从已验证字节恢复一份私有基线，未确认的输入不能借用其它会话的校验结果。 */
function restoreCandidate(state: Uint8Array, hash: string): Candidate {
  assertWhiteboardBudget({ documentBytes: state.length });
  const model = new IsolatedWhiteboardCandidate(new Y.Doc({ gc: false }));
  try {
    Y.applyUpdate(model.doc, state);
    if (model.doc.store.pendingDs || model.doc.store.pendingStructs)
      throw new Error("MISSING_DEPENDENCIES: 白板检查点缺少先行结构");
    return {
      hash,
      model,
      bytes: state.length,
      snapshot: model.read(),
      relations: collectWhiteboardRelations(model),
      retained: collectWhiteboardRelations(model, true).map(ref => ref.target),
      facts: checkpointFacts(model, state.length),
      cache: new ProjectionCache(),
      encoder: new AppendCheckpointEncoder(),
    };
  } catch (error) {
    model.doc.destroy();
    throw error;
  }
}

function candidateKind(update: Uint8Array) {
  if (!(update instanceof Uint8Array) || update.byteLength > 64 * 1024) return false;
  const { structs } = Y.decodeUpdate(update);
  if (
    structs.every(
      s =>
        s instanceof Y.Item &&
        (s.content instanceof Y.ContentString ||
          (s.content instanceof Y.ContentAny &&
            s.content.arr.every(
              value => value && typeof value === "object" && Object.hasOwn(value, "rotation")
            )))
    )
  )
    return "edit";
  if (
    structs.some(
      s =>
        s instanceof Y.Item &&
        ((Object.is(s.parent, "whiteboard:elements") && s.content instanceof Y.ContentType) ||
          (s.content instanceof Y.ContentAny &&
            s.content.arr.some(
              value => value && typeof value === "object" && Object.hasOwn(value, "rotation")
            )))
    )
  )
    return "elements";
  for (const item of structs) {
    if (!(item instanceof Y.Item) || typeof item.parent !== "string") continue;
    const match = /^node-tree:roots:([^:]+):nodes$/.exec(item.parent);
    if (match) return { rootId: match[1] };
  }
}

/** 只接纳同一个可见元素上的正文字符或顶层几何。替换、删除也要核对原结构的归属。 */
function editElement(candidate: Candidate, update: Uint8Array) {
  const { model, snapshot } = candidate;
  const doc = model.doc;
  const roots = doc.share.size;
  let text: Y.XmlText | undefined, moved: string | undefined;
  let valid = true;
  const observe = (tx: Y.Transaction) => {
    for (const [type, fields] of tx.changed) {
      if (
        type instanceof Y.XmlText &&
        type._item?.parentSub === "content" &&
        !type._item.deleted &&
        (!text || text === type)
      )
        text = type;
      else if (
        type instanceof Y.Map &&
        type.parent === model.elements &&
        fields.size === 1 &&
        fields.has("geometry") &&
        type._item?.parentSub &&
        model.elements.get(type._item.parentSub) === type &&
        (!moved || moved === type._item.parentSub)
      )
        moved = type._item.parentSub;
      else valid = false;
    }
    const check = (client: number, start: number, end: number) => {
      for (let clock = start; clock < end;) {
        const item = Y.getItem(doc.store, Y.createID(client, clock));
        if (
          !(item instanceof Y.Item) ||
          !(
            (text &&
              item.parent === text &&
              item.parentSub === null &&
              item.content instanceof Y.ContentString) ||
            (moved &&
              item.parent === model.elements.get(moved) &&
              item.parentSub === "geometry" &&
              item.content instanceof Y.ContentAny)
          )
        ) {
          valid = false;
          return;
        }
        clock = item.id.clock + item.length;
      }
    };
    for (const [client, end] of tx.afterState) check(client, tx.beforeState.get(client) ?? 0, end);
    for (const [client, ranges] of tx.deleteSet.clients)
      for (const range of ranges) check(client, range.clock, range.clock + range.len);
  };
  doc.on("afterTransaction", observe);
  try {
    Y.applyUpdate(doc, update);
  } finally {
    doc.off("afterTransaction", observe);
  }
  if (
    !valid ||
    (!text && !moved) ||
    doc.share.size !== roots ||
    doc.store.pendingDs ||
    doc.store.pendingStructs
  )
    return;
  const record = text?.parent;
  if (
    text &&
    (!(record instanceof Y.Map) ||
      record.get("content") !== text ||
      !(record.parent instanceof Y.Map))
  )
    return;
  type Elements = WhiteboardSnapshot["pages"][number]["children"];
  const patch = (nodes: Elements): Elements | undefined => {
    for (const [index, node] of nodes.entries()) {
      if (moved && node.id !== moved) continue;
      const body = node.fieldBindings.body;
      if (
        text &&
        !(
          body?.mode === "richtext" &&
          Object.is(doc.share.get(`node-tree:roots:${body.rootId}:nodes`), record?.parent)
        )
      ) {
        if (!moved && node.type === "mind-node" && node.children.length) {
          const children = patch(node.children);
          if (children) return nodes.with(index, { ...node, children });
        }
        continue;
      }
      let next = node;
      if (text) {
        validateNodeTreeWithContracts(
          doc,
          validateContentContractsSync(model.contracts.toJSON()),
          node.fieldBindings.body!.rootId,
          undefined,
          { allowLocalResources: true }
        );
        next = { ...next, body: model.richText(node.id).read() };
      }
      if (moved) {
        const geometry = model.elements.get(moved)?.get("geometry") as WhiteboardGeometry;
        assertWhiteboardGeometry(geometry);
        next = { ...next, geometry: structuredClone(geometry) };
      }
      return nodes.with(index, next);
    }
  };
  for (const page of snapshot.pages) {
    const children = patch(page.children);
    if (!children) continue;
    return {
      snapshot: {
        ...snapshot,
        pages: snapshot.pages.map(p => (p === page ? { ...p, children } : p)),
      },
      bodyOnly: !moved,
    };
  }
}

function confirmBaseline(base: Candidate, state: Uint8Array) {
  if (base.facts.shared || base.canonical) return;
  const current = base.model.validateWithContracts(
    validateContentContractsSync(base.model.contracts.toJSON())
  );
  checkReplicaEnvelope(base.model);
  if (Buffer.from(state.buffer, state.byteOffset, state.byteLength).equals(current))
    base.canonical = Buffer.from(current.buffer, current.byteOffset, current.length).toString(
      "hex"
    );
}

/** 只在 Worker 内持有一份候选。未落盘、失败、换基线均不能把旧候选当作确认状态。 */
export class WhiteboardAppendCandidate {
  private previous?: Candidate;
  private delta?: WhiteboardWriteDelta;
  private beforeHash?: string;

  verifiedEdit(document: JournalDocument, projection: PreparedProjection) {
    if (
      this.previous?.hash !== document.hash ||
      !this.delta ||
      this.beforeHash !== document.projectedHash ||
      document.revision !== document.projectedRevision + 1 ||
      document.state !== projection.state ||
      digest(document.state) !== document.hash
    )
      return;
    return { edit: this.delta, model: this.previous.model };
  }

  prime(state: Uint8Array, hash: string) {
    if (this.previous || digest(state) !== hash) return;
    const candidate = restoreCandidate(state, hash);
    try {
      confirmBaseline(candidate, state);
      candidate.resources = collectBoardResources("", candidate.model.doc);
      candidate.encoder.encode(candidate.model.doc);
      this.previous = candidate;
    } catch (error) {
      candidate.model.doc.destroy();
      throw error;
    }
  }

  async prepare(input: AppendInput): Promise<PreparedAppend> {
    this.delta = undefined;
    const value = await this.advance(input);
    const doc = this.previous?.model.doc;
    if (!doc) throw new Error("白板候选已释放");
    const resources =
      this.previous?.resources ?? collectBoardResources(input.identity.documentId, doc);
    value.resources = doc.share.has("meta")
      ? resources
      : { owner: input.identity.documentId, references: resources.references };
    if (this.previous) this.previous.resources = value.resources;
    return value;
  }

  private async advance(input: AppendInput): Promise<PreparedAppend> {
    let base = this.previous;
    this.previous = undefined;
    try {
      const kind = candidateKind(input.update);
      const hash = base || input.validatedHash ? digest(input.state) : undefined;
      if (base && base.hash !== hash) {
        base.model.doc.destroy();
        base = undefined;
      }
      if (!base && kind && hash && hash === input.validatedHash)
        base = restoreCandidate(input.state, hash);
      let previous = base?.model;
      if (base && kind === "edit") {
        previous = undefined;
        if (input.validatedHash === hash) confirmBaseline(base, input.state);
        const vector = Y.encodeStateVector(base.model.doc);
        const edit = editElement(base, input.update);
        if (edit) {
          const { snapshot, bodyOnly } = edit;
          const state = base.encoder.encode(base.model.doc);
          assertWhiteboardBudget({ documentBytes: state.byteLength });
          const projection = prepareProjection(input.identity, base.model, input.revision, state, {
            snapshot,
            relations: base.relations,
            cache: base.cache,
          });
          // 字符和几何写入不改变保留图，只有越过编码阈值才会改变回收判定。
          const facts =
            reachedWhiteboardByteThreshold(base.bytes) ===
            reachedWhiteboardByteThreshold(state.length)
              ? base.facts
              : checkpointFacts(base.model, state.length);
          const after = base.canonical ? sqlValue(state) : undefined;
          const canonical = after?.kind === "blob" ? after.value : undefined;
          if (base.canonical && after?.kind === "blob" && input.validatedHash === hash) {
            base.resources ??= collectBoardResources(input.identity.documentId, base.model.doc);
            this.beforeHash = base.hash;
            this.delta = {
              before: base.canonical,
              after,
              update: Y.encodeStateAsUpdate(base.model.doc, vector),
              retained: base.retained,
              resources: base.resources.references,
            };
          }
          this.previous = {
            ...base,
            canonical,
            snapshot,
            hash: digest(state),
            facts,
            bytes: state.length,
          };
          return { projection, retained: base.retained, facts, bodyOnly };
        }
      }
      if (base && kind === "elements") {
        previous = undefined;
        const { encoder } = base;
        const state = base.model.tryElementUpdate(input.update, doc => encoder.encode(doc));
        if (state) {
          const snapshot = base.model.read();
          const relations = collectWhiteboardRelations(base.model);
          const retained = collectWhiteboardRelations(base.model, true).map(ref => ref.target);
          const facts = checkpointFacts(base.model, state.length);
          const projection = prepareProjection(input.identity, base.model, input.revision, state, {
            snapshot,
            relations,
            cache: base.cache,
          });
          this.previous = {
            ...base,
            canonical: undefined,
            resources: undefined,
            snapshot,
            relations,
            retained,
            facts,
            hash: digest(state),
            bytes: state.length,
          };
          return { projection, retained, facts, bodyOnly: false };
        }
      }
      const vector = previous && base?.canonical ? Y.encodeStateVector(previous.doc) : undefined;
      let scoped: Awaited<ReturnType<typeof prepareCandidate>> | undefined;
      if (
        base &&
        typeof kind === "object" &&
        base.hash === input.validatedHash &&
        !base.facts.shared
      ) {
        // 尝试会修改线程私有模型。若不能证明范围，必须从原始字节恢复，不能拿它作前值。
        previous = undefined;
        const { encoder } = base;
        const state = await base.model.tryBodyUpdate(
          kind.rootId,
          input.update,
          base.snapshot,
          doc => encoder.encode(doc)
        );
        if (state)
          scoped = {
            model: base.model,
            bodyRoot: kind.rootId,
            result: prepareValidatedAppend(input.identity, input.revision, base.model, state),
          };
      }
      const { model, result, bodyRoot } = scoped ?? (await prepareCandidate(input, previous));
      this.previous = {
        encoder: scoped && base ? base.encoder : new AppendCheckpointEncoder(),
        cache: new ProjectionCache(),
        model,
        facts: result.facts,
        bytes: result.projection.state.length,
        hash: digest(result.projection.state),
        snapshot: model.read(),
        relations: result.projection.relations,
        retained: result.retained,
      };
      // 候选已基于同一前值验证了稳定记录、契约和容量。只复用持有与资源均未改变的单正文增量。
      if (
        bodyRoot &&
        vector &&
        (scoped || previous) &&
        base?.canonical &&
        input.validatedHash === base.hash &&
        !result.facts.shared &&
        isDeepStrictEqual(result.retained, base.retained) &&
        isDeepStrictEqual(result.projection.relations, base.relations)
      ) {
        checkReplicaEnvelope(model);
        const resources = collectBoardResources(input.identity.documentId, model.doc);
        this.previous.resources = resources;
        const after = sqlValue(result.projection.state);
        if (after.kind === "blob") {
          this.previous.canonical = after.value;
          if (isDeepStrictEqual(resources.references, base.resources?.references)) {
            this.beforeHash = base.hash;
            this.delta = {
              before: base.canonical,
              after,
              update: Y.encodeStateAsUpdate(model.doc, vector),
              retained: result.retained,
              resources: resources.references,
            };
          }
        }
      }
      return result;
    } finally {
      if (this.previous?.model !== base?.model) base?.model.doc.destroy();
    }
  }
}

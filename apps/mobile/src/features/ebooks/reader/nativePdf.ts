import { invoke } from "@tauri-apps/api/core";
import {
  BrowserImageEncoder,
  LocalEngine,
  type Transport,
  type WorkerRequest,
  type WorkerResponse,
} from "@embedpdf/engine/portable";
import {
  EngineError,
  EngineErrorCode,
  serializeError,
  type WorkerResultPayload,
  type Annotation,
  type AnnotationRef,
  type DocumentSecurityProbeInfo,
} from "@embedpdf/engine-core/runtime";
import { assertContentWriteContext } from "../../../services/content-write-context";
import {
  closeBeforeLibraryReplacement,
  runLibraryRequest,
} from "../../../services/database-runtime";
import type { NativePdfSource } from "../../../services/ebooks";
import {
  geometryOf,
  pageInfo,
  pageRef,
  readText,
  renderPage,
  searchPages,
  type PdfCall,
  type Size,
  type NativeOverlay,
} from "./nativePdfPage";

interface Info {
  id: string;
  pageCount: number;
  title: string | null;
  author: string | null;
  permissions: number;
  revision: number;
}
interface OutlineRow {
  title: string | null;
  index: number;
  parent: number | null;
}
function security(info?: Info): DocumentSecurityProbeInfo {
  const encrypted = !info || info.revision >= 0;
  return {
    encryptionState: encrypted ? "encrypted" : "none",
    encryptionRequiresPassword: !info,
    securityHandlerRevision: encrypted ? (info?.revision ?? null) : null,
    pdfPermissionsBits: info?.permissions ?? null,
    pdfPermissionsAllAllowed: info ? info.permissions === 0xffffffff : null,
    pdfOpenedAs: !info
      ? null
      : !encrypted
        ? "none"
        : info.permissions === 0xffffffff
          ? "owner"
          : "user",
    securityProbedAt: Date.now(),
  };
}

function annotationMeta(opId: string, ref: AnnotationRef) {
  return { opId, affectedPages: [ref.page], changedRefs: [ref], cacheDelta: null, undoable: false };
}

// Tau 持久化标注。引擎内的恢复、改色、删除只更新本次阅读的覆盖层。
class Overlays {
  rows: Annotation[] = [];
  private next = 1;
  write(
    req: Extract<
      WorkerRequest,
      {
        kind: "annotations.import" | "annotations.update" | "annotations.delete" | "document.apply";
      }
    >
  ): WorkerResultPayload {
    if (req.kind === "annotations.import") {
      const annotations = req.bundle.items.map(({ data }) => ({
        ...data,
        ref: { kind: "objectNumber" as const, page: data.page, objectNumber: this.next++ },
      }));
      const refMap = annotations.map((ann, i) => ({
        from: req.bundle.items[i].data.ref,
        to: ann.ref,
      }));
      this.rows.push(...annotations);
      const refs = annotations.map(a => a.ref);
      return {
        tag: "annotations.import",
        result: {
          annotations,
          refMap,
          dropped: [],
          meta: {
            opId: req.opId,
            affectedPages: annotations.map(a => a.page),
            changedRefs: refs,
            cacheDelta: null,
            undoable: false,
          },
        },
      };
    }
    const rows = [...this.rows];
    const apply = (action: {
      type: "annotations.update" | "annotations.delete";
      ref: AnnotationRef;
      patch?: object;
    }) => {
      const { ref, type } = action;
      const index = rows.findIndex(
        a =>
          a.ref.kind === "objectNumber" &&
          ref.kind === "objectNumber" &&
          a.ref.objectNumber === ref.objectNumber &&
          ref.page.objectNumber === a.page.objectNumber
      );
      if (index < 0) throw Error("PDF_ANNOTATION");
      const meta = annotationMeta(req.opId, ref);
      if (type === "annotations.delete") {
        rows.splice(index, 1);
        return { type, page: ref.page, meta };
      }
      const annotation = Object.assign({}, rows[index], action.patch);
      rows[index] = annotation;
      return {
        type,
        page: ref.page,
        annotation,
        meta,
        appearance: { action: "preserved" as const, changed: false },
      };
    };
    if (req.kind === "document.apply") {
      if (!("ops" in req.change)) throw Error("PDF_UNSUPPORTED: undo");
      const items = req.change.ops.map(op => {
        if (op.type !== "annotations.update" && op.type !== "annotations.delete")
          throw Error("PDF_UNSUPPORTED: " + op.type);
        return apply(op);
      });
      this.rows = rows;
      return {
        tag: "document.apply",
        replayed: false,
        result: {
          items,
          meta: {
            opId: req.opId,
            affectedPages: items.map(item => item.page),
            cacheDelta: null,
            undoable: false,
          },
        },
      };
    }
    const item = apply({ ...req, type: req.kind });
    this.rows = rows;
    if (item.type === "annotations.delete") return { tag: item.type, result: item };
    return { tag: item.type, result: item };
  }
}

class NativeDocument {
  info?: Info;
  sizes: Size[] = [];
  overlays = new Overlays();
  private unregister?: () => void;
  constructor(
    private source: NativePdfSource,
    private masks: Map<number, NativeOverlay[]>
  ) {}
  async open(password?: string | null) {
    const { context, payload } = this.source;
    assertContentWriteContext(context);
    const info = await runLibraryRequest("pdf_open", () =>
      invoke<Info>("pdf_open", { context, payload, password })
    );
    this.info = info;
    try {
      assertContentWriteContext(context);
    } catch (error) {
      await this.close();
      throw error;
    }
    this.unregister = closeBeforeLibraryReplacement(context.database, () => this.close());
  }
  async close() {
    this.unregister?.();
    const id = this.info?.id;
    this.info = undefined;
    if (id) await invoke("pdf_call", { id, task: { kind: "close" } });
  }
  call: PdfCall = async <T>(task: Record<string, unknown>) => {
    const { context } = this.source;
    assertContentWriteContext(context);
    const id = this.info?.id;
    if (!id) throw new EngineError(EngineErrorCode.DocPasswordRequired, "PDF_PASSWORD");
    const result = await runLibraryRequest("pdf_call", () => invoke<T>("pdf_call", { id, task }));
    assertContentWriteContext(context);
    return result;
  };
  async readSizes(call: PdfCall, limit: number) {
    while (this.sizes.length < limit) {
      const batch = await call<Size[]>({
        kind: "pages",
        start: this.sizes.length,
        limit: limit - this.sizes.length,
      });
      if (!batch.length) throw Error("PDF_PAGE");
      this.sizes.push(...batch);
    }
  }
  async run(req: WorkerRequest, signal: AbortSignal): Promise<WorkerResultPayload> {
    const call: PdfCall = task => {
      // 队列只会把 Aborted 视为翻页抢占，其他错误会结束整次搜索。
      if (signal.aborted) throw new EngineError(EngineErrorCode.Aborted, "interrupted");
      return this.call(task);
    };
    const tag = req.kind;
    if (req.kind === "document.checkPasswordPermissions") {
      try {
        await this.open(req.password);
      } catch (e) {
        if (String(e).includes("PDF_PASSWORD"))
          throw new EngineError(EngineErrorCode.DocPasswordIncorrect, "PDF_PASSWORD");
        throw e;
      }
      return { tag: req.kind, security: security(this.info) };
    }
    const info = this.info;
    if (!info) throw new EngineError(EngineErrorCode.DocPasswordRequired, "PDF_PASSWORD");
    switch (req.kind) {
      case "pages.list": {
        await this.readSizes(call, info.pageCount);
        return {
          tag: req.kind,
          snapshot: {
            pageCount: info.pageCount,
            pages: this.sizes.map(pageInfo),
            labels: [],
            namedPages: [],
          },
        };
      }
      case "pages.render":
        return renderPage(
          call,
          req,
          this.sizes[req.page.objectNumber - 1],
          this.masks.get(req.page.objectNumber - 1)
        );
      case "pages.geometry":
        return {
          tag: req.kind,
          page: req.page,
          snapshot: geometryOf(await readText(call, req.page.objectNumber - 1, true)),
        };
      case "pages.text": {
        const { text } = await readText(call, req.page.objectNumber - 1);
        return { tag: req.kind, snapshot: { text, charCount: text.length } };
      }
      case "search.query":
        return { tag: req.kind, slice: await searchPages(call, req.request, info.pageCount) };
      case "outline.read": {
        const rows = await call<OutlineRow[]>({ kind: "outline" });
        return {
          tag: req.kind,
          outline: {
            incomplete: false,
            items: rows.map(({ title, index, parent }, i) => ({
              title: title ?? "",
              ref: pageRef(i),
              parent: parent === null ? null : pageRef(parent),
              open: false,
              bold: false,
              italic: false,
              color: null,
              action: null,
              target:
                index < 0
                  ? null
                  : {
                      kind: "goto",
                      destination: {
                        kind: "xyz",
                        x: null,
                        y: null,
                        zoom: null,
                        page: pageRef(index),
                      },
                    },
            })),
          },
        };
      }
      case "metadata.read":
        return {
          tag: req.kind,
          metadata: {
            title: info.title,
            author: info.author,
            subject: null,
            keywords: null,
            producer: null,
            creator: null,
            createdAt: null,
            modifiedAt: null,
            trapped: "unknown",
          },
        };
      case "annotations.list": {
        const pages = req.pages ?? this.sizes.map((_, i) => pageRef(i));
        const visible = new Set(pages.map(p => p.objectNumber));
        return {
          tag: req.kind,
          list: {
            pages,
            annotations: this.overlays.rows.filter(a => visible.has(a.page.objectNumber)),
          },
        };
      }
      case "document.apply":
      case "annotations.import":
      case "annotations.update":
      case "annotations.delete":
        return this.overlays.write(req);
      default:
        throw Error("PDF_UNSUPPORTED: " + tag);
    }
  }
}

class PdfTransport implements Transport {
  readonly masks = new Map<number, NativeOverlay[]>();
  onUnavailable?: (reason: unknown) => void;
  private listeners = new Set<(msg: WorkerResponse) => void>();
  private active = new Map<number, AbortController>();
  private docs = new Map<string, NativeDocument>();
  constructor(private source: NativePdfSource) {}
  onMessage(handler: (msg: WorkerResponse) => void) {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }
  async terminate() {
    await Promise.all(Array.from(this.docs.values(), doc => doc.close()));
    this.docs.clear();
  }
  async execute(req: WorkerRequest, signal: AbortSignal): Promise<WorkerResultPayload> {
    if (req.kind === "shutdown") {
      await this.terminate();
      return { tag: "shutdown" };
    }
    if (!("docId" in req)) throw Error("PDF_INVALID");
    const { docId } = req;
    if (req.kind === "open.layerFileBase") {
      const doc = new NativeDocument(this.source, this.masks);
      try {
        await doc.open(req.password);
      } catch (e) {
        if (!String(e).includes("PDF_PASSWORD")) throw e;
      }
      this.docs.set(docId, doc);
      return {
        tag: "open",
        docId,
        security: security(doc.info),
        passwordRejected: !doc.info && !!req.password,
      };
    }
    const doc = this.docs.get(docId);
    if (req.kind === "close") {
      this.docs.delete(docId);
      await doc?.close();
      return { tag: "close" };
    }
    if (!doc) throw Error("PDF_CLOSED");
    return doc.run(req, signal);
  }
  send({ payload }: Parameters<Transport["send"]>[0]) {
    const { jobId, kind } = payload;
    if (kind === "abort") {
      this.active.get(jobId)?.abort();
      return;
    }
    if (kind === "pages.workingSet") return;
    const controller = new AbortController();
    this.active.set(jobId, controller);
    const reply = (msg: WorkerResponse) => {
      this.active.delete(jobId);
      for (const handler of this.listeners) handler(msg);
    };
    this.execute(payload, controller.signal).then(
      result => reply({ kind: "resolve", jobId, result }),
      e => {
        if (
          !controller.signal.aborted &&
          /RESOURCE_PENDING|RESOURCE_CORRUPT|REMOTE_RESOURCE_|EBOOK_FILE_READ_FAILED/.test(
            String(e)
          )
        )
          this.onUnavailable?.(e);
        if (!controller.signal.aborted && String(e).includes("PDF_UNSUPPORTED"))
          console.warn("[pdf]", kind);
        reply({
          kind: "reject",
          jobId,
          error: serializeError(e instanceof Error ? e : new Error(String(e))),
        });
      }
    );
  }
  current() {
    const doc = Array.from(this.docs.values()).at(-1);
    if (!doc) throw Error("PDF_CLOSED");
    return doc;
  }
}
let encoder: BrowserImageEncoder | undefined;
const readers = new WeakMap<NativePdfSource, ReturnType<typeof createReader>>();
function createReader(source: NativePdfSource) {
  const transport = new PdfTransport(source);
  return {
    engine: LocalEngine.fromTransport({
      transport,
      imageEncoder: (encoder ??= new BrowserImageEncoder()),
    }),
    async firstPage() {
      const doc = transport.current();
      await doc.readSizes(doc.call, 1);
      return pageInfo(doc.sizes[0], 0);
    },
    onUnavailable(handler: (reason: unknown) => void) {
      transport.onUnavailable = handler;
      return () => {
        if (transport.onUnavailable === handler) transport.onUnavailable = undefined;
      };
    },
    setOverlays(next: Map<number, NativeOverlay[]>) {
      const pages = new Set([...transport.masks.keys(), ...next.keys()]);
      const changed: number[] = [];
      for (const index of pages) {
        const previous = transport.masks.get(index);
        const value = next.get(index);
        if (JSON.stringify(previous) === JSON.stringify(value)) continue;
        if (value) transport.masks.set(index, value);
        else transport.masks.delete(index);
        changed.push(index);
      }
      return changed;
    },
    call: <T>(task: Record<string, unknown>) => transport.current().call<T>(task),
  };
}
export function nativePdf(source: NativePdfSource) {
  let reader = readers.get(source);
  if (!reader) {
    reader = createReader(source);
    readers.set(source, reader);
  }
  return reader;
}

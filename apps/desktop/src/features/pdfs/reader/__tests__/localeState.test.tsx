import { act, Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Descendant } from "slate";
import type { ReaderLayoutProps } from "../ReaderLayout";
import type { AnyPlugin, Kernel } from "@embedpdf/react/runtime";
import type { Note, Pdf } from "@/types";
import type { PdfAnnotation, PdfBookmark } from "@/types";
import { desktopLocaleSource } from "@/app/i18n/runtime";

const boundary = vi.hoisted(() => ({
  read: vi.fn(),
  resolve: vi.fn(),
  fileContext: vi.fn(),
  statuses: vi.fn(),
  ensure: vi.fn(),
  open: vi.fn(),
  engine: {},
  bookmarks: vi.fn(),
  annotations: vi.fn(),
  updateAnnotation: vi.fn(),
  addBookmark: vi.fn(),
  removeBookmark: vi.fn(),
  layout: vi.fn<(props: ReaderLayoutProps) => void>(),
}));
vi.mock("@/commands", () => ({
  readBinaryFile: boundary.read,
  getPdfIndexStatuses: boundary.statuses,
  ensurePdfIndex: boundary.ensure,
  rebuildPdfIndex: vi.fn(),
  addPdfAnnotation: vi.fn(),
  addPdfBookmark: boundary.addBookmark,
  getPdfAnnotations: boundary.annotations,
  getPdfBookmarks: boundary.bookmarks,
  removePdfAnnotation: vi.fn(),
  removePdfBookmark: boundary.removeBookmark,
  updatePdfAnnotation: boundary.updateAnnotation,
}));
vi.mock("@/commands/library-storage", () => ({ readLibraryFileContext: boundary.fileContext }));
vi.mock("../../queries", () => ({
  useDatabaseReady: () => ({ database: "original.db", ready: true }),
  resolvePdfPath: boundary.resolve,
}));
vi.mock("../engine", () => ({
  getPdfEngine: () => boundary.engine,
}));

let capturedPlugins: AnyPlugin[] | undefined;
vi.mock("@embedpdf/react/runtime", async importOriginal => {
  const actual = await importOriginal<typeof import("@embedpdf/react/runtime")>();
  return {
    ...actual,
    // Simulate only the foreign engine host; PdfReader, file/query/index hooks, and plugin registration are real.
    Viewer: ({
      plugins,
      onReady,
      children,
    }: {
      plugins: AnyPlugin[];
      onReady?: (kernel: { documents: Pick<Kernel["documents"], "open"> }) => void;
      children?: ReactNode;
    }) => {
      capturedPlugins = plugins;
      const readyRef = useRef(onReady);
      readyRef.current = onReady;
      useEffect(() => {
        readyRef.current?.({ documents: { open: boundary.open } });
      }, []);
      const [page, setPage] = useState(7);
      return (
        <section>
          <button type="button" onClick={() => setPage(page + 1)} />
          <output>{page}</output>
          <Fragment key={page}>{children}</Fragment>
        </section>
      );
    },
    DocumentGate: ({ children }: { children?: ReactNode }) => <>{children}</>,
  };
});
vi.mock("../ReaderLayout", () => ({
  ReaderLayout: (props: ReaderLayoutProps) => {
    boundary.layout(props);
    return null;
  },
}));
vi.mock("@/services/editorKit", () => ({ getDescriptionKit: () => ({}) }));
vi.mock("@/page/PageProvider", () => ({ useOverlayDismiss: () => undefined }));
vi.mock("@tau/editor", () => ({
  Editor: ({
    initValue,
    onChange,
  }: {
    initValue: Descendant[];
    onChange: (value: Descendant[]) => void;
  }) => (
    <textarea
      value={JSON.stringify(initValue)}
      onChange={event => onChange(JSON.parse(event.target.value))}
    />
  ),
}));

import { PdfReader } from "../PdfReader";
import { NoteCard } from "../components/NoteCard";
import { useReaderAnnotations, useReaderBookmarks } from "../data";
import {
  currentCommandScope,
  rememberDatabaseConnection,
  updateDatabaseConnection,
} from "@/services/command-context";
import { refreshDatabaseQueries } from "@/services/database-query";

const pdf: Pdf = {
  id: 24,
  updateTime: 1,
  createTime: 1,
  fileName: "原始文件.pdf",
  filePath: "/raw/original.pdf",
  remoteUrl: "",
  isLocal: true,
  category: "",
  tags: [],
};
const status = { pdfId: pdf.id, state: "ready", pageCount: 12, updatedAt: 1 };
const context = {
  databaseName: "original.db",
  connectionId: "locale-reader-connection",
  locationId: "locale-reader-location",
  directory: "/library",
  home: "/home",
};
let root: Root;
let host: HTMLDivElement;
let client: QueryClient;
let original: string;
beforeEach(() => {
  vi.useFakeTimers();
  rememberDatabaseConnection(context);
  original = desktopLocaleSource.getSnapshot();
  capturedPlugins = undefined;
  boundary.read.mockResolvedValue(Uint8Array.of(1, 2));
  boundary.resolve.mockResolvedValue(pdf.filePath);
  boundary.fileContext.mockResolvedValue(context);
  boundary.statuses.mockResolvedValue([status]);
  boundary.ensure.mockResolvedValue(status);
  boundary.bookmarks.mockResolvedValue([]);
  boundary.annotations.mockResolvedValue([]);
  boundary.open.mockResolvedValue({});
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
  desktopLocaleSource.setLocale(original);
  vi.clearAllMocks();
  vi.clearAllTimers();
  vi.useRealTimers();
});

it("同步暂停时未下载的 PDF 可在恢复后原页重试，取到原件才打开阅读器", async () => {
  boundary.resolve.mockRejectedValueOnce(
    new Error(
      "Error invoking remote method 'library-storage:resolve-resource': REPLICA_REGISTRATION_PAUSED"
    )
  );
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <PdfReader pdf={pdf} />
      </QueryClientProvider>
    )
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  const retry = host.querySelector<HTMLButtonElement>('[role="alert"] button');
  if (!retry) throw new Error("未提供恢复同步后的重试入口");
  expect(boundary.open).not.toHaveBeenCalled();
  await act(async () => {
    retry.click();
  });
  await act(async () => {
    await vi.waitFor(() => expect(boundary.open).toHaveBeenCalledTimes(1));
  });
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("换语不重读文件、重建注册或重启索引，保留外部阅读实例的页码", async () => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <PdfReader pdf={pdf} />
      </QueryClientProvider>
    )
  );
  await act(async () => {
    await vi.waitFor(() => expect(boundary.ensure).toHaveBeenCalledTimes(1));
  });
  const button = host.querySelector("button");
  if (!button || !capturedPlugins) throw new Error("阅读器尚未就绪");
  act(() => button.click());
  const instance = host.querySelector("output");
  const plugins = capturedPlugins;
  const queries = client
    .getQueryCache()
    .getAll()
    .map(query => query.queryKey);
  for (const locale of ["zh-TW", "en-US"]) {
    await act(async () => desktopLocaleSource.setLocale(locale));
    expect(host.querySelector("output")).toBe(instance);
    expect(instance?.textContent).toBe("8");
    expect(capturedPlugins).toBe(plugins);
    expect(boundary.open).toHaveBeenCalledTimes(1);
    expect(boundary.read).toHaveBeenCalledExactlyOnceWith(pdf.filePath);
    expect(boundary.resolve).toHaveBeenCalledExactlyOnceWith(pdf, context);
    expect(boundary.ensure).toHaveBeenCalledTimes(1);
    expect(
      client
        .getQueryCache()
        .getAll()
        .map(query => query.queryKey)
    ).toEqual(queries);
  }
});

it("换语保留未保存批注树与编辑器实例，进行中的保存不重放", async () => {
  let finish: (() => void) | undefined;
  const save = vi.fn<(notes: Note[]) => Promise<void>>(
    () =>
      new Promise<void>(resolve => {
        finish = resolve;
      })
  );
  const cancel = vi.fn();
  await act(async () =>
    root.render(<NoteCard record={null} draftPage={7} onSave={save} onCancel={cancel} />)
  );
  const editor = host.querySelector("textarea");
  if (!editor) throw new Error("批注编辑器未挂载");
  const draft = [
    { type: "paragraph", children: [{ type: "formatted", text: "用户原始笔记", bold: true }] },
  ];
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      editor,
      JSON.stringify(draft)
    );
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    editor.focus();
  });
  for (const locale of ["zh-TW", "en-US"]) {
    await act(async () => desktopLocaleSource.setLocale(locale));
    expect(host.querySelector("textarea")).toBe(editor);
    expect(JSON.parse(editor.value)).toEqual(draft);
    expect(document.activeElement).toBe(editor);
    expect(save).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  }
  await act(async () =>
    editor.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })
    )
  );
  await act(async () => desktopLocaleSource.setLocale("zh-CN"));
  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0][0][0].note).toEqual(draft);
  expect(save.mock.calls[0][0][0].id).toEqual(expect.any(String));
  expect(host.querySelector("textarea")).toBe(editor);
  expect(JSON.parse(editor.value)).toEqual(draft);
  if (!finish) throw new Error("保存未进入命令边界");
  await act(async () => finish?.());
  expect(save).toHaveBeenCalledTimes(1);
});

it("编辑中的笔记按原 id 保存，接收端新增或重排的其他笔记不会被覆盖", async () => {
  const body = (text: string): Descendant[] => [
      { type: "paragraph", children: [{ type: "formatted", text }] },
    ],
    first = { id: "original-note", note: body("original") },
    incoming = { id: "received-note", note: body("received") },
    record: PdfAnnotation = {
      id: 1,
      pdfId: pdf.id,
      createTime: 1,
      updateTime: 1,
      annotation: { id: "object", pageIndex: 0 } as never,
      notes: [first],
    },
    saved: Note[][] = [],
    save = async (notes: Note[]) => {
      saved.push(notes);
    },
    render = (value: PdfAnnotation) =>
      root.render(<NoteCard record={value} onSave={save} onCancel={() => undefined} />);
  await act(async () => render(record));
  const editor = host.querySelector("textarea");
  if (!editor) throw new Error("批注编辑器未挂载");
  const edited = body("local draft");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      editor,
      JSON.stringify(edited)
    );
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => render({ ...record, notes: [incoming, first] }));
  expect(host.querySelector("textarea")).toBe(editor);
  await act(async () =>
    editor.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })
    )
  );
  expect(saved).toEqual([[incoming, { ...first, note: edited }]]);
});

it.each(["bookmarks", "annotations"] as const)(
  "%s 接收刷新保留输入，旧写入回执与队列隔离于新连接",
  async domain => {
    const connection = { databaseName: "original.db", connectionId: "bookmarks-original" },
      replacement = { ...connection, connectionId: "bookmarks-reopened" },
      record = (id: number, title: string): PdfBookmark | PdfAnnotation => ({
        id,
        pdfId: pdf.id,
        createTime: 1,
        updateTime: 1,
        ...(domain === "bookmarks"
          ? { bookmark: { title, children: [] } }
          : {
              annotation: { id: "same-engine-object", pageIndex: 0 } as never,
              notes: [{ id: title, note: [] }],
            }),
      }),
      first = record(1, "original"),
      remote = record(2, "received"),
      late = record(domain === "bookmarks" ? 3 : 1, "late"),
      reopened = record(4, "reopened"),
      snapshots = new Map([
        [connection.connectionId, [first]],
        [replacement.connectionId, [reopened]],
      ]);
    rememberDatabaseConnection(connection);
    boundary[domain].mockImplementation(async () => {
      const scope = currentCommandScope();
      if (!scope?.databaseName || !scope.connectionId) throw new Error("书签读取未绑定原连接");
      scope.onDatabaseRead?.({
        databaseName: scope.databaseName,
        connectionId: scope.connectionId,
        tables: [`main.pdf_${domain}`],
      });
      return structuredClone(snapshots.get(scope.connectionId) ?? []);
    });
    let finish: ((value: PdfBookmark | PdfAnnotation) => void) | undefined,
      view:
        | { rows: readonly (PdfBookmark | PdfAnnotation)[]; save(): Promise<unknown> }
        | undefined;
    const pending = () =>
      new Promise<PdfBookmark | PdfAnnotation>(resolve => {
        finish = resolve;
      });
    boundary.addBookmark.mockImplementation(pending);
    boundary.updateAnnotation.mockImplementation((value: PdfAnnotation) =>
      currentCommandScope()?.connectionId === replacement.connectionId
        ? Promise.resolve(value)
        : pending()
    );
    function Probe() {
      const bookmarks = useReaderBookmarks(pdf.id),
        annotations = useReaderAnnotations(pdf.id);
      view =
        domain === "bookmarks"
          ? { rows: bookmarks.bookmarks ?? [], save: () => bookmarks.add(3, "late") }
          : {
              rows: annotations.records ?? [],
              save: () =>
                annotations.updateNotes(annotations.records![0].id, [{ id: "local", note: [] }]),
            };
      return <textarea defaultValue="draft" />;
    }
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <Probe />
        </QueryClientProvider>
      )
    );
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(view?.rows).toEqual([first]);
    const editor = host.querySelector("textarea");
    if (!editor || !view) throw new Error("阅读器尚未准备");
    editor.value = "local draft";
    editor.focus();
    editor.setSelectionRange(2, 5);
    snapshots.set(connection.connectionId, [first, remote]);
    await act(async () =>
      refreshDatabaseQueries(client, { ...connection, tables: [`pdf_${domain}`], revision: "1" })
    );
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(view.rows).toEqual([first, remote]);
    expect(host.querySelector("textarea")).toBe(editor);
    expect(editor.value).toBe("local draft");
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([2, 5]);
    const originalQuery = client
      .getQueryCache()
      .getAll()
      .find(query => query.state.data === view?.rows);
    if (!originalQuery) throw new Error("原书签查询未登记");
    const saving = view.save();
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => updateDatabaseConnection(replacement));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(view.rows).toEqual([reopened]);
    if (domain === "annotations") {
      await act(async () => {
        await view?.save();
      });
      await act(async () => vi.advanceTimersByTimeAsync(0));
    }
    const current =
      domain === "annotations" ? [{ ...reopened, notes: [{ id: "local", note: [] }] }] : [reopened];
    if (!finish) throw new Error("原连接写入尚未发出");
    await act(async () => {
      finish?.(late);
      await saving;
    });
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(view.rows).toEqual(current);
    // 标注写队列在连接失效后不再改写旧缓存，回执也不能进入后继连接。
    expect(originalQuery.state.data).toEqual(
      domain === "bookmarks" ? [first, remote, late] : [first, remote]
    );
  }
);
it("引擎文档子树重新挂载时读取 Viewer 外保存的最新位置", async () => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <PdfReader pdf={pdf} />
      </QueryClientProvider>
    )
  );
  await act(async () => {
    await vi.waitFor(() => expect(boundary.layout).toHaveBeenCalled());
  });
  const before = boundary.layout.mock.lastCall?.[0];
  if (!before) throw new Error("阅读器尚未就绪");
  const position = { page: 9, x: 210, y: 340, viewRotation: 90 as const };
  before.onPositionChange?.(position);
  const button = host.querySelector("button");
  if (!button) throw new Error("引擎边界尚未就绪");
  act(() => button.click());
  const after = boundary.layout.mock.lastCall?.[0];
  expect(after?.getInitialPosition?.()).toEqual(position);
});

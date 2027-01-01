import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { whiteboardDraftScope } from "@tau/collaboration/whiteboard-session";
import { useCollaborationRuntime } from "../collaboration/hooks/useCollaborationRuntime";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  Ellipsis,
  ListTree,
  Maximize2,
  Minimize2,
  Minus,
  MousePointer2,
  PanelRight,
  PenTool,
  Play,
  Plus,
  Redo2,
  Search,
  Undo2,
  Users,
  X,
} from "lucide-react";
import { UiProvider, cn } from "@tau/ui";
import Whiteboard, {
  HANDWRITE_TOOL_ID,
  SELECT_TOOL_ID,
  type BoardElement,
  type ViewportMemory,
  type WhiteboardRef,
} from "@tau/whiteboard";
import {
  createInkWorkspace,
  prepareInkWorkspace,
  createWhiteboardBinding,
  prepareBuiltinWhiteboardTypes,
  prepareWhiteboardTextContracts,
} from "@tau/whiteboard/collaboration";
import {
  TextEditorFocusContext,
  IWhiteboardRichText,
  createExportExtension,
  createFileImportExtension,
  createPresentationExtension,
  createDocumentExtension,
  createWhiteboardReferenceExtension,
  createExcerptExtension,
  createVideoExtension,
  createAudioExtension,
  createMediaUrlExtension,
  createWebviewExtension,
  createImagePreviewExtension,
  type WhiteboardCapture,
  createArrowExtension,
  createColumnExtension,
  createGeometryExtension,
  createHandwriteExtension,
  createRichTextExtension,
  createImageExtension,
  createMindExtension,
  createFrameExtension,
  createInteractionExtension,
  createClipboardExtension,
  type MediaExtensionOptions,
} from "@tau/whiteboard/extensions";
import { createWhiteboardPluginServices } from "@tau/plugins/whiteboard-services";
import { createServiceRegistry, browserMediaInfo } from "@tau/whiteboard/extensions";
import { IMediaInfoService } from "@tau/shared/media-services";
import { IResourceService } from "@tau/shared/host-services";
import { useMobilePlugins } from "../../app/plugins/context";
import { mobileContentPlugins } from "../../app/plugins/content";
import { base64ToBytes } from "@tau/collaboration";
import { checkReplicaEnvelope } from "@tau/collaboration/replication";
import {
  useBackHandler,
  useNavigator,
  usePageGuard,
  usePageLifecycle,
  usePageResourceEffect,
} from "../../router";
import { useWindowClass } from "../../router/windowClass";
import { useMobileI18n } from "../../services/i18n-react";
import { MobileEditorBottomToolbar } from "../cards/editorToolbar/MobileEditorBottomToolbar";
import { createBoardText, prepareBoardText, useBoardTextToolbar } from "./BoardText";
import { createBoardPen } from "./nativePen";
import { refreshPenAfterTransition } from "../../services/pen-surface";
import { BoardActions, BoardFind, type Panel, type Display } from "./BoardActions";
import { ReferenceFace } from "./BoardReferences";
import { BoardPdfFace, BoardPdfTurns } from "./BoardPdf";
import { BoardMindNotes } from "./BoardMindNotes";
import { openBoardSource } from "./boardSource";
import { toast } from "../../components/toast";
import { BoardPages } from "./BoardPages";
import { useBoardKeyboard } from "./useBoardKeyboard";
import { PageHeader } from "../../components/PageHeader";
import { resolveLocalMediaSource } from "../../components/editor/localMedia";
import { openWhiteboard, type MobileBoardSession } from "./session";
import { ImageTool } from "./ImageTool";
import type { BoardTarget } from "./target";
import "@tau/whiteboard/styles.css";
import "./whiteboard.css";

async function prepareCanvas() {
  const [{ default: bytes }, builtins] = await Promise.all([
    import("virtual:tau-ink-wasm"),
    prepareBuiltinWhiteboardTypes(),
  ]);
  const wasm = await WebAssembly.compile(Uint8Array.from(base64ToBytes(bytes)));
  return { builtins, wasm };
}

let prepared: ReturnType<typeof prepareCanvas> | undefined;
async function start(target: BoardTarget) {
  const [{ builtins, wasm }, { kit, editor }, catalog] = await Promise.all([
    (prepared ??= prepareCanvas().catch(error => {
      prepared = undefined;
      throw error;
    })),
    prepareBoardText(),
    mobileContentPlugins.prepareWhiteboardContracts(),
  ]);
  const [text, ink] = await Promise.all([
    prepareWhiteboardTextContracts(editor.dictionary),
    prepareInkWorkspace(wasm),
  ]);
  const session = await openWhiteboard(target);
  return {
    session,
    catalog,
    kit,
    ink,
    builtins: { ...builtins, editor, prepared: [...builtins.prepared, ...text] },
  };
}
type Loaded = Awaited<ReturnType<typeof start>>;

function rememberView(session: MobileBoardSession, page: string): ViewportMemory {
  const { databaseName, sourceId, documentId, baselineId, epoch } = session.identity;
  const key =
    "whiteboard-view:" +
    JSON.stringify([databaseName, sourceId, baselineId, documentId, epoch, page]);
  return {
    resizeAnchor: "center",
    read() {
      try {
        const v = JSON.parse(localStorage.getItem(key) ?? "null");
        if (v && [v.centerX, v.centerY, v.zoom].every(Number.isFinite) && v.zoom > 0) return v;
      } catch {
        /* 视口偏好不可读时使用初始位置 */
      }
    },
    write(position) {
      try {
        localStorage.setItem(key, JSON.stringify(position));
      } catch {
        /* 不阻断文档保存 */
      }
    },
  };
}

function boardExtensions(
  session: MobileBoardSession,
  capture: React.RefObject<WhiteboardCapture | null>
) {
  const resolveUrl = (url: string) =>
    resolveLocalMediaSource(url, { resolveResource: session.resolve });
  const Image: NonNullable<MediaExtensionOptions["Image"]> = ({ url, ...props }) => {
    const [src, setSrc] = useState<string | null>("");
    const { t } = useMobileI18n();
    useEffect(() => {
      let alive = true;
      let stop: (() => void) | undefined;
      function load() {
        stop?.();
        void resolveLocalMediaSource(url, { resolveResource: session.resolve })
          .then(value => {
            if (alive) setSrc(value);
          })
          .catch(() => {
            if (!alive) return;
            setSrc(null);
            stop = session.retryOnRefresh(load);
          });
      }
      setSrc("");
      load();
      return () => {
        alive = false;
        stop?.();
      };
    }, [url]);
    return src ? (
      <img {...props} src={src} draggable={false} />
    ) : (
      <div
        className="bg-surface text-ink-3 grid h-full place-items-center"
        role="img"
        aria-label={props.alt}
      >
        {src === null ? t("whiteboard.pendingImage") : "…"}
      </div>
    );
  };
  return [
    createArrowExtension(),
    createGeometryExtension(),
    createHandwriteExtension(),
    createRichTextExtension(),
    createImageExtension({ Image, Tool: () => <ImageTool session={session} /> }),
    createDocumentExtension({
      layers: session.room
        ? []
        : [
            {
              id: "tau.document.pdf-turn",
              position: "canvas",
              component: () => <BoardPdfTurns session={session} />,
            },
          ],
      Body: ({ element }: { element: BoardElement }) =>
        !session.room && element.entityRef?.kind === "pdf" ? (
          <BoardPdfFace id={element.entityRef.id} context={session.context} />
        ) : (
          <ReferenceFace element={element} />
        ),
    }),
    createWhiteboardReferenceExtension({ Body: ReferenceFace }),
    createExcerptExtension({ Body: ReferenceFace }),
    createWebviewExtension({ Body: ReferenceFace }),
    createVideoExtension({ resolveUrl }),
    createAudioExtension({ resolveUrl }),
    createMediaUrlExtension(),
    createImagePreviewExtension({ Image }),
    createExportExtension(undefined, capture),
    createPresentationExtension(),
    createClipboardExtension(),
    createFileImportExtension(),
    createMindExtension(),
    createFrameExtension(),
    createColumnExtension(),
    createInteractionExtension(),
    ...mobileContentPlugins.whiteboardExtensions,
  ];
}

const emptySubscribe = () => () => undefined;
const localStatus = () => undefined;

function BoardView({ session, builtins, ink, catalog, kit }: Loaded) {
  const runtime = useMobilePlugins();
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;
  const [storage] = useState(() => new Map<string, unknown>());
  const access = useCallback(
    (id: string) => {
      const current = runtimeRef.current?.host.getStorage(id);
      if (!current || (storage.has(id) && storage.get(id) !== current))
        throw new Error("插件当前不可用");
      storage.set(id, current);
      return current;
    },
    [storage]
  );
  const services = useMemo(
    () =>
      createServiceRegistry(register => {
        register(IMediaInfoService, browserMediaInfo);
        const text = createBoardText(kit, session);
        register(IResourceService, text.kit().registry.get(IResourceService));
        register(IWhiteboardRichText, text);
      }),
    [session, kit]
  );
  const extensionServices = useMemo(
    () => createWhiteboardPluginServices(services, mobileContentPlugins.list(), access),
    [access, services]
  );
  const { client } = session;
  const { t } = useMobileI18n();
  const nav = useNavigator();
  const windowClass = useWindowClass();
  const isPhone = windowClass === "compact";

  const control = useRef<WhiteboardRef>(null);
  const capture = useRef<WhiteboardCapture>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [find, setFind] = useState(false);
  const [display, setDisplay] = useState<Display | null>(null);
  const [presenting, setPresenting] = useState(false);
  const [focusMode, setFocusMode] = useState(false);
  const [pen] = useState(createBoardPen);
  const [paused, setPaused] = useState(false);
  const [pagesOpen, setPagesOpen] = useState(false);
  const [page, setPage] = useState(session.pageId);
  const [boardHud, setBoardHud] = useState({
    zoom: 100,
    tool: SELECT_TOOL_ID,
    hasSelection: false,
  });

  const room = session.room;
  const inking = !room && !pagesOpen && !panel && boardHud.tool === HANDWRITE_TOOL_ID;
  const readStatus = useMemo(() => {
    if (!inking) return client.getSnapshot;
    let last = client.getSnapshot();
    let summary = client.getSummary();
    return () => {
      const next = client.getSnapshot();
      // 画布自行订阅笔迹。连续书写时，待写笔数的变化无需刷新整页工具栏。
      if (
        next.phase !== "saving" ||
        last.phase !== next.phase ||
        next.frozen !== last.frozen ||
        next.revision !== last.revision ||
        summary !== client.getSummary()
      ) {
        last = next;
        summary = client.getSummary();
      }
      return last;
    };
  }, [client, inking]);
  const status = useSyncExternalStore(client.subscribe, readStatus);
  const view = useMemo(() => rememberView(session, page), [session, page]);
  useCollaborationRuntime(!!room);
  const roomStatus = useSyncExternalStore(
    room?.subscribe ?? emptySubscribe,
    room?.status ?? localStatus
  );
  // 房间由打开会话时的本机绑定决定，个人稿里保留的历史身份不授予房间权限。
  const invalidEnvelope = useMemo(() => {
    if (room || !client.doc.share.has("meta")) return false;
    try {
      checkReplicaEnvelope(client.model);
      return false;
    } catch {
      return true;
    }
  }, [client, room]);
  const blocked = roomStatus === "blocked";

  const openInsertRef = useRef<(() => void) | null>(null);
  openInsertRef.current = () => {
    if (!pen.busy) setPanel("insert");
  };
  const togglePropsRef = useRef<(() => void) | null>(null);
  togglePropsRef.current = () => {
    if (pen.busy) return;
    setDisplay(prev => (prev === "properties" ? null : "properties"));
  };
  const openSourceRef = useRef<((element: BoardElement) => void) | null>(null);
  openSourceRef.current = (element: BoardElement) => {
    void openBoardSource(session, nav, element).catch(() => toast.error(t("whiteboard.missing")));
  };

  const binding = useMemo(
    () =>
      createWhiteboardBinding(client.model, {
        pageId: session.pageId,
        documentId: session.identity.documentId,
        types: builtins.types,
        catalog,
        canEditContract: entry => {
          try {
            access(entry.contract.owner);
            return true;
          } catch {
            return false;
          }
        },
        preparedContracts: builtins.prepared,
        editorVersions: builtins.editor,
        ink: createInkWorkspace(ink, pen.attach),
        touchControls: true,
        onOpenInsert: () => openInsertRef.current?.(),
        onToggleProperties: () => togglePropsRef.current?.(),
        onOpenSource: el => openSourceRef.current?.(el),
        inkDraftScope: whiteboardDraftScope(session.identity),
        inkDrafts: room || invalidEnvelope ? undefined : client.inkDrafts,
        // 同一页的点列会出现在文档、页面投影和前后值中，尽早让新增笔迹复用托管原件。
        inkInlineLimit: 256 * 1024,
        canWriteInkBlocks: () => !room && !client.doc.share.has("meta"),
        canWrite: () =>
          !invalidEnvelope &&
          (!room || room.canEdit()) &&
          !client.isDisposed &&
          !client.getSnapshot().frozen &&
          client.getSnapshot().phase !== "error",
        readResource: session.readResource,
        uploadResource: session.uploadResource,
        referenceEntity: session.room ? undefined : session.referenceEntity,
        resolveEntity: session.resolveEntity,
        flushFragmentWrites: () => client.flush(),
        coalesceLocalGesture: () => true,
      }),
    [client, session, builtins, ink, invalidEnvelope, pen, access, catalog, room]
  );

  // 订阅画布缩放与当前工具，驱动手机底岛与 iPad 缩放胶囊实时刷新
  useEffect(() => {
    let off: (() => void) | undefined;
    let raf = 0;
    const attach = () => {
      const board = binding.board;
      if (!board) {
        raf = window.requestAnimationFrame(attach);
        return;
      }
      const sync = () => {
        const nextZoom = Math.max(10, Math.round(board.viewPort.zoom * 100));
        const nextTool = board.activeTool;
        const nextHasSelection = board.selection.selectedElements.length > 0;
        setBoardHud(prev =>
          prev.zoom === nextZoom && prev.tool === nextTool && prev.hasSelection === nextHasSelection
            ? prev
            : { zoom: nextZoom, tool: nextTool, hasSelection: nextHasSelection }
        );
      };
      sync();
      const unsubscribe = board.subscribe(sync);
      board.on("active-tool:change", sync);
      off = () => {
        board.off("active-tool:change", sync);
        unsubscribe();
      };
    };
    attach();
    return () => {
      window.cancelAnimationFrame(raf);
      off?.();
    };
  }, [binding, page]);

  const extensions = useMemo(() => boardExtensions(session, capture), [session]);
  const pages = client.model.read().pages;
  const currentIndex = pages.findIndex(item => item.id === page);
  const current = currentIndex >= 0 ? pages[currentIndex] : undefined;
  const [pageRoot, setPageRoot] = useState<HTMLElement | null>(null);
  const { paper, typing: hasCaret, finish: finishInput } = useBoardKeyboard(binding);
  const { toolbar, setEditor } = useBoardTextToolbar();
  const typing = hasCaret || toolbar.isToolbarVisible;
  const finish = () => {
    if (toolbar.isToolbarVisible) toolbar.exitEditing();
    finishInput();
  };

  useBackHandler(() => {
    if (pagesOpen || panel) return false;
    if (focusMode) {
      setFocusMode(false);
      return true;
    }
    if (presenting) {
      binding.board?.presentationManager.stopPresentationMode();
      return true;
    }
    if (find) {
      setFind(false);
      return true;
    }
    if (display) {
      setDisplay(null);
      return true;
    }
    if (typing) {
      finish();
      return true;
    }
    if (binding.ink?.dismissPanel?.()) return true;
    const board = binding.board;
    if (board?.selection.selectedElements.length) {
      board.extensions?.api.select([]);
      return true;
    }
    return false;
  });

  useLayoutEffect(() => {
    if (current || !pages.length || !binding.board) return;
    binding.switchPage(pages[0].id);
    setPage(pages[0].id);
  }, [current, pages, binding]);

  const failed = status.phase === "error";
  const readOnlyReason = blocked
    ? "whiteboard.roomBlocked"
    : invalidEnvelope
      ? "whiteboard.invalidIdentity"
      : failed
        ? "whiteboard.error"
        : status.frozen
          ? "whiteboard.frozen"
          : !current
            ? "whiteboard.missing"
            : undefined;
  const canEdit = readOnlyReason === undefined;
  const save = useCallback(
    () =>
      client.flush().then(
        () => true,
        () => false
      ),
    [client]
  );

  const isInkMode = boardHud.tool === HANDWRITE_TOOL_ID;
  const dockedOutline = display === "outline" && windowClass === "wide";
  const dockedInspector = display === "properties" && !isPhone;
  useLayoutEffect(() => {
    if (!isInkMode) return;
    if (display && !dockedOutline && !dockedInspector) setDisplay(null);
    if (find) setFind(false);
  }, [display, dockedInspector, dockedOutline, find, isInkMode]);

  // 宽屏大纲与右侧停靠属性栏已经从画布中分出独立区域，手写层沿用剩余画布的真实边界。
  const nativeAllowed =
    canEdit &&
    !(
      paused ||
      panel ||
      pagesOpen ||
      typing ||
      find ||
      (display && !dockedOutline && !dockedInspector) ||
      presenting
    );
  useLayoutEffect(() => {
    pen.enable(nativeAllowed);
  }, [pen, nativeAllowed]);

  useEffect(() => {
    const board = binding.board;
    if (!board) return;
    const open = (id: string) => {
      const element = board.extensions?.api.getElement(id);
      if (element) openSourceRef.current?.(element);
    };
    board.on("tau.document.open", open);
    return () => {
      board.off("tau.document.open", open);
    };
  }, [binding]);

  usePageGuard(async () => {
    if (pen.busy) return false;
    if (!blocked) return save();
    return client.preservePending().then(
      () => true,
      () => false
    );
  });

  usePageLifecycle({
    onEntered: refreshPenAfterTransition,
    onPause: () => {
      setPaused(true);
      pen.enable(false);
      void save();
    },
    onResume: () => {
      setPaused(false);
      void session.refresh().catch(() => undefined);
    },
  });

  useLayoutEffect(() => {
    const release = client.retainModel();
    const unregister = client.registerInputFlush(() => binding.flushInputs());
    return () => {
      unregister();
      release();
    };
  }, [binding, client]);

  useEffect(() => {
    const hide = () => {
      if (document.hidden) void save();
    };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", hide);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", hide);
    };
  }, [save]);

  const canNavigate = () => !pen.busy && !paused && !client.isDisposed;
  const boardTitle = client.getSummary().title || t("whiteboard.title");
  const currentPageTitle = current?.title || boardTitle;

  const toggleDisplay = (next: Display) => {
    if (pen.busy) return;
    binding.board?.setActiveTool(SELECT_TOOL_ID);
    setDisplay(prev => (prev === next ? null : next));
  };

  const handleRoom = () => {
    if (!canNavigate()) return;
    if (blocked) setPanel("menu");
    else if (roomStatus !== "connected")
      void session.refresh().catch(() => toast.error(t("whiteboard.actionError")));
    else nav.push("memberSheet", { documentId: session.identity.documentId });
  };

  const roomPillTone = blocked
    ? "bg-danger-soft text-danger"
    : roomStatus === "connected"
      ? "bg-ok-soft text-ok"
      : "bg-warn-soft text-warn";

  const roomPillText = blocked
    ? t("whiteboard.detail.roomBlockedShort")
    : roomStatus === "pending"
      ? t("whiteboard.detail.roomPendingShort")
      : roomStatus === "connected"
        ? t("whiteboard.detail.sharedStatus")
        : t("whiteboard.detail.roomOfflineShort");

  return (
    <section
      ref={setPageRoot}
      data-panel={display ?? undefined}
      data-presenting={presenting || undefined}
      data-typing={typing || undefined}
      data-focus={focusMode || undefined}
      data-finding={find || undefined}
      className="mobile-whiteboard mobile-kb-screen bg-surface text-ink-1 flex flex-col overflow-hidden"
    >
      {canEdit && (
        <span className="sr-only" role="status">
          {t(status.phase === "saved" ? "whiteboard.saved" : "whiteboard.saving")}
        </span>
      )}

      {/* 全画布暖纸主舞台 */}
      <div
        ref={paper}
        data-no-edge-back
        data-no-tab-swipe
        className="board-paper relative min-h-0 flex-1 overflow-hidden"
      >
        <UiProvider className="h-full">
          <TextEditorFocusContext value={setEditor}>
            <Whiteboard
              presence={
                room && !paused && !blocked ? { pageId: page, channel: room.presence } : undefined
              }
              ref={control}
              document={binding}
              extensions={extensions}
              services={services}
              extensionServices={extensionServices}
              initData={[]}
              viewportMemory={view}
              readonly={!canEdit}
              showStatusBar={display === "grid"}
              showSidebar={display === "outline"}
              showAttributeSetter={false}
              showInspectorDock={dockedInspector}
              onCloseInspectorDock={() => setDisplay(null)}
              onPresentationModeChange={setPresenting}
              className="h-full w-full"
            />
          </TextEditorFocusContext>
        </UiProvider>

        {/* 专注画布退出胶囊 */}
        {focusMode && !typing && !presenting && (
          <button
            type="button"
            onClick={() => setFocusMode(false)}
            className="wb-float-pill text-ink-2 active:bg-hover absolute top-[calc(var(--mobile-safe-top,0px)+10px)] right-3 z-30 inline-flex h-9 items-center gap-1.5 px-3 text-[12.5px] font-semibold"
          >
            <Minimize2 size={15} />
            <span>{t("whiteboard.detail.exitFocus")}</span>
          </button>
        )}

        {/* 悬浮顶栏 HUD（手机双胶囊 · iPad 左/右胶囊与中间 Dock 同一水平线，零双层堆叠） */}
        {(!focusMode || typing) && !presenting && (
          <div className="wb-header medium:inset-x-3 pointer-events-none absolute inset-x-2.5 top-[calc(var(--mobile-safe-top,0px)+8px)] z-25 flex items-center justify-between gap-2">
            {typing ? (
              <>
                <div className="wb-float-pill pointer-events-auto flex h-10 items-center px-3 text-[13.5px] font-bold">
                  {t("whiteboard.detail.editingText")}
                </div>
                <div className="wb-float-pill pointer-events-auto flex items-center gap-1 p-1">
                  <button
                    type="button"
                    onPointerDown={e => e.preventDefault()}
                    onClick={finish}
                    className="bg-accent text-ink-inverse inline-flex h-8 items-center gap-1 rounded-[10px] px-3 text-[13px] font-bold"
                  >
                    <Check size={15} strokeWidth={2.5} />
                    <span>{t("whiteboard.done")}</span>
                  </button>
                </div>
              </>
            ) : isPhone ? (
              <>
                <div className="wb-float-pill pointer-events-auto flex min-w-0 items-center gap-0.5 p-1">
                  <button
                    type="button"
                    aria-label={t("whiteboard.back")}
                    onClick={() => nav.goBack("ui")}
                    className="text-ink-2 active:bg-hover grid h-9 w-9 shrink-0 place-items-center rounded-[10px]"
                  >
                    <ChevronLeft size={20} strokeWidth={2.3} />
                  </button>
                  <button
                    type="button"
                    aria-label={t("whiteboard.pages")}
                    aria-expanded={pagesOpen}
                    onClick={() => {
                      if (!pen.busy) setPagesOpen(true);
                    }}
                    className="text-ink-1 active:bg-hover flex h-9 max-w-[146px] min-w-0 items-center gap-1 rounded-[10px] px-2 text-[13.5px] font-bold"
                  >
                    <span className="truncate">{currentPageTitle}</span>
                    {pages.length > 1 && (
                      <span className="font-tau-mono text-ink-3 shrink-0 text-[11px] font-semibold">
                        {currentIndex + 1}/{pages.length}
                      </span>
                    )}
                    <ChevronDown size={13} className="text-ink-3 shrink-0" />
                  </button>
                </div>

                <div className="wb-float-pill pointer-events-auto flex shrink-0 items-center gap-0.5 p-1">
                  {room && (
                    <button
                      type="button"
                      onClick={handleRoom}
                      className={cn(
                        "inline-flex h-8 items-center gap-1 rounded-[9px] px-2 text-[11.5px] font-bold",
                        roomPillTone
                      )}
                    >
                      <i className="h-1.5 w-1.5 rounded-full bg-current" />
                      <span>{roomPillText}</span>
                    </button>
                  )}
                  {canEdit && (
                    <>
                      <button
                        type="button"
                        aria-label={t("whiteboard.undo")}
                        disabled={!binding.canUndo()}
                        onClick={() => {
                          if (canNavigate()) binding.board?.undo();
                        }}
                        className="text-ink-2 active:bg-hover grid h-9 w-8 place-items-center rounded-[10px] disabled:opacity-35"
                      >
                        <Undo2 size={17} />
                      </button>
                      <button
                        type="button"
                        aria-label={t("whiteboard.redo")}
                        disabled={!binding.canRedo()}
                        onClick={() => {
                          if (canNavigate()) binding.board?.redo();
                        }}
                        className="text-ink-2 active:bg-hover grid h-9 w-8 place-items-center rounded-[10px] disabled:opacity-35"
                      >
                        <Redo2 size={17} />
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    aria-label={t(display ? "whiteboard.detail.closePanel" : "whiteboard.actions")}
                    onClick={() => {
                      if (pen.busy) return;
                      if (display) setDisplay(null);
                      else setPanel("menu");
                    }}
                    className={cn(
                      "grid h-9 w-9 place-items-center rounded-[10px]",
                      display ? "bg-accent-soft text-accent-text" : "text-ink-2 active:bg-hover"
                    )}
                  >
                    {display ? <X size={18} /> : <Ellipsis size={19} />}
                  </button>
                </div>
              </>
            ) : (
              /* iPad 顶栏左、右两段胶囊（中段由 Dock.tsx 居中对齐呈现，统一采用图标在上、文字在下） */
              <>
                <div className="wb-float-pill pointer-events-auto flex min-w-0 items-center gap-0.5 p-1">
                  <button
                    type="button"
                    aria-label={t("whiteboard.back")}
                    onClick={() => nav.goBack("ui")}
                    className="text-ink-2 hover:bg-hover wb-ipad-top-tile"
                  >
                    <ChevronLeft size={18} strokeWidth={2.2} />
                    <span>{t("whiteboard.detail.backShort")}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={t("whiteboard.outline")}
                    aria-pressed={display === "outline"}
                    onClick={() => toggleDisplay("outline")}
                    className={cn(
                      "wb-ipad-top-tile transition-colors",
                      display === "outline"
                        ? "bg-accent-soft text-accent-text font-bold"
                        : "text-ink-2 hover:bg-hover"
                    )}
                  >
                    <ListTree size={17} />
                    <span>{t("whiteboard.detail.outlineTool")}</span>
                  </button>
                  <span className="bg-line-1 mx-0.5 h-6 w-px shrink-0" aria-hidden />
                  <button
                    type="button"
                    aria-label={t("whiteboard.pages")}
                    aria-expanded={pagesOpen}
                    onClick={() => {
                      if (!pen.busy) setPagesOpen(true);
                    }}
                    className="text-ink-1 hover:bg-hover wb-board-title flex h-[46px] min-w-0 items-center gap-1 rounded-[11px] px-2 text-[13px] font-bold"
                  >
                    <span className="truncate">{boardTitle}</span>
                    <ChevronDown size={14} className="text-ink-3 shrink-0" />
                  </button>
                </div>

                <div className="wb-float-pill pointer-events-auto flex shrink-0 items-center gap-0.5 p-1">
                  {room ? (
                    <button
                      type="button"
                      onClick={handleRoom}
                      className={cn(
                        "inline-flex h-9 items-center gap-1.5 rounded-[10px] px-2.5 text-[12px] font-bold",
                        roomPillTone
                      )}
                    >
                      <i className="h-1.5 w-1.5 rounded-full bg-current" />
                      <span>{roomPillText}</span>
                    </button>
                  ) : (
                    canEdit && (
                      <button
                        type="button"
                        aria-label={t("whiteboard.publish")}
                        onClick={() => {
                          if (!pen.busy) setPanel("publish");
                        }}
                        className="text-ink-2 hover:bg-hover wb-ipad-top-tile"
                      >
                        <Users size={17} />
                        <span>{t("whiteboard.detail.shareShort")}</span>
                      </button>
                    )
                  )}
                  {canEdit && (
                    <button
                      type="button"
                      aria-label={t("whiteboard.properties")}
                      aria-pressed={display === "properties"}
                      onClick={() => toggleDisplay("properties")}
                      className={cn(
                        "wb-ipad-top-tile transition-colors",
                        display === "properties"
                          ? "bg-accent-soft text-accent-text font-bold"
                          : "text-ink-2 hover:bg-hover"
                      )}
                    >
                      <PanelRight size={17} />
                      <span>{t("whiteboard.detail.propsShort")}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={t("whiteboard.present")}
                    onClick={() => {
                      if (!pen.busy) setPanel("present");
                    }}
                    className="text-ink-2 hover:bg-hover wb-ipad-top-tile"
                  >
                    <Play size={16} />
                    <span>{t("whiteboard.detail.presentShort")}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={t("whiteboard.detail.focusMode")}
                    onClick={() => {
                      if (pen.busy) return;
                      setDisplay(null);
                      setFind(false);
                      setFocusMode(true);
                    }}
                    className="text-ink-2 hover:bg-hover wb-ipad-top-tile"
                  >
                    <Maximize2 size={16} />
                    <span>{t("whiteboard.detail.focusShort")}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={t("whiteboard.actions")}
                    onClick={() => {
                      if (!pen.busy) setPanel("menu");
                    }}
                    className="text-ink-2 hover:bg-hover wb-ipad-top-tile"
                  >
                    <Ellipsis size={18} />
                    <span>{t("whiteboard.detail.menuShort")}</span>
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {readOnlyReason && (
          <div
            role="alert"
            className="wb-float-pill text-danger absolute top-[calc(var(--mobile-safe-top,0px)+60px)] left-1/2 z-30 flex w-max max-w-[calc(100%-24px)] -translate-x-1/2 items-center gap-3 px-3.5 py-2 text-[13px] font-semibold"
          >
            <span>{t(readOnlyReason)}</span>
            {readOnlyReason === "whiteboard.error" && (
              <button
                type="button"
                onClick={() => void save()}
                className="text-accent-text font-bold"
              >
                {t("whiteboard.retry")}
              </button>
            )}
          </div>
        )}

        {find && <BoardFind key={page} binding={binding} close={() => setFind(false)} />}

        {/* 手机底部 5 槽悬浮工具岛（未选中元素时呈现；选中元素时原位让位给上下文选区操作坞） */}
        {isPhone &&
          !typing &&
          !presenting &&
          !focusMode &&
          !(canEdit && boardHud.hasSelection && boardHud.tool === SELECT_TOOL_ID) && (
            <div
              role="toolbar"
              aria-label={t("whiteboard.actions")}
              className="wb-float-pill wb-phone-tools absolute bottom-[calc(var(--mobile-screen-safe-bottom,0px)+12px)] left-1/2 z-25 flex -translate-x-1/2 items-center gap-1 rounded-[18px] px-1.5 py-1.5 shadow-[var(--tau-shadow-float)]"
            >
              <button
                type="button"
                aria-pressed={boardHud.tool === SELECT_TOOL_ID}
                onClick={() => {
                  if (canNavigate()) binding.board?.setActiveTool(SELECT_TOOL_ID);
                }}
                className={cn(
                  "flex h-11 min-w-[52px] flex-col items-center justify-center gap-0.5 rounded-[12px] px-2 text-[10px] font-semibold transition-colors",
                  boardHud.tool === SELECT_TOOL_ID
                    ? "bg-accent-soft text-accent-text"
                    : "text-ink-2 active:bg-hover"
                )}
              >
                <MousePointer2 size={17} />
                <span>{t("whiteboard.detail.selectTool")}</span>
              </button>

              <button
                type="button"
                disabled={!canEdit}
                aria-pressed={isInkMode}
                onClick={() => {
                  if (!canNavigate()) return;
                  setDisplay(null);
                  setFind(false);
                  if (isInkMode) binding.board?.setActiveTool(SELECT_TOOL_ID);
                  else binding.board?.setActiveTool(HANDWRITE_TOOL_ID);
                }}
                className={cn(
                  "flex h-11 min-w-[52px] flex-col items-center justify-center gap-0.5 rounded-[12px] px-2 text-[10px] font-semibold transition-colors disabled:opacity-40",
                  isInkMode ? "bg-accent-soft text-accent-text" : "text-ink-2 active:bg-hover"
                )}
              >
                <PenTool size={17} />
                <span>{t("whiteboard.detail.handwriteTool")}</span>
              </button>

              <button
                type="button"
                disabled={!canEdit}
                aria-label={t("whiteboard.insert")}
                onClick={() => {
                  if (!pen.busy) setPanel("insert");
                }}
                className="bg-accent text-ink-inverse shadow-lift grid h-11 w-12 place-items-center rounded-[13px] transition-opacity active:opacity-90 disabled:opacity-40"
              >
                <Plus size={21} strokeWidth={2.5} />
              </button>

              <button
                type="button"
                aria-pressed={display === "outline"}
                onClick={() => toggleDisplay("outline")}
                className={cn(
                  "flex h-11 min-w-[52px] flex-col items-center justify-center gap-0.5 rounded-[12px] px-2 text-[10px] font-semibold transition-colors",
                  display === "outline"
                    ? "bg-accent-soft text-accent-text"
                    : "text-ink-2 active:bg-hover"
                )}
              >
                <ListTree size={17} />
                <span>{t("whiteboard.detail.outlineTool")}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  if (canNavigate()) control.current?.fitAllElements(32, true);
                }}
                className="text-ink-2 active:bg-hover flex h-11 min-w-[52px] flex-col items-center justify-center gap-0.5 rounded-[12px] px-2 text-[10px] font-semibold"
              >
                <span className="text-[11.5px] font-bold tabular-nums">{boardHud.zoom}%</span>
                <span>{t("whiteboard.detail.fitTool")}</span>
              </button>
            </div>
          )}

        {/* iPad 右下缩放与本页查找胶囊（展开完整网格状态栏时让位避免重叠） */}
        {!isPhone && !typing && !presenting && !focusMode && display !== "grid" && (
          <div className="wb-float-pill absolute right-3.5 bottom-[calc(var(--mobile-screen-safe-bottom,0px)+14px)] z-20 flex items-center gap-0.5 p-1">
            <button
              type="button"
              aria-label={t("whiteboard.zoomOut")}
              onClick={() => {
                if (canNavigate()) control.current?.zoomOut();
              }}
              className="text-ink-2 hover:bg-hover grid h-8 w-8 place-items-center rounded-[9px]"
            >
              <Minus size={15} />
            </button>
            <button
              type="button"
              aria-label={t("whiteboard.full")}
              onClick={() => {
                if (canNavigate()) control.current?.fitAllElements(32, true);
              }}
              className="text-ink-2 hover:bg-hover hover:text-ink-1 h-8 rounded-[8px] px-2 text-[12px] font-semibold tabular-nums"
            >
              {boardHud.zoom}%
            </button>
            <button
              type="button"
              aria-label={t("whiteboard.zoomIn")}
              onClick={() => {
                if (canNavigate()) control.current?.zoomIn();
              }}
              className="text-ink-2 hover:bg-hover grid h-8 w-8 place-items-center rounded-[9px]"
            >
              <Plus size={15} />
            </button>
            <span className="bg-line-1 mx-0.5 h-5 w-px" aria-hidden />
            <button
              type="button"
              aria-label={t("whiteboard.searchPage")}
              aria-pressed={find}
              onClick={() => {
                if (!canNavigate()) return;
                binding.board?.setActiveTool(SELECT_TOOL_ID);
                setFind(prev => !prev);
              }}
              className={cn(
                "grid h-8 w-8 place-items-center rounded-[9px] transition-colors",
                find ? "bg-accent-soft text-accent-text" : "text-ink-2 hover:bg-hover"
              )}
            >
              <Search size={15} />
            </button>
          </div>
        )}
      </div>

      <MobileEditorBottomToolbar
        controller={toolbar}
        portalContainer={pageRoot}
        readonly={!canEdit || paused}
      />

      {!room && <BoardMindNotes binding={binding} session={session} key={page} />}
      <BoardActions
        binding={binding}
        session={session}
        control={control}
        capture={capture}
        panel={panel}
        setPanel={setPanel}
        display={display}
        toggle={toggleDisplay}
        find={() => {
          binding.board?.setActiveTool(SELECT_TOOL_ID);
          setFind(true);
        }}
        readonly={!canEdit}
        select={setPage}
      />

      <BoardPages
        binding={binding}
        pages={pages}
        current={page}
        select={setPage}
        save={save}
        editable={canEdit && !session.standalone}
        open={pagesOpen}
        canNavigate={canNavigate}
        openManager={() => {
          if (canNavigate()) setPagesOpen(true);
        }}
        close={() => setPagesOpen(false)}
        title={boardTitle}
      />
    </section>
  );
}

export default function WhiteboardPage({ target }: { target: BoardTarget }) {
  const nav = useNavigator();
  const { t } = useMobileI18n();
  const revision = useSyncExternalStore(
    mobileContentPlugins.subscribe,
    mobileContentPlugins.getRevision
  );
  const [value, setValue] = useState<Loaded>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify(target);
  usePageResourceEffect(() => {
    let disposed = false;
    let active: Loaded | undefined;
    setFailed(false);
    setValue(undefined);
    void start(target)
      .then(opened => {
        if (disposed) return opened.session.close();
        active = opened;
        setValue(opened);
      })
      .catch(() => {
        if (!disposed) setFailed(true);
      });
    return () => {
      disposed = true;
      void active?.session.close().catch(() => undefined);
    };
  }, [key, attempt, revision]);
  if (value) return <BoardView key={value.session.client.viewId} {...value} />;
  return (
    <div className="bg-page flex h-full flex-col">
      <PageHeader title={t("feature.whiteboards")} onBack={() => nav.goBack("ui")} />
      <div className="text-ink-2 grid flex-1 place-content-center gap-3 text-center" role="status">
        {t(failed ? "whiteboard.failed" : "whiteboard.opening")}
        {failed && (
          <>
            <button className="text-accent-text min-h-11" onClick={() => setAttempt(v => v + 1)}>
              {t("whiteboard.retry")}
            </button>
            <button
              className="text-accent-text min-h-11"
              onClick={() => nav.push("collaborationCenter")}
            >
              {t("whiteboard.checkRecovery")}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

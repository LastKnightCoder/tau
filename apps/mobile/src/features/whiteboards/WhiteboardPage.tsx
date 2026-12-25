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
import { Users, Check, ChevronDown, Ellipsis, X, Redo2, Undo2 } from "lucide-react";
import { UiProvider } from "@tau/ui";
import Whiteboard, { type ViewportMemory, type WhiteboardRef } from "@tau/whiteboard";
import {
  createInkWorkspace,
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
import {
  useBackHandler,
  useNavigator,
  usePageGuard,
  usePageLifecycle,
  usePageResourceEffect,
} from "../../router";
import { useMobileI18n } from "../../services/i18n-react";
import { MobileEditorBottomToolbar } from "../cards/editorToolbar/MobileEditorBottomToolbar";
import { createBoardText, prepareBoardText, useBoardTextToolbar } from "./BoardText";
import { createBoardPen } from "./nativePen";
import { BoardActions, BoardFind, type Panel, type Display } from "./BoardActions";
import { ReferenceFace } from "./BoardReferences";
import { openBoardSource } from "./boardSource";
import { toast } from "../../components/toast";
import { BoardPages } from "./BoardPages";
import { useBoardKeyboard } from "./useBoardKeyboard";
import { PageHeader, PageHeaderButton } from "../../components/PageHeader";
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
  const text = await prepareWhiteboardTextContracts(editor.dictionary);
  const session = await openWhiteboard(target);
  return {
    session,
    catalog,
    kit,
    wasm,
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
    createDocumentExtension({ Body: ReferenceFace }),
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
function BoardView({ session, builtins, wasm, catalog, kit }: Loaded) {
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
  const control = useRef<WhiteboardRef>(null);
  const capture = useRef<WhiteboardCapture>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [find, setFind] = useState(false);
  const [display, setDisplay] = useState<Display | null>(null);
  const [presenting, setPresenting] = useState(false);
  const [pen] = useState(createBoardPen);
  const [paused, setPaused] = useState(false);
  const [pagesOpen, setPagesOpen] = useState(false);
  const [page, setPage] = useState(session.pageId);
  const status = useSyncExternalStore(client.subscribe, client.getSnapshot);
  const view = useMemo(() => rememberView(session, page), [session, page]);
  const room = session.room;
  useCollaborationRuntime(!!room);
  const roomStatus = useSyncExternalStore(
    room?.subscribe ?? emptySubscribe,
    room?.status ?? localStatus
  );
  const readonly = !room && client.doc.share.has("meta");
  const blocked = roomStatus === "blocked";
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
        ink: createInkWorkspace(wasm, pen.attach),
        touchControls: true,
        inkDraftScope: whiteboardDraftScope(session.identity),
        inkDrafts: room || readonly ? undefined : client.inkDrafts,
        canWriteInkBlocks: () => !readonly && !room && !client.doc.share.has("meta"),
        canWrite: () =>
          !readonly &&
          (!room || room.canEdit()) &&
          !client.isDisposed &&
          !client.getSnapshot().frozen &&
          client.getSnapshot().phase !== "error",
        readResource: session.readResource,
        uploadResource: session.uploadResource,
        referenceEntity: session.referenceEntity,
        resolveEntity: session.resolveEntity,
        flushFragmentWrites: () => client.flush(),
        coalesceLocalGesture: () => true,
      }),
    [client, session, builtins, wasm, readonly, pen, access, catalog, room]
  );
  const extensions = useMemo(() => boardExtensions(session, capture), [session]);
  const pages = client.model.read().pages;
  const current = pages.find(item => item.id === page);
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
  const save = useCallback(
    () =>
      client.flush().then(
        () => true,
        () => false
      ),
    [client]
  );
  const nativeAllowed = !(
    readonly ||
    blocked ||
    paused ||
    panel ||
    pagesOpen ||
    typing ||
    failed ||
    find ||
    display ||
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
      if (element)
        void openBoardSource(session, nav, element).catch(() =>
          toast.error(t("whiteboard.missing"))
        );
    };
    board.on("tau.document.open", open);
    return () => {
      board.off("tau.document.open", open);
    };
  }, [binding, session, nav, t]);
  usePageGuard(async () => {
    if (pen.busy) return false;
    if (!blocked) return save();
    return client.preservePending().then(
      () => true,
      () => false
    );
  });
  usePageLifecycle({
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
  return (
    <section
      ref={setPageRoot}
      data-panel={display ?? undefined}
      data-presenting={presenting || undefined}
      data-typing={typing || undefined}
      className="mobile-whiteboard bg-page text-ink-1 flex h-full min-h-0 flex-col"
    >
      <PageHeader
        onBack={() => nav.goBack("ui")}
        title={
          typing ? null : (
            <button
              type="button"
              aria-label={t("whiteboard.pages")}
              aria-expanded={pagesOpen}
              className="flex h-11 max-w-full items-center gap-1"
              onClick={() => {
                if (!pen.busy) setPagesOpen(true);
              }}
            >
              <span className="truncate">
                {current?.title || client.getSummary().title || t("whiteboard.title")}
              </span>
              <ChevronDown size={15} />
            </button>
          )
        }
        actions={
          <>
            <span className="sr-only" role="status">
              {t(
                failed
                  ? "whiteboard.error"
                  : status.phase === "saved"
                    ? "whiteboard.saved"
                    : "whiteboard.saving"
              )}
            </span>
            {!typing && room && (
              <PageHeaderButton
                icon={<Users size={20} />}
                aria-label={t("whiteboard.members")}
                onClick={() => nav.push("memberSheet", { documentId: session.identity.documentId })}
              />
            )}
            {typing && (
              <PageHeaderButton
                icon={<Check size={20} />}
                aria-label={t("whiteboard.done")}
                onPointerDown={e => e.preventDefault()}
                onClick={finish}
              />
            )}
            {!typing && !readonly && !blocked && (
              <div className="board-phone-history">
                <PageHeaderButton
                  icon={<Undo2 size={19} />}
                  aria-label={t("whiteboard.undo")}
                  disabled={!binding.canUndo() || failed}
                  onClick={() => binding.board?.undo()}
                />
                <PageHeaderButton
                  icon={<Redo2 size={19} />}
                  aria-label={t("whiteboard.redo")}
                  disabled={!binding.canRedo() || failed}
                  onClick={() => binding.board?.redo()}
                />
              </div>
            )}
            {!typing && (
              <PageHeaderButton
                icon={display || presenting ? <X size={19} /> : <Ellipsis size={20} />}
                aria-label={t(display || presenting ? "whiteboard.closed" : "whiteboard.actions")}
                onClick={() => {
                  if (pen.busy) return;
                  if (presenting) binding.board?.presentationManager.stopPresentationMode();
                  else if (display) setDisplay(null);
                  else setPanel("actions");
                }}
              />
            )}
          </>
        }
      />
      {room && (
        <button
          type="button"
          className="bg-surface text-ink-2 h-7 shrink-0 truncate px-2 text-xs"
          disabled={roomStatus === "connected"}
          onClick={() => {
            if (blocked) setPanel("actions");
            else void session.refresh();
          }}
        >
          {t(
            blocked
              ? "whiteboard.roomBlocked"
              : roomStatus === "pending"
                ? "whiteboard.roomPending"
                : roomStatus === "connected"
                  ? "whiteboard.roomConnected"
                  : "whiteboard.roomOffline"
          )}
        </button>
      )}
      {find && <BoardFind key={page} binding={binding} close={() => setFind(false)} />}
      {failed && (
        <div
          role="alert"
          className="bg-surface text-danger flex items-center justify-between px-4 py-2"
        >
          {t("whiteboard.error")}
          <button className="text-accent-text" onClick={() => void save()}>
            {t("whiteboard.retry")}
          </button>
        </div>
      )}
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
              readonly={blocked || readonly || status.frozen || failed || !current}
              showStatusBar={display === "grid"}
              showSidebar={display === "outline"}
              showAttributeSetter={display === "properties"}
              onPresentationModeChange={setPresenting}
              className="h-full w-full"
            />
          </TextEditorFocusContext>
        </UiProvider>
      </div>
      <MobileEditorBottomToolbar
        controller={toolbar}
        portalContainer={pageRoot}
        readonly={blocked || readonly || status.frozen || failed || !current || paused}
      />
      <BoardActions
        binding={binding}
        session={session}
        control={control}
        capture={capture}
        panel={panel}
        setPanel={setPanel}
        display={display}
        toggle={value => {
          binding.board?.setActiveTool("tau.select");
          setDisplay(value);
        }}
        find={() => setFind(true)}
        readonly={blocked || readonly || status.frozen || failed}
        select={setPage}
      />
      <BoardPages
        binding={binding}
        pages={pages}
        current={page}
        select={setPage}
        save={save}
        editable={
          !blocked && !session.standalone && !readonly && !failed && !status.frozen && !!current
        }
        open={pagesOpen}
        close={() => setPagesOpen(false)}
        title={client.getSummary().title || t("feature.whiteboards")}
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

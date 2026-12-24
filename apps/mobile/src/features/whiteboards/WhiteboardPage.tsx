import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Check, ChevronDown, Maximize, Redo2, Undo2 } from "lucide-react";
import { UiProvider } from "@tau/ui";
import Whiteboard, { type ViewportMemory, type WhiteboardRef } from "@tau/whiteboard";
import {
  createInkWorkspace,
  createWhiteboardBinding,
  prepareBuiltinWhiteboardTypes,
} from "@tau/whiteboard/collaboration";
import {
  createArrowExtension,
  createColumnExtension,
  createGeometryExtension,
  createHandwriteExtension,
  createRichTextExtension,
  createImageExtension,
  createMindExtension,
  createFrameExtension,
  createInteractionExtension,
  type MediaExtensionOptions,
} from "@tau/whiteboard/extensions";
import { base64ToBytes } from "@tau/collaboration";
import { useNavigator, usePageGuard, usePageLifecycle, usePageResourceEffect } from "../../router";
import { useMobileI18n } from "../../services/i18n-react";
import BottomSheet from "../../components/BottomSheet";
import { PageHeader, PageHeaderButton } from "../../components/PageHeader";
import { resolveLocalMediaSource } from "../../components/editor/localMedia";
import { openWhiteboard, type MobileBoardSession } from "./session";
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
  const modules = await (prepared ??= prepareCanvas().catch(error => {
    prepared = undefined;
    throw error;
  }));
  const session = await openWhiteboard(target);
  return { session, ...modules };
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

function boardExtensions(session: MobileBoardSession) {
  const Image: NonNullable<MediaExtensionOptions["Image"]> = ({ url, ...props }) => {
    const [src, setSrc] = useState("");
    useEffect(() => {
      let alive = true;
      setSrc("");
      void resolveLocalMediaSource(url, { resolveResource: session.resolve })
        .then(value => {
          if (alive) setSrc(value);
        })
        .catch(() => {
          if (alive) setSrc("");
        });
      return () => {
        alive = false;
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
        …
      </div>
    );
  };
  return [
    createArrowExtension(),
    createGeometryExtension(),
    createHandwriteExtension(),
    createRichTextExtension(),
    createImageExtension({ Image }),
    createMindExtension(),
    createFrameExtension(),
    createColumnExtension(),
    createInteractionExtension(),
  ];
}

function BoardView({ session, builtins, wasm }: Loaded) {
  const { client } = session;
  const { t } = useMobileI18n();
  const nav = useNavigator();
  const control = useRef<WhiteboardRef>(null);
  const initialized = useRef(false);
  const [pagesOpen, setPagesOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [page, setPage] = useState(session.pageId);
  const status = useSyncExternalStore(client.subscribe, client.getSnapshot);
  const view = useMemo(() => rememberView(session, page), [session, page]);
  const readonly = client.doc.share.has("meta");
  const binding = useMemo(
    () =>
      createWhiteboardBinding(client.model, {
        pageId: session.pageId,
        documentId: session.identity.documentId,
        types: builtins.types,
        preparedContracts: builtins.prepared,
        ink: createInkWorkspace(wasm, { touchControls: true }),
        canWriteInkBlocks: () => !readonly,
        canWrite: () =>
          !readonly &&
          !client.isDisposed &&
          !client.getSnapshot().frozen &&
          client.getSnapshot().phase !== "error",
        readResource: session.readResource,
        flushFragmentWrites: () => client.flush(),
        coalesceLocalGesture: () => true,
      }),
    [client, session, builtins, wasm, readonly]
  );
  const extensions = useMemo(() => boardExtensions(session), [session]);
  const pages = client.model.read().pages;
  const current = pages.find(item => item.id === page);
  const failed = status.phase === "error";
  const save = useCallback(
    () =>
      client.flush().then(
        () => true,
        () => false
      ),
    [client]
  );
  usePageGuard(save);
  usePageLifecycle({
    onPause: () => {
      void save();
    },
    onResume: () => {
      void session.refresh().catch(() => undefined);
    },
  });
  useLayoutEffect(() => {
    if (!initialized.current && binding.board) {
      binding.board.setActiveTool("tau.hand");
      initialized.current = true;
    }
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
  const change = async (id: string) => {
    if (switching) return;
    setSwitching(true);
    try {
      if ((await save()) && client.model.read().pages.some(p => p.id === id)) {
        binding.switchPage(id);
        setPage(id);
        setPagesOpen(false);
      }
    } finally {
      setSwitching(false);
    }
  };
  return (
    <section className="mobile-whiteboard bg-page text-ink-1 flex h-full min-h-0 flex-col">
      <PageHeader
        onBack={() => nav.goBack("ui")}
        title={
          <button
            type="button"
            aria-label={t("whiteboard.pages")}
            aria-expanded={pagesOpen}
            className="flex h-11 max-w-full items-center gap-1"
            onClick={() => setPagesOpen(true)}
          >
            <span className="truncate">
              {current?.title || client.getSummary().title || t("whiteboard.title")}
            </span>
            <ChevronDown size={15} />
          </button>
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
            {!readonly && (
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
            <PageHeaderButton
              icon={<Maximize size={19} />}
              aria-label={t("whiteboard.full")}
              onClick={() => control.current?.fitAllElements(32, false)}
            />
          </>
        }
      />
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
      <div className="board-paper relative min-h-0 flex-1 overflow-hidden">
        <UiProvider className="h-full">
          <Whiteboard
            ref={control}
            document={binding}
            extensions={extensions}
            initData={[]}
            viewportMemory={view}
            readonly={readonly || status.frozen || failed || !current}
            showStatusBar={false}
            showSidebar={false}
            showAttributeSetter={false}
            className="h-full w-full"
          />
        </UiProvider>
      </div>
      <BottomSheet
        open={pagesOpen}
        onClose={() => setPagesOpen(false)}
        title={client.getSummary().title || t("feature.whiteboards")}
      >
        <div className="overflow-y-auto px-3 pb-4">
          {pages.map((item, i) => (
            <button
              key={item.id}
              aria-current={page === item.id ? "page" : undefined}
              disabled={switching}
              className="active:bg-press aria-[current=page]:text-accent-text flex min-h-12 w-full items-center gap-3 rounded-xl px-3"
              onClick={() => void change(item.id)}
            >
              <span className="text-ink-3 text-sm tabular-nums">{i + 1}</span>
              <span className="flex-1 truncate text-left">
                {item.title || t("whiteboard.title")}
              </span>
              {page === item.id && <Check size={18} />}
            </button>
          ))}
        </div>
      </BottomSheet>
    </section>
  );
}

export default function WhiteboardPage({ target }: { target: BoardTarget }) {
  const nav = useNavigator();
  const { t } = useMobileI18n();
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
  }, [key, attempt]);
  if (value) return <BoardView key={value.session.client.viewId} {...value} />;
  return (
    <div className="bg-page flex h-full flex-col">
      <PageHeader title={t("feature.whiteboards")} onBack={() => nav.goBack("ui")} />
      <div className="text-ink-2 grid flex-1 place-content-center gap-3 text-center" role="status">
        {t(failed ? "whiteboard.failed" : "whiteboard.opening")}
        {failed && (
          <button className="text-accent-text min-h-11" onClick={() => setAttempt(v => v + 1)}>
            {t("whiteboard.retry")}
          </button>
        )}
      </div>
    </div>
  );
}

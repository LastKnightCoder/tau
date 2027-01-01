import { useInkRecognition } from "@/features/shared/ink/useInkRecognition";
import { whiteboardDraftScope } from "@tau/collaboration/whiteboard-session";
import type { BackgroundBoard } from "@/services/whiteboard-documents/background";
import { useWhiteboardChromeI18n } from "../i18n-chrome";
import { createViewportMemory } from "../viewportMemory";
import {
  createWhiteboardHostExecutors,
  registerActiveWhiteboardHost,
} from "@/services/whiteboard-documents/agent-scope";
import { whiteboardAgentTools } from "@/services/whiteboard-documents/agent-tools";
import { getWhiteboardBodyKit } from "@/features/shared/whiteboard/editorKit";
import {
  referenceWhiteboardEntity,
  resolveWhiteboardEntity,
  resolveWhiteboardDocumentResource,
  whiteboardLibraryReference,
  downloadWhiteboardDocumentResource,
  importWhiteboardDocumentResource,
  readWhiteboardDocumentResource,
  copyWhiteboardDocumentContent,
} from "@/commands/whiteboard-document";
import { useDesktopPlugins } from "@/app/plugins/context";
import { desktopContentPlugins } from "../../../../shared/content-plugins";
import type { WhiteboardContractCatalog } from "@tau/whiteboard/collaboration";
import {
  useEffect,
  useImperativeHandle,
  useInsertionEffect,
  useMemo,
  useRef,
  useLayoutEffect,
  useSyncExternalStore,
  type Ref,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { Button, Loading } from "@tau/ui";
import {
  createInkWorkspace,
  createWhiteboardBinding,
  prepareBuiltinWhiteboardTypes,
  prepareWhiteboardTextContracts,
} from "@tau/whiteboard/collaboration";
import type { WhiteboardExtension } from "@tau/whiteboard";
import type { WhiteboardCapture } from "@tau/whiteboard/extensions";
import Whiteboard from "@/features/shared/whiteboard/DesktopWhiteboard";
import useSettingStore from "@/stores/useSettingStore";
import {
  whiteboardDocumentEntry,
  whiteboardRemoteSync,
} from "@/services/whiteboard-documents/registry";
import type { WhiteboardDocumentClient } from "@/services/whiteboard-documents/client";
import { uploadWhiteboardResource } from "@/services/whiteboard-documents/resources";
import type { BoardCanvasHandle } from "./BoardCanvas";
import {
  PendingTransition,
  WhiteboardCollaborationBoundary,
  WhiteboardCollaborationBar,
  WhiteboardShareEntry,
} from "./WhiteboardCollaborationBar";
import { usePageOptional } from "@/page/PageProvider";

async function prepareInk() {
  const { default: base64 } = await import("virtual:tau-ink-wasm");
  const bytes =
    typeof Uint8Array.fromBase64 === "function"
      ? Uint8Array.fromBase64(base64)
      : Uint8Array.from(atob(base64), c => c.charCodeAt(0));
  return createInkWorkspace(await WebAssembly.compile(bytes));
}

interface Props {
  background?: BackgroundBoard;
  contentId: number;
  documentId: string;
  pageId: string;
  extensions?: readonly WhiteboardExtension[];
  /** 独立白板页面提供元素树、共享入口和当前白板工具。 */
  standalone?: boolean;
  /** 外部强制只读（如只读正文里的嵌入式白板）。 */
  readonly?: boolean;
  showToolbar?: boolean;
  showStatusBar?: boolean;
  toolbarRightInset?: number;
  /** 显式注册为活跃白板工具宿主时的优先级（如右侧 WhiteboardDock 高于背景白板页） */
  hostPriority?: number;
  hostActive?: boolean;
  onPresentationModeChange?: (value: boolean) => void;
  onDockWidthChange?: (value: number) => void;
  ref?: Ref<BoardCanvasHandle>;
}
export function DocumentBoardCanvas(props: Props) {
  const { t } = useWhiteboardChromeI18n();
  const pluginRevision = useSyncExternalStore(
    desktopContentPlugins.subscribe,
    desktopContentPlugins.getRevision,
    desktopContentPlugins.getRevision
  );
  const contracts = useQuery({
    queryKey: ["whiteboard-plugin-contracts", pluginRevision],
    queryFn: async () => {
      const [catalog, builtins, ink] = await Promise.all([
        desktopContentPlugins.prepareWhiteboardContracts(),
        prepareBuiltinWhiteboardTypes(),
        prepareInk(),
      ]);
      const editor = await desktopContentPlugins.prepareEditorContracts(
        getWhiteboardBodyKit().extensions
      );
      const prepared = await prepareWhiteboardTextContracts(editor.dictionary);
      return { catalog, builtins, editor, prepared, ink };
    },
    staleTime: Infinity,
  });
  const databaseName = useSettingStore(state => state.setting.database.active);
  if (
    props.background &&
    databaseName.replace(/\.db$/, "") !== props.background.databaseName.replace(/\.db$/, "")
  )
    throw new Error("资料库已切换，请重新定位白板");
  const entry = useMemo(
    () => whiteboardDocumentEntry({ databaseName, contentId: props.contentId }, props.documentId),
    [databaseName, props.contentId, props.documentId]
  );
  // Activity 停驻会回收普通 effect，插入期持有只在真实卸载或目标变化时释放。
  useInsertionEffect(() => entry.retain(), [entry]);
  const session = useSyncExternalStore(entry.subscribe, entry.getSnapshot, entry.getSnapshot);
  const retry = () => void entry.open().catch(() => undefined);
  useEffect(() => {
    void entry.open().catch(() => undefined);
  }, [entry]);
  if (contracts.isPending) return <Loading />;
  const error = session.error ?? contracts.error;
  if (props.background && error) throw error;
  const recovery = (
    <WhiteboardCollaborationBoundary resetKey={props.documentId}>
      <PendingTransition
        databaseName={databaseName}
        documentId={props.documentId}
        onSettled={retry}
      >
        <div role="alert" className="text-ink-2 p-3">
          {t(session.client ? "chrome.sessionFailed" : "chrome.documentFailed")}
          {error instanceof Error ? error.message : t("chrome.retryHint")}
          <Button
            onClick={() =>
              void Promise.allSettled([entry.open(), contracts.isError && contracts.refetch()])
            }
          >
            {t("chrome.retry")}
          </Button>
        </div>
      </PendingTransition>
    </WhiteboardCollaborationBoundary>
  );
  if (contracts.isError || !contracts.data) return recovery;
  if (!session.client || session.client.isDisposed)
    return session.phase === "error" ? recovery : <Loading />;
  return (
    <div className="flex h-full min-h-0 flex-col">
      {session.phase === "error" && recovery}
      {session.phase === "opening" && (
        <div role="status" className="text-ink-2 p-3">
          {t("chrome.sessionOpening")}
        </div>
      )}
      <div className="min-h-0 flex-1">
        <BoundDocumentCanvas
          key={`${pluginRevision}:${session.client.viewId}`}
          {...props}
          client={session.client}
          catalog={contracts.data.catalog}
          ink={contracts.data.ink}
          builtins={contracts.data.builtins}
          editor={contracts.data.editor}
          editorPrepared={contracts.data.prepared}
        />
      </div>
    </div>
  );
}
function hasSharedResources(client: WhiteboardDocumentClient) {
  const remote = whiteboardRemoteSync(client);
  return !!remote && remote.getSnapshot().phase !== "local";
}

function BoundDocumentCanvas({
  client,
  catalog,
  ink,
  builtins,
  editor,
  editorPrepared,
  pageId: requestedPage,
  documentId,
  standalone,
  readonly: externalReadonlyProp,
  showToolbar,
  showStatusBar,
  toolbarRightInset,
  hostPriority,
  hostActive = true,
  background,
  extensions,
  ref,
  onPresentationModeChange,
  onDockWidthChange,
}: Props & {
  client: WhiteboardDocumentClient;
  catalog: WhiteboardContractCatalog;
  ink: ReturnType<typeof createInkWorkspace>;
  builtins: Awaited<ReturnType<typeof prepareBuiltinWhiteboardTypes>>;
  editor: Awaited<ReturnType<typeof desktopContentPlugins.prepareEditorContracts>>;
  editorPrepared: Awaited<ReturnType<typeof prepareWhiteboardTextContracts>>;
}) {
  const pluginRuntime = useDesktopPlugins(),
    runtimeRef = useRef(pluginRuntime);
  runtimeRef.current = pluginRuntime;
  const externalReadonly = Boolean(externalReadonlyProp);
  const externalReadonlyRef = useRef(externalReadonly);
  externalReadonlyRef.current = externalReadonly;
  const readReadonly = () => client.getSnapshot().frozen || client.getSnapshot().phase === "error";
  const sessionReadonly = useSyncExternalStore(client.subscribe, readReadonly, readReadonly);
  const readonly = externalReadonly || sessionReadonly;
  useInsertionEffect(() => client.retainModel(), [client]);
  const registerLeaveGuard = usePageOptional()?.registerLeaveGuard;
  // 已绑定的房间可能早已删除个人库上次停留的页面。
  const pageId = useMemo(() => {
    if (!client.doc.share.has("meta")) return requestedPage;
    const pages = client.model.readPageHeaders();
    return pages.find(page => page.id === requestedPage)?.id ?? pages[0]?.id ?? requestedPage;
  }, [client, requestedPage]);
  const { open: recognize, dialog: recognition } = useInkRecognition(
    client.target.databaseName,
    pageId
  );
  const initialPage = useRef(pageId);
  const viewportMemory = useMemo(
    () =>
      background ? undefined : createViewportMemory(client.target.databaseName, documentId, pageId),
    [background, client, documentId, pageId]
  );
  const binding = useMemo(() => {
    const identity = client.identity;
    if (!identity) throw new Error("白板文档会话尚未打开");
    const activations = new Map<string, unknown>();
    return createWhiteboardBinding(client.model, {
      pageId: initialPage.current,
      documentId: identity.documentId,
      ink: canvas => ink(canvas, recognize),
      canWriteInkBlocks: () => !client.doc.share.has("meta") && !hasSharedResources(client),
      inkDrafts: client.inkDrafts,
      inkDraftScope: whiteboardDraftScope(identity),
      createContentCopy: async id => {
        await client.flush();
        if (!client.leaseId) throw new Error("白板会话已关闭");
        return copyWhiteboardDocumentContent(client.leaseId, id);
      },
      readResource: (...args) => {
        if (!client.leaseId) throw new Error("白板会话已关闭");
        return readWhiteboardDocumentResource(client.leaseId, ...args);
      },
      uploadResource: file => {
        return uploadWhiteboardResource(
          client,
          new File([file.blob], file.name, { type: file.mime }),
          { preserveOriginal: true, collaboration: hasSharedResources(client) }
        );
      },
      importResource: (reference, source) => {
        if (!client.leaseId) throw new Error("白板会话已关闭");
        return importWhiteboardDocumentResource(client.leaseId, source, reference);
      },
      flushFragmentWrites: () => client.flush(),
      referenceEntity: (kind, id) => referenceWhiteboardEntity(identity.databaseName, kind, id),
      resolveEntity: reference => resolveWhiteboardEntity(identity.databaseName, reference),
      types: builtins.types,
      preparedContracts: [...builtins.prepared, ...editorPrepared],
      editorVersions: editor,
      catalog,
      canEditContract: entry => {
        try {
          const storage = runtimeRef.current?.host.getStorage(entry.contract.owner);
          if (!storage) return false;
          if (
            activations.has(entry.contract.owner) &&
            activations.get(entry.contract.owner) !== storage
          )
            return false;
          activations.set(entry.contract.owner, storage);
          return true;
        } catch {
          return false;
        }
      },
      coalesceLocalGesture: () => whiteboardRemoteSync(client)?.getSnapshot().phase === "local",
      canWrite: () =>
        !externalReadonlyRef.current &&
        !client.getSnapshot().frozen &&
        client.getSnapshot().phase !== "error",
    });
  }, [client, catalog, builtins, editor, editorPrepared, ink, recognize]);
  useInsertionEffect(
    () => client.registerInputFlush(() => binding.flushInputs()),
    [client, binding]
  );
  useLayoutEffect(() => {
    if (binding.pageId !== pageId) binding.switchPage(pageId);
  }, [binding, pageId]);
  useImperativeHandle(
    ref,
    () => ({
      flush: () => client.flush(),
      document: {
        snapshot: () => client.model.read(),
        pageTitle: pageId => binding.pageTitle(pageId),
        duplicatePage: async pageId => {
          const id = await binding.duplicatePage(pageId);
          await client.flush();
          return id;
        },
        submit: async commands => {
          const result = binding.submit(commands);
          await client.flush();
          return result;
        },
      },
    }),
    [client, binding]
  );
  useEffect(() => {
    if (background || !registerLeaveGuard) return;
    return registerLeaveGuard(async () => {
      try {
        if (client.needsReopen || client.isDisposed) {
          await client.preservePending();
          return true;
        }
        await client.flush();
        return true;
      } catch {
        return false;
      }
    });
  }, [registerLeaveGuard, client, background]);
  const remoteSync = whiteboardRemoteSync(client);
  const captureRef = useRef<WhiteboardCapture>(null);
  useLayoutEffect(() => {
    if (!background && (!hostActive || (!standalone && hostPriority === undefined))) return;
    const hostId = "whiteboard-" + crypto.randomUUID();
    const lifetime = new AbortController();
    const tools = whiteboardAgentTools(
      hostId,
      binding,
      client,
      remoteSync,
      lifetime.signal,
      undefined,
      captureRef,
      Boolean(background)
    );
    const host = {
      hostId,
      documentId,
      pageId,
      databaseName: client.target.databaseName,
      priority: hostPriority ?? 0,
      lifetime: lifetime.signal,
      executors: createWhiteboardHostExecutors(tools),
    };
    const release = background ? undefined : registerActiveWhiteboardHost(host);
    if (background) {
      if (binding.pageId !== pageId || !client.model.read().pages.some(page => page.id === pageId))
        background.fail(new Error("白板页已移除"));
      else background.ready(host);
    }
    return () => {
      lifetime.abort();
      if (!background) remoteSync?.reportAgent(null);
      release?.();
    };
  }, [
    binding,
    client,
    documentId,
    standalone,
    hostPriority,
    hostActive,
    pageId,
    remoteSync,
    background,
  ]);
  return (
    <div className="flex h-full min-h-0 flex-col">
      {recognition}
      {!background && (
        <WhiteboardCollaborationBoundary resetKey={client.viewId}>
          <WhiteboardCollaborationBar client={client} documentId={documentId} />
        </WhiteboardCollaborationBoundary>
      )}
      <div className="min-h-0 flex-1" onCompositionEndCapture={() => client.finishComposition()}>
        <Whiteboard
          key={client.viewId}
          captureRef={captureRef}
          document={binding}
          viewportMemory={viewportMemory}
          {...(background
            ? { showToolbar: false, showAttributeSetter: false, showStatusBar: false }
            : {
                ...(showToolbar !== undefined ? { showToolbar } : {}),
                ...(showStatusBar !== undefined ? { showStatusBar } : {}),
                ...(toolbarRightInset !== undefined ? { toolbarRightInset } : {}),
              })}
          presence={!background && remoteSync ? { pageId, channel: remoteSync } : undefined}
          documentResources={{
            upload: (file, options) =>
              uploadWhiteboardResource(client, file, {
                collaboration: hasSharedResources(client),
                signal: options?.signal,
              }),
            uploadAttachment: (file, signal) =>
              uploadWhiteboardResource(client, file, {
                collaboration: hasSharedResources(client),
                preserveOriginal: true,
                signal,
              }),
            download: async reference => {
              if (!client.leaseId) throw new Error("白板会话已关闭");
              if (!(await downloadWhiteboardDocumentResource(client.leaseId, reference)))
                throw new Error("用户取消了下载");
            },
            resolveLibraryReference: async reference => {
              if (!client.leaseId) throw new Error("白板会话已关闭");
              return whiteboardLibraryReference(client.leaseId, reference);
            },
            remoteResourceToLocal: async reference => {
              if (!client.leaseId) throw new Error("白板会话已关闭");
              return resolveWhiteboardDocumentResource(client.leaseId, reference);
            },
          }}
          initData={[]}
          readonly={readonly}
          className="h-full w-full"
          showSidebar={standalone}
          enableFind={standalone}
          extensions={extensions}
          onPresentationModeChange={onPresentationModeChange}
          onDockWidthChange={onDockWidthChange}
          statusBarEnd={
            standalone ? (
              <WhiteboardCollaborationBoundary resetKey={client.viewId}>
                <WhiteboardShareEntry client={client} documentId={documentId} />
              </WhiteboardCollaborationBoundary>
            ) : undefined
          }
        />
      </div>
    </div>
  );
}

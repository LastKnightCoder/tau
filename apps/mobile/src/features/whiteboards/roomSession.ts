import * as Y from "yjs";
import {
  DocumentSyncSession,
  isCollaborationResource,
  WHITEBOARD_DOCUMENT_VERSION,
  WhiteboardModel,
  type DocumentSyncState,
  type DocumentProtocol,
} from "@tau/collaboration";
import {
  WhiteboardDocumentClient,
  whiteboardDraftScope,
  type WhiteboardDocumentEvent,
  type WhiteboardLocalBackend,
} from "@tau/collaboration/whiteboard-session";
import {
  assertContentWriteContext,
  type ContentWriteContext,
} from "../../services/content-write-context";
import { registerContentWriter } from "../../services/contentWriteCoordinator";
import { roomReader } from "./roomAssets";
import { collabResource, uploadResource } from "../../services/tauri";
import { collaborationManager as manager } from "../collaboration/core/manager";
import { useCollaborationStore } from "../collaboration/core/store";
import {
  openRoomJournal,
  boardTransport,
  stageBoardUpdate,
  whiteboardLibraryKey,
  whiteboardRoomKey,
} from "./roomJournal";
import { connectBoardRoom } from "./roomPresence";
import { closeDocument, leaveDocument } from "../collaboration/core/rest";
import { bindingForBoard, type BoardBinding } from "./roomBinding";
import type { StoredBoard } from "./checkpoint";
import { boardOutbox, closeBoundRoom, keepBoardCopy, type PersonalBoardSession } from "./session";

type RoomStatus = "connected" | "pending" | "offline" | "blocked";
function workingCopy({ confirmed, pending }: DocumentSyncState) {
  return pending.length
    ? Y.mergeUpdates([confirmed.state, ...pending.map(item => item.update)])
    : confirmed.state;
}

export async function openBoardRoom(
  documentId: string,
  context: ContentWriteContext,
  binding?: BoardBinding,
  source?: Pick<StoredBoard, "pageId" | "standalone">
) {
  const preferredPage = source?.pageId;
  await manager.whenReady();
  const room = (await manager.listRooms()).get(documentId);
  const { serverUrl, deviceId } = manager;
  if (
    !deviceId ||
    manager.stopped ||
    room?.kind !== "whiteboard" ||
    room.protocolVersion !== WHITEBOARD_DOCUMENT_VERSION ||
    room.status !== "active"
  )
    throw new Error("共享白板不可用");
  const owner = room.role === "owner";
  if (
    binding &&
    (!owner ||
      binding.roomId !== documentId ||
      binding.serverUrl !== serverUrl ||
      binding.deviceId !== deviceId ||
      binding.identity.databaseName !== whiteboardLibraryKey(context))
  )
    throw new Error("白板原稿与共享房间不匹配");
  manager.changed();
  const collaboration = { serverUrl, documentId };
  const databaseName = whiteboardRoomKey(context, serverUrl, deviceId);
  const key = JSON.stringify([databaseName, documentId]);
  const journal = await openRoomJournal(key, context.generation);
  let cleanup = () => journal.close();
  async function open() {
    const sync = await DocumentSyncSession.open(
      documentId,
      journal,
      boardTransport(serverUrl, documentId, () => assertContentWriteContext(context))
    );
    await sync.synchronize();
    const initial = sync.snapshot();
    const { protocol } = initial.confirmed;
    if (protocol.version !== WHITEBOARD_DOCUMENT_VERSION) throw new Error("需要升级白板");
    const { baselineId, epoch } = protocol;
    const identity = { databaseName, documentId, sourceId: serverUrl, baselineId, epoch };
    const state = workingCopy(initial);
    const model = await WhiteboardModel.openCheckpoint(state);
    const pages = model.read().pages;
    const pageId = pages.find(page => page.id === preferredPage)?.id ?? pages[0]?.id;
    model.dispose();
    model.doc.destroy();
    if (!pageId) throw new Error("共享白板没有可用页面");
    let status: RoomStatus = initial.blocked
      ? "blocked"
      : initial.pending.length
        ? "pending"
        : "connected";
    let disposed = false;
    let exiting = false;
    let revision = 0;
    let confirmed = protocol.revision;
    const listeners = new Set<() => void>(),
      missing = new Set<() => void>();
    const set = (next: RoomStatus) => {
      if (disposed || status === next || status === "blocked") return;
      status = next;
      for (const listener of listeners) listener();
    };
    function allowed() {
      const info = manager.rooms.get(documentId);
      return (
        !disposed &&
        !manager.stopped &&
        manager.deviceId === deviceId &&
        manager.serverUrl === serverUrl &&
        info?.kind === "whiteboard" &&
        info.status === "active" &&
        info.protocolVersion === protocol.version
      );
    }
    function check() {
      assertContentWriteContext(context);
      if (!allowed() || status === "blocked") throw new Error("白板访问权限或代次已变化");
    }
    function checkAccess() {
      assertContentWriteContext(context);
      if (!allowed()) throw new Error("共享白板不可用");
    }
    checkAccess();
    let receive: ((event: WhiteboardDocumentEvent) => void) | undefined;
    const receipt = () => ({ revision, projectedRevision: revision });
    const leaseId = crypto.randomUUID();
    const backend: WhiteboardLocalBackend = {
      open: async () => ({ identity, leaseId, pageId, ...receipt(), state }),
      snapshot: async () => ({
        identity,
        leaseId,
        pageId,
        ...receipt(),
        state: workingCopy(sync.snapshot()),
      }),
      async append(_lease, id, update, originals) {
        check();
        if (exiting) throw new Error("共享正在交接，输入已保留在本机草稿");
        if (originals?.length) throw new Error("共享白板原件未就绪，草稿已保留");
        await stageBoardUpdate(sync, id, update);
        revision++;
        set("pending");
        schedule();
        return receipt();
      },
      flush: async () => receipt(),
      events(listener) {
        receive = listener;
        return () => {
          receive = undefined;
        };
      },
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running: Promise<void> | undefined;
    let again = false;
    async function reconcile() {
      try {
        check();
        await sync.flush();
        check();
        await sync.synchronize();
        check();
        const snapshot = sync.snapshot(),
          next = snapshot.confirmed.protocol;
        if (snapshot.blocked || next.epoch !== epoch || next.baselineId !== baselineId) {
          set("blocked");
          return;
        }
        if (confirmed !== next.revision) {
          confirmed = next.revision;
          revision++;
          receive?.({ ...identity, ...receipt(), update: snapshot.confirmed.state });
        }
        for (const retry of missing) retry();
        set(snapshot.pending.length ? "pending" : "connected");
      } catch {
        if (!allowed() || sync.snapshot().blocked) set("blocked");
        else {
          set("offline");
          schedule(5000);
        }
      }
    }
    function refresh(): Promise<void> {
      if (disposed || status === "blocked") return Promise.resolve();
      if (running) {
        again = true;
        return running;
      }
      running = reconcile().finally(() => {
        running = undefined;
        if (again) {
          again = false;
          schedule();
        }
      });
      return running;
    }
    function schedule(delay = 100) {
      if (disposed || status === "blocked" || timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void refresh();
      }, delay);
    }
    // 换代期间尚未进入提案日志的输入只归属原基线，不能先在新画布上重放。
    const scope = (source: DocumentProtocol) =>
      whiteboardDraftScope({ ...identity, baselineId: source.baselineId, epoch: source.epoch });
    const retained = new Set(initial.rejected.map(branch => scope(branch.baseline.protocol)));
    const { blocked: filterRecovered } = initial;
    const currentScope = scope(protocol);
    const copied = new Set<string>();
    const client = new WhiteboardDocumentClient({ databaseName, contentId: 0 }, backend, {
      async list(...args) {
        const records = await boardOutbox.list(...args);
        return records.filter(
          row => !retained.has(row.scope) || (!filterRecovered && row.scope === currentScope)
        );
      },
      async put(record) {
        if (!copied.has(record.batchId)) await boardOutbox.put(record);
      },
      remove: ids => boardOutbox.remove(ids),
    });
    cleanup = () => {
      disposed = true;
      clearTimeout(timer);
      client.dispose();
      journal.close();
    };
    await client.ready;
    checkAccess();
    const presence = connectBoardRoom(
      protocol,
      () => schedule(),
      () => set("offline")
    );
    const unsubscribe = useCollaborationStore.subscribe(() => {
      if (!allowed()) {
        set("blocked");
        disconnect();
      } else if (status === "offline") schedule();
    });
    let connected = true;
    function disconnect() {
      if (!connected) return;
      connected = false;
      unsubscribe();
      presence.close();
      clearTimeout(timer);
    }
    const stopWriting = registerContentWriter(context.database, key, {
      clean: () => client.getSnapshot().phase === "saved",
      flush: () =>
        client.flush().then(
          () => true,
          () => false
        ),
    });
    const readFile = roomReader(collaboration, checkAccess);
    const remote = {
      owner,
      bound: Boolean(binding),
      hasRetained: () => allowed() && sync.hasRetainedWhiteboard(),
      async restore() {
        checkAccess();
        if (status !== "blocked") {
          await client.flush();
          await sync.flush();
          checkAccess();
        }
        await client.preservePending();
        const drafts = await boardOutbox.list(databaseName, documentId);
        await sync.recoverWhiteboard(async branch => {
          checkAccess();
          const matching = drafts.filter(row => row.scope === scope(branch.baseline.protocol));
          if (matching.some(row => row.ink)) throw new Error("手写原件尚未登记，草稿已保留");
          const updates = [...branch.operations, ...matching].map(item => item.update);
          const restored = updates.length
            ? Y.mergeUpdates([branch.baseline.state, ...updates])
            : branch.state;
          await keepBoardCopy(context, restored, documentId, readFile);
          checkAccess();
          const ids = matching.map(row => row.batchId);
          if (ids.length) {
            await boardOutbox.remove(ids);
            for (const id of ids) copied.add(id);
          }
        });
      },
      async keep(exit: boolean) {
        if (exiting) throw new Error("正在保留副本");
        await client.flush();
        check();
        await running;
        check();
        await sync.flush();
        await sync.synchronize();
        check();
        const { confirmed: head, blocked, pending } = sync.snapshot();
        if (
          blocked ||
          pending.length ||
          head.protocol.epoch !== epoch ||
          head.protocol.baselineId !== baselineId
        )
          throw new Error("共享版本已变化，请重新打开");
        if (client.getSnapshot().phase !== "saved") throw new Error("仍有未保存的输入");
        if (exiting) throw new Error("共享正在交接");
        exiting = true;
        try {
          if (exit && binding) {
            const id = await closeBoundRoom(
              context,
              binding,
              head.state,
              head.protocol.revision,
              readFile,
              () => {
                check();
                if (
                  client.getSnapshot().phase !== "saved" ||
                  sync.confirmedCheckpoint()?.revision !== head.protocol.revision
                )
                  throw new Error("共享白板已有新编辑，请重试");
              }
            ).catch(async error => {
              const saved = await bindingForBoard(binding.identity).catch(() => undefined);
              if (saved?.roomId !== documentId || saved.closing) set("blocked");
              throw error;
            });
            manager.rooms.delete(documentId);
            manager.changed();
            return id;
          }
          const id = await keepBoardCopy(context, head.state, documentId, readFile);
          if (exit) {
            check();
            if (
              client.getSnapshot().phase !== "saved" ||
              sync.confirmedCheckpoint()?.revision !== head.protocol.revision
            )
              throw new Error("共享白板已变化，副本已保留");
            const version = head.protocol.revision;
            const receipt = owner
              ? await closeDocument(serverUrl, documentId, version)
              : await leaveDocument(serverUrl, documentId);
            if (
              !receipt.ok ||
              (owner && (!("revision" in receipt) || receipt.revision !== version))
            )
              throw new Error("已保留副本，退出结果尚未确认");
            manager.rooms.delete(documentId);
            manager.changed();
          }
          return id;
        } finally {
          exiting = false;
        }
      },
      presence,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      status: () => status,
      canEdit: () => !exiting && allowed() && status !== "blocked",
    };
    const resolve = async (ref: string) => {
      checkAccess();
      if (!isCollaborationResource(ref)) throw new Error("无法读取共享原件");
      const path = await collabResource<string>(collaboration, "resolve", [ref]);
      checkAccess();
      return path;
    };
    const upload: PersonalBoardSession["uploadResource"] = async ({ name, mime, blob }) => {
      check();
      const ref = await uploadResource({
        whiteboardUpload: "room",
        fileName: name,
        mimeType: mime,
        content: new File([blob], name, { type: mime }),
        collaboration,
      });
      check();
      await collabResource(collaboration, "flush");
      check();
      return ref;
    };
    schedule();
    return {
      client,
      identity,
      pageId,
      standalone: source?.standalone ?? false,
      context,
      room: remote,
      refresh,
      async referenceEntity(): Promise<never> {
        throw new Error("共享白板不能插入本机引用");
      },
      source: async () => null,
      resolveEntity: async () => null,
      resolve,
      uploadResource: upload,
      async insertImage(file: File, mime: string, insert: (ref: string) => void) {
        insert(await upload({ name: file.name, mime, blob: file }));
      },
      async readResource(ref: string, expected?: { size: number; hash: string }, purpose?: "ink") {
        const { bytes, name, mime } = await readFile(ref, purpose === "ink" && !expected);
        return {
          name,
          mime,
          size: bytes.length,
          async read(offset: number, length: number) {
            return bytes.subarray(offset, offset + length);
          },
        };
      },
      retryOnRefresh(fn: () => void) {
        missing.add(fn);
        return () => {
          missing.delete(fn);
        };
      },
      async close() {
        disconnect();
        try {
          await client.release();
        } catch (error) {
          await client.preservePending();
          client.dispose();
          throw error;
        } finally {
          stopWriting();
          clearTimeout(timer);
          const finish = async () => {
            try {
              await running;
              if (allowed() && status !== "blocked" && sync.snapshot().pending.length)
                await sync.flush();
            } finally {
              disposed = true;
              clearTimeout(timer);
              journal.close();
            }
          };
          void finish().catch(() => undefined);
        }
      },
    };
  }
  try {
    return await open();
  } catch (error) {
    cleanup();
    throw error;
  }
}
export type BoardRoom = Awaited<ReturnType<typeof openBoardRoom>>["room"];

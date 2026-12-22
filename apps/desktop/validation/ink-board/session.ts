import {
  WhiteboardDocumentClient,
  type WhiteboardDocumentBackend,
} from "../../src/services/whiteboard-documents/client";
import { IndexedWhiteboardOutbox } from "../../src/services/whiteboard-documents/outbox";
import {
  WhiteboardRemoteSync,
  type WhiteboardRemoteBackend,
} from "../../src/services/whiteboard-documents/remote";
import type {
  WhiteboardDocumentEvent,
  WhiteboardDocumentOpen,
} from "../../src/types/whiteboard-document";

type Wire<T> = Omit<T, "state"> & { state: number[] };
type Event = Omit<WhiteboardDocumentEvent, "update"> & { update?: number[] };

declare global {
  interface Window {
    hostInk(
      method: "boards"
    ): Promise<{ primary: boolean; documentId: string; contentId: number; blocked: boolean }[]>;
    hostInk(method: "removeMember", key: string, side: number): Promise<void>;
    hostInk(method: "sealRoom", key: string): Promise<void>;
    hostInk(method: "detachRoom", key: string): Promise<string>;
    hostInk(method: "checkpoint", key: string): Promise<string | undefined>;
    hostInk(method: "rollover", key: string): Promise<number>;
    hostInk(method: "open", key: string, contentId: number): Promise<Wire<WhiteboardDocumentOpen>>;
    hostInk(method: "snapshot", key: string): Promise<Wire<WhiteboardDocumentOpen>>;
    hostInk(
      method: "append",
      key: string,
      batch: string,
      bytes: number[]
    ): ReturnType<WhiteboardDocumentBackend["append"]>;
    hostInk(method: "flush", key: string): ReturnType<WhiteboardDocumentBackend["flush"]>;
    hostInk(method: "release", key: string, drained?: boolean): Promise<void>;
    hostInk(method: "advanceLibrary"): Promise<void>;
    hostInk(method: "online", connected?: boolean): Promise<boolean>;
    hostInk(method: "sync"): Promise<number[]>;
    hostInk(
      method: "openRoom" | "syncRoom",
      key: string
    ): Promise<Awaited<ReturnType<WhiteboardRemoteBackend["sync"]>> & { revoked?: boolean }>;
  }
}
export function roomAccess(client: WhiteboardDocumentClient, canInstall: () => boolean) {
  type Phase = "ready" | "epoch" | "rejected" | "revoked" | "installing";
  let phase: Phase = "ready";
  const listeners = new Set<() => void>();
  function set(value: Phase) {
    if (phase === value) return;
    phase = value;
    for (const listener of listeners) listener();
  }
  function lease() {
    if (!client.leaseId || client.isDisposed || client.needsReopen) throw Error("白板会话已失效");
    return client.leaseId;
  }
  async function request(method: "openRoom" | "syncRoom", key: string) {
    const result = await window.hostInk(method, key);
    if (result.revoked) {
      set("revoked");
      // 先停接新手势，排空撤权通知送达前已接纳的本地输入，再封住旧租约。
      await client.flush();
      await window.hostInk("sealRoom", key);
    } else if (result.requiresRebind) set(result.reason ?? "rejected");
    if (result.localRevision !== undefined) await client.observeRevision(result.localRevision);
    return result;
  }
  function connect() {
    if (!client.identity) throw Error("尚未载入白板");
    const remote = new WhiteboardRemoteSync(
      client,
      { serverUrl: location.origin, documentId: client.identity.documentId },
      {
        open: key => request("openRoom", key),
        sync: key => request("syncRoom", key),
        // 先冻结旧视图，再由用户处理未接纳的手势并切换。
        refreshCheckpoint: async () => set("epoch"),
      },
      { pollMs: 1200, debounceMs: 50, maxBackoffMs: 10000 }
    );
    remote.start();
    return remote;
  }
  return {
    connect,
    pause() {
      if (phase !== "ready") throw Error("白板正在切换");
      set("installing");
    },
    resume() {
      if (phase === "installing") set("ready");
    },
    getSnapshot: () => phase,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    check: () => request("openRoom", lease()),
    async sync(rollover = false) {
      await client.flush();
      const key = lease();
      const status = await request("syncRoom", key);
      if (!rollover || status.requiresRebind) return status;
      if (status.pending || status.requiresSync) throw Error("请先完成本机同步再演练换代");
      await window.hostInk("rollover", key);
      return request("openRoom", key);
    },
    remove: (side: number) => window.hostInk("removeMember", lease(), side),
    async detach() {
      if (phase !== "revoked" || !canInstall()) throw Error("请先保全未写入的手势");
      await client.flush();
      return window.hostInk("detachRoom", lease());
    },
    async install() {
      if (phase !== "epoch") throw Error("没有待安装的代次");
      if (!canInstall()) throw Error("请先处理未写入的手势或升级读取器");
      set("installing");
      try {
        await client.flush();
        const state = client.getSnapshot();
        if (state.pending || state.error || state.phase !== "saved")
          throw Error("本机尚有未确认输入");
        return await window.hostInk("checkpoint", lease());
      } catch (error) {
        set("epoch");
        await request("openRoom", lease()).catch(() => undefined);
        throw error;
      }
    },
  };
}

const decode = (value: Wire<WhiteboardDocumentOpen>) => ({
  ...value,
  state: Uint8Array.from(value.state),
});

export function session(contentId: number) {
  const listeners = new Set<(event: WhiteboardDocumentEvent) => void>();
  // This host has no database-switch or reclaim IPC. Edits use the same renderer outbox.
  const backend: WhiteboardDocumentBackend = {
    open: async (_, view) => decode(await window.hostInk("open", view, contentId)),
    snapshot: async key => decode(await window.hostInk("snapshot", key)),
    append: (key, batch, update) => window.hostInk("append", key, batch, Array.from(update)),
    flush: key => window.hostInk("flush", key),
    release: (key, drained) => window.hostInk("release", key, drained),
    events(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    drains: () => () => undefined,
    resumes: () => () => undefined,
    drained: async () => {
      throw Error("验证宿主不执行资料库切换");
    },
  };
  const client = new WhiteboardDocumentClient(
    { databaseName: "lab", contentId },
    backend,
    new IndexedWhiteboardOutbox()
  );
  const receive = (event: Event) => {
    const value = { ...event, update: event.update && Uint8Array.from(event.update) };
    for (const listener of listeners) listener(value);
  };
  return {
    client,
    receive,
    flush: () => client.flush(),
    observe: (revision: number) => client.observeRevision(revision),
  };
}

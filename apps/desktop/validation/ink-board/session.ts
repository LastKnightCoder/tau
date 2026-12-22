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
    hostInk(method: "open" | "snapshot", key: string): Promise<Wire<WhiteboardDocumentOpen>>;
    hostInk(
      method: "append",
      key: string,
      batch: string,
      bytes: number[]
    ): ReturnType<WhiteboardDocumentBackend["append"]>;
    hostInk(method: "flush", key: string): ReturnType<WhiteboardDocumentBackend["flush"]>;
    hostInk(method: "release", key: string, drained?: boolean): Promise<void>;
    hostInk(method: "sync"): Promise<number[]>;
    hostInk(
      method: "openRoom" | "syncRoom",
      key: string
    ): ReturnType<WhiteboardRemoteBackend["sync"]>;
  }
}
export function connectRoom(client: WhiteboardDocumentClient) {
  if (!client.identity) throw Error("尚未载入白板");
  const remote = new WhiteboardRemoteSync(
    client,
    { serverUrl: location.origin, documentId: client.identity.documentId },
    {
      open: key => window.hostInk("openRoom", key),
      async sync(key) {
        const result = await window.hostInk("syncRoom", key);
        if (result.localRevision !== undefined) await client.observeRevision(result.localRevision);
        return result;
      },
      refreshCheckpoint: async () => {
        throw Error("隔离房间不支持替换基线");
      },
    },
    { pollMs: 1200, debounceMs: 50, maxBackoffMs: 10000 }
  );
  remote.start();
  return remote;
}
const decode = (value: Wire<WhiteboardDocumentOpen>) => ({
  ...value,
  state: Uint8Array.from(value.state),
});

export function session(contentId: number) {
  const listeners = new Set<(event: WhiteboardDocumentEvent) => void>();
  // This host has no database-switch or reclaim IPC. Edits use the same renderer outbox.
  const backend: WhiteboardDocumentBackend = {
    open: async (_, view) => decode(await window.hostInk("open", view)),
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

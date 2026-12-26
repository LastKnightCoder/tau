import { HocuspocusProvider } from "@hocuspocus/provider";
import {
  readWhiteboardPresence,
  type WhiteboardPeer,
  type WhiteboardPresence,
  type DocumentProtocol,
} from "@tau/collaboration";
import * as Y from "yjs";
import { collaborationManager as manager } from "../collaboration/core/manager";
import { fetchTicket } from "../collaboration/core/rest";

// 网络文档仅用于远端变化通知和成员光标。编辑由 DocumentSyncSession 确认，不能把待确认分支随重连发出去。
export function connectBoardRoom(
  protocol: DocumentProtocol,
  refresh: () => void,
  offline: () => void
) {
  const { serverUrl, deviceId, nickname } = manager;
  const listeners = new Set<() => void>();
  let peers: WhiteboardPeer[] = [];
  const doc = new Y.Doc();
  const socket = manager.transport(serverUrl);
  function publish(next: WhiteboardPeer[]) {
    peers = next;
    for (const listener of listeners) listener();
  }
  const provider = new HocuspocusProvider({
    name: protocol.id,
    document: doc,
    websocketProvider: socket,
    token: async () =>
      (
        await fetchTicket(serverUrl, protocol.id, {
          protocolVersion: protocol.version,
          epoch: protocol.epoch,
          baselineId: protocol.baselineId,
        })
      ).ticket,
    onSynced: ({ state }) => {
      if (state) refresh();
    },
    onDisconnect: () => {
      publish([]);
      offline();
    },
    onAuthenticationFailed: () => {
      offline();
      void manager.refresh().catch(() => undefined);
    },
    onAwarenessChange: ({ states }) => {
      const current: WhiteboardPeer[] = [];
      for (const state of states) {
        const presence = readWhiteboardPresence(state.whiteboard);
        if (!presence || state.clientId === doc.clientID) continue;
        current.push({
          ...presence,
          clientId: state.clientId,
          userId:
            typeof state.user?.id === "string"
              ? state.user.id.slice(0, 200)
              : String(state.clientId),
          name: typeof state.user?.name === "string" ? state.user.name.slice(0, 80) : "协作者",
        });
      }
      publish(current);
    },
  });
  doc.on("update", refresh);
  provider.attach();
  void socket.connect().catch(offline);
  return {
    getPeers: () => peers,
    subscribePeers(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    publishPresence(_viewId: string, value: WhiteboardPresence | null) {
      provider.awareness?.setLocalState(
        value
          ? { user: { id: deviceId, name: nickname }, whiteboard: value, activity: "viewing" }
          : null
      );
    },
    close() {
      doc.off("update", refresh);
      provider.destroy();
      doc.destroy();
      publish([]);
      listeners.clear();
    },
  };
}

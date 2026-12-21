import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
  WebSocketStatus,
} from "@hocuspocus/provider";
import {
  NODE_DOCUMENT_VERSION,
  waitForDocumentInput,
  type CollaborationEvent,
} from "@tau/collaboration";
import * as rest from "./rest";
import type { RuntimeSession } from "./types";
import type { CollaborationManager } from "./manager";

const EVENT_RECONNECT_MS = 5_000;

/** 房间直接更新活跃文档。组词中按收包顺序交付，断开后由新握手补齐旧连接的增量。 */
class DocumentProvider extends HocuspocusProvider {
  private connection = 0;

  override onMessage(event: MessageEvent) {
    const ready = waitForDocumentInput(this.document);
    if (!ready) return super.onMessage(event);
    const connection = this.connection;
    void ready
      .then(() => {
        if (connection !== this.connection || !this.isAttached || this.document.isDestroyed) return;
        super.onMessage(event);
      })
      .catch(error => reportError(error));
  }

  override onClose() {
    this.connection++;
    super.onClose();
  }

  override detach() {
    this.connection++;
    super.detach();
  }
}

class CollaborationSocket extends HocuspocusProviderWebsocket {
  constructor(
    private readonly manager: CollaborationManager,
    private readonly server: string
  ) {
    super({
      url: `${server.replace(/^http/, "ws")}/ws`,
      autoConnect: false,
      initialDelay: 1000,
      maxDelay: 30000,
    });
  }

  private get canTransfer() {
    return (
      !this.manager.transfersPaused &&
      this.manager.transports.get(this.server) === this &&
      this.configuration.providerMap.size > 0
    );
  }

  override async connect() {
    if (this.canTransfer) return super.connect();
  }

  // 库内退避直接重建连接，WebView 恢复时可能先于截止定时器执行。
  override async createWebSocketConnection() {
    if (this.canTransfer && this.shouldConnect) return super.createWebSocketConnection();
  }

  protected override emit(event: string, ...args: unknown[]) {
    // 文档和传输层分别订阅 open，必须在分派前截住过期握手。
    if ((event === "open" || event === "message") && !this.canTransfer) {
      this.disconnect();
      return this;
    }
    return super.emit(event, ...args);
  }

  override send(message: unknown) {
    if (this.canTransfer) super.send(message);
  }

  override async onOpen(event: Event) {
    // 握手到首帧之间仍可能自然断线，保留内部退避的取消句柄。
    const retry = this.cancelWebsocketRetry;
    const opened = super.onOpen(event);
    if (this.connectionAttempt && this.shouldConnect) this.cancelWebsocketRetry = retry;
    return opened;
  }

  override resolveConnectionAttempt() {
    if (this.connectionAttempt) this.cancelWebsocketRetry = undefined;
    super.resolveConnectionAttempt();
  }

  override disconnect() {
    this.cancelWebsocketRetry?.();
    this.cancelWebsocketRetry = undefined;
    super.disconnect();
    // 快速返回时旧 close 尚未送达，不能让它影响新连接或复用旧 open。
    this.cleanupWebSocket();
    // 拒绝握手会触发库内层重试，旧尝试必须静默结束。
    this.connectionAttempt?.resolve();
    this.stopConnectionAttempt();
    this.receivedOnOpenPayload = undefined;
    this.status = WebSocketStatus.Disconnected;
  }
}

export function transport(manager: CollaborationManager, url: string) {
  let transport = manager.transports.get(url);
  if (!transport) {
    transport = new CollaborationSocket(manager, url);
    manager.transports.set(url, transport);
  }
  return transport;
}

export function pauseProvider(manager: CollaborationManager, session: RuntimeSession) {
  const provider = session.provider;
  if (!provider) return;
  const transport = manager.transports.get(session.info.serverUrl);
  // 连接已断开时只注销文档路由，避免关闭帧进入下一条连接。
  if (
    transport &&
    transport.status !== "connected" &&
    transport.configuration.providerMap.get(provider.effectiveName) === provider
  )
    transport.configuration.providerMap.delete(provider.effectiveName);
  provider.detach();
  provider.synced = false;
}

export function attach(manager: CollaborationManager, session: RuntimeSession, closing = false) {
  const { id, serverUrl } = session.info;
  if (
    manager.transfersPaused ||
    session.suspended ||
    session.assetsPending ||
    session.info.frozen ||
    (session.info.leaving && !closing) ||
    session.info.status !== "active" ||
    session.doc.getMap("meta").get("version") !== NODE_DOCUMENT_VERSION
  )
    return;
  if (!session.provider) {
    const updatePending = (pending: boolean) => {
      const confirmed = session.info.pending && !pending;
      session.info.pending = pending;
      if (
        confirmed &&
        manager.background &&
        !manager.transfersPaused &&
        manager.sessions.get(id) === session
      )
        void manager.persist(session).catch(() => {
          // 持久化失败已冻结会话并保留未写入内容。
        });
    };
    session.provider = new DocumentProvider({
      name: id,
      document: session.doc,
      awareness: session.awareness,
      websocketProvider: manager.transport(serverUrl),
      token: async () =>
        (
          await rest.fetchTicket(serverUrl, id, {
            protocolVersion: NODE_DOCUMENT_VERSION,
            baselineId: String(session.doc.getMap("meta").get("baselineId")),
            epoch: Number(session.doc.getMap("meta").get("epoch")),
          })
        ).ticket,
      onStatus: ({ status }) => {
        session.info.connection =
          status === "connected" ? "connected" : status === "connecting" ? "connecting" : "offline";
        manager.changed();
      },
      onSynced: ({ state }) => {
        if (!state) return;
        session.info.connection = "connected";
        session.info.error = undefined;
        if (!session.provider?.hasUnsyncedChanges && !session.assetsPending) updatePending(false);
        session.resourcesDirty = true;
        manager.changed();
      },
      onUnsyncedChanges: ({ number }) => {
        if (session.info.status !== "active" || session.info.leaving) return;
        updatePending(number > 0 || Boolean(session.assetsPending));
        manager.changed();
      },
      onAuthenticationFailed: () => {
        session.info.connection = "error";
        session.info.error = "协作身份验证失败或访问权限已变更";
        manager.changed();
        void manager.refresh();
      },
    });
    // 服务端会以设备身份覆写 user 与 activity，本地先写入可获得即时正确光标
    session.awareness.setLocalStateField("user", { id: manager.deviceId, name: manager.nickname });
    session.awareness.setLocalStateField("activity", "background");
    if (manager.background) session.awareness.setLocalState(null);
  }
  session.provider.attach();
  void manager
    .transport(serverUrl)
    .connect()
    .catch(() => {
      session.info.connection = "offline";
      manager.changed();
    });
}

export async function connectEvents(manager: CollaborationManager, url: string) {
  if (manager.eventSockets.has(url) || manager.stopped || manager.background) return;
  const { ticket } = await rest.fetchTicket(url, null);
  if (manager.eventSockets.has(url) || manager.stopped || manager.background) return;
  const socket = new WebSocket(`${url.replace(/^http/, "ws")}/events`);
  manager.eventSockets.set(url, socket);
  socket.onopen = () => {
    if (manager.eventSockets.get(url) === socket) socket.send(JSON.stringify({ ticket }));
  };
  socket.onmessage = event => {
    if (manager.eventSockets.get(url) !== socket) return;
    let payload: CollaborationEvent;
    try {
      payload = JSON.parse(String(event.data)) as CollaborationEvent;
    } catch {
      return; // 无法解析的消息忽略，下次刷新取权威状态
    }
    if (payload.type === "refresh") {
      void manager.refresh();
      return;
    }
    if (payload.type === "presence") {
      const session = manager.sessions.get(payload.documentId);
      const room = manager.rooms.get(payload.documentId);
      if (room) room.members = payload.members;
      if (session) session.info.members = payload.members;
      if (room || session) manager.changed();
      return;
    }
    const session = manager.sessions.get(payload.documentId);
    const removed = manager.rooms.delete(payload.documentId);
    if (session) manager.revokeSession(session, payload.type);
    else if (removed) manager.changed();
  };
  socket.onclose = () => {
    if (manager.eventSockets.get(url) !== socket) return;
    manager.eventSockets.delete(url);
    manager.scheduleEventsReconnect(url);
  };
}

/** /events 连接失败或断开后的兜底重连：不等 60s 轮询，尽快恢复事件推送。
 *  只重连当前配置的服务器——切换服务器时 teardown 关闭旧连接触发的
 *  onclose 不得把已废弃的旧服务器拉回重连循环。 */
export function scheduleEventsReconnect(manager: CollaborationManager, url: string) {
  if (
    manager.stopped ||
    manager.background ||
    url !== manager.serverUrl ||
    manager.eventSockets.has(url)
  )
    return;
  setTimeout(() => {
    if (
      manager.stopped ||
      manager.background ||
      url !== manager.serverUrl ||
      manager.eventSockets.has(url)
    )
      return;
    void manager.connectEvents(url).catch(() => manager.scheduleEventsReconnect(url));
  }, EVENT_RECONNECT_MS);
}

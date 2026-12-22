import * as Y from "yjs";
import { join } from "node:path";
import { WhiteboardModel } from "@tau/collaboration";
import { prepareBuiltinWhiteboardTypes } from "@tau/whiteboard/contracts";
import { WhiteboardDocumentRepository } from "@tau/database-replication/main/whiteboard-repository";
import {
  WhiteboardJournal,
  stateHash,
} from "../../src-electron/main/modules/whiteboard-documents/journal";
import { WhiteboardDocumentSessions } from "../../src-electron/main/modules/whiteboard-documents/sessions";
import {
  peer,
  closeWhiteboardHosts,
} from "../../src-electron/eval/replication/whiteboard-host-fixture";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import { exchange } from "../../src-electron/eval/replication/fixture";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../src-electron/main/modules/database-replication/local-relay";
import { seedInk } from "../../e2e/whiteboard-ink/fixture";
import { room, reconcileRoom } from "./room";
import type { WhiteboardDocumentEvent } from "../../src/types/whiteboard-document";

export async function createHost(
  dir: string,
  shared: boolean,
  withhold?: (path: string) => boolean
) {
  const doc = new Y.Doc({ gc: false });
  const model = new WhiteboardModel(doc);
  seedInk(model, await prepareBuiltinWhiteboardTypes(), 1);
  const seed = Y.encodeStateAsUpdate(doc);
  model.dispose();
  doc.destroy();
  const channel = shared ? await room(dir, seed) : undefined;
  const id = channel?.id ?? "ink-board";
  const library = "lab";

  async function device(side: number, source?: Awaited<ReturnType<typeof peer>>) {
    const local = await peer("device-" + side, source?.store.checkpoint(), join(dir, side + ".db"));
    // 仅首屏固定的一笔旧版样例，无外置字段。用户编辑全部经自动复制传输。
    if (source) await exchange(source.store, local.store);
    const journal = new WhiteboardJournal(join(dir, side + ".journal"));
    const sessions = new WhiteboardDocumentSessions(
      journal,
      () => local.db,
      (_, event) => notify?.(event),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => true
    );
    let notify: ((event: WhiteboardDocumentEvent) => void) | undefined;
    const remote = await channel?.connect(journal, side);
    if (!source) await sessions.create(library, id, channel?.state ?? seed, "board");
    const contentId = Number(
      local.db
        .prepare(
          "SELECT content_id FROM whiteboard_document_pages WHERE document_id=? AND page_id='p'"
        )
        .pluck()
        .get(id)
    );
    if (!Number.isSafeInteger(contentId)) throw Error("实验页未安装");
    const owner = side + 1;
    let lease: string | undefined;
    function active() {
      if (!lease) throw Error("白板会话未打开");
      return lease;
    }
    return {
      local,
      contentId,
      verifyCheckpoint() {
        const stored = new WhiteboardDocumentRepository(local.db, library).read(id);
        const opened = sessions.snapshot(active(), owner);
        if (
          !stored ||
          stored.hash !== stateHash(opened.state) ||
          stored.revision !== opened.revision
        )
          throw Error("临时资料库检查点与会话不一致");
      },
      subscribe(fn: typeof notify) {
        notify = fn;
      },
      async open(view: string) {
        if (lease) await sessions.release(lease, owner);
        const opened = await sessions.open(library, contentId, owner, view);
        lease = opened.leaseId;
        return opened;
      },
      async append(key: string, batch: string, update: Uint8Array) {
        if (key !== active()) throw Error("旧页面不能写入");
        return sessions.append(key, owner, batch, update);
      },
      flush: (key = active()) => sessions.flush(key, owner),
      snapshot: (key = active()) => sessions.snapshot(key, owner),
      async release(key: string, drained?: boolean) {
        if (lease !== key) return;
        await sessions.release(key, owner, drained);
        lease = undefined;
      },
      async receive() {
        const results = await sessions.refreshReplica(library);
        if (results.some(r => r.status === "failed")) throw Error("增量安装失败");
      },
      openRoom(key: string) {
        if (!remote || key !== active()) throw Error("房间会话未打开");
        const { pending, blocked, rejected } = remote.snapshot();
        return { requiresRebind: Boolean(blocked || rejected.length), pending: pending.length };
      },
      async syncRoom(key = active()) {
        if (!remote || key !== active()) throw Error("房间会话未打开");
        return reconcileRoom(remote, sessions, key, owner);
      },
      close() {
        sessions.dispose();
        journal.close();
      },
    };
  }

  const first = await device(0);
  const second = await device(1, shared ? undefined : first.local);
  const devices = [first, second];
  const relay = shared
    ? undefined
    : await startLocalReplicaRelay({ database: join(dir, "relay.db") });
  const channels =
    relay &&
    devices.map((device, i) => {
      const provider = new LoopbackReplicaProvider(relay.url, relay.token);
      if (i === 1 && withhold) {
        const get = provider.get.bind(provider);
        provider.get = async name => (withhold(name) ? undefined : get(name));
      }
      return new AutomaticReplicaSync(device.local.store, provider);
    });
  async function sync() {
    await Promise.all(devices.map(d => d.flush()));
    if (shared) {
      // A deterministic barrier for the offline check. Interactive rooms use WhiteboardRemoteSync.
      for (const d of [first, second, first]) await d.syncRoom();
    } else if (channels) {
      // 密集页的帧只含大字段引用。按现有传输协议交付依赖，断开后可继续模拟离线编辑。
      for (const channel of [channels[0], channels[1], channels[0]]) {
        try {
          await channel.syncNow();
          if (channel.status.phase !== "idle") throw Error("副本仍有待接收的更新，请重试");
        } finally {
          await channel.stop();
        }
      }
      for (const d of devices) await d.receive();
    }
    return Promise.all(devices.map(d => d.flush()));
  }
  return {
    devices,
    sync,
    async close() {
      await relay?.close();
      for (const d of devices) d.close();
      channel?.close();
      closeWhiteboardHosts();
    },
  };
}

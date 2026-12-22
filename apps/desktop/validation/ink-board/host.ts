import { advanceLibrary, missing } from "./generation";
import * as Y from "yjs";
import { join } from "node:path";
import { checkHead, installCheckpoint } from "./checkpoint";
import { WhiteboardModel, DocumentWriteQueue } from "@tau/collaboration";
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
  const operations = new DocumentWriteQueue(0);
  const serial = <T>(task: () => Promise<T>) => operations.run(id, 0, task);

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
    let remote = await channel?.connect(journal, side);
    if (!source) await sessions.create(library, id, channel?.state ?? seed, "board");
    function boards() {
      const rows = local.db
        .prepare(
          "SELECT document_id,content_id FROM whiteboard_document_pages WHERE page_id='p' AND visible=1 ORDER BY content_id"
        )
        .all() as { document_id: string; content_id: number | bigint }[];
      return rows.map(row => ({
        documentId: row.document_id,
        contentId: Number(row.content_id),
        primary: row.document_id === id,
        blocked: row.document_id === id && Boolean(remote?.snapshot().blocked),
      }));
    }
    const primary = boards().find(row => row.primary);
    if (!primary) throw Error("实验页未安装");
    let openedId = id,
      epoch = 0;
    const owner = side + 1;
    let lease: string | undefined;
    function active() {
      if (!lease) throw Error("白板会话未打开");
      return lease;
    }
    return {
      local,
      boards,
      verifyCheckpoint() {
        const stored = new WhiteboardDocumentRepository(local.db, library).read(openedId);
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
      get primaryEpoch() {
        return openedId === id ? epoch : undefined;
      },
      freezeLibrary(request: string) {
        if (remote || openedId !== id) throw Error("请先返回个人库原板");
        const key = active();
        const repo = new WhiteboardDocumentRepository(local.db, library);
        const current = repo.read(id);
        const opened = sessions.snapshot(key, owner);
        if (
          !current ||
          current.epoch !== opened.identity.epoch ||
          current.revision !== opened.revision ||
          current.hash !== stateHash(opened.state)
        )
          throw Error("原板保存未完成，停止换代");
        sessions.seal(key, owner, request, true);
        return {
          current,
          advance: () => advanceLibrary(repo, current),
          async preserve() {
            const copy = "preserved-" + current.epoch + "-" + current.hash;
            if (!repo.read(copy)) await sessions.create(library, copy, current.state, "board");
            if (repo.read(copy)?.creationHash !== current.hash)
              throw Error("副本读回失败，停止换代");
          },
          detach() {
            sessions.detach(key, owner);
            lease = undefined;
          },
        };
      },
      open(view: string, contentId: number) {
        return serial(async () => {
          const board = boards().find(row => row.contentId === contentId);
          if (!board) throw Error("白板目录已变化，请重新打开");
          if (lease) await sessions.release(lease, owner);
          lease = undefined;
          // 每个新共享视图都从原有耐久日志重建远端会话，不能依赖上一个视图的内存。
          if (channel && board.primary) remote = await channel.connect(journal, side);
          const opened = await sessions.open(library, contentId, owner, view);
          if (opened.identity.documentId !== board.documentId) throw Error("文档身份变化");
          openedId = board.documentId;
          epoch = opened.identity.epoch;
          lease = opened.leaseId;
          return opened;
        });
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
        return serial(async () => {
          if (!remote || openedId !== id || key !== active()) throw Error("共享白板已关闭");
          const status = await checkHead(remote, sessions.snapshot(key, owner).state);
          return status ?? { requiresRebind: false, pending: remote.snapshot().pending.length };
        });
      },
      syncRoom(key = active()) {
        return serial(async () => {
          if (!remote || openedId !== id || key !== active()) throw Error("请先打开共享白板");
          return reconcileRoom(remote, sessions, key, owner);
        });
      },
      checkpoint(key: string) {
        return serial(async () => {
          if (!remote || openedId !== id || key !== active()) throw Error("共享白板已关闭");
          const restored = await installCheckpoint(remote, sessions, key, owner);
          lease = undefined;
          return restored;
        });
      },
      rollover(key: string) {
        return serial(async () => {
          if (!channel || side !== 0 || openedId !== id || key !== active())
            throw Error("请从甲端共享白板发起演练");
          return channel.rollover();
        });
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
  async function transfer() {
    if (!channels) throw Error("个人库传输不可用");

    // 密集页的帧只含大字段引用。按现有传输协议交付依赖，断开后可继续模拟离线编辑。
    for (const channel of [channels[0], channels[1], channels[0]]) {
      try {
        await channel.syncNow();
        if (channel.status.phase !== "idle") throw Error("副本仍有待接收的更新，请重试");
      } finally {
        await channel.stop();
      }
    }
  }
  // 只在双副本演练的显式换代期间封住输入。复制规则、合并与安装仍由受管主库执行。
  function rotateLibrary() {
    return serial(async () => {
      if (shared) throw Error("房间不能替换个人库基线");
      const request = crypto.randomUUID();
      const held = [];
      try {
        for (const device of devices) held.push(device.freezeLibrary(request));
        const [a, b] = held;
        if (a.current.epoch < b.current.epoch) throw Error("甲端代次落后，不能从此端换代");
        const same =
          a.current.epoch === b.current.epoch && a.current.creationHash === b.current.creationHash;
        if (
          a.current.sourceId !== b.current.sourceId ||
          a.current.baselineId !== b.current.baselineId
        )
          throw Error("资料库身份不一致，停止换代");
        // 只在同一基线上比较增量。甲端独有的新增不需要给乙端另存空分支。
        if (
          !same ||
          (a.current.hash !== b.current.hash && missing(a.current.state, b.current.state))
        )
          await b.preserve();
        if (a.current.epoch === b.current.epoch) await a.advance();
        await transfer();
      } finally {
        for (const item of held) item.detach();
      }
    });
  }
  async function sync() {
    await Promise.all(devices.map(d => d.flush()));
    if (shared) {
      // A deterministic barrier for the offline check. Interactive rooms use WhiteboardRemoteSync.
      for (const d of [first, second, first]) {
        const result = await d.syncRoom();
        if (result.requiresRebind) throw Error("房间已变化，请在原端检查本地分支");
      }
    } else {
      await transfer();
      for (const d of devices) await d.receive();
    }
    return Promise.all(devices.map(d => d.flush()));
  }
  return {
    devices,
    get differentEpochs() {
      return !shared && first.primaryEpoch !== second.primaryEpoch;
    },
    rotateLibrary,
    sync,
    async close() {
      await relay?.close();
      for (const d of devices) d.close();
      channel?.close();
      closeWhiteboardHosts();
    },
  };
}

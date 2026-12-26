import { advanceLibrary, missing } from "./generation";
import * as Y from "yjs";
import { join } from "node:path";
import { readFileSync, writeFileSync, statSync } from "node:fs";
import { checkHead, installCheckpoint, preserveRevoked, roomIdentity } from "./checkpoint";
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
import { exchange, namespace } from "../../src-electron/eval/replication/fixture";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../src-electron/main/modules/database-replication/local-relay";
import { seedInk } from "../../e2e/whiteboard-ink/fixture";
import { room, reconcileRoom, type OnBoundary, type RoomIdentity } from "./room";
import type {
  WhiteboardRemoteStatus,
  WhiteboardDocumentEvent,
} from "../../src/types/whiteboard-document";

export { missing };
export { inspectBoard, readReleaseBoard } from "./legacy";

interface HostOptions {
  count?: number;
  withhold?: (path: string) => boolean;
  boundary?: OnBoundary;
  seed?: Uint8Array;
  restart?: boolean;
}

function defaultSeed(schema: Awaited<ReturnType<typeof prepareBuiltinWhiteboardTypes>>) {
  const doc = new Y.Doc({ gc: false });
  const model = new WhiteboardModel(doc);
  try {
    seedInk(model, schema, 1);
    return Y.encodeStateAsUpdate(doc);
  } finally {
    model.dispose();
    doc.destroy();
  }
}

export async function createHost(
  dir: string,
  shared: boolean,
  { count = 2, withhold, boundary, seed, restart }: HostOptions = {}
) {
  const manifest = join(dir, "fixture.json");
  let saved: RoomIdentity | undefined;
  if (restart) {
    const previous = JSON.parse(readFileSync(manifest, "utf8"));
    if (previous.count !== count || !!previous.room !== shared)
      throw Error("副本拓扑已变化，拒绝重建临时库");
    for (let i = 0; i < count; i++)
      for (const suffix of [".db", ".journal"])
        if (!statSync(join(dir, i + suffix)).size) throw Error("恢复材料缺失");
    // 进程重启后复用夹具首次分配的复制身份，业务数据仍只从主库和日志读取。
    Object.assign(namespace, previous.namespace);
    saved = previous.room;
  }
  const initial = seed ?? defaultSeed(await prepareBuiltinWhiteboardTypes());
  const channel = shared ? await room(dir, initial, count, saved, boundary) : undefined;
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
    if (!source && !restart) await sessions.create(library, id, channel?.state ?? initial, "board");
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
        blocked:
          row.document_id === id && Boolean(remote?.snapshot().blocked || channel?.revoked(side)),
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
    function contact(key: string, send: boolean) {
      return serial(async (): Promise<WhiteboardRemoteStatus & { revoked?: boolean }> => {
        if (!remote || !channel || openedId !== id || key !== active())
          throw Error("共享白板已关闭");
        try {
          if (send) return await reconcileRoom(remote, sessions, key, owner);
          const status = await checkHead(remote, sessions.snapshot(key, owner).state);
          return status ?? { requiresRebind: false, pending: remote.snapshot().pending.length };
        } catch (error) {
          if (!channel.revoked(side)) throw error;
          return {
            requiresRebind: true,
            reason: "rejected",
            revoked: true,
            pending: remote.snapshot().pending.length,
          };
        }
      });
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
          // 房间跨过多代时，本机耐久日志只安装一次。两种代次不能互换。
          epoch =
            channel && board.primary ? roomIdentity(opened.state).epoch : opened.identity.epoch;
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
      openRoom: (key: string) => contact(key, false),
      syncRoom: (key = active()) => contact(key, true),
      removeMember(key: string, target: number) {
        if (!channel || openedId !== id || key !== active()) throw Error("共享白板已关闭");
        channel.remove(side, target);
      },
      sealRoom(key: string) {
        if (!channel || openedId !== id || key !== active() || !channel.revoked(side))
          throw Error("共享身份已变化");
        sessions.seal(key, owner, "revoked", true);
      },
      detachRoom(key: string) {
        return serial(async () => {
          if (!channel || openedId !== id || key !== active() || !channel.revoked(side))
            throw Error("仅能保全已撤权的本机稿");
          return preserveRevoked(sessions, key, owner, copy =>
            boards().some(item => item.documentId === copy)
          );
        });
      },
      checkpoint(key: string) {
        return serial(async () => {
          if (!remote || openedId !== id || key !== active()) throw Error("共享白板已关闭");
          const restored = await installCheckpoint(remote, sessions, key, owner, () =>
            boundary?.("installed", side)
          );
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
  const devices = [first];
  for (let i = 1; i < count; i++)
    devices.push(await device(i, shared || restart ? undefined : first.local));
  const relay = shared
    ? undefined
    : await startLocalReplicaRelay({ database: join(dir, "relay.db") });
  if (restart === false)
    writeFileSync(
      manifest,
      JSON.stringify({
        count,
        namespace,
        room: channel && { id: channel.id, actors: channel.actors },
      }),
      { flag: "wx", mode: 0o600 }
    );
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
  async function transfer(members: number[]) {
    if (!channels) throw Error("个人库传输不可用");

    // 密集页的帧只含大字段引用。按现有传输协议交付依赖，断开后可继续模拟离线编辑。
    for (const index of [...members, ...members.slice(0, -1)]) {
      const channel = channels[index];
      try {
        await channel.syncNow();
        if (channel.status.phase !== "idle") throw Error("副本仍有待接收的更新，请重试");
      } finally {
        await channel.stop();
      }
    }
  }
  const everyone = devices.map((_, i) => i);
  function differentEpochs(members = everyone) {
    return !shared && members.some(i => devices[i].primaryEpoch !== first.primaryEpoch);
  }
  function rotateLibrary(members = everyone) {
    return serial(async () => {
      if (shared || members[0] !== 0 || new Set(members).size !== members.length)
        throw Error("只能由个人库甲端发起换代");
      const request = crypto.randomUUID();
      const held = [];
      try {
        for (const index of members) held.push(devices[index].freezeLibrary(request));
        const [a, ...others] = held;
        let behind = false;
        for (const b of others) {
          if (a.current.epoch < b.current.epoch) throw Error("甲端代次落后，不能从此端换代");
          if (
            a.current.sourceId !== b.current.sourceId ||
            a.current.baselineId !== b.current.baselineId
          )
            throw Error("资料库身份不一致，停止换代");
          const sameEpoch = a.current.epoch === b.current.epoch;
          if (sameEpoch && a.current.creationHash !== b.current.creationHash)
            throw Error("同代基线不同，停止换代");
          // 追平只接收已有基线。不能借落后端重连再生成一代。
          behind ||= !sameEpoch;
          if (
            !sameEpoch ||
            (a.current.hash !== b.current.hash && missing(a.current.state, b.current.state))
          )
            await b.preserve();
        }
        if (!behind) {
          await a.advance();
          boundary?.("advanced", 0);
        }
        await transfer(members);
      } finally {
        for (const item of held) item.detach();
      }
    });
  }
  async function sync(members = everyone) {
    const participants = members.map(i => devices[i]);
    await Promise.all(participants.map(d => d.flush()));
    if (shared) {
      // A deterministic barrier for the offline check. Interactive rooms use WhiteboardRemoteSync.
      for (const d of [...participants, ...participants.slice(0, -1)]) {
        const result = await d.syncRoom();
        if (result.requiresRebind) throw Error("房间已变化，请在原端检查本地分支");
      }
    } else {
      await transfer(members);
      for (const d of participants) await d.receive();
    }
    return Promise.all(participants.map(d => d.flush()));
  }
  return {
    devices,
    differentEpochs,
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

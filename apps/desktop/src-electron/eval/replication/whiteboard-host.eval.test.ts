// @vitest-environment node
import * as Y from "yjs";
import { WhiteboardDocumentSessions } from "../../main/modules/whiteboard-documents/sessions";
import { openWhiteboardRemoteSession } from "../../main/modules/whiteboard-documents/remote";
import {
  roomOrigin,
  type BoardBinding,
} from "../../main/modules/whiteboard-documents/shared-origin";
import { prepareUnshareCandidate } from "../../main/modules/whiteboard-documents/unshare";
import { InkBlockWriter, prepareBuiltinWhiteboardTypes } from "@tau/whiteboard/contracts";
import { WhiteboardTransitions } from "../../main/modules/whiteboard-documents/transitions";
import { WhiteboardInstallation } from "../../main/modules/whiteboard-documents/installation";
import { WhiteboardJournal } from "../../main/modules/whiteboard-documents/journal";
import { CollaborationLocalStore } from "../../main/modules/collaboration/local-store";
import { CollaborationClient } from "../../main/modules/collaboration/client";
import { CollaborationAssetService } from "../../main/modules/collaboration/asset-service";
import { ContentLocalState } from "../../main/modules/collaboration/content-local-state";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { ReplicaStore as SharedReplicaStore } from "@tau/database-replication/store";
import { mobileReplicaCodecs } from "../../../../mobile/src/services/replica-codecs";
import { mobileContentReplicaProjection } from "../../../../mobile/src/services/replica-content-projection";
import { importWhiteboardCovers } from "../../main/modules/whiteboard-documents/covers";
import { cleanup } from "./whiteboard-host-fixture";
import { afterEach, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import type { ReplicaStore } from "@tau/database-replication/store";
import { readReplicaPublicationFrame } from "@tau/db-schema/replication";
import { collectWhiteboardDocumentResources } from "@tau/collaboration";
import schema from "@tau/db-schema/schema/main.sql?raw";
import replicaSchema from "@tau/db-schema/schema/main-replica.sql?raw";
import { whiteboardReplicaProjection } from "@tau/database-replication/main/whiteboard-projection";
import { entityRetentionProjection } from "@tau/database-replication/main/retained-references";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import { NativeReplicaEndpoint } from "../../main/modules/database-replication/native-endpoint";
import { namespace, exchange, binding } from "./fixture";
import { openRustReplicaPeer } from "./rust-peer-fixture";
import {
  closeWhiteboardHosts,
  peer,
  directory,
  board,
  repository,
  create,
  update,
  fullLibrary,
} from "./whiteboard-host-fixture";
afterEach(closeWhiteboardHosts);
it.each([false, true])(
  "临时桥表先于计数器=%s，遮蔽和撤销后仍按当前SQL恢复持有",
  async beforeCounter => {
    const target = await peer("temporary-retentions");
    await create(target.db);
    const driver = target.store.driver,
      db = driver.db;
    const counts = () =>
      db
        .prepare(
          "SELECT page_key,ref_count FROM white_board_contents WHERE page_key IS NOT NULL ORDER BY page_key"
        )
        .all() as { page_key: string; ref_count: bigint | null }[];
    const before = counts();
    expect(before.length).toBeGreaterThan(0);
    expect(before.every(row => row.ref_count === 1n)).toBe(true);
    const shadow = () =>
      db.exec(
        "CREATE TEMP TABLE whiteboard_document_pages AS SELECT * FROM main.whiteboard_document_pages WHERE 0"
      );
    if (beforeCounter) shadow();
    const projection = entityRetentionProjection(db, target.store.profile);
    if (!beforeCounter) shadow();
    let serial = 0;
    const capture = () => {
      driver.start(["plugin_kv"]);
      try {
        db.prepare(
          "INSERT INTO plugin_kv(plugin_id,key,value,update_time)VALUES('retention','counter',?,0) ON CONFLICT(plugin_id,key) DO UPDATE SET value=excluded.value"
        ).run(String(++serial));
        return driver.inspect(driver.take());
      } finally {
        driver.stop();
      }
    };
    db.transaction(() => projection.apply(capture(), "capture"))();
    expect(counts().every(row => row.ref_count === 0n)).toBe(true);
    db.exec("DROP TABLE temp.whiteboard_document_pages");
    db.transaction(() => projection.apply(capture(), "capture"))();
    const restored = counts();
    expect(restored.map(row => row.page_key)).toEqual(before.map(row => row.page_key));
    for (const row of restored) expect(row.ref_count).toBe(1n);
  }
);
it("原白板仓库的目录、稳定页身份和正文在接收端同事务投影，已有本机页编号保留", async () => {
  const left = await peer("a"),
    right = await peer("b", left.store.checkpoint()),
    f = await create(left.db);
  await exchange(left.store, right.store, true);
  const first = right.db
    .prepare(
      "SELECT p.page_id,p.content_id,c.page_key,c.ref_count FROM whiteboard_document_pages p JOIN white_board_contents c ON c.id=p.content_id ORDER BY p.page_id"
    )
    .all();
  expect(first).toHaveLength(2);
  expect(
    first.every(
      value => typeof value === "object" && value !== null && Reflect.get(value, "ref_count") === 1
    )
  ).toBe(true);
  const a = board(repository(left.db).read("document")?.state),
    b = board(repository(right.db).read("document")?.state);
  a.submit(
    [
      { type: "edit_title", edit: { offset: 0, remove: 0, text: "并发标题" } },
      { type: "create_page", id: "new-page", title: "新增" },
    ],
    "a"
  );
  update(left.db, a);
  left.db.prepare("UPDATE white_boards SET tags=?").run(JSON.stringify(["desktop"]));
  b.submit(
    [
      { type: "edit_text", id: f.id, field: null, edit: { offset: 4, remove: 0, text: "手机" } },
      { type: "remove_page", id: f.second, observedElementIds: [] },
    ],
    "b"
  );
  update(right.db, b);
  right.db.prepare("UPDATE white_boards SET tags=?").run(JSON.stringify(["phone"]));
  await exchange(left.store, right.store, true);
  await exchange(right.store, left.store, true);
  const leftStored = repository(left.db).read("document"),
    rightStored = repository(right.db).read("document");
  if (!leftStored || !rightStored) throw new Error("missing projected board");
  expect(board(leftStored.state).read()).toEqual(board(rightStored.state).read());
  const state = board(rightStored.state).read();
  expect(state.title).toBe("并发标题");
  expect(state.pages).toHaveLength(2);
  expect(state.pages[0].children[0].body).toBe("真实白板手机");
  for (const value of first as { page_id: string; content_id: number }[])
    expect(
      right.db
        .prepare(
          "SELECT content_id FROM whiteboard_document_pages WHERE document_id='document' AND page_id=?"
        )
        .pluck()
        .get(value.page_id)
    ).toBe(value.content_id);
  expect(
    right.db
      .prepare("SELECT visible FROM whiteboard_document_pages WHERE page_id=?")
      .pluck()
      .get(f.second)
  ).toBe(0);
  for (const peer of [left, right])
    expect(
      JSON.parse(peer.db.prepare("SELECT tags FROM white_boards").pluck().get() as string)
    ).toEqual(["desktop", "phone"]);
  // 稀疏元信息变更不携带未变化的所属键，接收仍须重建派生正文与标题。
  left.db
    .prepare(
      "UPDATE white_board_contents SET update_time=update_time+1 WHERE page_key=json_array(?,?)"
    )
    .run("document", f.page);
  await exchange(left.store, right.store, true);
  for (const target of [left, right]) {
    const raw = target.db
      .prepare(
        "SELECT c.data FROM whiteboard_document_pages p JOIN white_board_contents c ON c.id=p.content_id WHERE p.document_id=? AND p.page_id=?"
      )
      .pluck()
      .get("document", f.page);
    expect(typeof raw).toBe("string");
    expect(JSON.parse(raw as string).children[0].body).toBe("真实白板手机");
  }
  left.db
    .prepare("UPDATE white_boards SET update_time=update_time+1 WHERE document_id=?")
    .run("document");
  await exchange(left.store, right.store, true);
  for (const target of [left, right]) {
    expect(
      target.db
        .prepare("SELECT title FROM white_boards WHERE document_id=?")
        .pluck()
        .get("document")
    ).toBe("并发标题");
  }
  expect(left.store.logicalRows()).toEqual(right.store.logicalRows());
  expect(right.db.pragma("foreign_key_check")).toEqual([]);
});

// 离线移动到齐时，另一块白板的后续写入曾让接收端重放整库。
it.each(["无关后缀", "同板并发", "同时删除正文", "同时删除元素"])(
  "迟到的位置更新整组投影并与全史收敛，%s",
  async scenario => {
    let ready = false;
    const source = await peer("source"),
      checkpoint = source.store.checkpoint(),
      offline = await peer("offline", checkpoint, ":memory:", {
        fail: false,
        publicationPolicy: () => ({ scopes: () => ["moves"], ready: () => ready }),
      }),
      target = await peer("target", checkpoint, ":memory:", { fail: false, maxTransactions: 2 }),
      oracle = await peer("oracle", checkpoint, ":memory:", { fail: false }, true),
      f = await create(source.db),
      geometry = { x: 0, y: 0, width: 100, height: 80, rotation: 0 },
      [second] = f.model.submit(
        [
          {
            type: "create",
            parent: { kind: "page", id: f.page },
            contractId: f.shape,
            data: {},
            body: "插画",
            geometry,
          },
        ],
        "seed"
      ).createdIds;
    update(source.db, f.model);
    await create(source.db, "other");
    await exchange(source.store, offline.store);
    const model = board(repository(offline.db).read("document")?.state);
    for (const [id, x] of [
      [f.id, 36],
      [second, 91],
    ] as const) {
      model.submit(
        [{ type: "set_node", id, patch: { geometry: { ...geometry, x, y: 42 } } }],
        "move"
      );
      if (id === second && scenario === "同时删除正文")
        model.submit(
          [{ type: "edit_text", id, field: null, edit: { offset: 1, remove: 1, text: "" } }],
          "delete"
        );
      // 移除元素通过追加墓碑实现，仅检查 Yjs 的删除集会把它当作普通移动。
      if (id === second && scenario === "同时删除元素")
        model.submit([{ type: "remove_nodes", ids: [id] }], "delete");
      update(offline.db, model);
    }
    ready = true;
    offline.store.flushPublications();
    const moves = offline.store
      .frames()
      .filter(
        frame =>
          readReplicaPublicationFrame(frame, offline.store.profile, offline.store.limits)?.event
            .actor === "offline"
      );
    const [first, last] = moves;
    if (!first || !last) throw new Error("白板位置发布组不完整");
    if (scenario === "同板并发") {
      f.model.submit(
        [
          {
            type: "edit_text",
            id: f.id,
            field: null,
            edit: { offset: 4, remove: 0, text: "并发" },
          },
        ],
        "edit"
      );
      update(source.db, f.model);
    }
    for (let i = 0; i < 5; i++)
      source.db
        .prepare("UPDATE white_boards SET description=? WHERE document_id='other'")
        .run(String(i));
    const projected = (receiver: typeof target) => {
      const data = receiver.db
        .prepare("SELECT data FROM white_board_contents WHERE page_key=json_array('document',?)")
        .pluck()
        .get(f.page);
      return JSON.parse(data as string).children;
    };
    for (const receiver of [target, oracle]) {
      await exchange(source.store, receiver.store);
      await receiver.store.receive(first);
      receiver.store.reconcile();
      expect(projected(receiver)).toMatchObject([{ geometry }, { geometry }]);
      expect(receiver.store.outcomes()).toContainEqual(
        expect.objectContaining({ event: "offline#1", status: "waiting" })
      );
      await receiver.store.receive(last);
      receiver.store.reconcile();
      const expected = [
        {
          id: f.id,
          body: scenario === "同板并发" ? "真实白板并发" : "真实白板",
          geometry: { x: 36, y: 42 },
        },
        {
          id: second,
          body: scenario === "同时删除正文" ? "插" : "插画",
          geometry: { x: 91, y: 42 },
        },
      ];
      expect(projected(receiver)).toMatchObject(
        scenario === "同时删除元素" ? expected.slice(0, 1) : expected
      );
    }
    expect(target.store.logicalRows()).toEqual(oracle.store.logicalRows());
    expect(target.store.outcomes()).toEqual(oracle.store.outcomes());
    expect(target.db.pragma("foreign_key_check")).toEqual([]);
    if (scenario === "无关后缀") expect(target.store.replayDiagnostics.events).toBe(moves.length);
    if (scenario === "同时删除正文" || scenario === "同时删除元素")
      expect(target.store.replayDiagnostics.mode).toBe("full");
    await exchange(offline.store, target.store, true);
    expect(target.store.logicalRows()).toEqual(oracle.store.logicalRows());
    expect(target.store.outcomes()).toEqual(oracle.store.outcomes());
    target.store.assertOriginalReplay();
  }
);

// 跨板离线编辑补齐时，另一块板跨过切点的封存组曾让接收端重放全部历史。
it("迟到手写和跨板移动只重算待收组，整组投影与规范重放一致", async () => {
  let ready = true;
  const control = {
    fail: false,
    publicationPolicy: () => ({ scopes: () => ["board"], ready: () => ready }),
  };
  const source = await peer("source", undefined, ":memory:", control),
    checkpoint = source.store.checkpoint(),
    offline = await peer("offline", checkpoint, ":memory:", control),
    target = await peer("target", checkpoint, ":memory:", { fail: false, maxTransactions: 2 }),
    oracle = await peer("oracle", checkpoint, ":memory:", { fail: false }, true),
    sketch = await create(source.db),
    left = await create(source.db, "left"),
    right = await create(source.db, "right");
  await create(source.db, "other");
  if (fullLibrary) source.db.exec("INSERT INTO cards(create_time,update_time) VALUES(1,1)");
  const { types, prepared } = await prepareBuiltinWhiteboardTypes();
  const geometry = { x: 3, y: 0, width: 100, height: 80, rotation: 0 };
  const src = "https://example.org/illustration.png";
  const [image] = sketch.model.submit(
    [
      {
        type: "create",
        contractId: types.image.contractId,
        parent: { kind: "page", id: sketch.page },
        geometry,
        data: { src },
      },
    ],
    "image",
    prepared.filter(entry => entry.id === types.image.contractId)
  ).createdIds;
  update(source.db, sketch.model);
  if (!left.document.boardId) throw new Error("缺少白板拥有者");
  const entity = ContentIdentityTable.reference(source.db, "whiteboard", left.document.boardId);
  right.model.submit(
    [
      {
        type: "create",
        contractId: types.document.contractId,
        parent: { kind: "page", id: right.page },
        geometry,
        data: { title: "关联白板" },
        entity,
      },
    ],
    "link",
    prepared.filter(entry => entry.id === types.document.contractId)
  );
  update(source.db, right.model, "right");
  await exchange(source.store, offline.store);
  // 与另一组首成员同钟的左板前置已独立生效，不能随清单向前扩展而被撤回。
  offline.db.exec("UPDATE white_boards SET update_time=update_time+1 WHERE document_id='left'");
  for (const receiver of [target, oracle]) await exchange(offline.store, receiver.store);
  const prefix = BigInt(offline.store.localSequence());
  const groupSize = fullLibrary ? 128 : 4;
  const waiting = fullLibrary ? 22 : 2;
  const unrelated = source.db.prepare(
    "UPDATE white_boards SET description=? WHERE document_id='other'"
  );
  ready = false;
  unrelated.run("before");
  unrelated.run("middle");
  unrelated.run("after");
  ready = true;
  source.store.flushPublications();
  for (let i = 0; i < groupSize + 9; i++) unrelated.run(String(i));
  const move = (model: typeof sketch.model, id: string, x: number) =>
    model.submit([{ type: "set_node", id, patch: { geometry: { ...geometry, x } } }], "move");
  const ink = types.handwrite.contractId,
    segment = types["host.whiteboard.stroke-segment"].contractId;
  const model = board(repository(offline.db).read("document")?.state);
  const draw = (id: string) =>
    model.submit(
      [
        {
          type: "create",
          id,
          parent: { kind: "page", id: sketch.page },
          contractId: ink,
          geometry,
          data: { segmented: true, points: [], outline: [] },
        },
        {
          type: "create",
          parent: { kind: "element", id },
          contractId: segment,
          geometry,
          data: {
            points: [
              { x: 3, y: 0, pressure: 0.3 },
              { x: 90, y: 70, pressure: 0.5 },
            ],
          },
        },
      ],
      "ink",
      prepared.filter(entry => entry.id === ink || entry.id === segment)
    ).createdIds;
  ready = false;
  draw("ink-block");
  update(offline.db, model);
  let erased: readonly string[] = [];
  for (let i = 1; i < groupSize; i++) {
    // 新笔迹的创建落在先收的片段，擦除落在补齐的片段，二者都未物化。
    if (i === waiting - 1) erased = draw("erased-ink");
    else if (i === waiting) model.submit([{ type: "remove_nodes", ids: erased }], "erase");
    else if (i === waiting + 1) model.submit([{ type: "remove_nodes", ids: [image] }], "remove");
    else move(model, sketch.id, i);
    update(offline.db, model);
  }
  expect(model.read().pages[0].children.map(node => node.id)).toEqual([sketch.id, "ink-block"]);
  ready = true;
  offline.store.flushPublications();
  for (const { id, document } of [left, right]) {
    const drawing = board(repository(offline.db).read(document.documentId)?.state);
    for (let i = 1; i <= 4; i++) {
      move(drawing, id, i);
      update(offline.db, drawing, document.documentId);
    }
  }
  if (fullLibrary)
    offline.db.exec("INSERT INTO walk_visits SELECT 'card',id,100,1,0,1,1 FROM cards LIMIT 1");
  const frames = offline.store.frames().filter(frame => {
    const event = readReplicaPublicationFrame(
      frame,
      offline.store.profile,
      offline.store.limits
    )?.event;
    return event?.actor === "offline" && BigInt(event.sequence) > prefix;
  });
  const pages = (db: typeof source.db) =>
    db
      .prepare<[], { page_key: string; data: string }>(
        "SELECT page_key,data FROM white_board_contents ORDER BY page_key"
      )
      .all()
      .map(row => [row.page_key, JSON.parse(row.data).children]);
  for (const receiver of [target, oracle]) {
    await exchange(source.store, receiver.store);
    const before = pages(receiver.db);
    for (const frame of frames.slice(0, waiting)) await receiver.store.receive(frame);
    receiver.store.reconcile();
    expect(pages(receiver.db)).toEqual(before);
    expect(receiver.store.outcomes().filter(o => o.status === "waiting")).toHaveLength(waiting);
    for (const frame of frames.slice(waiting).reverse()) await receiver.store.receive(frame);
    receiver.store.reconcile();
    for (const name of ["document", "left", "right"]) {
      const received = board(repository(receiver.db).read(name)?.state);
      expect(received.read()).toEqual(board(repository(offline.db).read(name)?.state).read());
      if (name === "document")
        expect(collectWhiteboardDocumentResources(received.doc)).toContain(src);
    }
    if (fullLibrary)
      expect(
        Number(
          receiver.db.prepare("SELECT seen_count FROM walk_visits WHERE kind='card'").pluck().get()
        )
      ).toBe(1);
    expect(receiver.db.pragma("foreign_key_check")).toEqual([]);
  }
  expect(pages(target.db)).toEqual(pages(oracle.db));
  expect(target.store.logicalRows()).toEqual(oracle.store.logicalRows());
  expect(target.store.outcomes()).toEqual(oracle.store.outcomes());
  expect(target.store.replayDiagnostics.events).toBe(frames.length);
  target.store.assertOriginalReplay();
}, 30000);

it("页面投影失败回滚整组目录和协同状态，解除故障后沿原输入恢复", async () => {
  const left = await peer("a"),
    control = { fail: false },
    right = await peer("b", left.store.checkpoint(), ":memory:", control),
    f = await create(left.db);
  await exchange(left.store, right.store);
  const original = right.db.prepare("SELECT * FROM white_board_contents ORDER BY id").all(),
    state = repository(right.db).read("document");
  f.model.submit([{ type: "create_page", id: "late", title: "故障页" }], "a");
  update(left.db, f.model);
  for (const frame of left.store.frames()) await right.store.receive(frame);
  control.fail = true;
  expect(() => right.store.reconcile()).toThrow("board projection interrupted");
  expect(right.db.prepare("SELECT * FROM white_board_contents ORDER BY id").all()).toEqual(
    original
  );
  expect(repository(right.db).read("document")).toEqual(state);
  control.fail = false;
  right.store.reconcile();
  expect(board(repository(right.db).read("document")?.state).read().pages).toHaveLength(3);
});
it.runIf(process.env.TAU_REPLICA_MOBILE_PEER === "1")(
  "真实 Rust 持久端安装页面事实后还原原白板仓库读取",
  async () => {
    const path = directory(),
      left = await peer("pc"),
      baseline = left.store.checkpoint(),
      f = await create(left.db),
      nativePath = join(path, "native");
    const cover = "https://img.example.org/cover.webp";
    left.db.prepare("UPDATE white_boards SET cover_ref=?").run(cover);
    mkdirSync(nativePath);
    const native = await openRustReplicaPeer(nativePath, fullLibrary ? replicaSchema : schema);
    let phone: NativeReplicaEndpoint | undefined;
    try {
      phone = await NativeReplicaEndpoint.open(
        native.connection,
        { nativeBinding: binding },
        { ...namespace, actor: "phone" },
        left.declaration,
        baseline,
        desktopReplicaCodecs,
        fullLibrary
          ? desktopMainReplicaStoreOptions(left.declaration)
          : { projector: whiteboardReplicaProjection }
      );
      for (const frame of left.store.frames().reverse()) await phone.receive(frame);
      await phone.reconcile();
      expect(
        await phone.rows(
          "SELECT page_id,visible,page_index FROM whiteboard_document_pages ORDER BY page_id"
        )
      ).toEqual(
        left.store.driver.db
          .prepare(
            "SELECT page_id,visible,page_index FROM whiteboard_document_pages ORDER BY page_id"
          )
          .all()
      );
      f.model.submit(
        [{ type: "edit_title", edit: { offset: 0, remove: 0, text: "电脑新标题" } }],
        "a"
      );
      update(left.db, f.model);
      for (const frame of left.store.frames()) await phone.receive(frame);
      await phone.reconcile();
      expect(await phone.rows("SELECT title,cover_ref FROM white_boards")).toEqual([
        { title: "电脑新标题", cover_ref: cover },
      ]);
      await phone.write(db => {
        db.prepare("UPDATE white_boards SET cover_ref=''").run();
        const stored = repository(db).read("document");
        if (!stored) throw new Error("原生白板缺失");
        const model = board(stored.state);
        model.submit(
          [
            {
              type: "edit_text",
              id: f.id,
              field: null,
              edit: { offset: 4, remove: 0, text: "原生写入" },
            },
            { type: "create_page", id: "native-page", title: "手机页" },
          ],
          "native"
        );
        update(db, model);
      });
      for (const frame of await phone.frames()) await left.store.receive(frame);
      left.store.reconcile();
      expect(left.db.prepare("SELECT cover_ref FROM white_boards").pluck().get()).toBe("");
      expect(
        board(repository(left.db).read("document")?.state).read().pages[0].children[0].body
      ).toBe("真实白板原生写入");
      expect(
        left.db
          .prepare(
            "SELECT page_key FROM white_board_contents WHERE page_key=json_array('document','native-page')"
          )
          .pluck()
          .get()
      ).toBe('["document","native-page"]');
      expect(await phone.rows("PRAGMA foreign_key_check")).toEqual([]);
    } finally {
      await phone?.close();
      await native.close();
    }
  },
  30000
);

it.runIf(process.env.TAU_WHITEBOARD_REPLICA_STRESS === "1")(
  "正式白板仓库多端页面并发、重复和投影回滚保留原编号及关系账",
  async () => {
    const path = resolve("../../output/replica-business/whiteboard-host-pressure", randomUUID());
    mkdirSync(path, { recursive: true });
    const seed = await peer("seed", undefined, join(path, "seed.db")),
      fixtures = [];
    for (let index = 0; index < 8; index++) fixtures.push(await create(seed.db, `board-${index}`));
    const baseline = seed.store.checkpoint(),
      devices = await Promise.all(
        [0, 1, 2].map(index => peer(`actor-${index}`, baseline, join(path, `peer-${index}.db`)))
      ),
      oracle = await peer("oracle", baseline, join(path, "oracle.db"), { fail: false }, true);
    for (const target of [...devices, oracle]) await exchange(seed.store, target.store, true);
    const oldIds = devices.map(
      peer =>
        peer.db
          .prepare(
            "SELECT document_id,page_id,content_id FROM whiteboard_document_pages ORDER BY document_id,page_id"
          )
          .all() as { document_id: string; page_id: string; content_id: number }[]
    );
    let rollbacks = 0,
      duplicates = 0,
      delayed = 0;
    for (const [actor, peer] of devices.entries())
      for (const [index, f] of fixtures.entries()) {
        const model = board(repository(peer.db).read(`board-${index}`)?.state);
        for (let round = 0; round < 4; round++) {
          if (actor === 0)
            model.submit(
              [
                {
                  type: "edit_title",
                  edit: { offset: model.read().title.length, remove: 0, text: `[${round}]` },
                },
              ],
              "local"
            );
          if (actor === 1)
            model.submit(
              [
                {
                  type: "edit_text",
                  id: f.id,
                  field: null,
                  edit: {
                    offset: String(model.read().pages[0].children[0].body ?? "").length,
                    remove: 0,
                    text: `<${round}>`,
                  },
                },
              ],
              "local"
            );
          if (actor === 2)
            model.submit(
              [
                {
                  type: "set_node",
                  id: f.id,
                  patch: {
                    geometry: { x: round + index, y: 0, width: 100, height: 80, rotation: 0 },
                  },
                },
              ],
              "local"
            );
          if (round === 0)
            model.submit(
              [{ type: "create_page", id: `new-${actor}-${index}`, title: `分支${actor}` }],
              "local"
            );
          if (round === 2)
            model.submit(
              [{ type: "remove_page", id: `new-${actor}-${index}`, observedElementIds: [] }],
              "local"
            );
          if (round === 3 && actor === 1)
            model.submit([{ type: "remove_page", id: f.second, observedElementIds: [] }], "local");
          if (round === 1 && index % 2 === 0) {
            const before = peer.db
                .prepare("SELECT page_key,data FROM white_board_contents ORDER BY page_key")
                .all(),
              events = peer.store.frames();
            peer.store.driver.db.exec(
              `CREATE TEMP TRIGGER fault_board_state BEFORE UPDATE ON whiteboard_documents WHEN NEW.document_id='board-${index}' BEGIN SELECT RAISE(ABORT,'board source fault');END`
            );
            expect(() => update(peer.db, model, `board-${index}`)).toThrow("board source fault");
            expect(peer.store.frames()).toEqual(events);
            expect(
              peer.db
                .prepare("SELECT page_key,data FROM white_board_contents ORDER BY page_key")
                .all()
            ).toEqual(before);
            peer.store.driver.db.exec("DROP TRIGGER fault_board_state");
            rollbacks++;
          }
          update(peer.db, model, `board-${index}`);
        }
      }
    const waiting = new Map<ReplicaStore, Uint8Array[]>();
    for (const target of [...devices, oracle]) {
      const missing: Uint8Array[] = [];
      for (const source of devices)
        for (const [index, frame] of source.store.frames().reverse().entries()) {
          if (index % 5 === 0) {
            missing.push(frame);
            delayed++;
            continue;
          }
          await target.store.receive(frame);
          if (index % 7 === 0) {
            await target.store.receive(frame);
            duplicates++;
          }
        }
      target.store.reconcile();
      waiting.set(target.store, missing);
    }
    for (const target of [...devices, oracle]) {
      for (const frame of waiting.get(target.store) ?? []) await target.store.receive(frame);
      target.store.reconcile();
    }
    const verifySqlProjection = (db: typeof seed.db) => {
      for (let index = 0; index < fixtures.length; index++) {
        const documentId = `board-${index}`;
        expect(
          db.prepare("SELECT title FROM white_boards WHERE document_id=?").pluck().get(documentId)
        ).toBe("[0][1][2][3]");
        const pages = db
          .prepare(
            "SELECT p.page_id,p.visible,p.page_index,c.data FROM whiteboard_document_pages p JOIN white_board_contents c ON c.id=p.content_id WHERE p.document_id=?"
          )
          .all(documentId) as {
          page_id: string;
          visible: number;
          page_index: number;
          data: string;
        }[];
        expect(pages.filter(page => page.visible === 1)).toHaveLength(1);
        for (const page of pages) {
          expect(typeof page.data).toBe("string");
          const value = JSON.parse(page.data);
          expect(value.documentId).toBe(documentId);
          expect(value.pageId).toBe(page.page_id);
          if (page.visible) {
            expect(page.page_index).toBe(0);
            expect(value.children).toHaveLength(1);
            expect(value.children[0].body).toBe("真实白板<0><1><2><3>");
            expect(value.children[0].geometry.x).toBe(index + 3);
          } else {
            expect(page.page_index).toBe(-1);
            expect(value.children).toEqual([]);
          }
        }
      }
    };
    verifySqlProjection(oracle.db);
    for (const [actor, target] of devices.entries()) {
      verifySqlProjection(target.db);
      expect(target.store.logicalRows()).toEqual(oracle.store.logicalRows());
      expect(target.store.backlog()).toEqual({
        waiting: false,
        conflict: false,
        invalid: false,
        incompatible: false,
      });
      for (const original of oldIds[actor])
        expect(
          target.db
            .prepare(
              "SELECT content_id FROM whiteboard_document_pages WHERE document_id=? AND page_id=?"
            )
            .pluck()
            .get(original.document_id, original.page_id)
        ).toBe(original.content_id);
      expect(
        target.db
          .prepare("SELECT COUNT(*) FROM white_board_contents WHERE ref_count IS NOT 1")
          .pluck()
          .get()
      ).toBe(0);
      for (const [index, f] of fixtures.entries()) {
        const model = board(repository(target.db).read(`board-${index}`)?.state),
          snapshot = model.read();
        expect(snapshot.pages).toHaveLength(1);
        const shape = snapshot.pages[0].children.find(shape => shape.id === f.id);
        if (!shape) throw new Error("元素丢失");
        expect(shape.geometry.x).toBe(index + 3);
        expect(shape.body).toBe("真实白板<0><1><2><3>");
        expect(snapshot.title).toBe("[0][1][2][3]");
      }
      expect(target.db.pragma("foreign_key_check")).toEqual([]);
      expect(target.db.pragma("integrity_check", { simple: true })).toBe("ok");
    }
    devices[0].store.close();
    const reopened = await peer("actor-0", undefined, join(path, "peer-0.db"));
    expect(reopened.store.logicalRows()).toEqual(oracle.store.logicalRows());
    verifySqlProjection(reopened.db);
    writeFileSync(
      join(path, "summary.json"),
      JSON.stringify(
        {
          status: "passed",
          fullDeclarations: fullLibrary,
          boards: 8,
          sourceWrites: 96,
          sourceRollbacks: rollbacks,
          logicalDevices: 4,
          delayed,
          duplicates,
          reopen: true,
          pageIdsPreserved: true,
          initialPageBindings: oldIds,
          fullReplayOracle: true,
          fullObjectiveComplete: false,
        },
        null,
        2
      )
    );
  },
  120000
);

async function desktopAndMobile() {
  const left = await peer("desktop"),
    wasm = await WasmReplicaRuntime.create(),
    driver = wasm.open();
  driver.db.exec(fullLibrary ? replicaSchema : schema);
  const right = await SharedReplicaStore.open(
    driver,
    { ...namespace, actor: "mobile" },
    left.declaration,
    left.store.checkpoint(),
    undefined,
    mobileReplicaCodecs,
    mainReplicaStoreOptions(left.declaration, { content: mobileContentReplicaProjection })
  );
  cleanup.push(() => right.close());
  right.reconcile();
  const created = await create(left.db);
  await exchange(left.store, right);
  return { left, right, driver, created };
}

it("白板旧封面只补录一次，移动端新封面可反向同步，离线迟到的旧图不能撤销移除", async () => {
  const { left, right, driver } = await desktopAndMobile();
  const old = "https://img.example.org/old.jpg";
  const original = repository(left.db).read("document");
  left.db.prepare("UPDATE white_boards SET snapshot=?").run(old);
  await importWhiteboardCovers(left.db, "desktop");
  const frames = left.store.frames();
  await importWhiteboardCovers(left.db, "desktop");
  expect(left.store.frames()).toEqual(frames);
  await exchange(left.store, right, true);
  expect(driver.db.prepare("SELECT imported_cover_ref FROM white_boards").pluck().get()).toBe(old);
  const phoneCover = "https://img.example.org/new.jpg";
  right.write(() => {
    driver.db
      .prepare("UPDATE white_boards SET cover_ref=?,imported_cover_ref=NULL")
      .run(phoneCover);
  });
  await exchange(right, left.store, true);
  expect(left.db.prepare("SELECT cover_ref FROM white_boards").pluck().get()).toBe(phoneCover);
  left.db.prepare("UPDATE white_boards SET cover_ref=''").run();
  right.write(() => {
    driver.db.prepare("UPDATE white_boards SET imported_cover_ref=?").run(old);
  });
  await exchange(left.store, right, true);
  await exchange(right, left.store, true);
  await importWhiteboardCovers(left.db, "desktop");
  for (const db of [left.db, driver.db]) {
    expect(db.prepare("SELECT cover_ref FROM white_boards").pluck().get()).toBe("");
  }
  expect(repository(left.db).read("document")).toEqual(original);
  expect(left.store.logicalRows()).toEqual(right.logicalRows());
});

// 同步完成但双端同时丢笔也会“收敛”，必须回查原笔身份。
it.each([true, false])(
  "桌面原板共享与结束时移动端离线新增的笔迹仍只属于个人库，桌面先发=%s",
  async desktopFirst => {
    const { left, right, driver, created } = await desktopAndMobile();
    const mobile = board(repository(driver.db).read("document")?.state);
    const { types, prepared } = await prepareBuiltinWhiteboardTypes();
    const stroke = new InkBlockWriter(types).append(created.page, undefined, {
      key: "offline",
      geometry: { x: 4, y: 8, width: 20, height: 5, rotation: 0 },
      rows: [0, 0, 0.1, 20, 5, 0.9],
      brush: null,
      style: { opacity: 1 },
    });
    mobile.submit([stroke.command], "mobile", prepared);
    right.write(() => update(driver.db, mobile));
    const root = directory();
    const cache = new CollaborationLocalStore(root);
    const journal = new WhiteboardJournal(join(root, "journal.db"));
    cleanup.push(() => {
      journal.close();
      cache.db.close();
    });
    const { createServer } = await import("../../../../collaboration-server/src/server");
    const server = await createServer({ dataDir: join(root, "server"), logger: false });
    try {
      const serverUrl = await server.app.listen({ host: "127.0.0.1", port: 0 });
      const client = new CollaborationClient(cache);
      client.saveIdentity(serverUrl, server.store.register("owner"));
      const assets = new CollaborationAssetService(cache, root, url => client.identity(url));
      const transitions = new WhiteboardTransitions(
        new WhiteboardInstallation(new ContentLocalState(cache.db), journal),
        cache,
        client,
        assets
      );
      const published = await transitions.publish(left.db, "library", "document", {
        operationId: randomUUID(),
        serverUrl,
        pageIds: [created.page, created.second],
      });
      const first = desktopFirst ? left.store : right,
        second = desktopFirst ? right : left.store;
      await exchange(first, second, true);
      await exchange(second, first, true);
      await exchange(first, second);
      for (const db of [left.db, driver.db]) {
        const current = board(repository(db).read("document")?.state);
        expect(current.read().pages[0].children.filter(item => item.id === stroke.id)).toEqual(
          mobile.read().pages[0].children.filter(item => item.id === stroke.id)
        );
        expect(current.elements.has(stroke.id)).toBe(true);
        expect(current.doc.share.has("meta")).toBe(false);
      }
      const binding = cache.get<BoardBinding | null>("whiteboard-binding:library:document", null);
      if (!binding) throw new Error("原入口未绑定");
      const origin = roomOrigin(cache, "library", "document", binding);
      if (!origin) throw new Error("缺少个人原稿");
      const sessions = new WhiteboardDocumentSessions(
        journal,
        () => left.db,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        () => true,
        undefined,
        () => binding
      );
      cleanup.push(() => sessions.dispose());
      const page = left.db
        .prepare("SELECT content_id FROM whiteboard_document_pages WHERE page_id=?")
        .get(created.page) as { content_id: number };
      const lease = await sessions.open("library", Number(page.content_id), 1, "author");
      const editor = board(lease.state);
      expect(editor.doc.getMap("meta").get("documentId")).toBe(published.documentId);
      expect(editor.elements.has(stroke.id)).toBe(false);
      const vector = Y.encodeStateVector(editor.doc);
      const sharedStroke = new InkBlockWriter(types).append(created.page, undefined, {
        key: "shared",
        geometry: { x: 5, y: 4, width: 40, height: 10, rotation: 0 },
        rows: [0, 0, 0.1, 40, 10, 0.7],
        brush: null,
        style: { opacity: 1 },
      });
      editor.submit(
        [
          sharedStroke.command,
          {
            type: "edit_text",
            id: created.id,
            field: null,
            edit: { offset: 4, remove: 0, text: "·共享" },
          },
        ],
        null,
        prepared
      );
      const delta = Y.encodeStateAsUpdate(editor.doc, vector);
      await sessions.append(lease.leaseId, 1, "shared", delta);
      await sessions.release(lease.leaseId, 1);
      // 资料库切换会释放已投影的个人日志。未交还原稿的房间必须能单独恢复。
      if (desktopFirst) journal.releaseLibrary("library");
      const reopened = await sessions.open("library", Number(page.content_id), 1, "reopened");
      expect(board(reopened.state).elements.has(sharedStroke.id)).toBe(true);
      await sessions.release(reopened.leaseId, 1);
      expect(board(repository(left.db).read("document")?.state).elements.has(sharedStroke.id)).toBe(
        false
      );
      const remote = await openWhiteboardRemoteSession(
        journal,
        client,
        serverUrl,
        published.documentId
      );
      await remote.stage(delta);
      await remote.flush();
      const head = remote.snapshot().confirmed;
      const result = await prepareUnshareCandidate(
        {
          local: reopened.state,
          confirmed: head.state,
          roomId: published.documentId,
          documentId: "document",
          mode: "close",
          serverUrl,
          original: {
            pageIds: origin.pageIds,
            state: Buffer.from(origin.state, "base64"),
            mappings: origin.mappings,
          },
        },
        assets
      );
      const install = () =>
        transitions.installation.prepareReturn(
          left.db,
          "library",
          "document",
          origin,
          result.candidate
        );
      const commit = await install();
      const shared = server.store.loadDocument(published.documentId);
      try {
        expect(shared.getMap("whiteboard:elements").has(created.id)).toBe(true);
        expect(shared.getMap("whiteboard:elements").has(stroke.id)).toBe(false);
      } finally {
        shared.destroy();
      }
      await client.request(serverUrl, "/v1/documents/" + published.documentId + "/close", "POST", {
        expectedRevision: head.protocol.revision,
      });
      if (desktopFirst) {
        // 服务器刚关闭时又收到其他设备的修改，禁止使用关闭前准备好的旧修订覆盖。
        mobile.submit(
          [
            {
              type: "edit_page_title",
              id: created.second,
              edit: { offset: 1, remove: 0, text: "·迟到" },
            },
          ],
          null
        );
        right.write(() => update(driver.db, mobile));
        await exchange(right, left.store, true);
        await expect(commit()).rejects.toThrow("原稿已有新编辑");
        const retry = await install();
        await retry();
      } else await commit();
      const replay = await install();
      await replay();
      await exchange(left.store, right, true);
      await exchange(right, left.store, true);
      for (const db of [left.db, driver.db]) {
        const saved = repository(db).read("document");
        expect(saved?.epoch).toBe(created.document.epoch);
        const reopenedBoard = board(saved?.state);
        expect(reopenedBoard.text(created.id).toString()).toBe("真实白板·共享");
        expect(reopenedBoard.read().pages[1].title).toBe(desktopFirst ? "二·迟到" : "二");
        expect(
          reopenedBoard
            .read()
            .pages[0].children.map(item => item.id)
            .sort()
        ).toEqual([created.id, stroke.id, sharedStroke.id].sort());
        expect(reopenedBoard.doc.share.has("meta")).toBe(false);
      }
    } finally {
      await server.app.close();
    }
  }
);

it("正式共同装配在移动WASM原位投影白板并保留双端独立编辑与页身份", async () => {
  const { left, right, driver, created } = await desktopAndMobile();
  const pages = driver.db
    .prepare("SELECT page_id,content_id FROM whiteboard_document_pages ORDER BY page_id")
    .all();
  const a = board(repository(left.db).read("document")?.state),
    b = board(repository(driver.db).read("document")?.state);
  a.submit([{ type: "edit_title", edit: { offset: 0, remove: 0, text: "桌面" } }], "desktop");
  update(left.db, a);
  b.submit(
    [
      {
        type: "edit_text",
        id: created.id,
        field: null,
        edit: { offset: 4, remove: 0, text: "手机" },
      },
    ],
    "mobile"
  );
  right.write(() => update(driver.db, b));
  await exchange(left.store, right, true);
  await exchange(right, left.store, true);
  const current = board(repository(driver.db).read("document")?.state).read();
  expect(current.title).toBe("桌面");
  expect(current.pages[0].children[0].body).toBe("真实白板手机");
  expect(board(repository(left.db).read("document")?.state).read()).toEqual(current);
  expect(
    driver.db
      .prepare("SELECT page_id,content_id FROM whiteboard_document_pages ORDER BY page_id")
      .all()
  ).toEqual(pages);
  expect(driver.db.open).toBe(true);
  expect(driver.db.pragma("foreign_key_check")).toEqual([]);
});

it("显式换代选择完整白板基线，迟到旧编辑和并发换代不拼接不同文档", async () => {
  const left = await peer("left");
  await create(left.db);
  const right = await peer("right", left.store.checkpoint());
  await exchange(left.store, right.store);
  const advance = (db: typeof left.db, title: string, page: string) => {
    const repo = repository(db),
      before = repo.read("document");
    if (!before) throw new Error("missing board");
    const next = board();
    next.submit(
      [
        { type: "edit_title", edit: { offset: 0, remove: 0, text: title } },
        { type: "create_page", id: page, title },
      ],
      title
    );
    return repo.installBaseline(
      next,
      { documentId: "document", hash: before.hash, epoch: before.epoch },
      { documentId: "document", epoch: before.epoch + 1, boardId: before.boardId, pages: [] }
    );
  };
  advance(left.db, "新基线甲", "generation-a");
  advance(right.db, "新基线乙", "generation-b");
  await exchange(left.store, right.store, true);
  await exchange(right.store, left.store, true);
  const a = board(repository(left.db).read("document")?.state).read(),
    b = board(repository(right.db).read("document")?.state).read();
  expect(a).toEqual(b);
  expect(["新基线甲", "新基线乙"]).toContain(a.title);
  expect(a.pages.map(page => page.id)).toEqual([
    a.title === "新基线甲" ? "generation-a" : "generation-b",
  ]);
  for (const frame of left.store.frames()) await right.store.receive(frame);
  right.store.reconcile();
  expect(board(repository(right.db).read("document")?.state).read()).toEqual(a);
  const before = right.store.frames();
  expect(() =>
    right.db.prepare("UPDATE whiteboard_documents SET epoch=0 WHERE document_id='document'").run()
  ).toThrow("递增代次");
  expect(right.store.frames()).toEqual(before);
});

it("未转换旧页按原SQL快照保全，不伪造规范文档或把旧投影当作新正文", async () => {
  const control = { fail: false, corruptLegacy: false };
  const left = await peer("legacy", undefined, ":memory:", control),
    right = await peer("receiver", left.store.checkpoint());
  const bytes = Buffer.from([0, 255, 128, 3, 0]);
  left.db
    .prepare(
      "INSERT INTO white_board_contents(id,create_time,update_time,name,data,ref_count)VALUES(900,1,2,?,?,0)"
    )
    .run(" 旧页原名 ", bytes);
  left.db
    .prepare(
      "INSERT INTO white_boards(create_time,update_time,tags,title,snapshot,white_board_content_ids)VALUES(3,4,'[]',?,?,?)"
    )
    .run("旧目录", "opaque snapshot", JSON.stringify([900]));
  await exchange(left.store, right.store, true);
  expect(
    right.db
      .prepare(
        "SELECT name,typeof(data) AS type,hex(data) AS bytes,page_key FROM white_board_contents"
      )
      .get()
  ).toEqual({ name: " 旧页原名 ", type: "blob", bytes: "00FF800300", page_key: null });
  expect(right.db.prepare("SELECT count(*) FROM whiteboard_documents").pluck().get()).toBe(0);
  const pageId = right.db.prepare("SELECT id FROM white_board_contents").pluck().get();
  const directory = right.db
    .prepare("SELECT title,snapshot,white_board_content_ids,document_id FROM white_boards")
    .get() as {
    title: string;
    snapshot: string;
    white_board_content_ids: string;
    document_id: null;
  };
  expect(directory.title).toBe("旧目录");
  expect(directory.snapshot).toBe("opaque snapshot");
  expect(directory.document_id).toBeNull();
  expect(JSON.parse(directory.white_board_content_ids)).toEqual([pageId]);
  expect(right.db.prepare("SELECT ref_count FROM white_board_contents").pluck().get()).toBe(1);
  const captured = left.store.frames();
  control.corruptLegacy = true;
  expect(() =>
    left.db.prepare("UPDATE white_board_contents SET name='failed rename'").run()
  ).toThrow("派生更新意外修改事实");
  expect(left.store.frames()).toEqual(captured);
  expect(left.db.prepare("SELECT name,hex(data) AS bytes FROM white_board_contents").get()).toEqual(
    { name: " 旧页原名 ", bytes: "00FF800300" }
  );
  control.corruptLegacy = false;
  const before = left.store.frames();
  left.db.prepare("UPDATE white_board_contents SET data=data,name=name").run();
  expect(left.store.frames()).toEqual(before);
});

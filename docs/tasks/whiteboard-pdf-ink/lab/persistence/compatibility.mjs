import assert from "node:assert/strict";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ReplicaStore } from "@tau/database-replication/store";
import { ReplicaDriver } from "../../../../../apps/desktop/src-electron/main/modules/database-replication/driver";
import { defaults, serialize, restore } from "../../../../../packages/ink/validation/session.mjs";
import { makeStroke } from "../../../../../packages/ink/validation/fixtures.mjs";
import { decode, stroke } from "./facts.mjs";
import { delta, deliver } from "./replicas.mjs";

// 旧端只认识笔记和旧墨迹；新增列单独承载实验数据，不改变已有列的语义。
const create =
  "CREATE TABLE sheets(id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT NOT NULL, original TEXT NOT NULL)";
const add = "ALTER TABLE sheets ADD COLUMN future BLOB";
const options = { protocolEpoch: 1, compatibleReadEpochs: [] };

function allowRewrite(raw) {
  const { strokes, config } = restore(raw, { mixed: true });
  // 原读者会忽略未知的扩展字段。只允许无损的已知输入重新编码。
  if (serialize(strokes, config) !== raw) throw Error("只读保全");
  return strokes;
}

export async function compatibility(dir) {
  const legacy = serialize([makeStroke([20, 30, -1, 0], "mono", 2)], defaults);
  const extra = JSON.parse(legacy);
  extra.strokes[0].tiltX = 12;
  const original = JSON.stringify(extra);
  assert.throws(() => allowRewrite(original), /只读保全/);
  assert.equal(allowRewrite(legacy).length, 1);
  const namespace = { source: randomUUID(), epoch: randomUUID() };
  const active = new Set();
  async function open(actor, previous, checkpoint) {
    const filename = join(dir, actor + "-upgrade.db");
    const driver = new ReplicaDriver({}, filename);
    try {
      if (!previous) {
        driver.db.exec(create);
        if (!checkpoint)
          driver.db.prepare("INSERT INTO sheets(note,original) VALUES(?,?)").run("local", legacy);
      }
      const store = await ReplicaStore.open(
        driver,
        { ...namespace, actor },
        { sheets: {} },
        checkpoint,
        undefined,
        {},
        previous ? { ...options, previousProfiles: [previous], initialization: "resume" } : options
      );
      active.add(store);
      store.reconcile();
      return store;
    } catch (e) {
      if (driver.db.open) driver.close();
      throw e;
    }
  }
  function end(store) {
    store.close();
    active.delete(store);
  }
  const reopen = async (actor, store, profile) => {
    end(store);
    return open(actor, profile);
  };
  try {
    let writer = await open("writer");
    const oldProfile = writer.profile;
    let reader = await open("reader", null, writer.checkpoint());
    let downstream = await open("downstream", null, writer.checkpoint());
    const prior = reader.driver.db.prepare("SELECT original FROM sheets").pluck().get();
    assert.equal(prior, legacy);
    writer.driver.db.exec(add);
    writer = await reopen("writer", writer, oldProfile);
    const announcement = {
      protocolEpoch: 1,
      schemaRevision: 2,
      profileHash: writer.profile.hash,
      material: await writer.schemaMaterial(),
    };
    assert.throws(() => reader.acceptSchema({ ...announcement, protocolEpoch: 2 }), /EPOCH/);
    assert.equal(reader.driver.db.prepare("SELECT original FROM sheets").pluck().get(), prior);
    reader.acceptSchema(announcement);
    const value = stroke("known");
    const packet = Buffer.from(JSON.stringify(value));
    const update = delta(writer, () =>
      writer.write(db => db.prepare("UPDATE sheets SET future=?").run(packet))
    );
    await deliver(reader, [update, update]);
    const db = reader.driver.db;
    const pending = () =>
      Number(db.prepare("SELECT count(*) FROM replica_unknown_state").pluck().get());
    assert.ok(pending() > 0);
    const note = delta(reader, () =>
      reader.write(conn => conn.prepare("UPDATE sheets SET note=?").run("offline"))
    );
    await deliver(writer, [note]);
    assert.deepEqual(writer.driver.db.prepare("SELECT future FROM sheets").pluck().get(), packet);
    const before = pending();
    // 第三端只接收旧端转发的记录，不能从新版作者直接补发。
    downstream.driver.db.exec(add);
    downstream = await reopen("downstream", downstream, oldProfile);
    await deliver(downstream, reader.frames().reverse());
    const forwarded = downstream.driver.db.prepare("SELECT * FROM sheets").get();
    assert.deepEqual(forwarded.future, packet);
    assert.equal(forwarded.note, "offline");
    assert.throws(
      () =>
        db.transaction(() => {
          db.exec(add);
          throw Error("升级中断");
        })(),
      /升级中断/
    );
    assert.equal(pending(), before);
    assert.ok(!db.pragma("table_info(sheets)").some(row => row.name === "future"));
    assert.equal(db.prepare("SELECT original FROM sheets").pluck().get(), prior);
    db.exec(add);
    reader = await reopen("reader", reader, oldProfile);
    for (let i = 0; i < 2; i++) {
      const row = reader.driver.db.prepare("SELECT * FROM sheets").get();
      assert.equal(row.original, legacy);
      assert.deepEqual(row.future, packet);
      assert.equal(row.note, "offline");
      assert.equal(
        Number(
          reader.driver.db.prepare("SELECT count(*) FROM replica_unknown_state").pluck().get()
        ),
        0
      );
      assert.deepEqual(decode(JSON.parse(row.future)).rows, decode(value).rows);
      assert.ok(reader.frames().some(wire => Buffer.from(wire).equals(update)));
      if (i === 0) reader = await reopen("reader", reader, oldProfile);
    }
    const unknown = Buffer.from(JSON.stringify({ ...value, format: "lab-stroke/next" }));
    const future = delta(writer, () =>
      writer.write(conn => conn.prepare("UPDATE sheets SET future=?").run(unknown))
    );
    await deliver(reader, [future]);
    const stored = reader.driver.db.prepare("SELECT future FROM sheets").pluck().get();
    assert.deepEqual(stored, unknown);
    assert.throws(() => decode(JSON.parse(stored)), /格式/);
    assert.ok(reader.frames().some(wire => Buffer.from(wire).equals(future)));
    await deliver(downstream, reader.frames());
    assert.deepEqual(
      downstream.driver.db.prepare("SELECT future FROM sheets").pluck().get(),
      unknown
    );
    assert.deepEqual(reader.driver.db.prepare("SELECT future FROM sheets").pluck().get(), unknown);
    return {
      unknownKept: before,
      originalBytes: Buffer.byteLength(legacy),
      newBytes: packet.length,
      upgradeReopens: 2,
    };
  } finally {
    for (const store of active) if (store.driver.db.open) store.close();
  }
}

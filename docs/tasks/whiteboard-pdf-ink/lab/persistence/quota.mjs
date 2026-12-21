import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { stateHash } from "../../../../../apps/desktop/src-electron/main/modules/whiteboard-documents/journal";
import { openTail, current } from "./tail.mjs";
import { witness, resources, mutate, persist, rescue } from "./rollover.mjs";
import { upgrade, stageSwitch } from "./anchor.mjs";
import { initPool, checkpoint, measure, head, reserve } from "./pool.mjs";
import { fixture, record } from "./dense.mjs";
import { blocks, line } from "./lifetime.mjs";
import { edit, create, encode } from "./board.mjs";

// 低余量时只保全一个未确认请求，先占用固定槽位再尝试写日志。
export function hold(tail, op, patch) {
  const { db } = tail;
  tail.space();
  db.transaction(() => {
    const { owner, last } = head(tail);
    const metadata = Buffer.from(
      JSON.stringify({ owner, last, op, size: patch.length, digest: stateHash(patch) })
    );
    if (metadata.length + patch.length + 4 > reserve) throw Error("单次输入超出预留");
    const body = Buffer.alloc(reserve);
    body.writeUInt32LE(metadata.length);
    metadata.copy(body, 4);
    patch.copy(body, 4 + metadata.length);
    if (db.prepare("UPDATE budget SET paused=1 WHERE paused=0").run().changes !== 1)
      throw Error("已有待恢复输入");
    db.prepare("UPDATE escrow SET body=?").run(body);
  }).immediate();
}

export function staged(tail) {
  const { db } = tail;
  const body = db.prepare("SELECT body FROM escrow").pluck().get();
  const end = 4 + body.readUInt32LE();
  const { owner, last, op, size, digest } = JSON.parse(body.subarray(4, end).toString("utf8"));
  const patch = body.subarray(end, end + size);
  const active = head(tail);
  if (
    owner !== active.owner ||
    last !== active.last ||
    patch.length !== size ||
    digest !== stateHash(patch)
  )
    throw Error("未确认输入已变化");
  return { last, op, patch };
}

export function resume(tail) {
  const { db } = tail;
  tail.space();
  return db
    .transaction(() => {
      const { last, op, patch } = staged(tail);
      if (db.prepare("UPDATE budget SET paused=0 WHERE paused=1").run().changes !== 1)
        throw Error("没有待恢复输入");
      const seq = tail.append(last, op, patch);
      db.prepare("UPDATE escrow SET body=zeroblob(?)").run(reserve);
      return seq;
    })
    .immediate();
}

export function limit(db, pages) {
  db.prepare("UPDATE budget SET pages=?").run(pages);
  assert.equal(db.pragma("max_page_count=" + pages, { simple: true }), pages);
}

export async function quota(dir, mixed, kib) {
  const setup = await blocks(mixed, kib, "residual");
  setup.options.pool = true;
  setup.options.walLimit = 8192;
  return fixture(
    dir,
    0,
    0,
    async ({ open, board, id, base, scope, tail }) => {
      const writer = await open("writer");
      upgrade(tail, base, resources, witness(tail, base));
      initPool(tail, 1536);
      const { db } = tail;
      const first = mutate(board, tail, "move", () =>
        board.submit([edit(id, { "move-s-0": [2, 7] })], "local")
      );
      scope.familyLimit = 1024;
      assert.throws(() => tail.append(1, "short", first), /总空间/);
      assert.equal(tail.last(), 1);
      delete scope.familyLimit;
      await persist(writer, tail, scope);
      const installed = encode(board);
      const frames = writer.frames();
      checkpoint(tail);
      const reader = new Database(db.name, { readonly: true });
      let held;
      try {
        db.pragma("busy_timeout=0");
        reader.exec("BEGIN");
        reader.prepare("SELECT done FROM head").get();
        mutate(board, tail, "again", () =>
          board.submit([edit(id, { "move-s-0": [3, 4] })], "local")
        );
        assert.throws(() => tail.append(2, "pressure", first), /旧 WAL/);
        assert.equal(tail.last(), 2);
        assert.throws(() => checkpoint(tail), /旧 WAL/);
        held = measure(tail).wal;
      } finally {
        reader.close();
      }
      const sample = encode(board);
      const packet = Array.from({ length: 3 }, (_, i) => create([line(i + 20, 2049, "large-")]));
      const { update } = record(board, () => board.submit(packet, "local"));
      const expected = encode(board);
      const pages = db.pragma("page_count", { simple: true });
      limit(db, pages);
      checkpoint(tail);
      assert.throws(() => hold(tail, "over", Buffer.alloc(reserve)), /超出预留/);
      hold(tail, "large", update);
      assert.throws(() => hold(tail, "another", first), /待恢复/);
      assert.throws(
        () => resume(tail),
        e => e.code === "SQLITE_FULL"
      );
      const stopped = measure(tail);
      assert.equal(head(tail).last, 2);
      assert.equal(tail.append(0, "move", first), 1);
      assert.deepEqual(await rescue(tail), sample);
      assert.deepEqual(current(writer, scope), installed);
      assert.deepEqual(writer.frames(), frames);
      db.close();
      const cold = openTail(dir, scope);
      try {
        assert.equal(cold.db.pragma("max_page_count", { simple: true }), pages);
        assert.deepEqual(staged(cold).patch, update);
        assert.throws(() => cold.append(2, "new", first), /停写/);
        assert.throws(
          () => resume(cold),
          e => e.code === "SQLITE_FULL"
        );
        assert.deepEqual(staged(cold).patch, update);
        limit(cold.db, 1536);
        assert.equal(resume(cold), 3);
        assert.equal(cold.append(2, "large", update), 3);
        assert.deepEqual(await rescue(cold), expected);
        // 超过单轮目标的更新仍要完整接纳，不能把操作拆开确认。
        while (cold.read().entries.length) await persist(writer, cold, scope);
        assert.deepEqual(current(writer, scope), expected);
        assert.equal(head(cold).done, 3);
        assert.equal(writer.frames().length, frames.length + 2);
        const stable = await rescue(cold);
        limit(cold.db, cold.db.pragma("page_count", { simple: true }));
        assert.throws(
          () => stageSwitch(cold, witness(cold, stable), stable),
          e => e.code === "SQLITE_FULL"
        );
        assert.deepEqual(await rescue(cold), stable);
        assert.equal(cold.db.prepare("SELECT count(*) FROM rollover").pluck().get(), 0);
        return { reserve, held, stopped, patch: update.length, confirmed: head(cold).done };
      } finally {
        cold.db.close();
      }
    },
    setup
  );
}

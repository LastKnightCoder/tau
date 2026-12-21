import assert from "node:assert/strict";
import { join } from "node:path";
import Database from "better-sqlite3";
import * as Y from "yjs";
import { stateHash } from "../../../../../apps/desktop/src-electron/main/modules/whiteboard-documents/journal";
import { model, close, encode } from "./board.mjs";

// 本机实验日志。只保留未投影的增量，有效载荷清理后仍能校验重送。
export function openTail(dir, scope, initialize = false) {
  const file = join(dir, scope.source + ".tail");
  const db = new Database(file, { fileMustExist: !initialize });
  const owner = JSON.stringify([scope.source, scope.epoch, "sheet", 0, scope.creation]);
  try {
    if (initialize) {
      db.pragma("journal_mode=WAL");
      db.exec(`
      CREATE TABLE head(owner TEXT PRIMARY KEY, done INTEGER NOT NULL, last INTEGER NOT NULL);
      CREATE TABLE edits(seq INTEGER PRIMARY KEY, op TEXT NOT NULL UNIQUE, digest TEXT NOT NULL, patch BLOB);
    `);
      db.prepare("INSERT INTO head VALUES(?,0,0)").run(owner);
    }
    db.pragma("synchronous=FULL");
    if (db.prepare("SELECT owner FROM head").pluck().get() !== owner) throw Error("日志归属已变");
    const receipt = db.prepare("SELECT seq,digest FROM edits WHERE op=?");
    const last = db.prepare("SELECT last FROM head").pluck();
    const bump = db.prepare("UPDATE head SET last=last+1");
    const done = db.prepare("SELECT done FROM head").pluck();
    const add = db.prepare("INSERT INTO edits(op,digest,patch) VALUES(?,?,?)");
    const sizes = db
      .prepare("SELECT length(patch) FROM edits WHERE seq>? ORDER BY seq LIMIT ?")
      .pluck();
    const pending = db.prepare("SELECT * FROM edits WHERE seq>? ORDER BY seq LIMIT ?");
    const advance = db.prepare("UPDATE head SET done=? WHERE done=? AND owner=?");
    const clear = db.prepare("UPDATE edits SET patch=NULL WHERE seq>? AND seq<=?");
    const append = db.transaction((prior, op, patch) => {
      const hash = stateHash(patch);
      const known = receipt.get(op);
      if (known) {
        if (known.digest !== hash) throw Error("同批次不同内容");
        return known.seq;
      }
      if (last.get() !== prior) throw Error("写者修订过期");
      const seq = Number(add.run(op, hash, patch).lastInsertRowid);
      if (seq !== prior + 1) throw Error("待投影增量缺失或损坏");
      bump.run();
      return seq;
    }).immediate;
    const read = db.transaction((limit = 256) => {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) throw Error("合并窗口无效");
      const from = done.get(),
        lengths = sizes.all(from, limit);
      if (
        !Number.isSafeInteger(from) ||
        from < 0 ||
        lengths.length !== Math.min(limit, last.get() - from)
      )
        throw Error("待投影增量缺失或损坏");
      // 先取大小再取有效载荷，单次大编辑独立提交，绝不截断。
      let count = 0,
        total = 0;
      for (const length of lengths) {
        if (count && total + length > 128 * 1024) break;
        total += length;
        count++;
      }
      const entries = pending.all(from, count);
      for (const [i, row] of entries.entries()) {
        if (row.seq !== from + i + 1 || !row.patch || stateHash(row.patch) !== row.digest)
          throw Error("待投影增量缺失或损坏");
      }
      return { owner, from, through: from + entries.length, entries, last: last.get() };
    });
    const acknowledge = db.transaction(({ owner: origin, from, through }) => {
      if (
        origin !== owner ||
        through <= from ||
        through > last.get() ||
        advance.run(through, from, owner).changes !== 1
      )
        throw Error("过期投影回执");
      clear.run(from, through);
    }).immediate;
    return { db, append, read, acknowledge, last: () => last.get() };
  } catch (error) {
    db.close();
    throw error;
  }
}

export function current(store, scope) {
  const row = store.driver.db.prepare("SELECT * FROM boards WHERE id='sheet'").get();
  if (!row || Number(row.epoch) !== 0 || row.creation_hash !== scope.creation)
    throw Error("白板基线已变");
  return row.state;
}

// 先从实际已安装版本开始，再合入日志前缀。远端来的删除集也属于基线。
export async function rebuild(base, { entries }) {
  const board = model(base);
  try {
    if (entries.length) {
      const combined = Y.mergeUpdates(entries.map(row => row.patch));
      const receipt = await board.receive(combined);
      assert.equal(receipt.status, "applied", "待投影更新缺少前序");
    }
    return encode(board);
  } finally {
    close(board);
  }
}

export async function prepare(store, tail, scope, limit) {
  const start = performance.now();
  const cut = tail.read(limit);
  const base = current(store, scope);
  const state = await rebuild(base, cut);
  return { ...cut, base, state, prepareMs: performance.now() - start };
}

export function project(store, scope, task, fail) {
  const { state, base } = task;
  const begin = performance.now();
  if (!current(store, scope).equals(base)) return { status: "changed" };
  if (task.through === task.from || base.equals(state)) return { status: "already", captureMs: 0 };
  const stale = new Error("写入前基线改变");
  try {
    store.write(db => {
      const hit = db
        .prepare(
          "UPDATE boards SET state=? WHERE id='sheet' AND epoch=0 AND creation_hash=? AND state=?"
        )
        .run(state, scope.creation, base);
      if (Number(hit.changes) !== 1) throw stale;
      if (fail === "inside") process.exit(81);
    });
  } catch (error) {
    if (error === stale) return { status: "changed" };
    throw error;
  }
  if (fail === "committed") process.exit(82);
  return { status: "saved", captureMs: performance.now() - begin };
}

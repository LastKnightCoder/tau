import assert from "node:assert/strict";
import { join } from "node:path";
import { statSync } from "node:fs";
import Database from "better-sqlite3";
import * as Y from "yjs";
import { stateHash } from "../../../../../apps/desktop/src-electron/main/modules/whiteboard-documents/journal";
import { model, close, encode } from "./board.mjs";
import { checkExpanded } from "./sealed.mjs";
import { material, aliases } from "./anchor.mjs";

// 实验日志按文档代次隔离。旧实验只保留未投影更新，保护模式另保留恢复点之后的增量。
export function openTail(dir, scope, initialize = false) {
  const generation = scope.generation ?? 0;
  const file = join(
    dir,
    scope.source + (generation && !scope.pool ? "." + generation : "") + ".tail"
  );
  const db = new Database(file, { fileMustExist: !initialize });
  const owner = JSON.stringify([scope.source, scope.epoch, "sheet", generation, scope.creation]);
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
    const version = () => db.pragma("user_version", { simple: true });
    if (version() > 1) throw Error("不支持的日志版本");
    const identity = db.prepare("SELECT owner FROM head").pluck();
    const guard = () => {
      if (identity.get() !== owner) throw Error("日志归属已变");
    };
    guard();
    const space = () => {
      if (!scope.pool || db.inTransaction) return;
      guard();
      const wal = statSync(file + "-wal", { throwIfNoEntry: false })?.size ?? 0;
      if (scope.meter) {
        const total =
          wal +
          statSync(file).size +
          (statSync(file + "-shm", { throwIfNoEntry: false })?.size ?? 0);
        scope.meter.wal = Math.max(scope.meter.wal ?? 0, wal);
        scope.meter.total = Math.max(scope.meter.total ?? 0, total);
      }
      // 主文件和 WAL 使用不同额度，额外为下一次脏页写入保留整库大小的空间。
      const pages = db.pragma("max_page_count", { simple: true });
      const size = db.pragma("page_size", { simple: true });
      const reserved =
        pages * size +
        32 +
        pages * (size + 24) +
        Math.max(65536, statSync(file + "-shm", { throwIfNoEntry: false })?.size ?? 0);
      const budget = scope.familyLimit ?? 16 * 1024 * 1024;
      if (reserved > budget) throw Error("恢复库总空间预留不足");
      if (wal <= (scope.walLimit ?? 256 * 1024) && reserved + wal <= budget) return;
      const timeout = db.pragma("busy_timeout", { simple: true });
      try {
        db.pragma("busy_timeout=0");
        const [{ busy }] = db.pragma("wal_checkpoint(TRUNCATE)");
        if (busy) throw Error("读者持有旧 WAL，暂缓写入");
      } finally {
        db.pragma("busy_timeout=" + timeout);
      }
    };
    if (scope.pool) db.pragma("cache_spill=OFF");
    if (scope.pool && !initialize) {
      const cap = db.prepare("SELECT pages FROM budget").pluck().get();
      if (
        !Number.isSafeInteger(cap) ||
        cap < 1 ||
        db.pragma("max_page_count=" + cap, { simple: true }) !== cap
      )
        throw Error("恢复库页上限无效");
    }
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
      if (scope.pool) guard();
      if (version() > 1) throw Error("不支持的日志版本");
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
      if (scope.pool) guard();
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
      if (version() > 1) throw Error("不支持的日志版本");
      if (version() === 0) clear.run(from, through);
    }).immediate;
    return {
      db,
      read,
      guard,
      space,
      last: () => last.get(),
      append(prior, op, patch) {
        if (scope.pool && !receipt.get(op)) space();
        return append(prior, op, patch);
      },
      acknowledge(batch) {
        space();
        return acknowledge(batch);
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export function current(store, scope) {
  const row = store.driver.db.prepare("SELECT * FROM boards WHERE id='sheet'").get();
  if (!row || Number(row.epoch) !== (scope.generation ?? 0) || row.creation_hash !== scope.creation)
    throw Error("白板基线已变");
  return row.state;
}

// 先从实际已安装版本开始，再合入日志前缀。远端来的删除集也属于基线。
export async function rebuild(base, { entries }, audit = false) {
  const board = model(base);
  try {
    if (entries.length) {
      const combined = Y.mergeUpdates(entries.map(row => row.patch));
      const receipt = await board.receive(combined);
      assert.equal(receipt.status, "applied", "待投影更新缺少前序");
    }
    const state = encode(board);
    if (audit) checkExpanded(board, state);
    return state;
  } finally {
    close(board);
  }
}

export async function prepare(store, tail, scope, limit, previous) {
  const start = performance.now();
  const cut = tail.read(limit);
  const base = current(store, scope);
  const resources = aliases(store);
  if (tail.db.pragma("user_version", { simple: true }) !== 0) {
    const saved = material(tail, false);
    if (saved.resources !== resources) throw Error("原件映射已变");
    // 同一保存进程只复用上一份已确认的完整状态，重启或序号变化时从保护材料重建。
    const confirmed =
      previous?.owner === cut.owner && previous.through === cut.from
        ? previous.state
        : await rebuild(saved.base, saved, true);
    if (!confirmed.equals(base)) {
      // 从已确认前缀出发补入远端差量。必须能完整重现当前基线，不能仅比较状态向量。
      const incoming = Y.diffUpdate(base, Y.encodeStateVectorFromUpdate(confirmed));
      const check = await rebuild(confirmed, { entries: [{ patch: incoming }] }, true);
      if (!check.equals(base)) throw Error("已确认历史缺失或远端更新无法重建");
      tail.space();
      tail.db
        .prepare("INSERT OR IGNORE INTO inbound VALUES(?,?)")
        .run(stateHash(incoming), Buffer.from(incoming));
    }
  }
  const state = await rebuild(base, cut, scope.audit);
  return { ...cut, base, resources, state, prepareMs: performance.now() - start };
}

export function project(store, scope, task, fail) {
  const { state, base } = task;
  const begin = performance.now();
  if (!current(store, scope).equals(base) || aliases(store) !== task.resources)
    return { status: "changed" };
  if (task.through === task.from || base.equals(state)) return { status: "already", captureMs: 0 };
  const stale = new Error("写入前基线改变");
  try {
    store.write(db => {
      const hit = db
        .prepare(
          "UPDATE boards SET state=? WHERE id='sheet' AND epoch=? AND creation_hash=? AND state=? AND resources=?"
        )
        .run(state, scope.generation ?? 0, scope.creation, base, task.resources);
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

import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { canonicalJson } from "@tau/db-schema/replication";
import { stateHash } from "../../../../../apps/desktop/src-electron/main/modules/whiteboard-documents/journal";
import { anchor, aliases, material, pin, verify } from "./anchor.mjs";
import { current, rebuild } from "./tail.mjs";

export const reserve = 192 * 1024;
export function initPool(tail, pages) {
  const { db } = tail;
  db.exec(`
   CREATE TABLE budget(pages INTEGER NOT NULL, floor INTEGER NOT NULL, paused INTEGER NOT NULL);
   CREATE TABLE holds(owner TEXT NOT NULL,reason TEXT NOT NULL,PRIMARY KEY(owner,reason));
   CREATE TABLE escrow(body BLOB NOT NULL);
   CREATE TABLE history(generation INTEGER PRIMARY KEY,owner TEXT NOT NULL UNIQUE,edits INTEGER NOT NULL,
      state BLOB NOT NULL,resources TEXT NOT NULL,receipts BLOB NOT NULL,successor TEXT NOT NULL,digest TEXT NOT NULL,released TEXT,marked TEXT);
   CREATE TRIGGER invalidate_mark AFTER INSERT ON holds BEGIN UPDATE history SET marked=NULL WHERE owner=NEW.owner; END;
   CREATE TRIGGER no_new_ink BEFORE INSERT ON edits WHEN (SELECT paused FROM budget)=1
     BEGIN SELECT RAISE(ABORT,'容量停写'); END;
   CREATE TRIGGER no_rollover BEFORE INSERT ON rollover WHEN (SELECT paused FROM budget)=1
     BEGIN SELECT RAISE(ABORT,'容量停写'); END;
 `);
  db.prepare("INSERT INTO budget VALUES(?,-1,0)").run(pages);
  db.prepare("INSERT INTO escrow VALUES(zeroblob(?))").run(reserve);
  assert.equal(db.pragma("max_page_count=" + pages, { simple: true }), pages);
}

export function measure(tail) {
  const { db } = tail;
  const size = suffix => statSync(db.name + suffix, { throwIfNoEntry: false })?.size ?? 0;
  const { pages } = db.prepare("SELECT pages FROM budget").get();
  const used = db.pragma("page_count", { simple: true }),
    free = db.pragma("freelist_count", { simple: true });
  const pageSize = db.pragma("page_size", { simple: true });
  const payload = db
    .prepare(`SELECT
 coalesce((SELECT sum(length(patch)) FROM edits),0)+coalesce((SELECT sum(length(patch)) FROM inbound),0) AS patches,
 (SELECT count(*) FROM edits) AS receipts,
 (SELECT count(*) FROM history) AS generations,
 coalesce((SELECT sum(length(state)+length(receipts)) FROM history),0) AS archives`)
    .get();
  return {
    ...payload,
    liveBytes: (used - free) * pageSize,
    fileBytes: size(""),
    wal: size("-wal"),
    shm: size("-shm"),
    maxBytes: pages * pageSize,
  };
}

export function checkpoint(tail) {
  const [{ busy }] = tail.db.pragma("wal_checkpoint(TRUNCATE)");
  if (busy) throw Error("读者仍持有旧 WAL");
  return measure(tail);
}

// 旧代仍被使用时，要同时容纳原代、候选和回退副本。估算只能提前拒绝，硬上限由 SQLite 独立保证。
export function admitSwitch(tail, candidateBytes) {
  const { db } = tail;
  const { liveBytes, maxBytes } = measure(tail);
  const { base } = anchor(tail);
  const receipts = db.prepare("SELECT seq,op,digest FROM edits ORDER BY seq").all();
  const margin = 16 * db.pragma("page_size", { simple: true });
  if (
    liveBytes +
      base.length +
      candidateBytes +
      Buffer.byteLength(JSON.stringify(receipts)) +
      margin >
    maxBytes
  )
    throw Error("换代预留不足");
}

export function head(tail) {
  tail.guard();
  return tail.db.prepare("SELECT * FROM head").get();
}

export function agreed(writer, peer, scope, state, resources) {
  const position = writer.peerPosition(),
    other = peer.peerPosition();
  // 复制编码器规范化 JSON 键顺序。来源事务仍用原始字节做条件更新。
  const expected = canonicalJson(JSON.parse(resources));
  return (
    position.settled &&
    other.settled &&
    Object.entries(position.applied).every(
      ([key, n]) => BigInt(other.applied[key] ?? 0) >= BigInt(n)
    ) &&
    [writer, peer].every(
      replica =>
        current(replica, scope).equals(state) &&
        canonicalJson(JSON.parse(aliases(replica))) === expected
    )
  );
}

// 确认前缀与待投影后缀分开读回。后台校验期间到来的新笔不能被旧结果清空。
export async function planFold(tail, writer, peer, scope) {
  const point = material(tail, false);
  const state = await rebuild(point.base, point, true);
  await verify(state);
  if (!agreed(writer, peer, scope, state, point.resources)) throw Error("两份已安装副本尚未一致");
  const incoming = point.entries.filter(row => row.seq === undefined).map(row => row.digest);
  return {
    owner: point.owner,
    through: point.last,
    prior: point.digest,
    state,
    resources: point.resources,
    incoming,
  };
}
export function installFold(tail, writer, peer, scope, plan, fail) {
  const { db } = tail;
  tail.space();
  db.transaction(() => {
    const { owner, done } = head(tail);
    const old = anchor(tail);
    if (
      owner !== plan.owner ||
      done !== plan.through ||
      old.digest !== plan.prior ||
      done <= old.seq ||
      db.prepare("SELECT 1 FROM rollover").get() ||
      !agreed(writer, peer, scope, plan.state, plan.resources)
    )
      throw Error("过期整理候选");
    const digest = pin(owner, done, plan.state, plan.resources);
    // 在同一事务内先腾出已覆盖的页。安装失败或进程中断时 SQLite 一并恢复旧点和增量。
    // 原地清空短 BLOB 会留下大量页内碎片。重排已确认回执，序号和摘要保持不变。
    const receipts = db
      .prepare("SELECT seq,op,digest FROM edits WHERE seq<=? ORDER BY seq")
      .all(done);
    if (receipts.length !== done) throw Error("整理前回执不完整");
    db.prepare("DELETE FROM edits WHERE seq<=?").run(done);
    const keep = db.prepare("INSERT INTO edits(seq,op,digest) VALUES(@seq,@op,@digest)");
    for (const row of receipts) keep.run(row);
    const remove = db.prepare("DELETE FROM inbound WHERE digest=?");
    for (const key of plan.incoming) assert.equal(remove.run(key).changes, 1);
    assert.equal(
      db.prepare("DELETE FROM rescue WHERE owner=? AND digest=?").run(owner, plan.prior).changes,
      1
    );
    if (fail === "released") process.exit(92);
    db.prepare("INSERT INTO rescue(seq,base,resources,digest,owner) VALUES(?,?,?,?,?)").run(
      done,
      plan.state,
      plan.resources,
      digest,
      owner
    );
    if (fail === "inside") process.exit(87);
  }).immediate();
  if (fail === "after") process.exit(88);
}

export function checkPoint(tail, scope) {
  const { owner, done, last } = head(tail);
  const point = anchor(tail);
  if (
    point.seq !== done ||
    last !== done ||
    JSON.parse(owner)[3] !== scope.generation ||
    tail.db.prepare("SELECT 1 FROM inbound LIMIT 1").get()
  )
    throw Error("恢复点尚未覆盖本机编辑和远端输入");
  return point;
}

function digestOf(row) {
  return stateHash(
    Buffer.from(
      JSON.stringify([
        row.generation,
        row.owner,
        row.edits,
        stateHash(row.state),
        row.resources,
        stateHash(row.receipts),
        row.successor,
      ])
    )
  );
}

export function archive(tail, next, candidate, writer, peer, fail) {
  const { db } = tail;
  tail.space();
  db.transaction(() => {
    const prior = anchor(tail),
      { owner, done, last } = head(tail);
    const prepared = db.prepare("SELECT * FROM rollover").get();
    const generation = next.generation - 1;
    if (!agreed(writer, peer, next, candidate, prior.resources)) throw Error("新基线未确认");
    const expected = JSON.stringify([
      next.source,
      next.epoch,
      "sheet",
      next.generation,
      next.creation,
    ]);
    if (
      !prepared ||
      prepared.prior !== stateHash(prior.base) ||
      !prepared.candidate.equals(candidate) ||
      next.creation !== stateHash(candidate) ||
      prepared.digest !== next.creation ||
      last !== done ||
      done !== prior.seq ||
      owner !==
        JSON.stringify([next.source, next.epoch, "sheet", generation, JSON.parse(owner)[4]]) ||
      db.prepare("SELECT 1 FROM inbound LIMIT 1").get()
    )
      throw Error("旧分支尚不可切换");
    const rows = db.prepare("SELECT seq,op,digest FROM edits ORDER BY seq").all();
    assert.equal(rows.length, last);
    const row = {
      generation,
      owner,
      edits: last,
      state: prior.base,
      resources: prior.resources,
      receipts: Buffer.from(JSON.stringify(rows)),
      successor: next.creation,
    };
    db.prepare(
      "INSERT INTO history VALUES(@generation,@owner,@edits,@state,@resources,@receipts,@successor,@digest,NULL,NULL)"
    ).run({ ...row, digest: digestOf(row) });
    db.exec("DELETE FROM edits; DELETE FROM rollover");
    if (fail === "handoff") process.exit(90);
    db.prepare("UPDATE head SET owner=?,done=0,last=0").run(expected);
    db.prepare("UPDATE rescue SET owner=?,seq=0,base=?,digest=?").run(
      expected,
      candidate,
      pin(expected, 0, candidate, prior.resources)
    );
  }).immediate();
  if (fail === "installed") process.exit(91);
}

// 只有能追溯到当前已确认版本的线性历史才是回收候选。保留最近一代完整回退点。
function eligibility(ctx) {
  const { tail, scope, writer, peer } = ctx;
  const { db } = tail;
  const point = checkPoint(tail, scope);
  const { floor, paused } = db.prepare("SELECT * FROM budget").get();
  if (paused || db.prepare("SELECT 1 FROM rollover").get()) return { reason: "stopped" };
  if (!agreed(writer, peer, scope, point.base, point.resources)) return { reason: "replica" };
  const rows = db.prepare("SELECT * FROM history ORDER BY generation").all();
  if (rows.length !== scope.generation - floor - 1) throw Error("旧分支链缺失");
  let successor = scope.creation;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    const [source, epoch, id, generation, creation] = JSON.parse(row.owner);
    if (
      row.generation !== floor + i + 1 ||
      generation !== row.generation ||
      source !== scope.source ||
      epoch !== scope.epoch ||
      id !== "sheet" ||
      row.successor !== successor ||
      row.digest !== digestOf(row)
    )
      throw Error("旧分支内容或顺序损坏");
    if (row.resources !== point.resources) return { reason: "resources" };
    successor = creation;
  }
  if (rows.length < 2) return { reason: "rollback" };
  const first = rows[0];
  if (first.released !== first.digest) return { reason: "retry" };
  if (db.prepare("SELECT 1 FROM holds WHERE owner=?").get(first.owner)) return { reason: "held" };
  const vector = store =>
    Object.entries(store.peerPosition().applied).sort(([a], [b]) => a.localeCompare(b));
  const token = stateHash(
    Buffer.from(JSON.stringify([first.digest, point.digest, vector(writer), vector(peer)]))
  );
  return { first, token };
}

export function retire(ctx, sweep = false, interrupt = false) {
  const { db } = ctx.tail;
  ctx.tail.space();
  return db
    .transaction(() => {
      const { first, token, reason } = eligibility(ctx);
      if (reason) {
        db.prepare("UPDATE history SET marked=NULL WHERE marked IS NOT NULL").run();
        return reason;
      }
      if (!sweep) {
        db.prepare("UPDATE history SET marked=? WHERE generation=?").run(token, first.generation);
        return "marked";
      }
      if (!token || first.marked !== token) return "stale";
      assert.equal(
        db
          .prepare("DELETE FROM history WHERE generation=? AND marked=?")
          .run(first.generation, token).changes,
        1
      );
      if (interrupt) process.exit(89);
      db.prepare("UPDATE budget SET floor=?").run(first.generation);
      return "retired";
    })
    .immediate();
}

export function receiptFor(tail, owner, op, patch) {
  const { db } = tail;
  const row = db.prepare("SELECT * FROM history WHERE owner=?").get(owner);
  if (!row || row.digest !== digestOf(row)) throw Error("旧代已关闭或不可核对");
  const found = JSON.parse(row.receipts).find(r => r.op === op);
  if (!found || found.digest !== stateHash(patch)) throw Error("旧操作内容不符");
  return found.seq;
}
// 调用方交回完整序列后才关闭旧代重试。缺一条也不能由时间或代次数替代。
export function release(tail, owner, requests) {
  tail.space();
  const { db } = tail;
  db.transaction(() => {
    const row = db.prepare("SELECT * FROM history WHERE owner=?").get(owner);
    if (!row || row.digest !== digestOf(row) || row.edits !== requests.length)
      throw Error("回执没有对齐");
    const receipts = JSON.parse(row.receipts);
    for (const [i, { op, patch }] of requests.entries()) {
      const r = receipts[i];
      if (r.seq !== i + 1 || r.op !== op || r.digest !== stateHash(patch))
        throw Error("回执没有对齐");
    }
    db.prepare("UPDATE history SET released=digest WHERE owner=?").run(owner);
  }).immediate();
}

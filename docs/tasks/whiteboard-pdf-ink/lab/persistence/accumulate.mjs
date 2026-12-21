import assert from "node:assert/strict";
import { readFileSync, statSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { library, bind, recording, catchUp, rootPlan } from "./attachments.mjs";
import { line, blocks } from "./lifetime.mjs";
import { openTail, current, rebuild } from "./tail.mjs";
import { aliases, upgrade } from "./anchor.mjs";
import { read, close, encode, snapshot, pathsIn } from "./board.mjs";
import { decode } from "./facts.mjs";
import { record } from "./dense.mjs";
import { background } from "./projection.mjs";
import { initPool, measure, admitSwitch, planFold, installFold, agreed } from "./pool.mjs";
import { rescue, persist } from "./rollover.mjs";
import { appendPen } from "./groups.mjs";
import { compactSlot, compactPen, checkExpanded } from "./sealed.mjs";
import { replicaFieldRoots } from "@tau/database-replication/large-field";
import { hold, resume, staged, limit } from "./quota.mjs";

const length = i => [25, 13, 25, 1, 73, 241, 33, 25][i % 8];
const disk = base =>
  ["", "-wal", "-shm"].reduce(
    (n, ext) => n + (statSync(base + ext, { throwIfNoEntry: false })?.size ?? 0),
    0
  );
const quantile = (values, q) =>
  values.slice().sort((a, b) => a - b)[Math.ceil(values.length * q) - 1];
function fileBytes(dir) {
  return readdirSync(dir, { withFileTypes: true }).reduce((n, e) => {
    const path = join(dir, e.name);
    return n + (e.isDirectory() ? fileBytes(path) : e.isFile() ? statSync(path).size : 0);
  }, 0);
}

export async function accumulate(dir, kib, compact, matrix) {
  const size = matrix ? 800 : 160;
  const data = Array.from({ length: size }, (_, i) => line(i, length(i)));
  const workload = Array.from({ length: matrix ? 512 : 128 }, (_, i) =>
    line(i, i % 128 === 32 ? 2049 : length(i), "plus-")
  );
  const setup = await blocks(data, kib, "residual");
  return library(dir, async lib => {
    const { source, host, target, add, open } = lib;
    const audio = recording(440);
    const ref = await add(audio);
    await bind(source, ref, "sheet", setup);
    assert.ok(await host.transfer(ref));
    await catchUp(lib);
    const reader = lib.client(target);
    assert.ok(await reader.transfer(ref));
    const { state: base, creation_hash: creation } = source.driver.db
      .prepare("SELECT * FROM boards")
      .get();
    const scope = {
      ...lib.scope,
      creation,
      attached: true,
      pool: true,
      audit: true,
      familyLimit: 4608 * 1024,
      generation: 0,
    };
    const board = read(source),
      tail = openTail(dir, scope, true);
    upgrade(tail, base, aliases(source), {
      owner: tail.read().owner,
      seq: 0,
      state: creation,
      resources: aliases(source),
    });
    initPool(tail, 512);
    const baseline = source.frames().length;
    source.close();
    const rounds = [],
      front = [];
    let cursor;
    const [contractId] = Object.keys(setup.contracts);
    const start = command => {
      const data = compact && contractId && compactPen(command.data.paths[0]);
      if (data) command = { ...command, contractId, data };
      return board.tryLocalStructure([command], "local") ?? board.submit([command], "local");
    };
    try {
      board.prepareLocalTranslations();
      await background(scope, async ({ flush }) => {
        for (let i = 0; i < workload.length; i++) {
          const fact = workload[i];
          const { update, modelMs } = record(board, () => {
            cursor = appendPen(
              board,
              cursor,
              fact,
              kib * 1024,
              start,
              compact ? compactSlot : null
            );
          });
          const append = performance.now();
          const seq = tail.append(i, fact.id, update);
          front.push(modelMs + performance.now() - append);
          assert.equal(seq, i + 1);
          if (seq % 64 !== 0) continue;
          const t = performance.now();
          const batches = await flush(seq);
          const elapsed = performance.now() - t;
          const state = encode(board);
          checkExpanded(board, state);
          const space = measure(tail);
          let fits = true;
          try {
            admitSwitch(tail, state.length);
          } catch (error) {
            if (!String(error).includes("预留不足")) throw error;
            fits = false;
          }
          rounds.push({
            seq,
            elapsed,
            bytes: state.length,
            space,
            batches,
            fits,
            writerDisk: disk(join(dir, scope.source + "-writer.db")),
          });
        }
      });
      const writer = await open("writer");
      const cold = read(writer);
      try {
        assert.deepEqual(await rescue(tail), encode(board));
        assert.deepEqual(current(writer, scope), encode(board));
        const expected = [...data, ...workload].map(f => ({ ...f, x: 0, y: 0, cuts: [] }));
        assert.deepEqual(snapshot(cold), expected);
        await assert.rejects(planFold(tail, writer, target, scope), /尚未一致/);
        const frames = writer.frames().slice(baseline);
        for (const frame of frames)
          assert.equal(Array.from(replicaFieldRoots(frame)).length, 0, "帧字节未包括外置对象");
        lib.source = writer;
        await catchUp(lib);
        const peer = read(target);
        try {
          assert.deepEqual(snapshot(peer), expected);
        } finally {
          close(peer);
        }
        assert.ok(rootPlan(lib).complete);
        assert.deepEqual(readFileSync(await reader.resolve(ref, undefined, false)), audio);
        assert.deepEqual(JSON.parse(aliases(writer)), JSON.parse(aliases(target)));
        assert.equal(
          agreed(
            writer,
            target,
            scope,
            encode(board),
            aliases(writer).replace("练习.wav", "other.wav")
          ),
          false
        );
        const plan = await planFold(tail, writer, target, scope);
        const beforeFold = measure(tail);
        const receipts = () =>
          tail.db.prepare("SELECT seq,op,digest FROM edits ORDER BY seq").all();
        const prior = receipts();
        tail.db.exec(
          "CREATE TEMP TRIGGER fail_install BEFORE INSERT ON rescue BEGIN SELECT RAISE(ABORT,'hold prior'); END"
        );
        assert.throws(() => installFold(tail, writer, target, scope, plan), /hold prior/);
        tail.db.exec("DROP TRIGGER fail_install");
        assert.equal(measure(tail).patches, beforeFold.patches);
        assert.deepEqual(await rescue(tail), encode(board));
        installFold(tail, writer, target, scope, plan);
        const folded = measure(tail);
        assert.deepEqual(receipts(), prior);
        assert.equal(folded.patches, 0);
        assert.equal(folded.receipts, workload.length);
        assert.deepEqual(await rescue(tail), encode(board));
        const erased = await eraseBatch(lib, writer, tail, scope, board, expected, workload.length);
        const pressure = matrix
          ? await fill(dir, scope, writer, tail, board, kib, start, compact)
          : null;
        return {
          compact,
          size,
          base: base.length,
          rounds,
          frames: frames.length,
          frameBytes: frames.reduce((n, f) => n + f.length, 0),
          frontP95: quantile(front, 0.95),
          frontMax: Math.max(...front),
          longPenMs: front.filter((_, i) => i % 128 === 32),
          attachment: audio.length,
          cached: fileBytes(host.directory),
          folded,
          erased,
          pressure,
        };
      } finally {
        close(cold);
      }
    } finally {
      close(board);
      if (tail.db.open) tail.db.close();
    }
  });
}

// 断开投影后继续落长笔，直到日志自己触顶。每次先存入预留槽，停写时不推进回执。
async function fill(dir, scope, writer, tail, board, kib, start, compact) {
  const confirmed = tail.last();
  const installed = current(writer, scope);
  const frames = writer.frames();
  let cursor;
  for (let i = 0; i < 512; i++) {
    const fact = line(i, 2049, "fill-");
    const { update } = record(board, () => {
      cursor = appendPen(board, cursor, fact, kib * 1024, start, compact ? compactSlot : null);
    });
    hold(tail, fact.id, update);
    try {
      assert.equal(resume(tail), confirmed + i + 1);
      continue;
    } catch (error) {
      if (error.code !== "SQLITE_FULL") throw error;
    }
    const stopped = measure(tail);
    tail.db.close();
    const cold = openTail(dir, scope);
    try {
      const last = confirmed + i;
      assert.equal(cold.last(), last);
      assert.deepEqual(staged(cold), { last, op: fact.id, patch: update });
      assert.throws(
        () => resume(cold),
        error => error.code === "SQLITE_FULL"
      );
      assert.throws(() => cold.append(last, "later", update), /停写/);
      const safe = await rescue(cold);
      const expected = encode(board);
      assert.deepEqual(await rebuild(safe, { entries: [{ patch: update }] }, true), expected);
      assert.deepEqual(current(writer, scope), installed);
      assert.deepEqual(writer.frames(), frames);
      // 仅在已验证原额度下的停写和冷恢复之后，模拟用户给测试库增加空间。
      scope.familyLimit += 256 * 1024;
      limit(cold.db, stopped.maxBytes / cold.db.pragma("page_size", { simple: true }) + 32);
      assert.equal(resume(cold), last + 1);
      assert.equal(cold.append(last, fact.id, update), last + 1);
      assert.deepEqual(await rescue(cold), expected);
      return { accepted: i, pendingBytes: update.length, stopped, resumed: cold.last() };
    } finally {
      cold.db.close();
    }
  }
  throw Error("未触及恢复库主文件上限");
}
// 给新增笔各留一个经过中点的切口。整批只生成一次用户操作，不能影响基线和附件。
async function eraseBatch(lib, writer, tail, scope, board, expected, count) {
  const commands = [],
    masks = new Map();
  for (const { id, data } of board.read().pages[0].children) {
    const patch = {};
    for (const fact of pathsIn(data)) {
      if (!fact.id.startsWith("plus-")) continue;
      const { rows } = decode(fact);
      const at = 4 * Math.floor(rows.length / 8);
      const mask = { points: [[rows[at], rows[at + 1]]], radius: 3 };
      patch["cut-" + fact.id + "/once"] = JSON.stringify(mask);
      masks.set(fact.id, mask);
    }
    if (Object.keys(patch).length) commands.push({ type: "set_data", id, patch });
  }
  assert.equal(masks.size, count);
  const undo = board.createUndoManager({ trackedOrigins: new Set(["erase"]), captureTimeout: 0 });
  const cost = [];
  const before = writer.frames().length;
  for (const [op, action] of [
    ["erase", () => board.submit(commands, "erase")],
    ["restore", () => undo.undo()],
  ]) {
    const { update } = record(board, action);
    tail.append(tail.last(), op, update);
    const t = performance.now();
    await persist(writer, tail, scope);
    cost.push({ op, bytes: update.length, saveMs: performance.now() - t });
    await catchUp(lib);
    const replica = read(lib.target);
    try {
      const visible =
        op === "erase"
          ? expected.map(r => (masks.has(r.id) ? { ...r, cuts: [masks.get(r.id)] } : r))
          : expected;
      assert.deepEqual(snapshot(replica), visible);
      assert.deepEqual(await rescue(tail), encode(board));
      assert.deepEqual(JSON.parse(aliases(lib.target)), JSON.parse(aliases(writer)));
    } finally {
      close(replica);
    }
  }
  assert.equal(writer.frames().length, before + 2);
  return { count, cost };
}

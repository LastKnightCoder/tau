import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { group, grouping, appendPen } from "./groups.mjs";
import { join } from "node:path";
import {
  WhiteboardJournal,
  stateHash,
  journalKey,
} from "../../../../../apps/desktop/src-electron/main/modules/whiteboard-documents/journal";
import { indexFor } from "./bounds.mjs";
import { stroke, cut, engines } from "./facts.mjs";
import { close, read, save, snapshot, edit, model, seedGroups, encode, create } from "./board.mjs";
import { withCopies, deliver, delta, blobs } from "./replicas.mjs";
import { openTail, current, rebuild } from "./tail.mjs";
import { background } from "./projection.mjs";

export async function fixture(dir, count, target, run, setup = {}) {
  const namespace = { source: randomUUID(), epoch: randomUUID() };
  return withCopies(
    dir,
    async open => {
      const original = await open("source");
      const commands =
        setup.commands ??
        group(
          Array.from({ length: count }, (_, i) => stroke("s-" + i)),
          target
        );
      const seed = await seedGroups(commands, setup.contracts);
      const frame = delta(original, () => save(original, seed, undefined, setup.resources), {
        external: true,
      });
      close(seed);
      const closure = await blobs(original, frame);
      const checkpoint = original.checkpoint();
      async function copy(name, full = false) {
        const store = await open(name, checkpoint, full);
        await closure.copy(store);
        await deliver(store, [frame]);
        return store;
      }
      const writer = await copy("writer");
      const creation = writer.driver.db.prepare("SELECT creation_hash FROM boards").pluck().get();
      const scope = { ...namespace, creation, ...setup.options };
      const base = current(writer, scope);
      writer.close();
      const board = model(base);
      const id = board.read().pages[0].children[0].id;
      const tail = openTail(dir, scope, true);
      try {
        return await run({ scope, base, board, id, copy, tail, elements: commands.length, open });
      } finally {
        if (tail.db.open) tail.db.close();
        close(board);
      }
    },
    namespace
  );
}

export function record(board, fn) {
  const updates = [];
  const receive = u => updates.push(Buffer.from(u));
  board.doc.on("update", receive);
  const start = performance.now();
  try {
    fn();
  } finally {
    board.doc.off("update", receive);
  }
  const modelMs = performance.now() - start;
  assert.equal(updates.length, 1);
  return { update: updates[0], modelMs };
}

function baseline(dir, scope, base) {
  const journal = new WhiteboardJournal(join(dir, scope.source + ".history"));
  const hash = stateHash(base);
  let latest = {
    databaseName: "trial",
    sourceId: scope.source,
    baselineId: scope.epoch,
    documentId: "sheet",
    epoch: 0,
    revision: 1,
    projectedRevision: 1,
    state: base,
    hash,
    projectedHash: hash,
  };
  const key = journalKey(latest);
  journal.seed(latest, []);
  return {
    close: () => journal.close(),
    append(name, update, state) {
      const start = performance.now();
      latest = journal.append(latest, name, update, state, []);
      return performance.now() - start;
    },
    ack() {
      journal.markProjected(latest);
      latest = journal.load(key);
    },
  };
}

async function compare(dir, wasm, count, kib, scalar = true) {
  return fixture(
    dir,
    count,
    kib * 1024,
    async ({ base, board, id, tail, scope, elements, copy }) => {
      const direct = await copy("direct");
      const control = baseline(dir, scope, base);
      const hit = indexFor(wasm);
      const start = performance.now();
      hit.build(board);
      const fullIndexMs = performance.now() - start;
      const metrics = [];
      const undo = board.createUndoManager({
        trackedOrigins: new Set(["local"]),
        captureTimeout: 0,
      });
      const field = (key, value) =>
        scalar
          ? {
              type: "set_data",
              id,
              patch: { [key]: typeof value === "object" ? JSON.stringify(value) : value },
            }
          : edit(id, { [key]: value });
      let extra;
      function change(name, fn) {
        const { modelMs, update } = record(board, fn);
        const start = performance.now();
        const seq = tail.append(metrics.length, name, update);
        const durableMs = performance.now() - start;
        assert.equal(seq, metrics.length + 1);
        const key = name === "add" ? extra.id : id;
        const then = performance.now();
        const inspected = hit.replace(key, board.readElementData(key).data);
        const indexMs = performance.now() - then;
        const t = performance.now();
        const state = encode(board);
        const encodeMs = performance.now() - t;
        const journalMs = control.append(name, update, state);
        const costs = {
          name,
          modelMs,
          patch: update.length,
          durableMs,
          indexMs,
          inspected,
          encodeMs,
          journalMs,
          full: state.length,
        };
        const frame = delta(direct, () => {
          const begin = performance.now();
          save(direct, board, state);
          costs.captureMs = performance.now() - begin;
        });
        costs.frame = frame.length;
        control.ack();
        metrics.push(costs);
      }
      try {
        assert.ok(hit.hit("s-0", 120, 100));
        const fresh = stroke("extra");
        change("add", () => {
          extra = appendPen(board, null, fresh);
        });
        change("cut", () => board.submit([field("cut-s-0/a", cut(120))], "local"));
        assert.ok(!hit.hit("s-0", 120, 100) && hit.hit("s-0", 140, 100));
        change("move", () => board.submit([field("move-s-0", [20, -5])], "local"));
        assert.ok(!hit.hit("s-0", 140, 95) && hit.hit("s-0", 160, 95) && !hit.hit("s-0", 160, 100));
        change("undo", () => undo.undo());
        assert.ok(!hit.hit("s-0", 120, 100) && hit.hit("s-0", 140, 100));
        change("hide", () => board.submit([field("hidden-s-0", true)], "local"));
        assert.ok(!hit.hit("s-0", 140, 100));
        change("restore", () => undo.undo());
        assert.ok(hit.hit("s-0", 140, 100) && !hit.hit("s-0", 120, 100));
        assert.deepEqual(current(direct, scope), encode(board));
        const result = await background(scope, async ({ send, flush }) => {
          const [batch] = await flush();
          const actual = await send("inspect");
          assert.deepEqual(actual.state, encode(board));
          const peer = await copy("peer", true);
          await deliver(peer, [...actual.frames].reverse());
          const cold = read(peer);
          try {
            assert.deepEqual(snapshot(cold), snapshot(board));
            const rebuilt = indexFor(wasm);
            rebuilt.build(cold);
            assert.deepEqual(rebuilt.index, hit.index);
          } finally {
            close(cold);
          }
          return { ...batch, frames: actual.frames.length - 1 };
        });
        assert.equal(result.frames, 1);
        assert.equal(tail.read().from, metrics.length);
        return {
          count,
          kib,
          scalar,
          elements,
          bytes: base.length,
          fullIndexMs,
          recomputed: hit.recomputed,
          metrics,
          batch: result,
        };
      } finally {
        control.close();
      }
    }
  );
}

export async function replay(dir, root) {
  const { wasm } = engines(root, false);
  const report = { grouping: await grouping(dir), comparisons: [], streams: [] };
  const matrix = process.argv.includes("--matrix");
  report.refusals = await refusals(dir);
  report.conflict = await conflict(dir, matrix ? 800 : 80);
  report.interruptions = await interruptions(dir, matrix ? 800 : 80);
  if (matrix) report.comparisons.push(await compare(dir, wasm, 800, 48, false));
  const sizes = matrix ? [16, 32, 48, 60] : [48];
  if (process.argv.includes("--reverse")) sizes.reverse();
  for (const size of sizes) {
    console.error("dense", size);
    report.comparisons.push(await compare(dir, wasm, 800, size));
    report.streams.push(await stream(dir, matrix ? 800 : 80, size));
  }
  if (matrix) report.streams.push(await stream(dir, 800, 48, 32));
  return report;
}
async function verifyReplayed(copy, board, actual) {
  const peer = await copy("oracle", true);
  await deliver(peer, [...actual.frames].reverse());
  await deliver(peer, actual.frames);
  const replayed = read(peer),
    installed = model(actual.state);
  try {
    const expected = snapshot(board);
    assert.deepEqual(snapshot(installed), expected);
    assert.deepEqual(snapshot(replayed), expected);
  } finally {
    close(replayed);
    close(installed);
  }
}

async function conflict(dir, count) {
  return fixture(dir, count, undefined, async ({ scope, board, id, copy, tail }) => {
    const peer = await copy("peer");
    const remote = read(peer);
    const history = board.createUndoManager({
      trackedOrigins: new Set(["erase"]),
      captureTimeout: 0,
    });
    const events = [];
    const local = fn => {
      const { update } = record(board, fn);
      const op = "local-" + events.length;
      const seq = tail.append(events.length, op, update);
      events.push({ update, op });
      return seq;
    };
    local(() => board.submit([edit(id, { "cut-s-0/a": cut(120) })], "erase"));
    try {
      return await background(scope, async ({ send, flush }) => {
        const early = tail.read();
        assert.equal((await send("prepare")).through, early.through);
        local(() => board.submit([edit(id, { "move-s-0": [20, -5] })], "local"));
        remote.submit(
          [create([stroke("far")]), edit(id, { "cut-s-0/b": cut(164), "move-s-1": [-10, 30] })],
          "remote"
        );
        const packet = delta(peer, () => save(peer, remote));
        await send("install", { frames: [packet, packet] });
        const stale = await send("commit");
        assert.equal(stale.status, "changed");
        const old = await send("inspect");
        assert.equal(old.frames.length, 2);
        assert.equal(tail.read().from, 0);
        const retry = await send("prepare");
        local(() => appendPen(board, null, stroke("near")));
        const accepted = await send("commit");
        assert.equal(accepted.status, "saved");
        assert.equal(accepted.through, 2);
        const pending = tail.read();
        assert.equal(pending.from, 2);
        assert.deepEqual(
          pending.entries.map(e => e.op),
          ["local-2"]
        );
        assert.equal(early.owner, pending.owner);
        assert.throws(() => tail.acknowledge(early), /过期/);
        assert.deepEqual(tail.read(), pending);
        const halfway = await send("inspect");
        const partial = model(halfway.state);
        try {
          const rows = snapshot(partial);
          assert.ok(!rows.some(s => s.id === "near") && rows.some(s => s.id === "far"));
          assert.deepEqual(rows.find(s => s.id === "s-0").cuts, [cut(120), cut(164)]);
        } finally {
          close(partial);
        }
        const merged = await board.receive(encode(remote));
        assert.equal(merged.status, "applied");
        local(() => history.undo());
        const final = await flush();
        const actual = await send("inspect");
        const rows = snapshot(board);
        const hit = rows.find(s => s.id === "s-0"),
          other = rows.find(s => s.id === "s-1");
        assert.equal(rows.length, count + 2);
        assert.deepEqual([hit.cuts, hit.x, hit.y, other.x, other.y], [[cut(164)], 20, -5, -10, 30]);
        await verifyReplayed(copy, board, actual);
        assert.equal(tail.read().from, events.length);
        assert.equal(actual.frames.length, 4);
        for (const [i, { op, update }] of events.entries())
          assert.equal(tail.append(i, op, update), i + 1);
        return {
          count,
          first: stale.status,
          retry: retry.through,
          retained: pending.entries.length,
          final: final.at(-1).through,
          frames: actual.frames.length,
        };
      });
    } finally {
      close(remote);
    }
  });
}
async function interruptions(dir, count) {
  return fixture(dir, count, undefined, async ({ scope, board, id, copy, tail }) => {
    tail.db.close();
    assert.throws(() => openTail(dir, { ...scope, epoch: "obsolete" }), /归属/);
    const outcomes = [];
    let actual;
    for (const [i, fail] of ["prepared", "inside", "committed", "acknowledged"].entries()) {
      const { update } = record(board, () =>
        board.submit([edit(id, { "move-s-0": [3 * i + 1, 7 * i] })], "local")
      );
      const first = openTail(dir, scope);
      try {
        assert.throws(() => first.append(i + 1, fail, update), /过期/);
        assert.equal(first.append(i, fail, update), i + 1);
      } finally {
        first.db.close();
      }
      await background(scope, async ({ send }) => {
        if (i > 0) await send("prepare");
        await assert.rejects(
          send(i ? "commit" : "prepare", { fail }),
          new RegExp("进程退出 " + (80 + i) + "$")
        );
      });
      const restarted = openTail(dir, scope);
      try {
        const pending = restarted.read();
        assert.equal(pending.from, i + Number(i === 3));
        assert.equal(restarted.append(i, fail, update), i + 1);
        assert.throws(() => restarted.append(i, fail, Buffer.from("different")), /同批次/);
        await background(scope, async ({ send, flush }) => {
          if (i === 2) {
            // 本机已提交但回执丢失，重试前先安装另一端的删除。
            const peer = await copy("concurrent");
            const other = read(peer);
            try {
              other.submit([edit(id, { "hidden-s-1": true })], "remote");
              const packet = delta(peer, () => save(peer, other));
              await send("install", { frames: [packet] });
              await board.receive(encode(other));
              assert.ok(!snapshot(board).some(s => s.id === "s-1"));
            } finally {
              close(other);
            }
          }
          const before = await send("inspect");
          assert.equal(before.frames.length, 1 + i + 2 * Number(i >= 2));
          const recovered = await rebuild(before.state, pending);
          assert.deepEqual(recovered, encode(board));
          const receipt = await flush();
          actual = await send("inspect");
          assert.equal(actual.frames.length, 2 + i + Number(i >= 2));
          assert.deepEqual(actual.state, encode(board));
          assert.equal(restarted.read().from, i + 1);
          assert.equal(restarted.append(i, fail, update), i + 1);
          outcomes.push({
            fail,
            remaining: pending.entries.length,
            retry: receipt[0].status,
            frames: actual.frames.length,
          });
        });
      } finally {
        restarted.db.close();
      }
    }
    await verifyReplayed(copy, board, actual);
    return outcomes;
  });
}

async function stream(dir, count, kib, limit = 256) {
  const total = count === 800 ? 210 : 70;
  return fixture(dir, count, kib * 1024, async ({ scope, board, copy, tail }) => {
    const timings = [];
    let cursor;
    function add() {
      const id = "burst-" + timings.length;
      const fact = stroke(id);
      const before = cursor?.id;
      const { modelMs, update } = record(board, () => {
        cursor = appendPen(board, cursor, fact, kib * 1024);
      });
      const t = performance.now();
      const ack = tail.append(timings.length, id, update);
      const durableMs = performance.now() - t;
      assert.equal(ack, timings.length + 1);
      timings.push({ modelMs, durableMs, bytes: update.length, created: cursor.id !== before });
    }
    add();
    await background(scope, async ({ send }) => {
      const prefix = await send("prepare");
      const saving = send("commit");
      for (let i = 1; i < total; i++) add();
      const result = await saving;
      assert.equal(result.status, "saved");
      assert.equal(result.through, prefix.through);
      assert.equal(tail.read().from, 1);
      assert.equal(tail.last(), total);
    });
    // 模拟转后台后失去整个写入会话，只靠已落盘的基线和日志继续。
    const expected = encode(board);
    tail.db.close();
    const cold = openTail(dir, scope);
    try {
      return await background(
        scope,
        async ({ flush, send }) => {
          const draining = flush(cold.last());
          const retries = Array.from({ length: 5 }, () => flush(cold.last()));
          const attempts = await draining;
          for (const requests of await Promise.all(retries)) assert.deepEqual(requests, attempts);
          const actual = await send("inspect");
          assert.deepEqual(actual.state, expected);
          assert.equal(cold.read().from, total);
          assert.equal(cold.read().entries.length, 0);
          assert.equal(actual.frames.length, 2 + attempts.length);
          await verifyReplayed(copy, board, actual);
          const rows = snapshot(board);
          assert.deepEqual(
            rows.slice(-total).map(r => r.id),
            Array.from({ length: total }, (_, i) => "burst-" + i)
          );
          assert.equal(
            Number(
              cold.db.prepare("SELECT count(*) FROM edits WHERE patch IS NOT NULL").pluck().get()
            ),
            0
          );
          return { count, kib, limit, timings, attempts, frames: actual.frames.length };
        },
        limit
      );
    } finally {
      cold.db.close();
    }
  });
}
async function refusals(dir) {
  return fixture(dir, 12, undefined, async ({ scope, board, base, tail }) => {
    let cursor;
    const first = record(board, () => {
      cursor = appendPen(board, null, stroke("parent"));
    });
    const second = record(board, () => appendPen(board, cursor, stroke("child")));
    const db = tail.db;
    db.exec(
      "CREATE TEMP TRIGGER reject BEFORE UPDATE ON head BEGIN SELECT RAISE(ABORT,'refuse'); END"
    );
    assert.throws(() => tail.append(0, "first", first.update), /refuse/);
    assert.equal(tail.last(), 0);
    assert.deepEqual(tail.read().entries, []);
    db.exec("DROP TRIGGER reject");
    tail.append(0, "first", first.update);
    tail.append(1, "second", second.update);
    const intact = tail.read();
    assert.throws(() => tail.acknowledge({ ...intact, owner: "foreign" }), /过期/);
    for (const corrupt of [
      "DELETE FROM edits WHERE seq=2",
      "UPDATE edits SET patch=x'00' WHERE seq=1",
    ]) {
      db.exec("BEGIN");
      try {
        db.exec(corrupt);
        assert.throws(() => tail.read(), /损坏/);
      } finally {
        db.exec("ROLLBACK");
      }
    }
    await assert.rejects(rebuild(base, { entries: intact.entries.slice(1) }), /前序/);
    assert.deepEqual(tail.read(), intact);
    return background(scope, async ({ send, flush }) => {
      const before = await send("inspect");
      assert.deepEqual(before.state, base);
      await flush();
      const actual = await send("inspect");
      assert.deepEqual(actual.state, encode(board));
      assert.equal(actual.frames.length, before.frames.length + 1);
      return { intact: intact.entries.length, applied: tail.read().from };
    });
  });
}

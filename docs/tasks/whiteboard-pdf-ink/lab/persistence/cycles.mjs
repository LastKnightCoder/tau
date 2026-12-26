import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { rebuildWhiteboardCheckpoint } from "../../../../../packages/collaboration/whiteboard-checkpoint";
import { stateHash } from "../../../../../apps/desktop/src-electron/main/modules/whiteboard-documents/journal";
import { fixture } from "./dense.mjs";
import { blocks, line } from "./lifetime.mjs";
import { close, encode, model, snapshot, edit, create, save, read } from "./board.mjs";
import { upgrade, stageSwitch, verify } from "./anchor.mjs";
import { openTail, current } from "./tail.mjs";
import { mutate, persist, rescue, witness, swap, resources } from "./rollover.mjs";
import { withCopies, delta, blobs, deliver } from "./replicas.mjs";
import {
  initPool,
  head,
  agreed,
  measure,
  checkpoint,
  planFold,
  installFold,
  archive,
  checkPoint,
  receiptFor,
  release,
  retire,
  admitSwitch,
} from "./pool.mjs";

const file = fileURLToPath(import.meta.url);
if (process.argv[2] === "--fold") {
  const dir = dirname(file),
    scope = JSON.parse(process.argv[3]);
  assert.ok(basename(dir).startsWith("ink-m2-"));
  await withCopies(
    dir,
    async open => {
      const tail = openTail(dir, scope);
      const writer = await open("writer"),
        peer = await open("holder");
      if (process.argv[4] === "retire") retire({ tail, writer, peer, scope }, true, true);
      if (["handoff", "installed"].includes(process.argv[4])) {
        const { candidate, digest } = tail.db
          .prepare("SELECT candidate,digest FROM rollover")
          .get();
        const next = { ...scope, generation: scope.generation + 1, creation: digest };
        assert.deepEqual(current(writer, next), candidate);
        assert.deepEqual(await verify(candidate), await verify(await rescue(tail)));
        archive(tail, next, candidate, writer, peer, process.argv[4]);
      }
      const plan = await planFold(tail, writer, peer, scope);
      installFold(tail, writer, peer, scope, plan, process.argv[4]);
    },
    scope
  );
}

function crash(scope, phase, code) {
  const run = spawnSync(process.execPath, [file, "--fold", JSON.stringify(scope), phase], {
    timeout: 30000,
    encoding: "utf8",
  });
  assert.equal(run.status, code, run.stderr || String(run.error));
}

async function send(source, target) {
  const known = new Set(target.frames().map(stateHash));
  const frames = source.frames().filter(frame => !known.has(stateHash(frame)));
  for (const f of frames) await (await blobs(source, f)).copy(target);
  await deliver(target, frames.reverse());
}

async function round(ctx, round) {
  const { board, writer, peer, scope, tail } = ctx;
  const root = board.read().pages[0].children[0].id;
  const peerBoard = read(peer);
  try {
    peerBoard.submit([edit(root, { "move-s-1": [-round, 3] })], "remote");
    const frame = delta(peer, () => save(peer, peerBoard));
    await deliver(writer, [frame, frame]);
    await board.receive(encode(peerBoard));
  } finally {
    close(peerBoard);
  }
  let removed;
  const burst = Array.from({ length: 6 }, (_, i) => line(round * 8 + i, 241, "scratch-"));
  const update = mutate(board, tail, "draft", () => {
    [removed] = board.submit([create(burst)], "local").createdIds;
  });
  const remove = mutate(board, tail, "remove", () =>
    board.submit([{ type: "remove_nodes", ids: [removed] }], "local")
  );
  const move = mutate(board, tail, "move", () =>
    board.submit([edit(root, { "move-s-0": [round, 1] })], "local")
  );
  await persist(writer, tail, scope);
  await assert.rejects(planFold(tail, writer, peer, scope), /尚未一致/);
  await send(writer, peer);
  const plan = await planFold(tail, writer, peer, scope);
  const suffix = mutate(board, tail, "late", () =>
    board.submit([edit(root, { "move-s-0": [round, 4] })], "local")
  );
  const before = measure(tail);
  ctx.originals.set(head(tail).owner, [
    { op: "draft", patch: update },
    { op: "remove", patch: remove },
    { op: "move", patch: move },
    { op: "late", patch: suffix },
  ]);
  if (round === 1) {
    crash(scope, "released", 92);
    assert.equal(measure(tail).patches, before.patches);
    assert.deepEqual(await rescue(tail), encode(board));
    crash(scope, "inside", 87);
    assert.equal(measure(tail).patches, before.patches);
    assert.deepEqual(await rescue(tail), encode(board));
    crash(scope, "after", 88);
  } else installFold(tail, writer, peer, scope, plan);
  assert.throws(() => installFold(tail, writer, peer, scope, plan), /过期/);
  assert.deepEqual(await rescue(tail), encode(board));
  assert.equal(tail.append(0, "draft", update), 1);
  assert.throws(() => tail.append(0, "draft", suffix), /不同内容/);
  assert.throws(() => stageSwitch(tail, witness(tail, plan.state), plan.state), /待投影/);
  assert.equal(measure(tail).patches, suffix.length);
  await persist(writer, tail, scope);
  await send(writer, peer);
  installFold(tail, writer, peer, scope, await planFold(tail, writer, peer, scope));
  assert.equal(measure(tail).patches, 0);
  assert.deepEqual(await rescue(tail), encode(board));
  return { before: before.patches, pending: suffix.length, receipts: measure(tail).receipts };
}

async function advance(ctx) {
  const { dir, tail, writer, peer, board, scope } = ctx;
  const old = checkPoint(tail, scope);
  const candidate = Buffer.from(await rebuildWhiteboardCheckpoint(old.base));
  assert.deepEqual(await verify(candidate), snapshot(board));
  assert.ok(agreed(writer, peer, scope, old.base, old.resources));
  tail.space();
  tail.db
    .transaction(() => {
      admitSwitch(tail, candidate.length);
      stageSwitch(tail, witness(tail, old.base), candidate);
    })
    .immediate();
  const next = { ...scope, generation: scope.generation + 1, creation: stateHash(candidate) };
  const prior = {
    epoch: scope.generation,
    hash: scope.creation,
    state: old.base,
    resources: old.resources,
  };
  swap(writer, prior, candidate);
  assert.deepEqual(current(writer, next), candidate);
  if (scope.generation === 0)
    assert.throws(() => archive(tail, next, candidate, writer, peer), /未确认/);
  await send(writer, peer);
  assert.ok(agreed(writer, peer, next, candidate, resources));
  if (scope.generation === 0) {
    crash(scope, "handoff", 90);
    assert.deepEqual(await rescue(tail), old.base);
    assert.deepEqual(tail.db.prepare("SELECT candidate FROM rollover").pluck().get(), candidate);
    crash(scope, "installed", 91);
    assert.throws(() => openTail(dir, scope), /归属/);
  } else archive(tail, next, candidate, writer, peer);
  assert.throws(() => tail.append(0, "obsolete", Buffer.from("old")), /归属/);
  tail.db.close();
  close(board);
  ctx.tail = openTail(dir, next);
  ctx.scope = next;
  ctx.board = model(candidate);
  assert.deepEqual(await rescue(ctx.tail), candidate);
}

export async function runCycles(dir, data, kib, matrix) {
  const setup = await blocks(data, kib, "residual");
  setup.options.pool = true;
  setup.options.generation = 0;
  setup.options.familyLimit = 4608 * 1024;
  setup.options.meter = {};
  return fixture(
    dir,
    0,
    0,
    async ({ open, copy, tail, base, scope }) => {
      upgrade(tail, base, resources, witness(tail, base));
      initPool(tail, 512);
      const ctx = {
        dir,
        tail,
        scope,
        matrix,
        board: model(base),
        writer: await open("writer"),
        peer: await copy("holder", true),
        originals: new Map(),
      };
      const cycles = [];
      try {
        let uncollected = 0;
        for (let n = 1; n <= (matrix ? 8 : 3); n++) {
          const entry = await round(ctx, n);
          await advance(ctx);
          const sealed = measure(ctx.tail);
          uncollected += sealed.archives - (cycles.at(-1)?.storage.archives ?? 0);
          if (n === 1) assert.equal(retire(ctx), "rollback");
          else await exerciseSweep(ctx, n, copy);
          const beforeTruncate = measure(ctx.tail);
          const storage = checkpoint(ctx.tail);
          assert.ok(storage.fileBytes <= storage.maxBytes);
          assert.ok(ctx.scope.meter.total <= ctx.scope.familyLimit);
          assert.equal(storage.generations, 1);
          assert.deepEqual(await rescue(ctx.tail), encode(ctx.board));
          cycles.push({
            ...entry,
            storage,
            uncollected,
            endingWal: beforeTruncate.wal,
            peak: { ...ctx.scope.meter },
          });
          console.error("换代", kib, n, storage.liveBytes, storage.archives);
        }
        return cycles;
      } finally {
        if (ctx.tail.db.open) ctx.tail.db.close();
        close(ctx.board);
      }
    },
    setup
  );
}
async function exerciseSweep(ctx, n, copy) {
  const { scope, dir, tail } = ctx;
  const { db } = tail;
  const old = db.prepare("SELECT * FROM history ORDER BY generation LIMIT 1").get();
  const requests = ctx.originals.get(old.owner);
  const { patch } = requests[0];
  assert.equal(receiptFor(tail, old.owner, "draft", patch), 1);
  assert.throws(() => receiptFor(tail, old.owner, "draft", Buffer.from("changed")), /不符/);
  assert.equal(retire(ctx), "retry");
  assert.throws(() => release(tail, old.owner, requests.slice(1)), /对齐/);
  assert.equal(retire(ctx), "retry");
  release(tail, old.owner, requests);
  if (n === 2) {
    const lagging = await copy("offline");
    assert.equal(retire({ ...ctx, peer: lagging }), "replica");
    lagging.close();
    assert.equal(retire(ctx), "marked");
    const hold = db.prepare("INSERT INTO holds VALUES(?,?)");
    hold.run(old.owner, "pending-branch");
    hold.run(old.owner, "resource-read");
    assert.equal(retire(ctx, true), "held");
    if (ctx.matrix) {
      // 800 笔场景多保留一代会挤占下一份同尺寸检查点，不可通过删除被持有的材料解围。
      const point = checkPoint(tail, scope);
      assert.throws(() => admitSwitch(tail, point.base.length), /预留不足/);
      assert.deepEqual(await rescue(tail), point.base);
    }
    db.prepare("DELETE FROM holds WHERE owner=? AND reason='pending-branch'").run(old.owner);
    assert.equal(retire(ctx, true), "held");
    db.prepare("DELETE FROM holds WHERE owner=?").run(old.owner);
    assert.equal(retire(ctx, true), "stale");
    db.exec("BEGIN");
    try {
      db.prepare("UPDATE history SET state=x'00' WHERE owner=?").run(old.owner);
      assert.throws(() => retire(ctx), /损坏/);
    } finally {
      db.exec("ROLLBACK");
    }
  }
  assert.equal(retire(ctx), "marked");
  if (n === 2) {
    crash(scope, "retire", 89);
    assert.equal(receiptFor(tail, old.owner, "draft", patch), 1);
  }
  db.close();
  ctx.tail = openTail(dir, scope);
  assert.equal(retire(ctx, true), "retired");
  assert.throws(() => receiptFor(ctx.tail, old.owner, "draft", patch), /已关闭/);
  ctx.originals.delete(old.owner);
  assert.equal(retire(ctx, true), "rollback");
}

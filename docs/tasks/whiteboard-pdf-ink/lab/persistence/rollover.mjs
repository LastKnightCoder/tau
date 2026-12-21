import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { rebuildWhiteboardCheckpoint } from "../../../../../packages/collaboration/whiteboard-checkpoint";
import {
  WhiteboardJournal,
  journalKey,
  stateHash,
} from "../../../../../apps/desktop/src-electron/main/modules/whiteboard-documents/journal";
import { withCopies, deliver, delta, blobs } from "./replicas.mjs";
import { openTail, current, rebuild, prepare, project } from "./tail.mjs";
import { upgrade, aliases, material, stageSwitch, anchor, verify } from "./anchor.mjs";
import { fixture, record } from "./dense.mjs";
import { encode, create, edit, model, read, save, close, seedGroups, snapshot } from "./board.mjs";
import { stroke, cut } from "./facts.mjs";

const file = fileURLToPath(import.meta.url);
export const resources = JSON.stringify({
  sample: {
    reference: "tau-resource:" + stateHash(Buffer.from("lab")),
    name: "合成底图",
    mime: "image/png",
  },
});

function crash(scope, phase, code, expected) {
  const job = spawnSync(
    process.execPath,
    [file, "--roll", phase, JSON.stringify({ scope, expected })],
    { timeout: 30000, encoding: "utf8" }
  );
  assert.equal(job.status, code, job.stderr || String(job.error));
}

export function swap(store, before, after, phase) {
  const digest = stateHash(after);
  store.write(db => {
    const row = db
      .prepare(
        "UPDATE boards SET epoch=epoch+1,state=?,creation_hash=? WHERE id='sheet' AND epoch=? AND creation_hash=? AND state=? AND resources=?"
      )
      .run(after, digest, before.epoch, before.hash, before.state, before.resources);
    if (Number(row.changes) !== 1) throw Error("换代期间基线变化");
    if (phase === "inside") process.exit(85);
  });
  if (phase === "after") process.exit(86);
}

if (process.argv[2] === "--roll") {
  const { scope, expected } = JSON.parse(process.argv[4]);
  const dir = dirname(file);
  assert.ok(basename(dir).startsWith("ink-m2-"));
  await withCopies(
    dir,
    async open => {
      const writer = await open("writer"),
        tail = openTail(dir, scope);
      const state = current(writer, scope);
      const phase = process.argv[3];
      if (phase === "upgrade") upgrade(tail, state, aliases(writer), expected, true);
      const stage = tail.db.prepare("SELECT * FROM rollover").get();
      assert.equal(stage.prior, stateHash(state));
      assert.equal(stage.digest, stateHash(stage.candidate));
      assert.equal(anchor(tail).resources, aliases(writer));
      const recovered = await rescue(tail);
      assert.deepEqual(recovered, state);
      assert.deepEqual(await verify(stage.candidate), await verify(state));
      swap(
        writer,
        { state, hash: scope.creation, epoch: 0, resources: aliases(writer) },
        stage.candidate,
        phase
      );
    },
    scope
  );
}

export async function rescue(tail, backup) {
  const saved = material(tail, true, backup);
  const state = await rebuild(saved.base, saved, true);
  await verify(state);
  return state;
}

export async function persist(store, tail, scope) {
  const task = await prepare(store, tail, scope);
  const result = project(store, scope, task);
  assert.equal(result.status, "saved");
  tail.acknowledge(task);
}

export function mutate(board, tail, op, action) {
  const { update } = record(board, action);
  const prior = tail.last();
  assert.equal(tail.append(prior, op, update), prior + 1);
  return update;
}

export function witness(tail, state) {
  const { owner, from } = tail.read();
  return { state: stateHash(state), owner, seq: from, resources };
}

async function certifiedReclaim(dir, scope, writer, tail, board, open) {
  const prior = current(writer, scope);
  assert.deepEqual(prior, encode(board));
  const before = await verify(prior);
  const candidate = Buffer.from((await rebuildWhiteboardCheckpoint(prior)) ?? []);
  assert.ok(candidate.length, "预置墓碑没有被清理");
  assert.deepEqual(await verify(candidate), before);
  const revision = tail.last() + 1;
  const hash = stateHash(prior);
  const document = {
    databaseName: "trial",
    sourceId: scope.source,
    baselineId: scope.epoch,
    documentId: "sheet",
    epoch: 0,
    revision,
    projectedRevision: revision,
    state: prior,
    hash,
    projectedHash: hash,
  };
  const filename = join(dir, scope.source + ".handoff");
  const log = new WhiteboardJournal(filename);
  try {
    log.seed(document, []);
    assert.ok(log.prepareReclaim(document, stateHash(candidate)));
    stageSwitch(tail, witness(tail, prior), candidate);
    assert.throws(() => tail.append(revision - 1, "late", Buffer.from("late")), /封存/);
  } finally {
    log.close();
  }
  writer.close();
  crash(scope, "inside", 85);
  const old = await open("writer");
  assert.deepEqual(current(old, scope), prior);
  old.close();
  crash(scope, "after", 86);
  const active = await open("writer");
  const next = { ...scope, generation: 1, creation: stateHash(candidate) };
  const actual = current(active, next);
  assert.deepEqual(actual, candidate);
  assert.equal(aliases(active), resources);
  const handoff = new WhiteboardJournal(filename);
  try {
    assert.ok(handoff.load(journalKey(document)));
    const target = { ...document, epoch: 1, state: actual, hash: stateHash(actual) };
    handoff.finishReclaim(target);
    handoff.finishReclaim(target);
    assert.deepEqual(Buffer.from(handoff.load(journalKey(target)).state), actual);
    assert.equal(handoff.load(journalKey(document)), null);
  } finally {
    handoff.close();
  }
  assert.deepEqual(await rescue(tail), prior);
  return { active, next, actual, removed: prior.length - actual.length };
}
async function replace(dir, { active, next, actual }, copy) {
  const live = model(actual),
    log = openTail(dir, next, true);
  const id = live.read().pages[0].children[0].id;
  const peer = await copy("swap", true);
  const unrelated = await seedGroups([create([stroke("different")])]);
  try {
    upgrade(log, actual, resources, witness(log, actual));
    const frames = active.frames();
    let external = 0;
    for (const frame of frames) {
      const objects = await blobs(active, frame);
      if (!objects.count) continue;
      if (!peer.frames().some(known => Buffer.from(known).equals(frame))) {
        const prior = peer.peerPosition().applied;
        await assert.rejects(peer.receive(frame), /FIELD_PENDING/);
        assert.deepEqual(peer.peerPosition().applied, prior);
        external += objects.size;
      }
      await objects.copy(peer);
    }
    await deliver(peer, [...frames].reverse());
    assert.deepEqual(current(peer, next), actual);
    const first = mutate(live, log, "confirmed", () =>
      live.submit([create([stroke("after")])], "local")
    );
    await persist(active, log, next);
    const second = mutate(live, log, "pending", () =>
      live.submit([edit(id, { "cut-s-0/last": cut(150) })], "local")
    );
    // 同一个出生摘要也可能对应更早的快照，不能只比代次与身份。
    await assert.rejects(prepare(peer, log, next), /已确认历史缺失/);
    const staged = await prepare(active, log, next);
    const replacement = encode(unrelated);
    const frame = delta(peer, () =>
      swap(peer, { epoch: 1, hash: next.creation, state: actual, resources }, replacement)
    );
    await deliver(active, [frame, frame]);
    const foreign = { ...next, generation: 2, creation: stateHash(replacement) };
    const prefix = active.frames();
    assert.throws(() => project(active, next, staged), /基线已变/);
    await assert.rejects(prepare(active, log, next), /基线已变/);
    assert.deepEqual(current(active, foreign), replacement);
    assert.deepEqual(
      log.read().entries.map(r => r.op),
      ["pending"]
    );
    log.db.close();
    const cold = openTail(dir, next);
    try {
      const state = await rescue(cold);
      assert.deepEqual(state, encode(live));
      assert.equal(cold.append(0, "confirmed", first), 1);
      assert.equal(cold.append(1, "pending", second), 2);
      assert.throws(() => cold.append(2, "pending", first), /不同内容/);
      assert.equal(cold.read().from, 1);
      await withCopies(dir, async fresh => {
        const branch = await fresh("branch");
        save(branch, live, state, anchor(cold).resources);
        const fork = read(branch);
        try {
          assert.deepEqual(snapshot(fork), snapshot(live));
          assert.equal(aliases(branch), resources);
          fork.submit([create([stroke("continue")])], "local");
          save(branch, fork);
          const edited = read(branch);
          try {
            assert.equal(snapshot(edited).at(-1).id, "continue");
          } finally {
            close(edited);
          }
        } finally {
          close(fork);
        }
      });
      assert.deepEqual(active.frames(), prefix);
      assert.deepEqual(current(active, foreign), replacement);
      // 持久损坏在独立旧分支上保留。只用另一文件中同一代的可信检查点只读重建。
      cold.db.exec("UPDATE rescue SET base=x'00'");
      await assert.rejects(rescue(cold), /损坏/);
      await assert.rejects(rescue(cold, replacement), /损坏/);
      const journal = new WhiteboardJournal(join(dir, next.source + ".handoff"));
      try {
        const key = journalKey({
          databaseName: "trial",
          sourceId: next.source,
          baselineId: next.epoch,
          documentId: "sheet",
          epoch: next.generation,
        });
        const backup = journal.load(key);
        assert.equal(backup.hash, next.creation);
        assert.deepEqual(await rescue(cold, backup.state), state);
        assert.equal(cold.db.prepare("SELECT length(base) FROM rescue").pluck().get(), 1);
        assert.deepEqual(current(active, foreign), replacement);
      } finally {
        journal.close();
      }
      return {
        confirmed: cold.read().from,
        retained: cold.read().entries.length,
        restored: snapshot(live).length,
        external,
      };
    } finally {
      cold.db.close();
    }
  } finally {
    if (log.db.open) log.db.close();
    close(live);
    close(unrelated);
  }
}

export async function rollover(dir, setup) {
  return fixture(
    dir,
    0,
    0,
    async ({ board, tail, id, scope, copy, open }) => {
      const initial = await open("writer");
      let discarded;
      mutate(board, tail, "tombstone", () => {
        [discarded] = board.submit([create([stroke("discard")])], "local").createdIds;
      });
      await persist(initial, tail, scope);
      const trusted = current(initial, scope);
      assert.deepEqual(trusted, encode(board));
      const expected = witness(tail, trusted);
      initial.close();
      mutate(board, tail, "erase", () =>
        board.submit(
          [{ type: "remove_nodes", ids: [discarded] }, edit(id, { "cut-s-0/a": cut(120) })],
          "local"
        )
      );
      const pending = tail.read();
      crash(scope, "upgrade", 84, expected);
      assert.equal(tail.db.pragma("user_version", { simple: true }), 0);
      assert.deepEqual(tail.read(), pending);
      const writer = await open("writer");
      assert.equal(aliases(writer), resources);
      assert.throws(() => upgrade(tail, encode(board), resources, expected), /可信/);
      upgrade(tail, trusted, resources, expected);
      const resumed = openTail(dir, scope);
      try {
        upgrade(resumed, trusted, resources, expected);
        assert.deepEqual(await rescue(resumed), encode(board));
      } finally {
        resumed.db.close();
      }
      tail.db.pragma("user_version=2");
      try {
        assert.throws(() => openTail(dir, scope), /不支持的日志版本/);
        assert.throws(() => tail.append(2, "future", Buffer.from("future")), /不支持的日志版本/);
        await assert.rejects(rescue(tail), /恢复版本未知/);
      } finally {
        tail.db.pragma("user_version=1");
      }
      assert.deepEqual(tail.read(), pending);
      assert.deepEqual(await rescue(tail), encode(board));
      assert.throws(() => stageSwitch(tail, expected, trusted), /待投影/);
      await persist(writer, tail, scope);
      mutate(board, tail, "move", () => board.submit([edit(id, { "move-s-0": [12, 8] })], "local"));
      await persist(writer, tail, scope);
      const result = await certifiedReclaim(dir, scope, writer, tail, board, open);
      const recovery = await replace(dir, result, copy);
      return { removed: result.removed, ...recovery };
    },
    { ...setup, resources }
  );
}

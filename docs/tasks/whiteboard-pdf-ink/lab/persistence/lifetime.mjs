import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { stateHash } from "../../../../../apps/desktop/src-electron/main/modules/whiteboard-documents/journal";
import { trace } from "../../../../../packages/ink/validation/shared.mjs";
import { stroke, cut, bytes, decode } from "./facts.mjs";
import { group, appendPen } from "./groups.mjs";
import { close, model, encode, snapshot, seedGroups, create, edit, read, save } from "./board.mjs";
import { record, fixture } from "./dense.mjs";
import { seal, unseal, sealedContract, checkExpanded } from "./sealed.mjs";
import { background } from "./projection.mjs";
import { deliver, delta } from "./replicas.mjs";
import { statSync } from "node:fs";
import { join } from "node:path";
import { openTail, rebuild } from "./tail.mjs";
import { rollover, resources, witness } from "./rollover.mjs";
import { material, upgrade } from "./anchor.mjs";
import { initPool } from "./pool.mjs";

export function line(i, n = 25, prefix = "s-") {
  if (i === 0 && n === 25) return stroke(prefix + i);
  const x = 12 + (i % 20) * 40,
    y = 25 + (Math.floor(i / 20) % 20) * 22;
  return stroke(
    prefix + i,
    trace(n, j => [
      x + (35 * j) / n + Math.sin(i * 0.71 + j * 0.09),
      y + Math.sin(i + j * 0.17) * (3 + (i % 5)),
      j === 0 && i % 7 === 0 ? -1 : (1 + Math.sin(i * 0.13 + (j / n) * 4)) / 2,
    ])
  );
}

async function openings(dir, base, pens, kib, local) {
  const scope = { source: randomUUID(), epoch: "stream", creation: stateHash(base) };
  const board = model(base);
  const tail = openTail(dir, scope, true);
  const times = [];
  let cursor,
    isolated = 0,
    missed = 0;
  const start = performance.now();
  if (local) board.prepareLocalTranslations();
  const prepareMs = performance.now() - start;
  function begin(command) {
    if (!local) return;
    const result = board.tryLocalStructure([command], "local");
    if (result?.isolated) isolated++;
    if (!result) missed++;
    return result;
  }
  try {
    for (const fact of pens) {
      const before = cursor?.id;
      const { modelMs, update } = record(board, () => {
        cursor = appendPen(board, cursor, fact, kib * 1024, begin);
      });
      const start = performance.now();
      const seq = tail.append(times.length, fact.id, update);
      const journalMs = performance.now() - start;
      assert.equal(seq, times.length + 1);
      times.push({ seq, created: before !== cursor.id, modelMs, journalMs });
    }
    const state = encode(board);
    tail.db.close();
    const reopened = openTail(dir, scope);
    try {
      const entries = reopened.db.prepare("SELECT * FROM edits ORDER BY seq").all();
      assert.equal(entries.length, pens.length);
      for (const entry of entries) assert.equal(stateHash(entry.patch), entry.digest);
      const restored = await rebuild(base, { entries });
      assert.deepEqual(restored, state);
    } finally {
      reopened.db.close();
    }
    const rows = snapshot(board);
    assert.deepEqual(
      rows.slice(-pens.length),
      pens.map(p => ({ ...p, x: 0, y: 0, cuts: [] }))
    );
    return { local, times, prepareMs, isolated, missed, bytes: state.length };
  } finally {
    if (tail.db.open) tail.db.close();
    close(board);
  }
}

async function invalidation(base) {
  const board = model(base),
    peer = model(base);
  try {
    const id = peer.read().pages[0].children[0].id;
    const command = create([line(204, 25, "fresh-")]);
    assert.equal(board.tryLocalStructure([command], "cold"), undefined);
    board.prepareLocalTranslations();
    peer.submit([edit(id, { "move-s-0": [8, 1] })], "peer");
    assert.equal((await board.receive(encode(peer))).status, "applied");
    const before = encode(board);
    assert.equal(board.tryLocalStructure([command], "after"), undefined);
    assert.deepEqual(encode(board), before);
    board.submit([command], "fallback");
    assert.equal(snapshot(board).filter(r => r.id === "fresh-204").length, 1);
    board.prepareLocalTranslations();
    const stable = encode(board);
    assert.throws(() => board.tryLocalStructure([create([line(205, 4096)])], "too-wide"), /预算/);
    assert.deepEqual(encode(board), stable);
  } finally {
    close(board);
    close(peer);
  }
}

export async function replay(dir) {
  const full = process.argv.includes("--matrix"),
    reverse = process.argv.includes("--reverse");
  const count = full ? 800 : 160;
  const data = Array.from({ length: count }, (_, i) => line(i));
  const pens = Array.from({ length: full ? 210 : 100 }, (_, i) => line(i, 25, "ink-"));
  const cases = [];
  const dot = seal([line(0, 1), line(1, 73)]);
  assert.throws(() => unseal({ ...dot, format: "future" }), /格式/);
  assert.throws(() => unseal({ ...dot, block: dot.block.slice(0, -4) }));
  assert.throws(() => seal([line(0, 4096)]), /预算/);
  const corrupt = Buffer.from(dot.block, "base64");
  corrupt[corrupt.length - 1] ^= 1;
  assert.throws(() => unseal({ ...dot, block: corrupt.toString("base64") }));
  for (const kib of reverse ? [48, 32] : [32, 48]) {
    const seed = await seedGroups(group(data, kib * 1024));
    const base = encode(seed);
    close(seed);
    await invalidation(base);
    const opening = [];
    for (const local of reverse ? [true, false] : [false, true])
      opening.push(await openings(dir, base, pens, kib, local));
    console.error("建组", kib);
    const saving = [];
    const mixed = data.map((_, i) => line(i, [25, 13, 25, 1, 73, 241, 33, 25][i % 8]));
    const recovery = await rollover(dir, await blocks(mixed, kib, true));
    if (process.argv.includes("--recovery")) {
      cases.push({ kib, recovery });
      continue;
    }
    for (const compressed of reverse ? [true, false] : [false, true]) {
      console.error("写入", kib, compressed);
      saving.push(await saves(dir, mixed, kib, compressed, full ? 7 : 3));
    }
    cases.push({ kib, opening, saving, recovery });
  }
  return { count, reverse, cases };
}
function disk(dir, source) {
  let total = 0;
  for (const suffix of ["-writer.db", ".tail"]) {
    for (const ext of ["", "-wal", "-shm"])
      total += statSync(join(dir, source + suffix + ext), { throwIfNoEntry: false })?.size ?? 0;
  }
  return total;
}

export async function blocks(data, kib, compressed) {
  const commands = group(data, kib * 1024);
  const contracts = {};
  let sealed = 0;
  const start = performance.now();
  if (compressed) {
    const contract = await sealedContract(compressed);
    contracts[contract.id] = contract.contract;
    for (const command of commands) {
      const next = seal(command.data.paths, compressed);
      if (bytes(next) >= bytes(command.data)) continue;
      assert.deepEqual(unseal(next), command.data.paths);
      command.contractId = contract.id;
      command.data = next;
      sealed++;
    }
    assert.ok(sealed > 0);
  }
  return {
    commands,
    contracts,
    options: { audit: true },
    sealed,
    sealMs: performance.now() - start,
    resources,
  };
}

export async function saves(dir, data, kib, compressed, n, pool = false) {
  const setup = await blocks(data, kib, compressed);
  if (pool) Object.assign(setup.options, { pool: true, familyLimit: 4608 * 1024 });
  return fixture(
    dir,
    data.length,
    kib * 1024,
    async ({ scope, base, board, id, copy, tail }) => {
      const start = performance.now();
      const rows = snapshot(board);
      for (const { x, y, cuts, ...fact } of rows) decode(fact, x, y, cuts);
      const decodeMs = performance.now() - start;
      assert.deepEqual(
        rows,
        data.map(p => ({ ...p, x: 0, y: 0, cuts: [] }))
      );
      checkExpanded(board, base);
      upgrade(tail, base, resources, witness(tail, base));
      if (pool) initPool(tail, 512);
      const peer = await copy("remote");
      const remote = read(peer);
      const operations = [];
      const installs = [];
      try {
        return await background(scope, async ({ send, flush }) => {
          let tick = 0;
          function commit(fn) {
            const { update } = record(board, fn);
            const seq = tail.append(tick, "save-" + tick, update);
            assert.equal(seq, ++tick);
          }
          const initial = disk(dir, scope.source);
          for (let i = 0; i < n; i++) {
            commit(() => board.submit([edit(id, { "move-s-0": [3 + i, 2 - i] })], "local"));
            if (i % 2)
              commit(() => board.submit([edit(id, { ["cut-s-0/l" + i]: cut(120 + i) })], "local"));
            if (i % 3 === 1) {
              remote.submit([edit(id, { ["cut-s-0/r" + i]: cut(160 + i) })], "peer");
              const packet = delta(peer, () => save(peer, remote));
              const begin = performance.now();
              await send("install", { frames: [packet, packet] });
              installs.push(performance.now() - begin);
              assert.equal((await board.receive(encode(remote))).status, "applied");
            }
            if (i === 2) commit(() => appendPen(board, null, line(90, 73, "new-"), kib * 1024));
            const begin = performance.now();
            const [batch] = await flush(tick);
            const elapsed = performance.now() - begin;
            assert.equal(batch.status, "saved");
            assert.equal(batch.through, tick);
            operations.push({ ...batch, elapsed, disk: disk(dir, scope.source) });
          }
          const actual = await send("inspect");
          assert.deepEqual(actual.state, encode(board));
          const protectedState = material(tail, true);
          assert.deepEqual(await rebuild(protectedState.base, protectedState, true), actual.state);
          const oracle = await copy("oracle", true);
          await deliver(oracle, [...actual.frames].reverse());
          const cold = read(oracle);
          try {
            const expected = snapshot(board);
            assert.deepEqual(snapshot(cold), expected);
            assert.equal(expected[0].cuts.length, Math.floor(n / 2) + installs.length);
            assert.deepEqual([expected[0].x, expected[0].y], [n + 2, 3 - n]);
            assert.equal(expected.at(-1).id, "new-90");
          } finally {
            close(cold);
          }
          return {
            compressed,
            initial,
            blocks: setup.sealed,
            groups: setup.commands.length,
            sealMs: setup.sealMs,
            decodeMs,
            bytes: base.length,
            operations,
            installs,
          };
        });
      } finally {
        close(remote);
      }
    },
    setup
  );
}

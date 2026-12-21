import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as Y from "yjs";
import { WhiteboardModel, WHITEBOARD_LIMITS, assertWhiteboardBudget } from "@tau/collaboration";
import { prepareWhiteboardContract } from "@tau/db-schema/content-contracts";
import { stroke, decode, cut, bytes } from "./facts.mjs";
import { trace } from "../../../../../packages/ink/validation/shared.mjs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import {
  WhiteboardJournal,
  journalKey,
  stateHash,
} from "../../../../../apps/desktop/src-electron/main/modules/whiteboard-documents/journal";
import { withCopies, deliver, delta, blobs } from "./replicas.mjs";
import { unseal, readSlot } from "./sealed.mjs";

function model(state) {
  const doc = new Y.Doc({ gc: false });
  if (state) Y.applyUpdate(doc, state);
  return new WhiteboardModel(doc);
}
function close(board) {
  board.dispose();
  board.doc.destroy();
}
function encode(board) {
  return Buffer.from(Y.encodeStateAsUpdate(board.doc));
}
function read(store) {
  return model(store.driver.db.prepare("SELECT state FROM boards WHERE id='sheet'").pluck().get());
}
function save(store, board, state = encode(board), resources = "{}") {
  const hash = createHash("sha256").update(state).digest("hex");
  store.write(db =>
    db
      .prepare(
        "INSERT INTO boards VALUES('sheet',?,0,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state"
      )
      .run(state, hash, resources)
  );
}
const contract = await prepareWhiteboardContract("lab.ink", {
  type: "lab.ink.strokes",
  dataVersion: 1,
});
const page = "worksheet";
const create = paths => ({
  type: "create",
  contractId: contract.id,
  parent: { kind: "page", id: page },
  geometry: { x: 0, y: 0, width: 960, height: 500, rotation: 0 },
  data: { paths },
});
async function seed(count, unit) {
  const groups = [];
  for (let i = 0; i < count; i += unit) {
    const paths = Array.from({ length: Math.min(unit, count - i) }, (_, j) =>
      stroke("s-" + (i + j))
    );
    groups.push(create(paths));
  }
  return seedGroups(groups);
}
export async function seedGroups(groups, extra = {}) {
  const board = model();
  await board.installContracts({ [contract.id]: contract.contract, ...extra });
  board.submit([{ type: "create_page", title: "合成", id: page }], "base");
  for (let i = 0; i < groups.length;) {
    // 以序列化后的实际命令为准，不能因记录较少就默认装得下一批。
    let end = i + 1;
    let total = bytes([groups[i]]);
    while (end < groups.length && end - i < WHITEBOARD_LIMITS.commandsPerBatch) {
      const n = bytes(groups[end]) + 1;
      if (total + n > WHITEBOARD_LIMITS.batchBytes) break;
      total += n;
      end++;
    }
    board.submit(groups.slice(i, end), "base");
    i = end;
  }
  return board;
}
export function pathsIn(data) {
  return [
    ...(Object.hasOwn(data, "block") ? unseal(data) : data.paths),
    ...Object.keys(data)
      .filter(key => key.startsWith("slot-"))
      .sort()
      .map(key => readSlot(data[key])),
  ];
}
export function visible(data) {
  const unpack = value => (typeof value === "string" ? JSON.parse(value) : value);
  return pathsIn(data)
    .filter(fact => !data["hidden-" + fact.id])
    .map(fact => {
      const [x, y] = unpack(data["move-" + fact.id]) ?? [0, 0];
      const cuts = Object.keys(data)
        .filter(k => k.startsWith("cut-" + fact.id + "/"))
        .sort()
        .map(key => unpack(data[key]));
      return { ...fact, x, y, cuts };
    });
}
function snapshot(board) {
  const rows = board.read().pages[0].children.flatMap(({ data }) => visible(data));
  assert.equal(new Set(rows.map(r => r.id)).size, rows.length);
  return rows;
}
const edit = (id, patch, unset = []) => ({ type: "set_data", id, patch, unset });
export { model, close, encode, read, save, create, snapshot, edit };

export async function boardCase(dir, count, unit) {
  return withCopies(dir, async open => {
    const source = await open("seed");
    const base = await seed(count, unit);
    const id = base.read().pages[0].children.find(node => node.data.paths[0].id === "s-0").id;
    const initial = delta(source, () => save(source, base), { external: true });
    const state = encode(base).length;
    const payload = await blobs(source, initial);
    close(base);
    const left = await open("tablet", source.checkpoint());
    await payload.copy(left);
    await deliver(left, [initial]);
    const board = read(left);
    const history = board.createUndoManager({
      trackedOrigins: new Set(["local"]),
      captureTimeout: 0,
    });
    const costs = {};
    const file = join(dir, "history-" + count + "-" + unit + ".db");
    let log = new WhiteboardJournal(file);
    const initialState = encode(board);
    const hash = stateHash(initialState);
    let latest = {
      databaseName: "trial",
      sourceId: "lab",
      baselineId: "base",
      documentId: "sheet",
      epoch: 0,
      revision: 1,
      projectedRevision: 1,
      state: initialState,
      hash,
      projectedHash: hash,
    };
    const key = journalKey(latest);
    const original = latest;
    const entries = [];
    log.seed(latest, []);
    try {
      const change = (name, fn) => {
        const vector = Y.encodeStateVector(board.doc);
        fn();
        const update = Y.encodeStateAsUpdate(board.doc, vector);
        const state = encode(board);
        const previous = latest;
        const start = performance.now();
        latest = log.append(previous, name, update, state, []);
        const journalMs = performance.now() - start;
        entries.push({ name, update, state });
        if (name === "move") {
          // 日志已提交，主库还没追上，先关闭再从日志恢复。
          log.close();
          log = new WhiteboardJournal(file);
          const durable = log.load(key);
          assert.deepEqual(Buffer.from(durable.state), state);
          assert.equal(durable.projectedRevision, previous.revision);
          assert.equal(log.receipt(key, name, update), latest.revision);
          assert.throws(() => log.append(previous, "stale", update, state, []), /修订冲突/);
          assert.throws(() => log.receipt(key, name, initialState), /批次身份/);
          assert.throws(() => log.markProjected(previous), /回执/);
        }
        let captureMs;
        const frame = delta(left, () => {
          const begin = performance.now();
          save(left, board, state);
          captureMs = performance.now() - begin;
        });
        log.markProjected(latest);
        latest = log.load(key);
        assert.equal(log.receipt(key, name, update), latest.revision);
        assert.equal(latest.revision, latest.projectedRevision);
        costs[name] = {
          patch: update.length,
          checkpoint: state.length,
          frame: frame.length,
          journalMs,
          captureMs,
        };
        return frame;
      };
      const add = change("add", () => board.submit([create([stroke("new")])], "local"));
      const erased = change("cut", () =>
        board.submit([edit(id, { "cut-s-0/a": cut(120) })], "local")
      );
      const moved = change("move", () =>
        board.submit([edit(id, { "move-s-0": [20, -5] })], "local")
      );
      const selected = snapshot(board).find(row => row.id === "s-0");
      assert.deepEqual([selected.x, selected.y, selected.cuts], [20, -5, [cut(120)]]);
      const undo = change("undo", () => history.undo());
      assert.equal(snapshot(board).find(row => row.id === "s-0").x, 0);
      const beforeDelete = snapshot(board);
      const deletion =
        unit === 1 ? { type: "remove_nodes", ids: [id] } : edit(id, { "hidden-s-0": true });
      const remove = change("delete", () => board.submit([deletion], "local"));
      assert.deepEqual(
        snapshot(board),
        beforeDelete.filter(row => row.id !== "s-0")
      );
      const restore = change("restore", () => history.undo());
      assert.deepEqual(snapshot(board), beforeDelete);
      const right = await open("phone", source.checkpoint());
      if (payload.count) {
        const before = right.peerPosition().applied;
        await assert.rejects(payload.copy(right, "missing"), /FIELD_WAITING/);
        await assert.rejects(payload.copy(right, "bad"), /FIELD_INVALID/);
        assert.deepEqual(right.peerPosition().applied, before);
        assert.equal(
          Number(right.driver.db.prepare("SELECT count(*) FROM boards").pluck().get()),
          0
        );
      }
      await payload.copy(right);
      await deliver(right, [initial, restore, remove, undo, moved, erased, add, erased]);
      const expect = snapshot(board);
      assert.equal(expect.length, count + 1);
      const rebuilt = read(right);
      assert.deepEqual(snapshot(rebuilt), expect);
      const { x, y, cuts, ...fact } = snapshot(rebuilt).find(row => row.id === "s-0");
      assert.deepEqual([x, y, cuts], [0, 0, [cut(120)]]);
      assert.deepEqual(decode(fact, x, y, cuts).rows, decode(stroke("s-0")).rows);
      close(rebuilt);
      const bulk = await open("bulk", source.checkpoint());
      await payload.copy(bulk);
      await deliver(bulk, [initial]);
      const batched = checkpointOnce(file + ".group", original, entries, bulk, expect);
      return {
        count,
        unit,
        state,
        frame: initial.length,
        parts: payload.count,
        external: payload.size,
        costs,
        batched,
      };
    } finally {
      log.close();
      close(board);
    }
  });
}

function checkpointOnce(file, original, entries, target, expected) {
  let log = new WhiteboardJournal(file);
  const key = journalKey(original);
  let journalMs = 0;
  try {
    log.seed(original, []);
    let record = original;
    for (const { name, update, state } of entries) {
      const start = performance.now();
      record = log.append(record, name, update, state, []);
      journalMs += performance.now() - start;
    }
    log.close();
    log = new WhiteboardJournal(file);
    record = log.load(key);
    assert.equal(record.projectedRevision, original.revision);
    const board = model(record.state);
    try {
      assert.deepEqual(snapshot(board), expected);
      let captureMs;
      const frame = delta(target, () => {
        const start = performance.now();
        save(target, board, record.state);
        captureMs = performance.now() - start;
      });
      const actual = read(target);
      assert.deepEqual(snapshot(actual), expected);
      close(actual);
      log.markProjected(record);
      for (const [i, { name, update }] of entries.entries()) {
        assert.equal(log.receipt(key, name, update), original.revision + i + 1);
      }
      return { frame: frame.length, journalMs, captureMs, receipts: entries.length };
    } finally {
      close(board);
    }
  } finally {
    log.close();
  }
}

export async function boardConflicts(dir) {
  return withCopies(dir, async open => {
    const origin = await open("base"),
      board = await seed(2, 2);
    const initial = delta(origin, () => save(origin, board));
    const id = board.read().pages[0].children[0].id;
    close(board);
    const a = await open("a", origin.checkpoint()),
      b = await open("b", origin.checkpoint());
    await deliver(a, [initial]);
    await deliver(b, [initial]);
    const left = read(a),
      right = read(b);
    const history = left.createUndoManager({ trackedOrigins: new Set(["a"]), captureTimeout: 0 });
    function offline(store, model, actor, x, patch) {
      const operation = cut(x);
      model.submit(
        [
          create([stroke("added-" + actor)]),
          edit(id, {
            ...patch,
            ["cut-s-0/" + actor]: operation,
            // 反例和候选应用同样两次操作，整数组会竞争同一个字段。
            allCuts: [operation],
          }),
        ],
        actor
      );
      return delta(store, () => save(store, model));
    }
    const fa = offline(a, left, "a", 120, { "move-s-1": [7, 8] });
    const fb = offline(b, right, "b", 164, { "move-s-0": [30, 20] });
    await deliver(a, [fb, fb]);
    await deliver(b, [fa, fa]);
    const combined = read(a);
    const fromB = read(b);
    const rows = snapshot(combined);
    assert.deepEqual(rows, snapshot(fromB));
    assert.deepEqual(rows.map(r => r.id).sort(), ["added-a", "added-b", "s-0", "s-1"]);
    const hit = rows.find(r => r.id === "s-0");
    assert.deepEqual([hit.x, hit.y, hit.cuts], [30, 20, [cut(120), cut(164)]]);
    const wholeArray = combined.readElementData(id).data.allCuts.length;
    assert.equal(wholeArray, 1, "检查整数组覆盖反例");
    await left.receive(encode(combined));
    history.undo();
    const undo = delta(a, () => save(a, left));
    await deliver(b, [undo, fa, undo]);
    const final = read(b);
    const after = snapshot(final);
    assert.deepEqual(after, snapshot(left));
    assert.deepEqual(after.map(r => r.id).sort(), ["added-b", "s-0", "s-1"]);
    const line = after.find(r => r.id === "s-0");
    assert.deepEqual([line.x, line.y, line.cuts], [30, 20, [cut(164)]]);
    const oracle = await open("reader", origin.checkpoint(), true);
    await deliver(oracle, [undo, fb, initial, fa, initial, undo]);
    const replay = read(oracle);
    assert.deepEqual(snapshot(replay), after);
    for (const item of [left, right, combined, fromB, final, replay]) close(item);
    return { independent: hit.cuts.length, wholeArray, afterUndo: line.cuts.length };
  });
}

export async function limits() {
  const max = WHITEBOARD_LIMITS;
  const boundary = {};
  for (const key of ["commandsPerBatch", "elements", "batchBytes", "patchBytes", "documentBytes"]) {
    for (const n of [max[key] - 1, max[key]]) assertWhiteboardBudget({ [key]: n });
    assert.throws(
      () => assertWhiteboardBudget({ [key]: max[key] + 1 }),
      e => e.metric === key
    );
    boundary[key] = max[key];
  }
  const board = await seed(1, 1);
  const id = board.read().pages[0].children[0].id;
  const history = board.createUndoManager({
    trackedOrigins: new Set(["exact"]),
    captureTimeout: 0,
  });
  const large = Array.from({ length: 64 }, (_, i) =>
    stroke(
      "long-" + i,
      trace(73, j => [j, j / 2, 0.25])
    )
  );
  const baseline = encode(board);
  for (const commands of [
    [edit(id, { changed: true }), create(large)],
    Array.from({ length: max.commandsPerBatch + 1 }, () => edit(id, { x: 1 })),
    Array.from({ length: 10 }, () => create(large.slice(0, 32))),
  ]) {
    assert.throws(() => board.submit(commands, "oversize"), /预算/);
    assert.deepEqual(encode(board), baseline);
  }
  const command = edit(id, { pad: "" });
  const head = bytes({ patch: command.patch, unset: [] });
  command.patch.pad = "x".repeat(max.patchBytes - head - 1);
  board.submit([command], "near");
  command.patch.pad += "x";
  board.submit([command], "exact");
  const accepted = encode(board);
  command.patch.pad += "x";
  assert.throws(() => board.submit([command], "too-big"), /预算/);
  assert.deepEqual(encode(board), accepted);
  history.undo();
  assert.equal(board.readElementData(id).data.pad.length, max.patchBytes - head - 1);
  const many = Array.from({ length: max.commandsPerBatch }, (_, i) =>
    edit(id, { ["test-" + i]: i })
  );
  board.submit(many.slice(1), "count");
  board.submit(many, "count");
  const wide = Array.from({ length: 9 }, (_, i) =>
    edit(id, { ["item-" + i]: "a".repeat(i ? 60000 : 0) })
  );
  const first = wide[0].patch;
  first["item-0"] = "x".repeat(max.batchBytes - bytes(wide) - 1);
  board.submit(wide, "bytes");
  first["item-0"] += "x";
  board.submit(wide, "bytes");
  const atLimit = encode(board);
  first["item-0"] += "x";
  assert.throws(
    () => board.submit(wide, "bytes"),
    e => e.metric === "batchBytes"
  );
  assert.deepEqual(encode(board), atLimit);
  close(board);
  return {
    boundary,
    group73x64: bytes(create(large).data),
    group73x32: bytes(create(large.slice(0, 32)).data),
  };
}

export async function boardRelay(dir, { records, config, cut, changes }) {
  return withCopies(dir, async open => {
    const store = await open("writer");
    const board = await seed(0, 1);
    const command = create(records);
    command.data.config = config;
    const [id] = board.submit([command], "source").createdIds;
    const frames = [delta(store, () => save(store, board))];
    function update(patch) {
      board.submit([edit(id, patch)], "edit");
      frames.push(delta(store, () => save(store, board)));
    }
    update({ "cut-demo-0/a": cut });
    if (changes.length)
      update(Object.fromEntries(changes.map(([k, x, y]) => ["move-" + k, [x, y]])));
    close(board);
    const receiver = await open("reader", store.checkpoint());
    await deliver(receiver, [...frames].reverse());
    receiver.close();
    const cold = read(await open("reader"));
    try {
      const strokes = snapshot(cold).map(({ x, y, cuts, ...fact }) => decode(fact, x, y, cuts));
      return {
        config: cold.readElementData(id).data.config,
        strokes,
        frames: frames.map(f => f.length),
      };
    } finally {
      close(cold);
    }
  });
}

export async function capacity() {
  const limit = WHITEBOARD_LIMITS;
  const board = await seed(limit.elements - 1, 1);
  const one = create([stroke("last")]);
  const before = board.elements.size;
  board.submit([one], "capacity");
  assert.equal(board.elements.size, limit.elements);
  const at = encode(board);
  assert.throws(
    () => board.submit([create([stroke("overflow")])], "capacity"),
    e => e.metric === "elements"
  );
  assert.deepEqual(encode(board), at);
  close(board);
  const long = await seed(1, 1);
  const id = long.read().pages[0].children[0].id;
  const raw = trace(2049, i => [i / 3, 50, 0.5]);
  let count = 0;
  while (limit.documentBytes - encode(long).length > 550000) {
    const batch = Array.from({ length: 10 }, () => create([stroke("long-" + count++, raw)]));
    long.submit(batch, "base");
  }
  let rest = limit.documentBytes - encode(long).length;
  while (rest > 60000) {
    long.submit([create([stroke("long-" + count++, raw)])], "base");
    rest = limit.documentBytes - encode(long).length;
  }
  // 末尾用可控元数据逼近字节边界，避免把某一次随机生成的元素 ID 长度写成预期。
  function fill(n) {
    return edit(id, { labPadding: "x".repeat(n) });
  }
  const cancel = new Error("仅预检");
  let measured;
  const calibration = rest > 16500 ? 16384 : 4096;
  assert.throws(
    () =>
      long.submit([fill(calibration)], "preflight", [], candidate => {
        measured = encode(candidate).length;
        throw cancel;
      }),
    error => error === cancel
  );
  const exact = limit.documentBytes - measured + calibration;
  assert.throws(
    () =>
      long.submit([fill(exact - 1)], "preflight", [], candidate => {
        assert.equal(encode(candidate).length, limit.documentBytes - 1);
        throw cancel;
      }),
    error => error === cancel
  );
  assert.throws(
    () => long.submit([fill(exact + 1)], "oversize"),
    e => e.metric === "documentBytes" && e.actual === limit.documentBytes + 1
  );
  long.submit([fill(exact)], "exact");
  const full = encode(long);
  assert.equal(full.length, limit.documentBytes);
  assert.throws(
    () => long.submit([edit(id, { "move-s-0": [7, 1] })], "extra"),
    e => e.metric === "documentBytes"
  );
  assert.deepEqual(encode(long), full);
  close(long);
  return {
    shortBefore: before,
    shortAt: before + 1,
    shortBytes: at.length,
    longCount: count,
    longAt: full.length,
    padding: exact,
  };
}

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WHITEBOARD_LIMITS } from "@tau/collaboration";
import { stroke, bytes, decode, cut } from "./facts.mjs";
import { trace } from "../../../../../packages/ink/validation/shared.mjs";
import { seedGroups, create, close, model, encode, snapshot, edit, pathsIn } from "./board.mjs";

export const targetBytes = 48 * 1024;
const hard = WHITEBOARD_LIMITS.patchBytes;
const empty = bytes({ paths: [] });

// 每组只装连续的原笔。过大的一笔连同整个手势交还调用方，不提前提交前几笔。
export function group(facts, target = targetBytes) {
  if (!Number.isSafeInteger(target) || target <= 0 || target > hard)
    throw Error("分组目标超过预算");
  const result = [];
  const ids = new Set();
  let paths = [],
    size = empty;
  for (const fact of facts) {
    if (ids.has(fact.id)) throw Error("重复笔号");
    ids.add(fact.id);
    const length = bytes(fact);
    if (empty + length > hard) throw Error("单笔超过创建预算");
    if (paths.length && size + 1 + length > target) {
      result.push(create(paths));
      paths = [];
      size = empty;
    }
    size += length + Number(paths.length > 0);
    paths.push(fact);
  }
  if (paths.length) result.push(create(paths));
  return result;
}

function nextSlot(board, id, next, size) {
  const cursor = { id, next, size, doc: board.doc };
  // 远端安装、撤销或另一笔改动后，旧的顺序与字节余量都不再可信。
  board.doc.once("update", () => {
    cursor.doc = null;
  });
  return cursor;
}

export function appendPen(board, cursor, fact, target = targetBytes, openGroup, pack) {
  const single = create([fact]);
  const size = bytes(single.data);
  if (size > hard) throw Error("单笔超过创建预算");
  if (cursor?.doc === board.doc) {
    const slot = "slot-" + String(cursor.next).padStart(5, "0");
    const patch = { [slot]: JSON.stringify(fact) };
    const total = cursor.size + bytes(patch) - 1;
    if (total <= Math.min(target, hard)) {
      if (pack) patch[slot] = pack(fact, patch[slot]);
      board.submit([{ type: "set_data", id: cursor.id, patch }], "local");
      return nextSlot(board, cursor.id, cursor.next + 1, total);
    }
  }
  const [id] = (openGroup?.(single) ?? board.submit([single], "local")).createdIds;
  return nextSlot(board, id, 1, size);
}

const sample = (id, n) =>
  stroke(
    id,
    trace(n, i => [i / 5, 100 + Math.sin(i / 9), (i % 101) / 100])
  );
const pathOnly = board =>
  snapshot(board).map(({ id, style, format, points }) => ({ id, style, format, points }));

export async function grouping(dir) {
  const mixed = Array.from({ length: 128 }, (_, i) =>
    sample("mix-" + i, [1, 13, 25, 73, 241, 481, 2049, 2600][i % 8])
  );
  const plans = [];
  for (const target of [16, 32, 48, 60]) {
    const groups = group(mixed, target * 1024);
    const sizes = groups.map(c => bytes(c.data));
    for (const { data } of groups)
      assert.ok(bytes(data) <= hard && (bytes(data) <= target * 1024 || data.paths.length === 1));
    const board = await seedGroups(groups);
    const state = encode(board);
    const cold = model(state);
    assert.deepEqual(pathOnly(cold), mixed);
    plans.push({ target, elements: groups.length, max: Math.max(...sizes), state: state.length });
    close(cold);
    close(board);
  }
  const pair = mixed.slice(1, 3);
  const at = bytes({ paths: pair });
  assert.equal(group(pair, at).length, 1);
  assert.equal(group(pair, at - 1).length, 2);
  const duplicate = pair[0];
  assert.throws(() => group([...pair, duplicate]), /重复/);
  const board = await seedGroups([]);
  const run = Array.from({ length: 75 }, (_, i) => sample("live-" + i, i % 2 ? 73 : 25));
  let cursor;
  for (const fact of run) cursor = appendPen(board, cursor, fact);
  const stable = encode(board);
  const oversized = sample("over", 4096);
  const raw = JSON.stringify(oversized);
  assert.throws(() => appendPen(board, cursor, oversized), /单笔/);
  const draft = join(dir, "oversized.json");
  const gesture = [...pair, oversized];
  assert.throws(() => {
    try {
      group(gesture);
    } catch (error) {
      writeFileSync(draft, JSON.stringify(gesture), { flag: "wx", flush: true });
      throw error;
    }
  }, /单笔/);
  assert.deepEqual(JSON.parse(readFileSync(draft, "utf8")), gesture);
  assert.deepEqual(encode(board), stable);
  assert.equal(JSON.stringify(oversized), raw);
  assert.equal(decode(JSON.parse(raw)).rows.length, 4096 * 4);
  const cold = model(stable);
  assert.deepEqual(pathOnly(cold), run);
  const entries = cold.read().pages[0].children;
  assert.ok(entries.length > 1 && entries.length < run.length);
  for (const { data } of entries) assert.ok(bytes(data) <= targetBytes);
  const first = entries[0];
  const id = pathsIn(first.data)[1].id;
  const undo = cold.createUndoManager({ trackedOrigins: new Set(["edit"]), captureTimeout: 0 });
  cold.submit(
    [edit(first.id, { ["move-" + id]: [25, -1], ["cut-" + id + "/local"]: cut(150) })],
    "edit"
  );
  const selected = snapshot(cold);
  assert.deepEqual([selected[1].x, selected[1].y, selected[1].cuts], [25, -1, [cut(150)]]);
  cold.submit([edit(first.id, { ["hidden-" + id]: true })], "edit");
  assert.deepEqual(
    snapshot(cold),
    selected.filter(s => s.id !== id)
  );
  undo.undo();
  assert.deepEqual(snapshot(cold), selected);
  undo.undo();
  assert.deepEqual(snapshot(cold), snapshot(board));
  const initial = snapshot(board);
  const again = sample("new", 73);
  const after = appendPen(cold, cursor, again);
  assert.notEqual(after.id, cursor.id);
  assert.deepEqual(snapshot(cold).slice(0, -1), initial);
  cold.submit([edit(after.id, { "move-new": [1, 1] })], "other");
  const resumed = appendPen(cold, after, sample("resumed", 25));
  assert.notEqual(resumed.id, after.id);
  close(cold);
  close(board);
  const long = Array.from({ length: 64 }, (_, i) => sample("long-" + i, 73));
  return {
    plans,
    online: { pens: run.length, elements: entries.length, bytes: stable.length },
    oversize: bytes(create([oversized]).data),
    fixedBytes: bytes(create(long).data),
    split: group(long).map(g => g.data.paths.length),
  };
}

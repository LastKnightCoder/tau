// 只读取三端交换中产生的合成文件。比较每笔和分组封装的成本，不写业务模型。
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const Y = createRequire(new URL("../../../../packages/whiteboard/package.json", import.meta.url))(
  "yjs"
);
const read = name => JSON.parse(readFileSync(join(process.argv[2], name + ".json"), "utf8"));
const original = read("original"),
  cut = read("cut"),
  moved = read("moved");
const bytes = object => Buffer.byteLength(JSON.stringify(object));

// 每块存笔型目录与连续的小端 f32。试验使用块内相对序号，不给正式协议分配 ID。
function pack(strokes) {
  const header = Buffer.from(
    JSON.stringify(
      strokes.map(({ rows, dx, dy, cuts, ...style }) => ({ ...style, count: rows.length }))
    )
  );
  const size = 4 + header.length + strokes.reduce((n, s) => n + s.rows.length * 4, 0);
  const data = Buffer.alloc(size);
  data.writeUInt32LE(header.length);
  header.copy(data, 4);
  let offset = 4 + header.length;
  for (const s of strokes) for (const v of s.rows) offset = data.writeFloatLE(v, offset);
  return new Uint8Array(data);
}

function unpack(blob) {
  const data = Buffer.from(blob);
  const length = data.readUInt32LE();
  let offset = 4 + length;
  const directory = JSON.parse(data.toString("utf8", 4, offset));
  const strokes = directory.map(({ count, ...style }) => {
    const rows = Array.from({ length: count }, () => {
      const value = data.readFloatLE(offset);
      offset += 4;
      return value;
    });
    return { ...style, rows };
  });
  assert.equal(offset, data.length);
  return strokes;
}

function measure(strokes, unit) {
  const doc = new Y.Doc({ gc: false });
  const layers = doc.getMap("synthetic");
  doc.transact(() => {
    layers.set("config", original.config);
    for (let i = 0; i < strokes.length; i += unit) {
      layers.set("g/" + i, pack(strokes.slice(i, i + unit)));
    }
  });
  const base = Y.encodeStateAsUpdate(doc);
  const changes = [];
  doc.on("update", update => changes.push(update));
  const key = i => "transform/" + i;
  const movedIds = moved.strokes.flatMap(({ dx, dy }, i) => (dx || dy ? [i] : []));
  assert.ok(movedIds.length && cut.strokes[0].cuts.length === 1);
  layers.set("cut/0", cut.strokes[0].cuts);
  const move = () =>
    doc.transact(() => {
      for (const i of movedIds) {
        const { dx, dy } = moved.strokes[i];
        layers.set(key(i), [dx, dy]);
      }
    });
  move();
  doc.transact(() => {
    for (const i of movedIds) layers.delete(key(i));
  });
  move();
  const [erase, drag, undo, redo] = changes;
  const validate = (peer, expected) => {
    const map = peer.getMap("synthetic");
    assert.deepEqual(map.get("config"), original.config);
    const decoded = [];
    for (let i = 0; i < strokes.length; i += unit) {
      for (const stroke of unpack(map.get("g/" + i))) {
        const id = decoded.length;
        const [dx, dy] = map.get(key(id)) ?? [0, 0];
        decoded.push({ ...stroke, dx, dy, cuts: map.get("cut/" + id) ?? [] });
      }
    }
    assert.deepEqual(decoded, [...expected.strokes, ...strokes.slice(expected.strokes.length)]);
    peer.destroy();
  };
  const peerAfter = updates => {
    const peer = new Y.Doc({ gc: false });
    for (const message of updates) Y.applyUpdate(peer, message);
    return peer;
  };
  validate(peerAfter([base, erase, drag, undo]), cut);
  validate(peerAfter([redo, drag, erase, drag, base, undo, redo]), moved);
  const checkpoint = Y.encodeStateAsUpdate(doc);
  validate(peerAfter([checkpoint]), moved);
  doc.destroy();
  return {
    unit,
    base: base.length,
    erase: erase.length,
    drag: drag.length,
    undo: undo.length,
    redo: redo.length,
    checkpoint: checkpoint.length,
  };
}

const results = [1, 80].map(copies => {
  const strokes = Array.from({ length: copies }, () => original.strokes).flat();
  const packet = {
    ...original,
    strokes: [...moved.strokes, ...strokes.slice(moved.strokes.length)],
  };
  return {
    count: strokes.length,
    inkBytes: bytes(packet),
    pdfPageBytes: bytes({
      workbook: "ink-lab-mathematics/1",
      number: 1,
      ink: JSON.stringify(packet),
    }),
    records: [measure(strokes, 1), measure(strokes, 64)],
  };
});
writeFileSync(join(process.argv[2], "costs.json"), JSON.stringify(results, null, 2) + "\n");

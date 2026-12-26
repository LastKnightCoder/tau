import assert from "node:assert/strict";
import { stroke, decode, cut } from "./facts.mjs";
import { withCopies, deliver, delta } from "./replicas.mjs";

const revision = "original-1";
const title = "练习.pdf";
const key = id => revision + "/0/" + id;
export function selectBook(db, expected = revision) {
  const matches = db.prepare("SELECT id FROM books WHERE revision=? LIMIT 2").pluck().all(expected);
  if (matches.length !== 1) throw Error("原件版本未就绪或不唯一");
  return matches[0];
}
function add(db, id, z) {
  const book = selectBook(db);
  const fact = stroke(id);
  decode(fact);
  return db
    .prepare("INSERT INTO marks(key,book,revision,page,ink,z) VALUES(?,?,?,0,?,?)")
    .run(key(id), book, revision, JSON.stringify(fact), z);
}
function move(db, id, x, y) {
  const result = db
    .prepare("UPDATE marks SET dx=?,dy=? WHERE key=? AND hidden=0")
    .run(x, y, key(id));
  if (Number(result.changes) !== 1) throw Error("选中的笔已失效");
}
function erase(db, id, x) {
  db.prepare("INSERT INTO cuts VALUES(?,?,?)").run(id, key("s-0"), JSON.stringify(cut(x)));
}
function active(store) {
  const db = store.driver.db;
  assert.deepEqual(db.pragma("foreign_key_check"), []);
  const rows = db
    .prepare(`SELECT m.key,m.ink,m.dx,m.dy,m.revision,m.page,b.revision AS original
   FROM marks m JOIN books b ON m.book=b.id WHERE hidden=0 ORDER BY m.z,m.key`)
    .all();
  const masks = db.prepare("SELECT mask FROM cuts WHERE stroke=? ORDER BY key").pluck();
  return rows.map(r => {
    const fact = JSON.parse(r.ink);
    assert.equal(r.original, r.revision, "同名异文件不可串笔");
    assert.equal(r.revision, revision);
    assert.equal(Number(r.page), 0);
    assert.equal(r.key, key(fact.id));
    const cuts = masks.all(r.key).map(v => JSON.parse(v));
    const restored = decode(fact, r.dx, r.dy, cuts);
    return { id: fact.id, points: Array.from(restored.rows), dx: r.dx, dy: r.dy, cuts };
  });
}

export async function pdfCase(dir, count) {
  return withCopies(dir, async open => {
    const a = await open("left");
    const base = a.checkpoint();
    const b = await open("right", base);
    const c = await open("reader", base, true);
    const homonym = delta(b, () =>
      b.write(db => db.prepare("INSERT INTO books(title,revision) VALUES(?,?)").run(title, "other"))
    );
    const book = delta(a, () =>
      a.write(db =>
        db.prepare("INSERT INTO books(title,revision) VALUES(?,?)").run(title, revision)
      )
    );
    const chunks = [];
    for (let i = 0; i < count; i += 50) {
      chunks.push(
        delta(a, () =>
          a.write(db => {
            for (let j = i; j < Math.min(count, i + 50); j++) add(db, "s-" + j, j);
          })
        )
      );
    }
    await deliver(b, [...chunks].reverse());
    assert.deepEqual(active(b), [], "缺失前序和原件时不能安装");
    assert.throws(() => b.write(db => add(db, "missing", 0)), /原件版本/);
    await deliver(b, [book, book]);
    assert.notEqual(selectBook(a.driver.db), selectBook(b.driver.db), "未覆盖本机编号重映射");
    assert.equal(active(b).length, count);
    const costs = {};
    const write = (name, change) => {
      const event = delta(a, () => a.write(change));
      costs[name] = event.length;
      return event;
    };
    const added = write("add", db => add(db, "left", count));
    const mine = write("cut", db => erase(db, "cut-a", 120));
    const moved = write("move", db => move(db, "s-0", 30, -10));
    const peerAdd = delta(b, () => b.write(db => add(db, "right", count)));
    const theirs = delta(b, () => b.write(db => erase(db, "cut-b", 164)));
    await deliver(a, [theirs, peerAdd, homonym, theirs]);
    await deliver(b, [moved, mine, added, added]);
    const rows = active(a);
    assert.deepEqual(rows, active(b));
    assert.equal(rows.length, count + 2);
    assert.deepEqual(
      rows.slice(-2).map(v => v.id),
      ["left", "right"]
    );
    assert.deepEqual(rows[0].cuts, [cut(120), cut(164)]);
    assert.deepEqual([rows[0].dx, rows[0].dy], [30, -10]);
    const undo = write("undo", db => db.prepare("DELETE FROM cuts WHERE key=?").run("cut-a"));
    const remove = write("delete", db =>
      db.prepare("UPDATE marks SET hidden=1 WHERE key=?").run(key("s-0"))
    );
    await deliver(b, [remove, undo, mine]);
    assert.ok(!active(b).some(row => row.id === "s-0"));
    const restore = write("restore", db =>
      db.prepare("UPDATE marks SET hidden=0 WHERE key=?").run(key("s-0"))
    );
    await deliver(b, [restore, remove]);
    assert.deepEqual(active(b)[0].cuts, [cut(164)]);
    // 两边同时移动同一笔，落定值必须来自一端的整组坐标。
    const moveA = write("race", db => move(db, "s-1", 11, 22));
    const moveB = delta(b, () => b.write(db => move(db, "s-1", 33, 44)));
    await deliver(a, [moveB]);
    await deliver(b, [moveA]);
    const winner = active(a)[1];
    assert.deepEqual(active(b)[1], winner);
    assert.ok((winner.dx === 11 && winner.dy === 22) || (winner.dx === 33 && winner.dy === 44));
    // SQL 失败和来源捕获失败都必须回到同一组事实与同一发件队列。
    const before = a.frames();
    assert.throws(
      () =>
        a.write(db => {
          db.prepare("INSERT INTO books(title,revision) VALUES(?,?)").run(title, revision);
          add(db, "ambiguous", 0);
        }),
      /不唯一/
    );
    assert.throws(
      () =>
        a.write(db => {
          move(db, "s-0", 91, 81);
          move(db, "missing", 5, 6);
        }),
      /选中的笔已失效/
    );
    assert.throws(
      () =>
        a.write(
          db => move(db, "s-0", 500, 100),
          () => {
            throw Error("捕获拒绝");
          }
        ),
      /捕获拒绝/
    );
    assert.deepEqual(a.frames(), before);
    assert.deepEqual(active(a), active(b));
    const failed = write("retry", db => move(db, "s-0", 89, -7));
    await b.receive(failed);
    const stable = b.peerPosition().applied;
    const old = active(b);
    const fail = b.driver.db;
    fail.exec(
      "CREATE TEMP TRIGGER block_move BEFORE UPDATE ON marks BEGIN SELECT RAISE(ABORT,'refuse'); END"
    );
    assert.throws(() => b.reconcile());
    assert.deepEqual(active(b), old);
    assert.deepEqual(b.peerPosition().applied, stable);
    fail.exec("DROP TRIGGER block_move");
    b.reconcile();
    await deliver(b, [failed, failed]);
    await deliver(c, [...a.frames()].reverse());
    const expected = active(a);
    assert.deepEqual(expected, active(c));
    assert.deepEqual(expected, active(b));
    assert.deepEqual([expected[0].dx, expected[0].dy, expected[0].cuts], [89, -7, [cut(164)]]);
    assert.deepEqual(expected[0].points, Array.from(decode(stroke("s-0")).rows));
    b.close();
    const recovered = await open("right");
    assert.deepEqual(active(recovered), expected);
    return {
      count,
      initialBytes: book.length + chunks.reduce((n, f) => n + f.length, 0),
      costs,
      visible: expected.length,
    };
  });
}

export async function pdfRelay(dir, { records, config, cut, changes }) {
  return withCopies(dir, async open => {
    const store = await open("writer");
    const frames = [];
    const write = body => frames.push(delta(store, () => store.write(body)));
    write(db => {
      db.prepare("INSERT INTO books(title,revision,settings) VALUES(?,?,?)").run(
        title,
        revision,
        JSON.stringify(config)
      );
      const book = selectBook(db);
      const insert = db.prepare(
        "INSERT INTO marks(key,book,revision,page,ink,z) VALUES(?,?,?,0,?,?)"
      );
      records.forEach((f, z) => insert.run(key(f.id), book, revision, JSON.stringify(f), z));
    });
    write(db =>
      db
        .prepare("INSERT INTO cuts VALUES(?,?,?)")
        .run("local-cut", key("demo-0"), JSON.stringify(cut))
    );
    if (changes.length)
      write(db => {
        for (const [id, x, y] of changes) move(db, id, x, y);
      });
    const receiver = await open("reader", store.checkpoint());
    await deliver(receiver, [...frames].reverse());
    receiver.close();
    const cold = await open("reader");
    const source = cold.driver.db.prepare("SELECT ink FROM marks WHERE key=?").pluck();
    const settings = cold.driver.db
      .prepare("SELECT settings FROM books WHERE revision=?")
      .pluck()
      .get(revision);
    const strokes = active(cold).map(({ id, dx, dy, cuts }) =>
      decode(JSON.parse(source.get(key(id))), dx, dy, cuts)
    );
    return { config: JSON.parse(settings), strokes, frames: frames.map(f => f.length) };
  });
}

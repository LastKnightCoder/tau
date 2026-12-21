import assert from "node:assert/strict";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { decode, stroke } from "./facts.mjs";
import { withCopies, deliver } from "./replicas.mjs";
import { selectBook } from "./pdf.mjs";
import { trace } from "../../../../../packages/ink/validation/shared.mjs";

// 只在 run.mjs 创建的临时目录中重开同一副本，进程间不传路径或业务内容。
const namespace = { source: "ink-crash", epoch: "test" };
const file = fileURLToPath(import.meta.url);
const packet = (id, ink = stroke(id)) =>
  JSON.stringify({
    library: namespace.source,
    epoch: namespace.epoch,
    revision: "v1",
    page: 0,
    ink,
  });
const row = (store, id) =>
  store.driver.db.prepare("SELECT packet,committed FROM pending_ink WHERE op=?").get(id);
const current = store => store.driver.db.prepare("SELECT key,ink FROM marks ORDER BY key").all();
const longPen = n =>
  packet(
    "large",
    stroke(
      "large",
      trace(n, i => [i / 2, 0, 0.5])
    )
  );

// 分开保留未抬笔草稿和完整操作，未确认的后缀不能替换已经持久化的前缀。
function seal(store, raw, interrupt = false) {
  store.write(db => {
    gate(db);
    const prefix = JSON.parse(row(store, "draft-large").packet);
    const full = JSON.parse(raw);
    const samples = decode(full.ink).rows;
    const first = decode(prefix.ink).rows;
    if (!first.every((v, i) => v === samples[i])) throw Error("长笔前缀不匹配");
    assert.deepEqual({ ...full, ink: { ...full.ink, points: prefix.ink.points } }, prefix);
    db.prepare("INSERT INTO pending_ink(op,packet) VALUES('large',?)").run(raw);
    db.exec("DELETE FROM pending_ink WHERE op='draft-large'");
    if (interrupt) process.exit(74);
  });
}
function gate(db) {
  if (!Number(db.prepare("SELECT enabled FROM write_gate WHERE id='main'").pluck().get()))
    throw Error("停写");
}
function stage(store, id, raw) {
  store.write(db => {
    gate(db);
    const prior = row(store, id);
    if (prior) {
      if (prior.packet !== raw) throw Error("同次操作内容不同");
      return;
    }
    db.prepare("INSERT INTO pending_ink(op,packet) VALUES(?,?)").run(id, raw);
  });
}
function commit(store, id, phase) {
  const item = row(store, id);
  assert.ok(item);
  if (item.committed) return;
  const { library, epoch, ink, revision, page } = JSON.parse(item.packet);
  if (library !== namespace.source || epoch !== namespace.epoch || ink.id !== id || page !== 0)
    throw Error("归属错误");
  decode(ink);
  store.write(
    db => {
      gate(db);
      const book = selectBook(db, revision);
      db.prepare("INSERT INTO marks(key,book,revision,page,ink,z) VALUES(?,?,?,?,?,0)").run(
        id,
        book,
        revision,
        page,
        JSON.stringify(ink)
      );
      db.prepare("UPDATE pending_ink SET committed=1 WHERE op=?").run(id);
      if (phase === "transaction") process.exit(71);
    },
    event => {
      assert.ok(event);
      if (phase === "capture") process.exit(72);
    }
  );
  if (phase === "receipt") process.exit(73);
}

export async function interrupted(phase) {
  assert.ok(basename(dirname(file)).startsWith("ink-m2-"), "中断测试只能在临时目录内运行");
  await withCopies(
    dirname(file),
    async open => {
      const store = await open("writer");
      if (phase === "tail") {
        stage(store, "draft-large", longPen(4096));
        seal(store, longPen(12000), true);
      }
      stage(store, phase, packet(phase));
      if (phase === "staged") process.exit(70);
      commit(store, phase, phase);
    },
    namespace
  );
}

export async function recovery(dir) {
  return withCopies(
    dir,
    async open => {
      let writer = await open("writer");
      const peer = await open("other", writer.checkpoint());
      writer.write(db =>
        db.exec(
          "INSERT INTO books(title,revision) VALUES('练习.pdf','v1'); INSERT INTO write_gate VALUES('main',1)"
        )
      );
      const crashes = [];
      for (const [index, phase] of ["staged", "transaction", "capture", "receipt"].entries()) {
        const before = current(writer),
          prefix = writer.frames();
        writer.close();
        const child = spawnSync(process.execPath, [file, "--interrupt", phase], {
          timeout: 20000,
          encoding: "utf8",
        });
        assert.equal(child.status, 70 + index, child.stderr || String(child.error));
        writer = await open("writer");
        assert.equal(row(writer, phase).packet, packet(phase));
        const committed = phase === "receipt";
        assert.equal(Boolean(row(writer, phase).committed), committed);
        assert.deepEqual(
          current(writer).filter(r => r.key !== phase),
          before
        );
        assert.equal(current(writer).length, before.length + Number(committed));
        assert.equal(writer.frames().length, prefix.length + Number(committed));
        if (!committed) assert.deepEqual(writer.frames(), prefix);
        commit(writer, phase);
        const after = writer.frames();
        stage(writer, phase, packet(phase));
        commit(writer, phase);
        assert.deepEqual(writer.frames(), after);
        assert.equal(after.length, prefix.length + 1);
        assert.throws(() => stage(writer, phase, packet(phase, stroke("other"))), /同次操作/);
        assert.equal(row(writer, phase).packet, packet(phase));
        crashes.push({
          phase,
          committedBeforeRetry: committed,
          afterRetry: current(writer).length,
        });
      }
      const before = current(writer);
      const prefix = writer.frames();
      writer.close();
      const child = spawnSync(process.execPath, [file, "--interrupt", "tail"], {
        timeout: 20000,
        encoding: "utf8",
      });
      assert.equal(child.status, 74, child.stderr || String(child.error));
      writer = await open("writer");
      assert.equal(row(writer, "draft-large").packet, longPen(4096));
      assert.equal(row(writer, "large"), undefined);
      assert.deepEqual(writer.frames(), prefix);
      assert.deepEqual(current(writer), before);
      assert.throws(() => seal(writer, packet("large")), /前缀/);
      const pending = longPen(12000);
      seal(writer, pending);
      const db = writer.driver.db;
      const pages = Number(db.pragma("page_count", { simple: true }));
      const old = Number(db.pragma("max_page_count", { simple: true }));
      try {
        db.pragma("max_page_count=" + pages);
        assert.throws(
          () => commit(writer, "large"),
          e => e.code === "SQLITE_FULL"
        );
      } finally {
        db.pragma("max_page_count=" + old);
      }
      assert.deepEqual(current(writer), before);
      assert.deepEqual(writer.frames(), prefix);
      assert.equal(row(writer, "large").packet, pending);
      assert.equal(Number(row(writer, "large").committed), 0);
      writer.write(conn => conn.exec("UPDATE write_gate SET enabled=0"));
      writer.close();
      writer = await open("writer");
      assert.throws(() => stage(writer, "new", packet("new")), /停写/);
      assert.throws(() => commit(writer, "large"), /停写/);
      assert.equal(row(writer, "large").packet, pending);
      assert.deepEqual(writer.frames(), prefix);
      writer.write(conn => conn.exec("UPDATE write_gate SET enabled=1"));
      commit(writer, "large");
      for (const [field, value] of Object.entries({
        library: "another",
        epoch: "previous",
        page: 1,
        revision: "replaced",
      })) {
        const id = "stale-" + field;
        const pendingBad = JSON.stringify({ ...JSON.parse(packet(id)), [field]: value });
        stage(writer, id, pendingBad);
        assert.throws(() => commit(writer, id), /归属|原件版本/);
        assert.equal(row(writer, id).packet, pendingBad);
      }
      assert.equal(current(writer).length, before.length + 1);
      const frames = writer.frames();
      assert.equal(frames.length, prefix.length + 1);
      await deliver(peer, [...frames].reverse());
      await deliver(peer, frames);
      assert.deepEqual(current(peer), current(writer));
      assert.equal(
        current(peer).find(r => r.key === "large").ink,
        JSON.stringify(JSON.parse(pending).ink)
      );
      assert.equal(
        Number(peer.driver.db.prepare("SELECT count(*) FROM pending_ink").pluck().get()),
        0
      );
      assert.deepEqual(peer.driver.db.pragma("integrity_check"), [{ integrity_check: "ok" }]);
      return {
        crashes,
        prefixSamples: 4096,
        fullAtPages: pages,
        recovered: current(peer).length,
        frames: frames.length,
      };
    },
    namespace
  );
}

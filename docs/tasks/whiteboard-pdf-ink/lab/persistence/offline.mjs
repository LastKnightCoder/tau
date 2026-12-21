import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { library, recording, bind, rootPlan, publish, catchUp } from "./attachments.mjs";
import { line } from "./lifetime.mjs";
import { group } from "./groups.mjs";
import { cut } from "./facts.mjs";
import { read, save, encode, edit, snapshot, close } from "./board.mjs";
import { deliver, delta } from "./replicas.mjs";
import { openTail, current, prepare, project } from "./tail.mjs";
import { mutate, rescue } from "./rollover.mjs";
import { upgrade, aliases } from "./anchor.mjs";

export async function offline(dir, kib, matrix) {
  return library(dir, async lib => {
    const { source, open, add, host } = lib;
    const ref = await add(recording(440));
    await bind(source, ref);
    assert.ok(await host.transfer(ref));
    await catchUp(lib);
    const reader = lib.client(lib.target);
    assert.ok(await reader.transfer(ref));
    const original = lib.target.driver.db.prepare("SELECT * FROM boards WHERE id='sheet'").get();
    const scope = { ...lib.scope, creation: original.creation_hash, audit: true };
    const initial = openTail(dir, scope, true);
    upgrade(initial, original.state, original.resources, {
      state: scope.creation,
      owner: initial.read().owner,
      seq: 0,
      resources: original.resources,
    });
    const local = read(lib.target),
      remote = read(source);
    const id = remote.read().pages[0].children[0].id;
    const windows = matrix ? 12 : 3;
    const count = matrix ? 32 : 8;
    const added = [],
      ops = [],
      backlog = [];
    const first = source.frames().length;
    try {
      for (let w = 0; w < windows; w++) {
        const name = "tablet-" + w;
        const pens = Array.from({ length: count }, (_, i) => line(w * count + i, 25, "tablet-"));
        added.push(...pens);
        const drawing = group(pens, kib * 1024);
        if (!w) drawing.push(edit(id, { "cut-s-0/b": cut(164) }));
        const patch = mutate(local, initial, name, () => local.submit(drawing, "local"));
        ops.push({ name, patch });
      }
      initial.db.close();
      lib.target.close();
      for (let w = 0; w < windows; w++) {
        const pens = Array.from({ length: count }, (_, i) =>
          line(w * count + i, i % 4 === 0 ? 73 : 25, "editor-")
        );
        added.push(...pens);
        const drawing = group(pens, kib * 1024);
        if (!w) drawing.push(edit(id, { "cut-s-0/a": cut(120), "move-s-0": [8, -5] }));
        remote.submit(drawing, "local");
        const frame = delta(source, () => save(source, remote));
        backlog.push(frame.length);
        publish([source], (180 * 86400000) / windows);
        assert.equal(source.peerView().devices.find(d => d.actor === "tablet").state, "active");
      }
      const missed = source.frames().slice(first);
      assert.equal(missed.length, windows);
      lib.target = await open("tablet");
      const peer = lib.target;
      const journal = openTail(dir, scope);
      try {
        assert.deepEqual(await rescue(journal), encode(local));
        const before = peer.peerPosition().applied;
        await deliver(peer, missed.slice(1).reverse());
        assert.deepEqual(peer.peerPosition().applied, before);
        assert.deepEqual(current(peer, scope), original.state);
        const blocked = rootPlan(lib);
        assert.ok(!blocked.complete && !blocked.candidates.length);
        await deliver(peer, [missed[0], missed[0], ...missed]);
        assert.deepEqual(current(peer, scope), encode(remote));
        assert.equal((await local.receive(encode(remote))).status, "applied");
        const expected = snapshot(local);
        const seen = new Map(expected.map(s => [s.id, s]));
        assert.equal(expected.length, 1 + 2 * count * windows);
        for (const pen of added)
          assert.deepEqual(seen.get(pen.id), { ...pen, x: 0, y: 0, cuts: [] });
        assert.deepEqual(seen.get("s-0"), { ...line(0), x: 8, y: -5, cuts: [cut(120), cut(164)] });
        let batches = 0;
        while (journal.read().entries.length) {
          const task = await prepare(peer, journal, scope);
          assert.equal(project(peer, scope, task).status, "saved");
          journal.acknowledge(task);
          batches++;
        }
        assert.deepEqual(await rescue(journal), encode(local));
        const after = peer.frames();
        for (const [i, { name, patch }] of ops.entries())
          assert.equal(journal.append(i, name, patch), i + 1);
        assert.deepEqual(peer.frames(), after);
        await deliver(source, [...after].reverse());
        await catchUp(lib);
        assert.ok(rootPlan(lib).complete);
        for (const store of [source, peer]) {
          assert.deepEqual(current(store, scope), encode(local));
          assert.equal(aliases(store), original.resources);
        }
        peer.close();
        lib.target = await open("tablet");
        assert.deepEqual(current(lib.target, scope), encode(local));
        assert.deepEqual(
          readFileSync(await lib.client(lib.target).resolve(ref, undefined, false)),
          recording(440)
        );
        return {
          days: 180,
          windows,
          perDevice: windows * count,
          frames: missed.length,
          frameBytes: backlog.reduce((sum, n) => sum + n, 0),
          pendingBytes: ops.reduce((s, r) => s + r.patch.length, 0),
          blockers: blocked.blockers,
          batches,
          visible: expected.length,
        };
      } finally {
        journal.db.close();
      }
    } finally {
      if (initial.db.open) initial.db.close();
      close(local);
      close(remote);
    }
  });
}

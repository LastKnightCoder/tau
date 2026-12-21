import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { ReplicaResourceFiles } from "../../../../../apps/desktop/src-electron/main/modules/database-replication/resource-files";
import { prepareReplicaBytes } from "../../../../../apps/desktop/src-electron/main/modules/database-replication/resource-source";
import { CHUNK_BYTES } from "@tau/db-schema/sync-protocol";
import { resourceReferenceId, resourceValueReference } from "@tau/db-schema/replication";
import { planReplicaResourceGc } from "@tau/database-replication/resource-gc";
import { stateHash } from "../../../../../apps/desktop/src-electron/main/modules/whiteboard-documents/journal";
import { prepareWhiteboardContract } from "@tau/db-schema/content-contracts";
import { collectWhiteboardDocumentResources } from "@tau/collaboration";
import { withCopies, deliver, delta } from "./replicas.mjs";
import { seedGroups, create, encode, save, read, close } from "./board.mjs";
import { openTail } from "./tail.mjs";
import { upgrade, anchor } from "./anchor.mjs";
import { stroke } from "./facts.mjs";

// 单声道 PCM。两份录音共享完整首片，末片用不同频率区分。
function recording(hz) {
  const data = Buffer.alloc(CHUNK_BYTES + 32768);
  data.write("RIFF");
  data.writeUInt32LE(data.length - 8, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(44100, 24);
  data.writeUInt32LE(88200, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(data.length - 44, 40);
  for (let i = 44; i < data.length; i += 2)
    data.writeInt16LE(
      Math.round(1200 * Math.sin((Math.PI * (i - 44) * (i < CHUNK_BYTES ? 220 : hz)) / 44100)),
      i
    );
  return data;
}

function objects() {
  const files = new Map();
  return {
    files,
    async list(prefix) {
      return { names: [...files.keys()].filter(k => k.startsWith(prefix)).sort() };
    },
    async get(key) {
      return files.get(key)?.slice();
    },
    async putImmutable(key, bytes) {
      if (files.has(key)) assert.deepEqual(Buffer.from(files.get(key)), Buffer.from(bytes));
      files.set(key, Uint8Array.from(bytes));
    },
  };
}
const check = () => undefined;
const alias = "tau-collab-asset:lesson";
const resourceMap = ref =>
  JSON.stringify({ [alias]: { reference: ref, name: "练习.wav", mime: "audio/wav" } });
function manifest(store, ref) {
  return JSON.parse(
    store.driver.db
      .prepare("SELECT manifest FROM resource_blobs WHERE id=?")
      .pluck()
      .get(resourceReferenceId(ref))
  );
}
async function bind(store, ref, id = "sheet", setup) {
  const audio = await prepareWhiteboardContract("lab.ink", {
    type: "lab.ink.recording",
    dataVersion: 1,
    resources: [{ path: "recording", kind: "audio" }],
  });
  const cmd = create(setup ? [] : [stroke("s-0")]);
  cmd.contractId = audio.id;
  cmd.data.recording = alias;
  const board = await seedGroups([...(setup?.commands ?? []), cmd], {
    ...setup?.contracts,
    [audio.id]: audio.contract,
  });
  try {
    assert.deepEqual(collectWhiteboardDocumentResources(board.doc), [alias]);
    const state = encode(board);
    return delta(store, () =>
      store.write(db =>
        db
          .prepare("INSERT INTO boards VALUES(?,?,0,?,?)")
          .run(id, state, stateHash(state), resourceMap(ref))
      )
    );
  } finally {
    close(board);
  }
}

export async function library(dir, run) {
  const scope = { source: randomUUID(), epoch: randomUUID() };
  return withCopies(
    dir,
    async open => {
      const provider = objects();
      const client = store =>
        new ReplicaResourceFiles(
          store,
          join(dir, scope.source + "-cache-" + store.configuration.actor),
          provider
        );
      const source = await open("writer");
      const target = await open("tablet", source.checkpoint());
      const host = client(source);
      const add = bytes => prepareReplicaBytes(bytes, { directory: dir, files: host, check });
      return run({ scope, source, target, host, client, provider, open, add, histories: [] });
    },
    scope,
    true
  );
}

export async function attachments(dir) {
  const audio = recording(440);
  return library(dir, async first => {
    const { source, target, host, client, provider, add } = first;
    const ref = await add(audio);
    const [original] = source.frames();
    const info = manifest(source, ref);
    const board = await bind(source, ref);
    await deliver(target, [board]);
    assert.equal(Number(target.driver.db.prepare("SELECT count(*) FROM boards").pluck().get()), 0);
    await deliver(target, [original, board]);
    const loaded = read(target);
    assert.deepEqual(collectWhiteboardDocumentResources(loaded.doc), [alias]);
    close(loaded);
    assert.ok(await host.transfer(ref));
    const reader = client(target);
    const last = [...provider.files.keys()].find(k => k.includes(info.chunks.at(-1).sha256));
    assert.ok(last);
    const chunk = provider.files.get(last);
    provider.files.delete(last);
    assert.equal(await reader.transfer(ref), false);
    assert.equal(await reader.resolve(ref, check, false), undefined);
    const bad = chunk.slice();
    bad[0] ^= 1;
    provider.files.set(last, bad);
    await assert.rejects(reader.transfer(ref), /INVALID/);
    assert.equal(await reader.resolve(ref, check, false), undefined);
    provider.files.set(last, chunk);
    assert.ok(await reader.transfer(ref));
    assert.deepEqual(readFileSync(await reader.resolve(ref, check, false)), audio);
    const peers = [source, target];
    publish(peers);
    const p = plan(peers, provider);
    assert.ok(p.complete);
    assert.deepEqual(p.candidates, []);
    assert.equal(p.retainedObjects, info.chunks.length);
    const shared = await library(dir, second => crossLibrary(first, second, audio, ref, info));
    return {
      bytes: audio.length,
      chunks: info.chunks.length,
      uploaded: provider.files.size,
      shared,
    };
  });
}
let clock = Date.now();
export function publish(peers, advance = 0) {
  clock += advance;
  for (const origin of peers) {
    const wire = origin.preparePeerWatermark({
      schemaRevision: 1,
      now: ++clock,
      publishedSequence: origin.peerPosition().localSequence,
    });
    origin.confirmPeer(stateHash(wire));
    for (const p of peers) if (p !== origin) assert.equal(p.receivePeer(wire), "known");
  }
}

function plan(peers, provider, holds = [], complete = true) {
  const [source] = peers,
    view = source.peerView();
  const observations = peers.map(store => ({
    roots: store.retentionRoots("resource_blobs", {
      read() {
        return { complete, roots: holds.map(ref => resourceValueReference(ref).target) };
      },
    }),
    position: store.peerPosition(),
  }));
  const { profile, checkpoint, protocolEpoch, schemaRevision } = view.devices.find(
    d => d.current
  ).watermark;
  const { source: library, epoch } = source.configuration;
  const materials = source.driver.db
    .prepare("SELECT id,manifest FROM resource_blobs")
    .all()
    .map(r => ({ id: r.id, manifest: JSON.parse(r.manifest) }));
  const names = [...provider.files.keys()];
  return planReplicaResourceGc({
    scope: { source: library, epoch, profile, checkpoint, protocolEpoch, schemaRevision },
    peers: view,
    observations,
    materials,
    names,
  });
}
export function rootPlan(client, complete = true) {
  const { source, target, provider } = client;
  const pins = [source, target].map(store => client.client(store).retentionPins());
  const extra = [];
  for (const history of client.histories) {
    try {
      extra.push(...Object.values(JSON.parse(anchor(history).resources)).map(v => v.reference));
    } catch {
      complete = false;
    }
  }
  return plan(
    [source, target],
    provider,
    [...extra, ...pins.flatMap(p => p.ids.map(id => "tau-resource:" + id))],
    complete && pins.every(p => p.complete)
  );
}

export async function catchUp(lib) {
  await deliver(lib.target, lib.source.frames().reverse());
  publish([lib.source, lib.target]);
}

// 只试算假设共用物理缓存的候选。各库的远端对象始终按自己的来源与代次存放。
function sharedCandidates(libraries, expected, observations) {
  if (
    !expected.length ||
    new Set(expected).size !== expected.length ||
    libraries.length !== expected.length ||
    new Set(libraries.map(lib => lib.scope.source)).size !== expected.length ||
    expected.some(id => !libraries.some(lib => lib.scope.source === id))
  )
    return [];
  const seen = new Set(),
    keep = new Set();
  for (const lib of libraries) {
    const plan = rootPlan(lib);
    if (
      !plan.complete ||
      plan.unknownObjects ||
      plan.unavailableMaterials ||
      plan.scope.epoch !== lib.scope.epoch ||
      plan.scope.source !== lib.scope.source ||
      observations.get(lib.scope.source)?.digest !== plan.digest
    )
      return [];
    const free = new Set(plan.candidates.map(item => item.name));
    const stored = new Map();
    for (const [name, bytes] of lib.provider.files) {
      const hash = stateHash(bytes);
      if (!name.endsWith("/" + hash + ".bin")) return [];
      seen.add(hash);
      stored.set(hash, bytes.length);
      if (!free.has(name)) keep.add(hash);
    }
    for (const row of lib.source.driver.db
      .prepare("SELECT manifest FROM resource_blobs")
      .iterate()) {
      for (const part of JSON.parse(row.manifest).chunks)
        if (stored.get(part.sha256) !== part.size) return [];
    }
  }
  return [...seen].filter(hash => !keep.has(hash)).sort();
}

async function crossLibrary(a, b, audio, ref, info) {
  const different = recording(880);
  const other = await a.add(different);
  const infoB = manifest(a.source, other);
  assert.notEqual(ref, other);
  assert.deepEqual(info.chunks[0], infoB.chunks[0]);
  assert.notEqual(info.chunks.at(-1).sha256, infoB.chunks.at(-1).sha256);
  await bind(a.source, other, "other");
  assert.ok(await a.host.transfer(other));
  await catchUp(a);
  const linked = await b.add(audio);
  assert.equal(ref, linked);
  await bind(b.source, linked);
  assert.ok(await b.host.transfer(linked));
  await catchUp(b);
  const reader = b.client(b.target);
  assert.ok(await reader.transfer(ref));
  assert.deepEqual(readFileSync(await reader.resolve(ref, check, false)), audio);
  assert.ok([...a.provider.files.keys()].every(k => !b.provider.files.has(k)));
  assert.equal(a.provider.files.size, 3);
  const keep = new Map([
    [a.scope.source, rootPlan(a)],
    [b.scope.source, rootPlan(b)],
  ]);
  const ids = [a.scope.source, b.scope.source];
  const both = (first, second) =>
    sharedCandidates(
      [a, b],
      ids,
      new Map([
        [ids[0], first],
        [ids[1], second],
      ])
    );
  assert.deepEqual(sharedCandidates([a, b], ids, keep), []);
  const prior = a.source.frames();
  assert.throws(() =>
    a.source.write(db =>
      db.prepare("UPDATE boards SET resources=? WHERE id='sheet'").run(resourceMap(other))
    )
  );
  assert.deepEqual(a.source.frames(), prior);
  const board = read(a.source);
  try {
    board.submit([{ type: "remove_nodes", ids: [board.read().pages[0].children[0].id] }], "erase");
    assert.deepEqual(collectWhiteboardDocumentResources(board.doc), [alias]);
    delta(a.source, () => save(a.source, board));
  } finally {
    close(board);
  }
  await catchUp(a);
  assert.deepEqual(rootPlan(a).candidates, []);
  const release = lib =>
    delta(lib.source, () =>
      lib.source.write(db => db.prepare("DELETE FROM boards WHERE id='sheet'").run())
    );
  release(a);
  const offline = rootPlan(a);
  assert.ok(!offline.complete);
  assert.deepEqual(offline.candidates, []);
  await catchUp(a);
  const onlyA = rootPlan(a);
  assert.ok(onlyA.complete);
  const unique = info.chunks.at(-1).sha256;
  assert.deepEqual(
    onlyA.candidates.map(c => c.sha256),
    [unique]
  );
  assert.deepEqual(both(onlyA, rootPlan(b)), []);
  const held = rootPlan(b);
  // 试算结果可能被调用者改过，只能用重新读取的候选。
  assert.deepEqual(
    both(onlyA, {
      ...held,
      candidates: [...b.provider.files.keys()].map(name => ({ name })),
    }),
    []
  );
  assert.deepEqual(sharedCandidates([a], ids, keep), []);
  const pin = await reader.resolve(ref);
  assert.deepEqual(readFileSync(pin), audio);
  const saved = b.source.driver.db.prepare("SELECT * FROM boards").get();
  release(b);
  await catchUp(b);
  assert.deepEqual(both(onlyA, rootPlan(b)), []);
  b.target.close();
  b.target = await b.open("tablet");
  assert.deepEqual(both(onlyA, rootPlan(b, false)), []);
  const released = rootPlan(b);
  const candidates = both(onlyA, released);
  assert.deepEqual(candidates, [unique]);
  assert.deepEqual(sharedCandidates([a], ids, new Map([[ids[0], onlyA]])), []);
  const last = [...b.provider.files.keys()].find(name => name.endsWith(unique + ".bin"));
  const payload = b.provider.files.get(last);
  b.provider.files.delete(last);
  assert.deepEqual(both(onlyA, rootPlan(b)), []);
  const damaged = payload.slice();
  damaged[0] ^= 1;
  b.provider.files.set(last, damaged);
  assert.deepEqual(both(onlyA, released), []);
  b.provider.files.set(last, payload);
  assert.deepEqual(both(onlyA, released), [unique]);
  // 试算后的独立恢复分支重新持有原件，旧试算必须失效。
  const tail = openTail(b.host.directory, { ...b.scope, creation: saved.creation_hash }, true);
  try {
    upgrade(tail, saved.state, saved.resources, {
      state: stateHash(saved.state),
      owner: tail.read().owner,
      seq: 0,
      resources: saved.resources,
    });
    b.histories.push(tail);
    assert.deepEqual(both(onlyA, released), []);
    const protectedPlan = rootPlan(b);
    assert.ok(protectedPlan.complete);
    assert.deepEqual(both(onlyA, protectedPlan), []);
    const bytes = readFileSync(await b.client(b.target).resolve(ref, check, false));
    assert.deepEqual(bytes, audio);
    return {
      offline: offline.blockers,
      afterAllRelease: candidates.length,
      afterReopen: both(onlyA, protectedPlan).length,
    };
  } finally {
    tail.db.close();
  }
}
export { recording, bind };

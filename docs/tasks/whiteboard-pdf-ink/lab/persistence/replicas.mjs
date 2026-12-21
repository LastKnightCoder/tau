import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ReplicaStore } from "@tau/database-replication/store";
import { replicaFieldRoots } from "@tau/database-replication/large-field";
import {
  publishReplicaFieldClosure,
  receiveReplicaFieldClosure,
} from "@tau/database-replication/large-field-transport";
import { ReplicaDriver } from "../../../../../apps/desktop/src-electron/main/modules/database-replication/driver";
import { desktopReplicaCodecs } from "../../../../../apps/desktop/src-electron/main/modules/database-replication/codecs";

// 临时白板只投影复制所需的几列。PDF 是独立候选，所有地址仅对这次隔离试验有效。
const schema = `
CREATE TABLE IF NOT EXISTS boards(
  id TEXT PRIMARY KEY NOT NULL, state BLOB NOT NULL, epoch INTEGER NOT NULL,
  creation_hash TEXT NOT NULL, resources TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS books(
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, revision TEXT NOT NULL,
  settings TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS marks(
  key TEXT NOT NULL PRIMARY KEY, book INTEGER NOT NULL REFERENCES books(id),
  revision TEXT NOT NULL, page INTEGER NOT NULL, ink TEXT NOT NULL, z INTEGER NOT NULL,
  dx REAL NOT NULL DEFAULT 0, dy REAL NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS cuts(
  key TEXT NOT NULL PRIMARY KEY, stroke TEXT NOT NULL REFERENCES marks(key),
  mask TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pending_ink(
  op TEXT PRIMARY KEY NOT NULL, packet TEXT NOT NULL, committed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS write_gate(
  id TEXT PRIMARY KEY NOT NULL, enabled INTEGER NOT NULL
);`;
const policies = {
  boards: {
    identity: "natural",
    codecGroups: [{ columns: ["state", "epoch", "creation_hash"], codec: "whiteboard-document@2" }],
  },
  books: {},
  marks: {
    identity: "natural",
    atomicGroups: [
      ["book", "revision", "page", "ink", "z"],
      ["dx", "dy"],
    ],
  },
  cuts: { identity: "natural", atomicGroups: [["stroke", "mask"]] },
  pending_ink: { scope: "local" },
  write_gate: { scope: "local" },
};

const attachmentProfile = {
  schema: `
CREATE TABLE IF NOT EXISTS resource_blobs (
 id TEXT PRIMARY KEY NOT NULL CHECK(length(id)=64),
 manifest TEXT NOT NULL CHECK(json_valid(manifest) AND json_extract(manifest,'$.rootHash') IS id));
CREATE TABLE IF NOT EXISTS resource_local_files (
 blob_id TEXT PRIMARY KEY NOT NULL REFERENCES resource_blobs(id) ON DELETE CASCADE,file_path TEXT NOT NULL);`,
  policies: {
    resource_blobs: {
      identity: "natural",
      appendOnly: true,
      rowSnapshot: "immutable-physical@1",
      codecs: { manifest: "resource-manifest@2" },
    },
    resource_local_files: { scope: "local" },
    boards: {
      identity: "natural",
      codecs: { resources: "resource-aliases@1" },
      codecReferences: { resources: [{ targetTable: "resource_blobs", required: true }] },
      codecGroups: [
        { columns: ["state", "epoch", "creation_hash"], codec: "whiteboard-document@2" },
      ],
    },
  },
};

export async function withCopies(
  dir,
  run,
  namespace = { source: randomUUID(), epoch: randomUUID() },
  attached = namespace.attached
) {
  const extension = attached ? attachmentProfile : undefined;
  const opened = [];
  async function open(actor, checkpoint, full = false) {
    const driver = new ReplicaDriver({}, join(dir, namespace.source + "-" + actor + ".db"));
    try {
      driver.db.exec(schema);
      if (extension) driver.db.exec(extension.schema);
      const store = await ReplicaStore.open(
        driver,
        { ...namespace, actor },
        extension ? { ...policies, ...extension.policies } : policies,
        checkpoint,
        undefined,
        desktopReplicaCodecs,
        { eventWindow: full ? false : undefined }
      );
      opened.push(store);
      store.reconcile();
      return store;
    } catch (error) {
      if (driver.db.open) driver.close();
      throw error;
    }
  }
  try {
    return await run(open);
  } finally {
    for (const store of opened.reverse()) if (store.driver.db.open) store.close();
  }
}

export async function deliver(target, frames) {
  for (const frame of frames) assert.equal(await target.receive(frame), "known");
  target.reconcile();
}

export async function blobs(source, frame) {
  const objects = new Map();
  const roots = replicaFieldRoots(frame);
  const provider = {
    get: async name => objects.get(name),
    putImmutable: async (name, bytes) => {
      objects.set(name, Uint8Array.from(bytes));
    },
  };
  for (const root of roots) await publishReplicaFieldClosure(provider, "test/", source, root);
  const missing = [...objects.keys()].filter(name => name.includes("/chunks/")).at(-1);
  return {
    count: objects.size,
    size: [...objects.values()].reduce((sum, b) => sum + b.length, 0),
    async copy(target, fault) {
      const get = async name => {
        const bytes = objects.get(name);
        if (!fault || name !== missing) return bytes;
        if (fault === "missing") return;
        const changed = bytes.slice();
        changed[0] ^= 1;
        return changed;
      };
      for (const root of roots) await receiveReplicaFieldClosure({ get }, "test/", target, root);
    },
  };
}
export function delta(store, change, { external = false } = {}) {
  const before = store.frames();
  change();
  const after = store.frames();
  const sent = after.filter(f => !before.some(b => Buffer.from(b).equals(f)));
  assert.equal(sent.length, 1, "一次业务事务须恰好产生一个新事件");
  if (!external)
    assert.equal(Array.from(replicaFieldRoots(sent[0])).length, 0, "统计传输成本时漏算了外置对象");
  return sent[0];
}

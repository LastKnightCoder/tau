// @vitest-environment node
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { completeReplicaMetadataStorage } from "@tau/database-replication/metadata-maintenance";
import {
  planReplicaResourceGc,
  type ReplicaResourceGcScope,
} from "@tau/database-replication/resource-gc";
import {
  decodeReplicaResourceGcMark,
  encodeReplicaResourceGcMark,
  loadReplicaResourceLifecycle,
  publishReplicaResourceGcMark,
  readReplicaResourceLifecycle,
} from "@tau/database-replication/resource-gc-lifecycle";
import { ReplicaStore } from "@tau/database-replication/store";
import { bytesHash, libraryObjectRoot } from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import {
  canonicalJson,
  resourceValueReference,
  type TablePolicy,
} from "@tau/db-schema/replication";
import { CHUNK_BYTES, rootPayload, STORAGE_PROTOCOL } from "@tau/db-schema/sync-protocol";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";

const material = (parts: readonly number[]) => {
  const chunks = parts.map(byte => {
    const bytes = byte === 1 ? new Uint8Array(CHUNK_BYTES).fill(byte) : Uint8Array.of(byte);
    return { size: bytes.length, sha256: bytesHash(bytes) };
  });
  const value = {
    format: STORAGE_PROTOCOL.format,
    version: STORAGE_PROTOCOL.version,
    name: "resource",
    size: chunks.reduce((size, part) => size + part.size, 0),
    chunks,
    rootHash: "",
  };
  value.rootHash = bytesHash(rootPayload(value));
  return value;
};
for (const platform of ["node", "wasm"] as const)
  it(`${platform}全活跃端的正文历史与私有根保护共享分片，试算不猜孤立原件且缺见证不出候选`, async () => {
    const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const left = new ReplicaDriver(),
      right = runtime ? runtime.open() : new ReplicaDriver();
    const sql = `CREATE TABLE resource_blobs(id TEXT PRIMARY KEY NOT NULL,manifest TEXT NOT NULL);
    CREATE TABLE holders(id TEXT PRIMARY KEY NOT NULL,blob_id TEXT REFERENCES resource_blobs(id),label TEXT NOT NULL DEFAULT '');
    CREATE TABLE retained_history(id TEXT PRIMARY KEY NOT NULL,blob_id TEXT REFERENCES resource_blobs(id),retired INTEGER);
    CREATE TABLE private_pins(id TEXT PRIMARY KEY NOT NULL,blob_id TEXT REFERENCES resource_blobs(id))`;
    left.db.exec(sql);
    right.db.exec(sql);
    const manifests = {
      current: material([1]),
      private: material([2]),
      unheld: material([1, 3]),
      history: material([4]),
    };
    for (const value of Object.values(manifests))
      left.db
        .prepare("INSERT INTO resource_blobs VALUES(?,?)")
        .run(value.rootHash, canonicalJson(value));
    left.db
      .prepare("INSERT INTO holders(id,blob_id) VALUES('current',?)")
      .run(manifests.current.rootHash);
    left.db
      .prepare("INSERT INTO retained_history VALUES('old',?,1)")
      .run(manifests.history.rootHash);
    const declared = auditMainReplicationCatalog(readReplicationCatalog(left.db)).policies
      .resource_blobs!;
    const policies: Record<string, TablePolicy> = {
      resource_blobs: declared,
      holders: { identity: "natural" },
      retained_history: { identity: "natural", appendOnly: true },
      private_pins: { scope: "local" },
    };
    const complete = [true, true],
      configuration = { source: "gc-dry-run", epoch: "epoch", actor: "desktop" };
    const local = (driver: Pick<typeof left, "db">, index: number) => ({
      read: () => ({
        complete: complete[index]!,
        roots: (
          driver.db.prepare("SELECT blob_id FROM private_pins").pluck().all() as string[]
        ).map(id => resourceValueReference(`tau-resource:${id}`).target),
      }),
    });
    let a = await ReplicaStore.open(
      left,
      configuration,
      policies,
      undefined,
      undefined,
      standardReplicaCodecs,
      { protocolEpoch: 1, localRoots: local(left, 0) }
    );
    let b = await ReplicaStore.open(
      right,
      { ...configuration, actor: "phone" },
      policies,
      a.checkpoint(),
      undefined,
      standardReplicaCodecs,
      { protocolEpoch: 1, localRoots: local(right, 1) }
    );
    try {
      a.write(() =>
        left.db.prepare("UPDATE holders SET label='incremental' WHERE id='current'").run()
      );
      for (const bytes of a.frames()) expect(await b.receive(bytes)).toBe("known");
      b.reconcile();
      right.db
        .prepare("INSERT INTO private_pins VALUES('private',?)")
        .run(manifests.private.rootHash);
      const records = [
        a.preparePeerWatermark({ schemaRevision: 52, now: 1, publishedSequence: "1" }),
        b.preparePeerWatermark({ schemaRevision: 52, now: 1, publishedSequence: "0" }),
      ];
      for (const store of [a, b]) for (const bytes of records) store.receivePeer(bytes);
      const preserved = [a, b].map(store => ({
        checkpoint: store.checkpoint(),
        rows: store.logicalRows(),
        frames: store.frames(),
        peers: store.peerView(),
        roots: store.retentionRoots("resource_blobs"),
        position: store.peerPosition(),
      }));
      for (const driver of [left, right])
        driver.db.transaction(() => completeReplicaMetadataStorage(driver.db))();
      a.close({ keepDatabase: true });
      b.close({ keepDatabase: true });
      a = await ReplicaStore.open(
        left,
        configuration,
        policies,
        undefined,
        undefined,
        standardReplicaCodecs,
        { protocolEpoch: 1, localRoots: local(left, 0), initialization: "resume" }
      );
      b = await ReplicaStore.open(
        right,
        { ...configuration, actor: "phone" },
        policies,
        undefined,
        undefined,
        standardReplicaCodecs,
        { protocolEpoch: 1, localRoots: local(right, 1), initialization: "resume" }
      );
      expect(
        [a, b].map(store => ({
          checkpoint: store.checkpoint(),
          rows: store.logicalRows(),
          frames: store.frames(),
          peers: store.peerView(),
          roots: store.retentionRoots("resource_blobs"),
          position: store.peerPosition(),
        }))
      ).toEqual(preserved);
      const peers = a.peerView(),
        watermark = peers.devices.find(device => device.current)!.watermark!;
      const scope: ReplicaResourceGcScope = {
        source: configuration.source,
        epoch: configuration.epoch,
        profile: a.profile.hash,
        checkpoint: watermark.checkpoint,
        protocolEpoch: 1,
        schemaRevision: 52,
      };
      const prefix = `${libraryObjectRoot(configuration.source, configuration.epoch)}resources/chunks/`;
      const chunk = (byte: number) =>
        `${prefix}${bytesHash(byte === 1 ? new Uint8Array(CHUNK_BYTES).fill(byte) : Uint8Array.of(byte))}.bin`;
      const names = [1, 2, 3, 4, 5].map(chunk).concat(`${prefix}unidentified-backup.bin`);
      const observations = () =>
        [a, b].map(store => ({
          roots: store.retentionRoots("resource_blobs"),
          position: store.peerPosition(),
        }));
      const materials = () =>
        (function* () {
          for (const row of left.db
            .prepare("SELECT id,manifest FROM resource_blobs ORDER BY id")
            .iterate() as Iterable<{ id: string; manifest: string }>)
            yield { id: row.id, manifest: JSON.parse(row.manifest) };
        })();
      const run = (overrides: Partial<Parameters<typeof planReplicaResourceGc>[0]> = {}) =>
        planReplicaResourceGc({
          scope,
          peers,
          observations: observations(),
          materials: materials(),
          names,
          ...overrides,
        });
      const before = [left.db.serialize(), right.db.serialize()],
        result = run();
      expect(result.blockers).toEqual([]);
      expect(result.complete).toBe(true);
      expect(result.candidates).toEqual([
        { name: chunk(3), sha256: bytesHash(Uint8Array.of(3)), declaredBytes: 1 },
      ]);
      expect(result).toMatchObject({ declaredBytes: 1, retainedObjects: 3, unknownObjects: 2 });
      expect([left.db.serialize(), right.db.serialize()]).toEqual(before);
      const output = resolve("../../output/replica-business/resource-dry-run", randomUUID());
      mkdirSync(output, { recursive: true });
      writeFileSync(join(output, `${platform}-desktop.sqlite`), before[0]!);
      writeFileSync(join(output, `${platform}-phone.sqlite`), before[1]!);
      writeFileSync(join(output, "dry-run.json"), canonicalJson(result));
      writeFileSync(join(output, "inventory.json"), JSON.stringify(names));
      writeFileSync(join(output, "candidate.bin"), Uint8Array.of(3));
      console.info("[resource-dry-run]", output);
      const markBytes = encodeReplicaResourceGcMark(result, randomUUID());
      const markId = bytesHash(markBytes),
        original = chunk(3),
        originalBytes = Uint8Array.of(3);
      expect(Buffer.from(markBytes).toString()).not.toContain(manifests.private.rootHash);
      const verified = decodeReplicaResourceGcMark(markBytes, { ...scope, id: markId });
      expect(verified.mark.horizon).toEqual(watermark.applied);
      expect(() => encodeReplicaResourceGcMark(run({ observations: [] }), randomUUID())).toThrow(
        "REPLICA_RESOURCE_GC_INVALID"
      );
      const changed = Uint8Array.from(markBytes);
      changed[changed.length - 1] ^= 1;
      expect(() => decodeReplicaResourceGcMark(changed, { ...scope, id: markId })).toThrow(
        "REPLICA_RESOURCE_GC_INVALID"
      );
      const invalidUtf8 = Buffer.from(markBytes),
        actorOffset = invalidUtf8.indexOf('"actor":"desktop"') + '"actor":"'.length;
      expect(actorOffset).toBeGreaterThan('"actor":"'.length);
      invalidUtf8[actorOffset] = 0xff;
      expect(() =>
        decodeReplicaResourceGcMark(invalidUtf8, { ...scope, id: bytesHash(invalidUtf8) })
      ).toThrow("REPLICA_RESOURCE_GC_INVALID");
      expect(() =>
        decodeReplicaResourceGcMark(markBytes, { ...scope, epoch: "foreign", id: markId })
      ).toThrow("REPLICA_RESOURCE_GC_INVALID");
      const relay = await startLocalReplicaRelay({
        database: join(output, "lifecycle-provider.sqlite"),
      });
      try {
        const provider = new LoopbackReplicaProvider(relay.url, relay.token),
          check = () => undefined;
        await provider.putImmutable(original, originalBytes);
        expect(
          (await loadReplicaResourceLifecycle(provider, scope, check)).object(
            bytesHash(originalBytes)
          )
        ).toBe(original);
        let loseConfirmation = true;
        const lossy = {
          get: provider.get.bind(provider),
          list: provider.list.bind(provider),
          putImmutable: async (name: string, bytes: Uint8Array) => {
            await provider.putImmutable(name, bytes);
            if (loseConfirmation) {
              loseConfirmation = false;
              throw new Error("lost-confirmation");
            }
          },
        };
        await expect(publishReplicaResourceGcMark(lossy, scope, markBytes, check)).rejects.toThrow(
          "lost-confirmation"
        );
        expect((await publishReplicaResourceGcMark(lossy, scope, markBytes, check)).id).toBe(
          markId
        );
        const lifecycle = await loadReplicaResourceLifecycle(provider, scope, check),
          hash = bytesHash(originalBytes);
        const revived = lifecycle.object(hash);
        expect(lifecycle.retired(original)).toBe(true);
        expect(revived).not.toBe(original);
        expect(run({ names: [revived] }).candidates).toEqual([]);
        expect(run({ names: [original, revived], lifecycle }).candidates).toEqual(
          [
            { name: original, sha256: hash, declaredBytes: 1 },
            { name: revived, sha256: hash, declaredBytes: 1 },
          ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        );
        // 旧删除在重新引用的原件上传后才抵达，新的物理名字仍完整可读。
        await provider.putImmutable(revived, originalBytes);
        await provider.deleteObjects([original]);
        expect(await provider.get(original)).toBeUndefined();
        expect(await provider.get(revived)).toEqual(originalBytes);
        const nextBytes = Buffer.from(
          canonicalJson({
            ...verified.mark,
            scope: { ...scope, profile: "e".repeat(64), schemaRevision: scope.schemaRevision + 1 },
            nonce: randomUUID(),
            objects: [{ ...verified.mark.objects[0], name: revived }],
          })
        );
        const nextId = bytesHash(nextBytes);
        expect(() =>
          readReplicaResourceLifecycle(scope, [{ id: nextId, bytes: nextBytes }])
        ).toThrow("REPLICA_RESOURCE_GC_INVALID");
        await publishReplicaResourceGcMark(provider, scope, nextBytes, check);
        const next = await loadReplicaResourceLifecycle(provider, scope, check),
          newest = next.object(hash);
        expect(newest).not.toBe(revived);
        await provider.putImmutable(newest, originalBytes);
        await provider.deleteObjects([revived, original]);
        expect(await provider.get(newest)).toEqual(originalBytes);
        const materials = [
          { id: nextId, bytes: nextBytes },
          { id: markId, bytes: markBytes },
        ];
        expect(readReplicaResourceLifecycle(scope, materials).object(hash)).toBe(newest);
        expect(readReplicaResourceLifecycle(scope, [...materials].reverse()).digest).toBe(
          next.digest
        );
        const concurrentBytes = Buffer.from(
          canonicalJson({ ...verified.mark, nonce: randomUUID() })
        );
        const concurrentId = bytesHash(concurrentBytes),
          competing = [...materials, { id: concurrentId, bytes: concurrentBytes }];
        const fork = readReplicaResourceLifecycle(scope, competing);
        expect(readReplicaResourceLifecycle(scope, [...competing].reverse()).object(hash)).toBe(
          fork.object(hash)
        );
        expect(fork.sources(hash)).toContain(newest);
        expect(
          await Promise.all(fork.sources(hash).map(name => provider.get(name)))
        ).toContainEqual(originalBytes);
        await expect(
          loadReplicaResourceLifecycle({ ...lossy, get: async () => undefined }, scope, check)
        ).rejects.toThrow("REPLICA_RESOURCE_GC_INVALID");
        writeFileSync(
          join(output, "lifecycle-audit.json"),
          canonicalJson({
            scope,
            original,
            revived,
            newest,
            hash,
            marks: next.marks.map(item => item.id),
          })
        );
      } finally {
        await relay.close();
      }
      expect(run({ observations: observations().slice(0, 1) })).toMatchObject({
        complete: false,
        candidates: [],
      });
      expect(run({ peers: { ...peers, verified: false } })).toMatchObject({
        complete: false,
        candidates: [],
      });
      const late = {
        ...peers,
        devices: peers.devices.map(device =>
          device.actor === "phone"
            ? { ...device, watermark: { ...device.watermark!, applied: { desktop: "1" } } }
            : device
        ),
      };
      expect(run({ peers: late })).toMatchObject({
        complete: false,
        blockers: expect.arrayContaining(["state-not-converged"]),
        candidates: [],
      });
      complete[1] = false;
      expect(run()).toMatchObject({
        complete: false,
        blockers: expect.arrayContaining(["roots-unconfirmed"]),
        candidates: [],
      });
      complete[1] = true;
      const bad = [...materials()];
      bad[0]!.id = "0".repeat(64);
      expect(run({ materials: bad })).toMatchObject({
        complete: false,
        blockers: expect.arrayContaining(["invalid-material"]),
        candidates: [],
      });
      expect(run({ names: [names[0]!, names[0]!] })).toMatchObject({
        complete: false,
        blockers: expect.arrayContaining(["invalid-inventory"]),
        candidates: [],
      });
      expect(() =>
        run({
          names: Array.from(
            { length: 257 },
            (_, index) => `${prefix}${index.toString(16).padStart(64, "0")}.bin`
          ),
        })
      ).toThrow("REPLICA_RESOURCE_GC_CAPACITY");
      expect([left.db.serialize(), right.db.serialize()]).toEqual(before);
    } finally {
      a.close();
      b.close();
    }
  });

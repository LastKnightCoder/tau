// @vitest-environment node
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaResourceGcChannel } from "@tau/database-replication/resource-gc-channel";
import {
  publishReplicaResourceGcControl,
  readReplicaResourceGcControls,
  replicaResourceGcProbeName,
} from "@tau/database-replication/resource-gc-control";
import { replicaLocalResourceGcPlans } from "@tau/database-replication/resource-gc-fence";
import { loadReplicaResourceLifecycle } from "@tau/database-replication/resource-gc-lifecycle";
import {
  inspectReplicaResourceGc,
  inspectReplicaResourceGcCandidates,
  inspectReplicaResourceGcProbe,
  transitionReplicaResourceGc,
} from "@tau/database-replication/resource-gc-participant";
import { ReplicaResourceObjects } from "@tau/database-replication/resource-objects";
import { ReplicaStore } from "@tau/database-replication/store";
import {
  AutomaticReplicaSync,
  bytesHash,
  libraryObjectRoot,
  type ReplicaMaintenanceContext,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import {
  canonicalJson,
  encodeReplicaPeerRecord,
  resourceValueReference,
  type TablePolicy,
} from "@tau/db-schema/replication";
import { rootPayload, STORAGE_PROTOCOL } from "@tau/db-schema/sync-protocol";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";

for (const platform of ["node", "wasm"] as const)
  it(`${platform}全设备探测与隔离确认约束实际删除，离线私有根和迟到引用保全原片与历史`, async () => {
    const directory = resolve("../../output/replica-business/resource-control-round", randomUUID());
    mkdirSync(directory, { recursive: true });
    const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined,
      drivers = [
        new ReplicaDriver({}, join(directory, "a.sqlite")),
        runtime ? runtime.open() : new ReplicaDriver({}, join(directory, "b.sqlite")),
      ];
    const schema =
      "CREATE TABLE resource_blobs(id TEXT PRIMARY KEY NOT NULL,manifest TEXT NOT NULL);CREATE TABLE holders(id TEXT PRIMARY KEY NOT NULL,blob_id TEXT REFERENCES resource_blobs(id),caption TEXT NOT NULL,raw BLOB NOT NULL,tick INTEGER NOT NULL);CREATE TABLE private_pins(id TEXT PRIMARY KEY NOT NULL,blob_id TEXT NOT NULL REFERENCES resource_blobs(id))";
    for (const driver of drivers) driver.db.exec(schema);
    const originals = [
        Uint8Array.of(0, 255, 128, 3, 7),
        Uint8Array.of(8, 255, 0, 128),
        Uint8Array.of(4, 5),
        Uint8Array.of(9, 0, 255),
        Uint8Array.of(6, 0, 128),
        Uint8Array.of(0x83, 0x4, 0x42),
      ],
      manifests = originals.map(bytes => {
        const value = {
          format: STORAGE_PROTOCOL.format,
          version: STORAGE_PROTOCOL.version,
          name: "resource",
          size: bytes.length,
          chunks: [{ size: bytes.length, sha256: bytesHash(bytes) }],
          rootHash: "",
        };
        value.rootHash = bytesHash(rootPayload(value));
        return value;
      });
    const originalFiles = new Map(
      originals.map((bytes, index) => {
        const file = join(directory, `original-${index}.bin`);
        writeFileSync(file, bytes);
        return [bytesHash(bytes), file] as const;
      })
    );
    for (const manifest of manifests)
      drivers[0]!.db
        .prepare("INSERT INTO resource_blobs VALUES(?,?)")
        .run(manifest.rootHash, canonicalJson(manifest));
    drivers[0]!.db
      .prepare("INSERT INTO holders VALUES('baseline',?,'original',x'00FF80',9007199254740991)")
      .run(manifests[2]!.rootHash);
    const declared = auditMainReplicationCatalog(readReplicationCatalog(drivers[0]!.db)).policies
        .resource_blobs!,
      policies: Record<string, TablePolicy> = {
        resource_blobs: declared,
        holders: { identity: "natural" },
        private_pins: { scope: "local" },
      },
      library = { source: "resource-control-round", epoch: "epoch" },
      actors = ["a", "b"];
    const local = {
      read(db: (typeof drivers)[0]["db"]) {
        return {
          complete: true,
          roots: (
            db.prepare("SELECT blob_id FROM private_pins ORDER BY id").pluck().all() as string[]
          ).map(id => resourceValueReference(`tau-resource:${id}`).target),
        };
      },
    };
    const stores: ReplicaStore[] = [];
    stores.push(
      await ReplicaStore.open(
        drivers[0]!,
        { ...library, actor: "a" },
        policies,
        undefined,
        undefined,
        standardReplicaCodecs,
        { protocolEpoch: 1, localRoots: local }
      )
    );
    stores.push(
      await ReplicaStore.open(
        drivers[1]!,
        { ...library, actor: "b" },
        policies,
        stores[0]!.checkpoint(),
        undefined,
        standardReplicaCodecs,
        { protocolEpoch: 1, localRoots: local }
      )
    );
    const relay = await startLocalReplicaRelay({ database: join(directory, "provider.sqlite") }),
      actual = new LoopbackReplicaProvider(relay.url, relay.token),
      writes: string[] = [],
      deletions: string[][] = [];
    let loseDeletion = false,
      capacityFault = false;
    const provider: ReplicaObjectProvider = {
      get: actual.get.bind(actual),
      async list(prefix, after) {
        if (capacityFault && prefix.endsWith("/resources/gc/probes/"))
          throw new Error("REPLICA_RESOURCE_GC_CAPACITY: control budget");
        return actual.list(prefix, after);
      },
      async putImmutable(name, bytes) {
        writes.push(name);
        await actual.putImmutable(name, bytes);
      },
      async deleteObjects(names) {
        const number = deletions.length,
          cloud = new Database(join(directory, "provider.sqlite"), {
            readonly: true,
            fileMustExist: true,
          });
        try {
          writeFileSync(join(directory, `sweep-${number}-provider.sqlite`), cloud.serialize());
        } finally {
          cloud.close();
        }
        for (const [index, store] of stores.entries())
          writeFileSync(
            join(directory, `sweep-${number}-${index}.sqlite`),
            store.driver.db.serialize()
          );
        deletions.push([...names]);
        const result = await actual.deleteObjects(names);
        if (loseDeletion) {
          loseDeletion = false;
          throw new Error("lost-delete-confirmation");
        }
        return result;
      },
    };
    const scope = () => ({
        ...library,
        profile: stores[0]!.profile.hash,
        checkpoint: stores[0]!.publicationCheckpointSource().header.id,
        protocolEpoch: 1,
        schemaRevision: 52,
      }),
      context = (index: number): ReplicaMaintenanceContext => ({
        generation: 0,
        dataRoot: libraryObjectRoot(library.source, library.epoch),
        eventRoots: [],
        check() {
          if (!stores[index]!.driver.db.open) throw new Error("closed");
        },
        peers: async () => stores[index]!.peerView(),
      });
    const channels: ReplicaResourceGcChannel[] = [];
    const client = (index: number) => {
      const store = stores[index]!,
        s = scope(),
        objects = new ReplicaResourceObjects(
          s,
          provider,
          () => store.resourceCollectionHeld(),
          () => replicaLocalResourceGcPlans(store.driver.db, s)
        );
      return new ReplicaResourceGcChannel(
        provider,
        {
          scope: s,
          actor: actors[index]!,
          local: () => replicaLocalResourceGcPlans(store.driver.db, s),
          probe: async bytes => inspectReplicaResourceGcProbe(store, bytes, 52),
          async participate(request) {
            const inspection = inspectReplicaResourceGc(store, request.plan, 52);
            return {
              inspection,
              valid: true,
              transition:
                request.action === "inspect"
                  ? { applied: false }
                  : transitionReplicaResourceGc(store, request, 52),
            };
          },
          quarantineBytes: (mark, check) =>
            objects.quarantine(
              mark,
              async (part, bytes) => {
                writeFileSync(join(directory, `quarantine-${index}-${part.sha256}`), bytes);
              },
              check
            ),
          async prepareRelease(inspection, check) {
            await objects.refresh(check);
            return objects.prepareGcRelease(
              inspection,
              async part => {
                const preserved = join(directory, `quarantine-${index}-${part.sha256}`);
                if (existsSync(preserved)) return readFileSync(preserved);
                const file = originalFiles.get(part.sha256);
                return file ? readFileSync(file) : undefined;
              },
              check
            );
          },
          candidates: async (names, lifecycle) =>
            inspectReplicaResourceGcCandidates(store, names, lifecycle, 52),
        },
        0
      );
    };
    const run = async (index: number) => channels[index]!.run(context(index));
    const settle = () => {
      const packets = stores.map(store =>
        store.preparePeerWatermark({
          schemaRevision: 52,
          publishedSequence: store.peerPosition().localSequence,
          now: 1,
        })
      );
      for (const store of stores) for (const bytes of packets) store.receivePeer(bytes);
    };
    const transfer = async () => {
      for (const bytes of stores[1]!.frames())
        expect(await stores[0]!.receive(bytes)).toBe("known");
      stores[0]!.reconcile();
      settle();
    };
    try {
      channels.push(client(0), client(1));
      settle();
      const names = manifests.map(
        manifest =>
          `${libraryObjectRoot(library.source, library.epoch)}resources/chunks/${manifest.chunks[0]!.sha256}.bin`
      );
      for (let i = 0; i < names.length; i++) await actual.putImmutable(names[i]!, originals[i]!);
      const stale = await channels[0].begin(context(0), "dry-run", [names[0]]);
      for (const peer of [0, 1, 0]) await run(peer);
      expect(channels[0].status.find(item => item.id === stale.id)?.phase).toBe("dry-run");
      // 已确认的退役依据变化，即使活动成员没变，旧试算也不能再执行。
      const removeOfflineActor = (actor: string) => {
        const base = stores[0].peerView().devices.find(device => device.current)?.watermark;
        if (!base) throw new Error("本机水位缺失");
        const bytes = encodeReplicaPeerRecord({ ...base, actor, issuer: actor });
        for (const store of stores) store.receivePeer(bytes);
        const removal = stores[0].retirePeer(actor);
        for (const store of stores) {
          store.receivePeer(removal);
          expect(store.peerView().verified).toBe(true);
          expect(
            store
              .peerView()
              .devices.filter(device => device.state === "active")
              .map(device => device.actor)
          ).toEqual(stale.value.actors);
        }
      };
      removeOfflineActor("former");
      await expect(channels[0].execute(context(0), stale.id)).rejects.toThrow(
        "REPLICA_RESOURCE_GC_WAITING"
      );
      expect(await actual.get(names[0])).toEqual(originals[0]);
      const before = stores.map(store => store.driver.db.serialize());
      const dry = await channels[0]!.begin(context(0), "dry-run", [names[0]!]);
      await expect(channels[0]!.execute(context(0), dry.id)).rejects.toThrow(
        "REPLICA_RESOURCE_GC_INVALID"
      );
      await run(0);
      await run(1);
      await run(0);
      expect(channels[0]!.status.find(item => item.id === dry.id)?.phase).toBe("dry-run");
      expect(deletions).toEqual([]);
      expect(stores.map(store => store.driver.db.serialize())).toEqual(before);
      const veto = await channels[0]!.execute(context(0), dry.id);
      expect(veto.value.objects).toEqual(dry.value.objects);
      await expect(channels[0]!.execute(context(0), veto.id)).rejects.toThrow(
        "REPLICA_RESOURCE_GC_INVALID"
      );
      await run(0);
      await run(0);
      expect(deletions).toEqual([]);
      stores[1]!.driver.db
        .prepare("INSERT INTO private_pins VALUES('offline-draft',?)")
        .run(manifests[0]!.rootHash);
      await run(1);
      await run(0);
      expect(channels[0]!.status.find(item => item.id === veto.id)?.phase).toBe("aborted");
      expect(
        (await loadReplicaResourceLifecycle(provider, scope(), () => undefined)).marks
      ).toEqual([]);
      stores[1]!.driver.db.exec("DELETE FROM private_pins");
      const cancelled = await channels[0]!.begin(context(0), "execute", [names[0]!]);
      await run(0);
      await run(1);
      await run(0);
      await run(0);
      expect(stores[0]!.resourceCollectionHeld()).toBe(true);
      expect(stores[1]!.resourceCollectionHeld()).toBe(false);
      expect(deletions).toEqual([]);
      await run(1);
      await run(0);
      expect(stores[1]!.resourceCollectionHeld()).toBe(true);
      stores[1]!.write(db =>
        db
          .prepare(
            "INSERT INTO holders VALUES('late-before-confirm',?,'during quarantine',x'80FF00',9007199254740990)"
          )
          .run(manifests[0]!.rootHash)
      );
      await run(1);
      await run(0);
      await run(1);
      expect(deletions).toEqual([]);
      expect(stores.every(store => !store.resourceCollectionHeld())).toBe(true);
      expect(channels[0]!.status.find(item => item.id === cancelled.id)?.phase).toBe("aborted");
      const firstLifecycle = await loadReplicaResourceLifecycle(provider, scope(), () => undefined),
        firstName = firstLifecycle.object(manifests[0]!.chunks[0]!.sha256);
      expect(await actual.get(firstName)).toEqual(originals[0]);
      await transfer();
      const held = await channels[0].begin(context(0), "execute", [names[1]]);
      for (const peer of [0, 1, 0, 0, 1, 0, 1]) await run(peer);
      expect(stores.every(store => store.resourceCollectionHeld())).toBe(true);
      removeOfflineActor("another");
      for (const peer of [0, 1, 0, 1]) await run(peer);
      expect(deletions).toEqual([]);
      expect(await actual.get(names[1])).toEqual(originals[1]);
      expect(channels[0].status.find(item => item.id === held.id)?.phase).toBe("aborted");
      expect(stores.every(store => !store.resourceCollectionHeld())).toBe(true);
      const issuer = channels[0];
      const finalRound = await issuer.begin(context(0), "execute", [names[1]]);
      for (const peer of [0, 1, 0, 0, 1, 0, 1]) await run(peer);
      const current = context(0);
      let cancelledAtConfirmation = false;
      await issuer.run({
        ...current,
        async peers() {
          const view = await current.peers();
          if (
            issuer.status.some(item => item.id === finalRound.id && item.phase === "quarantine")
          ) {
            await issuer.cancel(finalRound.id, current.check);
            cancelledAtConfirmation = true;
          }
          return view;
        },
      });
      expect(cancelledAtConfirmation).toBe(true);
      expect(deletions).toEqual([]);
      for (const peer of [0, 1, 0, 1]) await run(peer);
      expect(await actual.get(names[1])).toEqual(originals[1]);
      expect(issuer.status.find(item => item.id === finalRound.id)?.phase).toBe("aborted");
      expect(stores.every(store => !store.resourceCollectionHeld())).toBe(true);
      const manual = await channels[0]!.begin(context(0), "execute", [names[1]!]);
      await run(0);
      await run(1);
      await run(0);
      await run(0);
      expect(stores[0]!.resourceCollectionHeld()).toBe(true);
      await channels[1]!.cancel(manual.id, context(1).check);
      expect(channels[1]!.status.find(plan => plan.id === manual.id)?.phase).toBe("aborted");
      await run(0);
      await run(1);
      expect(stores.every(store => !store.resourceCollectionHeld())).toBe(true);
      expect(deletions).toEqual([]);
      // 中止原件仍可通过全新一轮确认回收，物理名字继续永久退役。
      const execution = await channels[0]!.begin(context(0), "execute", [names[1]!]);
      await run(0);
      await run(1);
      await run(0);
      // 源端真实COMMIT失败时，已观察计划不能变成已持有回执。
      stores[0]!.driver.db.exec(
        "CREATE TEMP TABLE gc_parent(id INTEGER PRIMARY KEY);CREATE TEMP TABLE gc_child(id INTEGER REFERENCES gc_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER gc_commit_fail AFTER DELETE ON main.replica_resource_gc_releases WHEN OLD.phase='observed' BEGIN INSERT INTO gc_child VALUES(999);END"
      );
      await expect(run(0)).rejects.toThrow();
      expect(stores[0]!.resourceCollectionHeld()).toBe(false);
      expect(deletions).toEqual([]);
      stores[0]!.driver.db.exec("DROP TRIGGER gc_commit_fail");
      await run(0);
      await run(1);
      await run(0);
      expect(stores.every(store => store.resourceCollectionHeld())).toBe(true);
      // 重新建立控制器只读耐久参与状态，不重复生成计划或解除屏障。
      channels[1] = client(1);
      await run(1);
      const retiring = manifests[1]!.chunks[0]!.sha256;
      originalFiles.delete(retiring);
      for (const index of [0, 1])
        expect(readFileSync(join(directory, `quarantine-${index}-${retiring}`))).toEqual(
          Buffer.from(originals[1]!)
        );
      loseDeletion = true;
      await expect(run(0)).rejects.toThrow("lost-delete-confirmation");
      expect(await actual.get(names[1]!)).toBeUndefined();
      expect(stores.every(store => store.resourceCollectionHeld())).toBe(true);
      stores[1]!.write(db =>
        db
          .prepare(
            "INSERT INTO holders VALUES('late-after-delete',?,'after deletion before receipt',x'FF0080',9007199254740989)"
          )
          .run(manifests[1]!.rootHash)
      );
      await run(0);
      await run(1);
      expect(channels[0]!.status.find(item => item.id === execution.id)?.phase).toBe("done");
      expect(stores.every(store => !store.resourceCollectionHeld())).toBe(true);
      const finalLifecycle = await loadReplicaResourceLifecycle(provider, scope(), () => undefined),
        secondName = finalLifecycle.object(manifests[1]!.chunks[0]!.sha256);
      expect(await actual.get(secondName)).toEqual(originals[1]);
      await actual.deleteObjects([names[0]!, names[1]!]);
      expect(await actual.get(firstName)).toEqual(originals[0]);
      expect(await actual.get(secondName)).toEqual(originals[1]);
      await transfer();
      const frames = stores[1]!.frames();
      expect(frames).toHaveLength(2);
      expect(stores[0]!.frames()).toEqual(frames);
      const orphan = await channels[0]!.begin(context(0), "execute", [names[3]!]);
      await run(0);
      await run(1);
      await run(0);
      await run(0);
      expect(stores[0]!.resourceCollectionHeld()).toBe(true);
      await actual.deleteObjects([replicaResourceGcProbeName(scope(), orphan.id)]);
      await run(0);
      await run(1);
      expect(stores.every(store => !store.resourceCollectionHeld())).toBe(true);
      const automatic = stores.map(
        (store, index) =>
          new AutomaticReplicaSync(
            store,
            provider,
            52,
            60000,
            undefined,
            undefined,
            undefined,
            undefined,
            context => channels[index]!.run(context)
          )
      );
      let automaticProbe: string;
      try {
        await automatic[0]!.start();
        await automatic[1]!.start();
        automaticProbe = (
          await automatic[0]!.maintain(context =>
            channels[0]!.begin(context, "execute", [names[3]!])
          )
        ).id;
        for (
          let round = 0;
          round < 12 &&
          channels[0]!.status.find(item => item.id === automaticProbe)?.phase !== "done";
          round++
        ) {
          await automatic[0]!.flush();
          await automatic[1]!.flush();
        }
        expect(channels[0]!.status.find(item => item.id === automaticProbe)?.phase).toBe("done");
        expect(stores.every(store => !store.resourceCollectionHeld())).toBe(true);
        expect(await actual.get(names[3]!)).toBeUndefined();

        // 提供方有删除接口，但账号只能读写。两端都必须解除隔离，后续同步不能再次尝试删除。
        const remove = provider.deleteObjects;
        let attempts = 0;
        provider.deleteObjects = async () => {
          attempts++;
          throw Object.assign(new Error("AccessDenied"), { status: 403 });
        };
        try {
          const denied = await automatic[0]!.maintain(context =>
            channels[0]!.begin(context, "execute", [names[5]!])
          );
          for (let round = 0; round < 12 && !attempts; round++) {
            for (const sync of automatic) await sync.flush();
          }
          for (const sync of automatic) await sync.flush();
          for (const [index, sync] of automatic.entries()) {
            expect(channels[index]!.status.find(plan => plan.id === denied.id)?.phase).toBe(
              "aborted"
            );
            expect(stores[index]!.resourceCollectionHeld()).toBe(false);
            expect(sync.status).toMatchObject({ phase: "idle", deleteForbidden: true });
          }
          expect(attempts).toBe(1);
          expect(await actual.get(names[5]!)).toEqual(originals[5]);
        } finally {
          provider.deleteObjects = remove;
        }
      } finally {
        for (const sync of automatic) await sync.stop();
      }
      let payloads = stores[1]!.driver.db
        .prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id")
        .all();
      for (let index = 0; index < stores.length; index++) {
        const image = stores[index]!.driver.db.serialize();
        stores[index]!.close();
        drivers[index] =
          index === 1 && runtime
            ? runtime.open(image)
            : new ReplicaDriver({}, join(directory, index === 0 ? "a.sqlite" : "b.sqlite"));
        stores[index] = await ReplicaStore.open(
          drivers[index]!,
          { ...library, actor: actors[index]! },
          policies,
          undefined,
          undefined,
          standardReplicaCodecs,
          { protocolEpoch: 1, localRoots: local }
        );
        channels[index] = client(index);
      }
      const putCount = writes.length;
      await run(0);
      await run(1);
      expect(writes.length).toBe(putCount);
      const coldPuts = writes.length - putCount;
      expect(stores.every(store => !store.resourceCollectionHeld())).toBe(true);
      const unavailable = await channels[0]!.begin(context(0), "execute", [names[5]!]);
      for (const peer of [0, 1, 0, 0, 1]) await run(peer);
      expect(stores.every(store => store.resourceCollectionHeld())).toBe(true);
      const deleteObjects = provider.deleteObjects!;
      if (platform === "node") delete provider.deleteObjects;
      else
        provider.deleteObjects = async () => {
          throw new Error("REPLICA_DELETE_UNSUPPORTED");
        };
      try {
        for (
          let round = 0;
          round < 5 && stores.some(store => store.resourceCollectionHeld());
          round++
        ) {
          await run(0);
          await run(1);
        }
        expect(stores.every(store => !store.resourceCollectionHeld())).toBe(true);
        expect(channels[0]!.status.find(plan => plan.id === unavailable.id)?.phase).toBe("aborted");
        expect(await actual.get(names[5]!)).toEqual(originals[5]);
      } finally {
        provider.deleteObjects = deleteObjects;
      }
      const mixed = await channels[0]!.begin(context(0), "execute", [names[5]!]);
      for (const peer of [0, 1, 0, 0, 1, 0]) await run(peer);
      const mixedMark = (
        await loadReplicaResourceLifecycle(provider, scope(), () => {})
      ).marks.find(plan => plan.mark.nonce === mixed.id)!;
      const mixedRound = (
        await readReplicaResourceGcControls(provider, scope(), mixedMark.id, () => {})
      ).find(record => record.value.kind === "quarantine")!;
      const legacy = mixedMark.mark.participants.find(member => member.actor === actors[1])!;
      await publishReplicaResourceGcControl(
        provider,
        scope(),
        {
          format: "tau-replica-resource-gc",
          version: 1,
          kind: "reply",
          subject: mixedRound.id,
          phase: "confirm",
          actor: legacy.actor,
          roots: legacy.roots,
          ready: true,
          position: stores[1]!.peerPosition(),
        },
        () => {}
      );
      await run(0);
      await run(1);
      await run(0);
      expect(channels[0]!.status.find(plan => plan.id === mixed.id)?.phase).toBe("aborted");
      expect(stores.every(store => !store.resourceCollectionHeld())).toBe(true);
      expect(await actual.get(names[5]!)).toEqual(originals[5]);
      const damaged = await channels[0]!.begin(context(0), "execute", [names[4]!]);
      await run(0);
      await run(1);
      await run(0);
      await run(0);
      await run(1);
      expect(stores.every(store => store.resourceCollectionHeld())).toBe(true);
      const bad = Buffer.from(canonicalJson({ format: "damaged" })),
        badName = replicaResourceGcProbeName(scope(), bytesHash(bad));
      const retirement = stores[0]!.retirePeer("b");
      for (const store of stores) store.receivePeer(retirement);
      const replacement = {
        format: "tau-replica-actor-replacement" as const,
        version: 1 as const,
        sourceId: library.source,
        generation: "gc-retirement",
        epoch: library.epoch,
        previousActor: "b",
        actor: "c",
        retirement: bytesHash(retirement),
        id: randomUUID(),
        phase: "pending" as const,
      };
      expect(
        stores[1]!.replaceActor({
          intent: replacement,
          expected: stores[1]!.driver.stamp(),
          generation: replacement.generation,
        })
      ).toBe("applied");
      actors[1] = "c";
      channels[1] = client(1);
      await run(1);
      expect(stores[1]!.resourceCollectionHeld()).toBe(false);
      expect(stores[0]!.resourceCollectionHeld()).toBe(true);
      await actual.putImmutable(badName, bad);
      capacityFault = platform === "wasm";
      const deletesBefore = deletions.length;
      const controlError = capacityFault
        ? "REPLICA_RESOURCE_GC_CAPACITY"
        : "REPLICA_RESOURCE_GC_INVALID";
      await expect(run(0)).rejects.toThrow(controlError);
      await expect(run(1)).rejects.toThrow(controlError);
      expect(stores.every(store => !store.resourceCollectionHeld())).toBe(true);
      expect(deletions.length).toBe(deletesBefore);
      expect(await actual.get(badName)).toEqual(Uint8Array.from(bad));
      expect(
        stores[1]!.driver.db
          .prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id")
          .all()
      ).toEqual(payloads);
      stores[1]!.write(db =>
        db
          .prepare(
            "UPDATE holders SET caption='continues after damaged control' WHERE id='late-after-delete'"
          )
          .run()
      );
      const resumed = stores.map(
        (store, index) =>
          new AutomaticReplicaSync(
            store,
            provider,
            52,
            60000,
            undefined,
            undefined,
            undefined,
            undefined,
            ctx => channels[index]!.run(ctx)
          )
      );
      try {
        await resumed[0]!.start();
        await resumed[1]!.start();
        await resumed[0]!.flush();
        expect(resumed.every(sync => sync.status.phase === "idle")).toBe(true);
      } finally {
        for (const sync of resumed) await sync.stop();
      }
      const updated = stores[1]!.driver.db
        .prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id")
        .all();
      expect(updated.slice(0, payloads.length)).toEqual(payloads);
      payloads = updated;
      expect(stores[0]!.frames()).toEqual(stores[1]!.frames());
      for (const [index, store] of stores.entries()) {
        expect(store.driver.db.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(store.driver.db.pragma("foreign_key_check")).toEqual([]);
        writeFileSync(
          join(directory, index === 0 ? "desktop-final.sqlite" : "phone-final.sqlite"),
          store.driver.db.serialize()
        );
      }
      expect(deletions).toEqual([[names[1]], [names[1]], [names[3]]]);
      writeFileSync(
        join(directory, "audit.json"),
        canonicalJson({
          platform,
          library,
          probes: [
            dry.id,
            veto.id,
            cancelled.id,
            manual.id,
            execution.id,
            automaticProbe,
            damaged.id,
          ],
          missingProbe: orphan.id,
          damagedObject: badName,
          names,
          current: [firstName, secondName, names[2]],
          deletions,
          coldPuts,
          events: payloads,
          resources: originals.map(bytes => ({
            sha256: bytesHash(bytes),
            hex: Buffer.from(bytes).toString("hex"),
          })),
          status: channels.map(channel => channel.status),
        })
      );
      console.info("[resource-control-round]", directory);
    } finally {
      for (const store of stores) if (store.driver.db.open) store.close();
      await relay.close();
    }
  });

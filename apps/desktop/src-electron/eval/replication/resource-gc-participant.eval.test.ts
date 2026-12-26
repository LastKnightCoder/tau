// @vitest-environment node
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { PlannedReplicaEndpoint } from "@tau/database-replication/planned-endpoint";
import { planReplicaResourceGc } from "@tau/database-replication/resource-gc";
import {
  encodeReplicaResourceGcMark,
  publishReplicaResourceGcMark,
} from "@tau/database-replication/resource-gc-lifecycle";
import {
  inspectReplicaResourceGc,
  transitionReplicaResourceGc,
  type ReplicaResourceGcRequest,
} from "@tau/database-replication/resource-gc-participant";
import { ReplicaResourceObjects } from "@tau/database-replication/resource-objects";
import { ReplicaStore } from "@tau/database-replication/store";
import { bytesHash, libraryObjectRoot } from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { canonicalJson, type TablePolicy } from "@tau/db-schema/replication";
import { rootPayload, STORAGE_PROTOCOL } from "@tau/db-schema/sync-protocol";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";

for (const platform of ["node", "wasm"] as const)
  it(`${platform}参与保留编辑原包，新引用先迁至新名字，陈旧与失败提交不能释放`, async () => {
    const directory = resolve("../../output/replica-business/resource-participation", randomUUID());
    mkdirSync(directory, { recursive: true });
    const driver = new ReplicaDriver({}, join(directory, "source.sqlite")),
      bytes = Uint8Array.of(0, 255, 128, 3, 7),
      hash = bytesHash(bytes);
    driver.db.exec(
      "CREATE TABLE resource_blobs(id TEXT PRIMARY KEY NOT NULL,manifest TEXT NOT NULL);CREATE TABLE holders(id TEXT PRIMARY KEY NOT NULL,blob_id TEXT REFERENCES resource_blobs(id),label TEXT NOT NULL DEFAULT '')"
    );
    const manifest = {
      format: STORAGE_PROTOCOL.format,
      version: STORAGE_PROTOCOL.version,
      name: "resource",
      size: bytes.length,
      chunks: [{ size: bytes.length, sha256: hash }],
      rootHash: "",
    };
    manifest.rootHash = bytesHash(rootPayload(manifest));
    driver.db
      .prepare("INSERT INTO resource_blobs VALUES(?,?)")
      .run(manifest.rootHash, canonicalJson(manifest));
    driver.db.prepare("INSERT INTO holders(id,label) VALUES('local','before')").run();
    const declared = auditMainReplicationCatalog(readReplicationCatalog(driver.db)).policies
        .resource_blobs!,
      policies: Record<string, TablePolicy> = {
        resource_blobs: declared,
        holders: { identity: "natural" },
      },
      configuration = { source: "resource-participant", epoch: "epoch", actor: platform };
    let complete = true,
      changeBeforeTransition = false,
      closedProofs = 0,
      openedProofs = 0;
    const local = { read: () => ({ complete, roots: [] }) },
      options = { protocolEpoch: 1, localRoots: local };
    const store = await ReplicaStore.open(
        driver,
        configuration,
        policies,
        undefined,
        undefined,
        standardReplicaCodecs,
        options
      ),
      runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const planned = runtime
      ? new PlannedReplicaEndpoint(
          {
            check() {},
            createDriver: image => runtime.open(image),
            async request(input) {
              if (input.command === "stamp") return { token: driver.stamp() };
              if (input.command === "snapshot")
                return { token: driver.stamp(), image: driver.db.serialize().toString("base64") };
              throw new Error("普通变化集不得安装回收状态");
            },
            async retention(expected) {
              openedProofs++;
              return {
                local,
                valid: async () => complete && driver.stamp() === expected,
                close: async () => {
                  closedProofs++;
                },
                async transition(input) {
                  if (changeBeforeTransition) {
                    changeBeforeTransition = false;
                    store.write(() =>
                      driver.db.prepare("UPDATE holders SET label='changed-during-lease'").run()
                    );
                  }
                  if (driver.stamp() !== expected) return { applied: false };
                  const current = inspectReplicaResourceGc(store, input.plan, 52);
                  return transitionReplicaResourceGc(
                    store,
                    {
                      ...input,
                      verified: { roots: input.roots, resources: current.resourcesDigest },
                    },
                    52
                  );
                },
              };
            },
          },
          configuration,
          policies,
          standardReplicaCodecs,
          options
        )
      : undefined;
    const relay = await startLocalReplicaRelay({ database: join(directory, "provider.sqlite") });
    try {
      await planned?.initialize();
      const peerBytes = store.preparePeerWatermark({
        schemaRevision: 52,
        now: 1,
        publishedSequence: "0",
      });
      store.receivePeer(peerBytes);
      const scope = {
          ...configuration,
          profile: store.profile.hash,
          checkpoint: store.publicationCheckpointSource().header.id,
          protocolEpoch: 1,
          schemaRevision: 52,
        },
        name = `${libraryObjectRoot(scope.source, scope.epoch)}resources/chunks/${hash}.bin`,
        dry = planReplicaResourceGc({
          scope,
          peers: store.peerView(),
          observations: [
            { roots: store.retentionRoots("resource_blobs"), position: store.peerPosition() },
          ],
          materials: [{ id: manifest.rootHash, manifest }],
          names: [name],
        }),
        plan = encodeReplicaResourceGcMark(dry, randomUUID());
      const call = async (request: Omit<ReplicaResourceGcRequest, "plan">) => {
        const input = { ...request, plan };
        if (planned) return planned.resourceGcParticipation(input, 52);
        const inspection = inspectReplicaResourceGc(store, plan, 52);
        return {
          inspection,
          valid: true,
          transition:
            request.action === "inspect"
              ? { applied: false as const }
              : transitionReplicaResourceGc(store, input, 52),
        };
      };
      const before = driver.db.serialize(),
        inspection = await call({ action: "inspect" });
      expect(inspection).toMatchObject({
        valid: true,
        inspection: { ready: true, initial: true, phase: "absent", resources: [] },
      });
      expect(driver.db.serialize()).toEqual(before);
      complete = false;
      expect((await call({ action: "hold" })).transition.applied).toBe(false);
      expect((await call({ action: "remember" })).transition).toMatchObject({
        applied: true,
        held: false,
        phase: "observed",
      });
      complete = true;
      expect((await call({ action: "hold" })).transition).toMatchObject({
        applied: true,
        held: true,
        phase: "held",
      });
      const previous = (await call({ action: "inspect" })).inspection;
      store.write(() =>
        driver.db
          .prepare("UPDATE holders SET blob_id=?,label='new local reference' WHERE id='local'")
          .run(manifest.rootHash)
      );
      const current = (await call({ action: "inspect" })).inspection;
      expect(current.ready).toBe(false);
      expect(current.resources).toHaveLength(1);
      expect(current.resources[0]?.name).not.toBe(name);
      expect(
        (
          await call({
            action: "release",
            verified: { roots: previous.roots, resources: previous.resourcesDigest },
          })
        ).transition.applied
      ).toBe(false);
      const provider = new LoopbackReplicaProvider(relay.url, relay.token),
        check = () => undefined;
      await publishReplicaResourceGcMark(provider, scope, plan, check);
      const objects = new ReplicaResourceObjects(scope, provider, () => true);
      await objects.refresh(check);
      expect(
        await objects.publish({ sha256: hash, size: bytes.length }, bytes, check)
      ).toMatchObject({ available: false, uploaded: false });
      expect(await objects.prepareGcRelease(current, async () => undefined, check)).toBe(false);
      expect(store.resourceCollectionHeld()).toBe(true);
      expect(await objects.prepareGcRelease(current, async () => bytes, check)).toBe(true);
      expect(await provider.get(current.resources[0]!.name)).toEqual(bytes);
      const verified = { roots: current.roots, resources: current.resourcesDigest };
      if (planned) {
        changeBeforeTransition = true;
        expect((await call({ action: "release", verified })).transition.applied).toBe(false);
      }
      const fresh = (await call({ action: "inspect" })).inspection;
      expect(await objects.prepareGcRelease(fresh, async () => bytes, check)).toBe(true);
      const release = {
        action: "release" as const,
        verified: { roots: fresh.roots, resources: fresh.resourcesDigest },
      };
      const retainedFrames = store.frames();
      // 延迟外键在COMMIT时失败，控制状态和原包必须同原样保留。
      driver.db.exec(
        "CREATE TEMP TABLE gc_parent(id INTEGER PRIMARY KEY);CREATE TEMP TABLE gc_child(id INTEGER REFERENCES gc_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER gc_commit_fail AFTER INSERT ON main.replica_resource_gc_releases BEGIN INSERT INTO gc_child VALUES(999);END"
      );
      await expect(call(release)).rejects.toThrow();
      expect(store.resourceCollectionHeld()).toBe(true);
      expect(store.frames()).toEqual(retainedFrames);
      driver.db.exec("DROP TRIGGER gc_commit_fail");
      const final = (await call({ action: "inspect" })).inspection;
      expect(
        (
          await call({
            action: "release",
            verified: { roots: final.roots, resources: final.resourcesDigest },
          })
        ).transition
      ).toMatchObject({ applied: true, held: false, phase: "released" });
      expect((await call({ action: "remember" })).transition).toMatchObject({
        phase: "released",
        held: false,
      });
      expect((await call({ action: "hold" })).transition.applied).toBe(false);
      await provider.deleteObjects([name]);
      expect(await provider.get(current.resources[0]!.name)).toEqual(bytes);
      expect(driver.db.prepare("PRAGMA integrity_check").pluck().get()).toBe("ok");
      expect(driver.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      writeFileSync(join(directory, "plan.json"), plan);
      writeFileSync(join(directory, "resource.bin"), bytes);
      writeFileSync(
        join(directory, "audit.json"),
        canonicalJson({
          platform,
          configuration,
          current,
          final,
          frames: store.frames().map(bytes => bytesHash(bytes)),
          openedProofs,
          closedProofs,
        })
      );
      expect(closedProofs).toBe(openedProofs);
      console.info("[resource-participation]", directory);
    } finally {
      await planned?.close();
      store.close();
      await relay.close();
    }
  });

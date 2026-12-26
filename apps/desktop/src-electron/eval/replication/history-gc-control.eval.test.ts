// @vitest-environment node
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import { ReplicaFactGcChannel } from "@tau/database-replication/fact-gc-channel";
import {
  factGcControlRoot,
  readReplicaFactGcControls,
} from "@tau/database-replication/fact-gc-control";
import { decodeReplicaFactGcMark } from "@tau/database-replication/fact-gc-mark";
import {
  ReplicaHistoryGcEndpoint,
  replicaHistoryGcPorts,
} from "@tau/database-replication/main/history-gc-endpoint";
import {
  admitReplicaHistoryGcPublication,
  deferReplicaHistoryGcApply,
  prepareReplicaHistoryGcApply,
} from "@tau/database-replication/main/history-gc-exchange";
import {
  inspectReplicaHistoryGc,
  transitionReplicaHistoryGc,
} from "@tau/database-replication/main/history-gc-participant";
import { historyReplicaProjection } from "@tau/database-replication/main/history-projection";
import { replicaLocalFactGcPlans } from "@tau/database-replication/resource-gc-fence";
import { ReplicaStore } from "@tau/database-replication/store";
import {
  AutomaticReplicaSync,
  bytesHash,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { canonicalJson, encodeReplicaPeerRecord } from "@tau/db-schema/replication";
import readHistory from "@tau/db-schema/src/history-archive/read.sql?raw";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import { historyGcPolicies, historyGcSql, seedHistoryGc } from "./history-gc-fixture";
import { verifyHistoryGcRetirement } from "./history-gc-retirement";

for (const backend of ["node", "wasm"] as const)
  it(`${backend}事实整理完整轮次保留私有根，隔离确认可中止，提交后丢确认不重复删除或发布`, async () => {
    const directory = resolve("../../output/replica-business/history-gc-control", randomUUID());
    mkdirSync(directory, { recursive: true });
    const runtime = backend === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const drivers = [
      runtime ? runtime.open() : new ReplicaDriver(),
      runtime ? runtime.open() : new ReplicaDriver(),
    ];
    const policies = {
      ...historyGcPolicies,
      private_roots: { scope: "local" as const },
      history_holders: { identity: "natural" as const },
      guard_parent: { scope: "local" as const },
      guard_child: { scope: "local" as const },
    };
    for (const driver of drivers)
      driver.db.exec(
        historyGcSql +
          "CREATE TABLE private_roots(id TEXT PRIMARY KEY NOT NULL,version_id TEXT NOT NULL REFERENCES content_history_versions(id));CREATE TABLE history_holders(id TEXT PRIMARY KEY NOT NULL,version_id TEXT NOT NULL REFERENCES content_history_versions(id));CREATE TABLE guard_parent(id INTEGER PRIMARY KEY);CREATE TABLE guard_child(id INTEGER REFERENCES guard_parent(id) DEFERRABLE INITIALLY DEFERRED)"
      );
    const states = seedHistoryGc(drivers[0]!.db),
      id = (key: string) => canonicalJson(["document", key]);
    const rootContributor = {
      read: () => ({ complete: true, roots: [] }),
      facts: (db: (typeof drivers)[0]["db"], handler: string) => ({
        complete: handler === "history-payload@1",
        identities: db
          .prepare("SELECT version_id FROM private_roots ORDER BY id")
          .pluck()
          .all() as string[],
      }),
    };
    const options = {
      protocolEpoch: 1,
      projector: historyReplicaProjection,
      localRoots: rootContributor,
      admitMaintenancePublication: admitReplicaHistoryGcPublication,
      prepareApply: prepareReplicaHistoryGcApply,
      deferApply: deferReplicaHistoryGcApply,
      publicationPolicy: () => ({ scopes: () => ["history"], ready: () => true }),
    };
    const stores: ReplicaStore[] = [],
      syncs: AutomaticReplicaSync[] = [],
      channels: ReplicaFactGcChannel[] = [];
    const relay = await startLocalReplicaRelay({ database: join(directory, "provider.db") }),
      actual = new LoopbackReplicaProvider(relay.url, relay.token);
    const puts = new Map<string, number>();
    let blockConfirmation = false,
      loseGcAck = false,
      lost = 0;
    const provider: ReplicaObjectProvider = {
      get: actual.get.bind(actual),
      list: actual.list.bind(actual),
      async putImmutable(name, bytes) {
        const value =
          name.endsWith(".json") || name.includes("/events/")
            ? JSON.parse(Buffer.from(bytes).toString("utf8"))
            : undefined;
        if (
          blockConfirmation &&
          value?.kind === "reply" &&
          value?.phase === "confirm" &&
          value?.actor === "b"
        )
          throw new Error("confirm-offline");
        puts.set(name, (puts.get(name) ?? 0) + 1);
        await actual.putImmutable(name, bytes);
        if (loseGcAck && name.includes("/events/") && (value?.event?.id ?? value?.id) === "a#2") {
          loseGcAck = false;
          lost++;
          syncs[0]!.stop();
          throw new Error("lost-gc-ack");
        }
      },
    };
    const library = { source: "history-control", epoch: "epoch" };
    try {
      stores.push(
        await ReplicaStore.open(
          drivers[0]!,
          { ...library, actor: "a" },
          policies,
          undefined,
          undefined,
          standardReplicaCodecs,
          options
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
          options
        )
      );
      stores[0]!.write(db => {
        for (const key of ["v0", "v1", "v2", "unused"])
          db.prepare("INSERT INTO content_history_retirements VALUES(?,'document',?)").run(
            id(key),
            key
          );
      });
      for (const frame of stores[0]!.frames())
        expect(await stores[1]!.receive(frame)).toBe("known");
      stores[1]!.reconcile();
      const originalProfile = stores[0]!.profile,
        originalCheckpoint = stores[0]!.checkpoint(),
        revisions = [52, 52];
      const createEndpoint = (store: ReplicaStore, revision: number) =>
        new ReplicaHistoryGcEndpoint(async operation => {
          const roots = store.factRoots("history-payload@1"),
            snapshot = canonicalJson(roots);
          const proof = {
            local: rootContributor,
            valid: async () =>
              store.driver.db.open &&
              canonicalJson(store.factRoots("history-payload@1")) === snapshot,
            close: async () => {},
            async transition(input: {
              action: "remember" | "hold" | "release";
              plan: Uint8Array;
              roots: string;
            }) {
              const local = { complete: roots.complete, versions: roots.identities },
                inspection = inspectReplicaHistoryGc(store, input.plan, revision, local);
              return transitionReplicaHistoryGc(
                store,
                {
                  ...input,
                  verified: { roots: input.roots, payloads: inspection.payloadsDigest },
                },
                revision,
                local
              );
            },
          };
          try {
            return await operation(store, proof);
          } finally {
            await proof.close();
          }
        }, revision);
      const endpoints = stores.map(store => createEndpoint(store, 52));
      const reopen = async (at: number, upgrade = false) => {
        syncs[at]!.stop();
        const previous = stores[at]!,
          configuration = previous.configuration,
          image = previous.driver.db.serialize(),
          previousProfiles = upgrade
            ? [previous.profile, ...previous.previousProfiles]
            : previous.previousProfiles;
        previous.close();
        drivers[at] = runtime ? runtime.open(image) : new ReplicaDriver({}, Buffer.from(image));
        if (upgrade) {
          drivers[at]!.db.exec(
            "ALTER TABLE content_history_versions ADD COLUMN additive_payload TEXT"
          );
          revisions[at] = 53;
        }
        const store = await ReplicaStore.open(
          drivers[at]!,
          configuration,
          policies,
          undefined,
          undefined,
          standardReplicaCodecs,
          { ...options, previousProfiles, initialization: "resume" }
        );
        stores[at] = store;
        const endpoint = createEndpoint(store, revisions[at]!);
        endpoints[at] = endpoint;
        channels[at] = new ReplicaFactGcChannel(
          provider,
          replicaHistoryGcPorts(endpoint, {
            scope: {
              ...library,
              profile: store.profile.hash,
              checkpoint: store.publicationCheckpointSource().header.id,
              protocolEpoch: 1,
              schemaRevision: revisions[at]!,
            },
            actor: store.configuration.actor,
            local: () => replicaLocalFactGcPlans(store.driver.db, library),
          }),
          0
        );
        syncs[at] = new AutomaticReplicaSync(
          store,
          provider,
          revisions[at]!,
          60000,
          undefined,
          { schemaRevision: 52, profile: originalProfile.hash },
          undefined,
          undefined,
          context => channels[at]!.run(context)
        );
        await syncs[at]!.start();
      };

      let beforeExecute: (() => Promise<void>) | undefined;
      for (const [at, store] of stores.entries()) {
        const endpoint = endpoints[at]!,
          scope = {
            ...library,
            profile: store.profile.hash,
            checkpoint: store.publicationCheckpointSource().header.id,
            protocolEpoch: 1,
            schemaRevision: 52,
          };
        const ports = replicaHistoryGcPorts(
          endpoint,
          {
            scope,
            actor: store.configuration.actor,
            local: () => replicaLocalFactGcPlans(store.driver.db, library),
          },
          true
        );
        channels.push(
          new ReplicaFactGcChannel(
            provider,
            {
              ...ports,
              async execute(...args) {
                await beforeExecute?.();
                return ports.execute(...args);
              },
            },
            0
          )
        );
        syncs.push(
          new AutomaticReplicaSync(
            store,
            provider,
            52,
            60000,
            undefined,
            undefined,
            undefined,
            undefined,
            context => channels[at]!.run(context)
          )
        );
      }
      for (const sync of syncs) await sync.start();
      for (const sync of syncs) await sync.flush();
      const run = async (at: number) => syncs[at]!.maintain(context => channels[at]!.run(context));
      const advance = async (predicate: () => boolean, max = 16) => {
        for (let step = 0; step < max && !predicate(); step++) {
          for (let at = 0; at < 2; at++) {
            try {
              await run(at);
            } catch (error) {
              if (
                !(error instanceof Error) ||
                !["confirm-offline", "lost-gc-ack"].includes(error.message)
              )
                throw error;
            }
          }
        }
        expect(predicate()).toBe(true);
      };
      expect(
        stores[0]!
          .peerView()
          .devices.filter(device => device.state === "active")
          .map(device => device.actor)
          .sort()
      ).toEqual(["a", "b"]);
      const begin = (mode: "dry-run" | "execute") =>
        syncs[0]!.maintain(context => channels[0]!.begin(context, mode));
      const removeOfflineActor = async (actor: string) => {
        const store = stores[0];
        const base = store.peerView().devices.find(device => device.current)?.watermark;
        if (!base) throw new Error("本机水位缺失");
        store.receivePeer(encodeReplicaPeerRecord({ ...base, actor, issuer: actor }));
        await syncs[0].retireDevice(actor);
        for (const sync of syncs) {
          const view = await sync.maintain(context => context.peers());
          expect(view.verified).toBe(true);
          expect(
            view.devices.filter(device => device.state === "active").map(device => device.actor)
          ).toEqual(["a", "b"]);
          expect(view.devices.find(device => device.actor === actor)?.state).toBe("retired");
        }
      };
      const stale = await begin("dry-run");
      await advance(() =>
        channels[0].status.some(item => item.id === stale.id && item.phase === "dry-run")
      );
      await removeOfflineActor("former");
      await expect(
        syncs[0].maintain(context => channels[0].execute(context, stale.id))
      ).rejects.toThrow("REPLICA_FACT_GC_WAITING");
      expect(stores[0].driver.db.prepare("SELECT id FROM replica_events").pluck().all()).toEqual([
        "a#1",
      ]);
      const before = stores.map(store => store.driver.db.serialize());
      const dry = await begin("dry-run");
      await expect(
        syncs[0]!.maintain(context => channels[0]!.execute(context, dry.id))
      ).rejects.toThrow("REPLICA_FACT_GC_INVALID");
      await advance(() =>
        channels[0]!.status.some(item => item.id === dry.id && item.phase === "dry-run")
      );
      expect(stores.map(store => store.driver.db.serialize())).toEqual(before);
      stores[1]!.driver.db.prepare("INSERT INTO private_roots VALUES('offline',?)").run(id("v1"));
      const veto = await syncs[0]!.maintain(context => channels[0]!.execute(context, dry.id));
      await advance(() =>
        channels[0]!.status.some(item => item.id === veto.id && item.phase === "aborted")
      );
      expect(stores.every(store => !store.resourceCollectionHeld())).toBe(true);
      expect(
        stores[0]!.driver.db
          .prepare("SELECT count(*) FROM content_history_versions WHERE state IS NULL")
          .pluck()
          .get()
      ).toBe(0n);
      for (const [at, store] of stores.entries())
        writeFileSync(join(directory, `veto-${at}.db`), store.driver.db.serialize());
      stores[1]!.driver.db.exec("DELETE FROM private_roots");
      const expired = await begin("execute");
      await advance(() => stores.every(store => store.resourceCollectionHeld()));
      await removeOfflineActor("another");
      await advance(() => stores.every(store => !store.resourceCollectionHeld()));
      expect(channels[0].status.find(item => item.id === expired.id)?.phase).toBe("aborted");
      for (const store of stores) {
        expect(store.driver.db.prepare("SELECT id FROM replica_events").pluck().all()).toEqual([
          "a#1",
        ]);
        expect(
          store.driver.db
            .prepare("SELECT version_key FROM content_history_versions WHERE state IS NULL")
            .all()
        ).toEqual([]);
      }
      const issuer = channels[0];
      for (const stage of ["最后一次设备核验", "提交入口"]) {
        const finalRound = await begin("execute");
        await advance(() =>
          channels.every(channel =>
            channel.status.some(item => item.id === finalRound.id && item.phase === "quarantine")
          )
        );
        let cancelledAtConfirmation = false;
        await syncs[0].maintain(async context => {
          const cancel = async () => {
            await issuer.cancel(finalRound.id, context.check);
            cancelledAtConfirmation = true;
          };
          if (stage === "提交入口") beforeExecute = cancel;
          await issuer.run({
            ...context,
            async peers() {
              const view = await context.peers();
              if (
                stage === "最后一次设备核验" &&
                issuer.status.some(item => item.id === finalRound.id && item.phase === "quarantine")
              )
                await cancel();
              return view;
            },
          });
        });
        beforeExecute = undefined;
        expect(cancelledAtConfirmation, stage).toBe(true);
        expect(
          stores[0].driver.db.prepare("SELECT id FROM replica_events").pluck().all(),
          stage
        ).toEqual(["a#1"]);
        await advance(() => stores.every(store => !store.resourceCollectionHeld()));
        expect(issuer.status.find(item => item.id === finalRound.id)?.phase).toBe("aborted");
        expect(
          stores[0].driver.db
            .prepare("SELECT version_key FROM content_history_versions WHERE state IS NULL")
            .all()
        ).toEqual([]);
      }
      blockConfirmation = true;
      const cancelled = await begin("execute");
      await expect(begin("execute")).rejects.toThrow("REPLICA_FACT_GC_WAITING");
      await advance(() => stores.every(store => store.resourceCollectionHeld()));
      for (const [at, store] of stores.entries())
        writeFileSync(join(directory, `held-${at}.db`), store.driver.db.serialize());
      await run(0);
      const cancelledPlan = [...replicaLocalFactGcPlans(stores[0]!.driver.db, library)].find(
        plan =>
          decodeReplicaFactGcMark(plan.bytes, { ...library, id: plan.id }).mark.nonce ===
          cancelled.id
      )!;
      const quarantine = (
        await readReplicaFactGcControls(actual, library, cancelledPlan.id, () => {})
      ).find(record => record.value.kind === "quarantine")!;
      const damaged = Buffer.from(
        canonicalJson({
          format: "tau-replica-fact-gc",
          version: 1,
          kind: "reply",
          phase: "confirm",
          subject: quarantine.id,
          actor: "b",
          ready: true,
          roots: "0".repeat(64),
          position: stores[1]!.peerPosition(),
        })
      );
      const damagedName = `${factGcControlRoot(library)}records/${quarantine.id}/${bytesHash(damaged)}.json`;
      await actual.putImmutable(damagedName, damaged);
      writeFileSync(join(directory, "corrupt-confirmation.bin"), damaged);
      await expect(run(0)).rejects.toThrow("REPLICA_FACT_GC_INVALID");
      expect(
        stores[0]!.driver.db.prepare("SELECT count(*) FROM replica_events").pluck().get()
      ).toBe(1n);
      await syncs[0]!.maintain(context => channels[0]!.cancel(cancelled.id, context.check));
      blockConfirmation = false;
      await advance(() => stores.every(store => !store.resourceCollectionHeld()));
      expect(channels[0]!.status.find(item => item.id === cancelled.id)?.phase).toBe("aborted");
      expect(
        stores[0]!.driver.db
          .prepare("SELECT count(*) FROM content_history_versions WHERE state IS NULL")
          .pluck()
          .get()
      ).toBe(0n);
      for (const [at, store] of stores.entries())
        writeFileSync(join(directory, `cancelled-${at}.db`), store.driver.db.serialize());
      blockConfirmation = true;
      const orphan = await begin("execute");
      await advance(() => stores.every(store => store.resourceCollectionHeld()));
      await actual.deleteObjects([`${factGcControlRoot(library)}probes/${orphan.id}.json`]);
      const unrelated = Buffer.from("{}");
      const damagedProbe = `${factGcControlRoot(library)}probes/${bytesHash(unrelated)}.json`;
      await actual.putImmutable(damagedProbe, unrelated);
      for (const at of [0, 1]) await expect(run(at)).rejects.toThrow("REPLICA_FACT_GC_INVALID");
      expect(stores.every(store => !store.resourceCollectionHeld())).toBe(true);
      await actual.deleteObjects([damagedProbe]);
      await advance(() => stores.every(store => !store.resourceCollectionHeld()));
      for (const store of stores)
        expect(
          store.driver.db
            .prepare("SELECT count(*) FROM content_history_versions WHERE state IS NULL")
            .pluck()
            .get()
        ).toBe(0n);
      blockConfirmation = false;
      loseGcAck = true;
      const execute = await begin("execute");
      await advance(() => lost === 1);
      expect(stores.every(store => store.resourceCollectionHeld())).toBe(true);
      for (const [at, store] of stores.entries())
        writeFileSync(join(directory, `committed-${at}.db`), store.driver.db.serialize());
      await actual.deleteObjects([`${factGcControlRoot(library)}probes/${execute.id}.json`]);
      await reopen(0, true);
      await advance(
        () =>
          channels.every(channel =>
            channel.status.some(item => item.id === execute.id && item.phase === "done")
          ) && stores.every(store => !store.resourceCollectionHeld())
      );
      for (const sync of syncs) await sync.flush();
      expect(lost).toBe(1);
      for (const store of stores) {
        expect(
          store.driver.db
            .prepare(
              "SELECT version_key FROM content_history_versions WHERE state IS NULL ORDER BY version_key"
            )
            .pluck()
            .all()
        ).toEqual(["unused", "v0", "v1"]);
        expect(
          store.driver.db.prepare("SELECT id FROM replica_events ORDER BY id").pluck().all()
        ).toEqual(["a#1", "a#2"]);
      }
      const eventPuts = [...puts].filter(([name]) => name.includes("/events/"));
      expect(eventPuts.every(([, count]) => count === 1)).toBe(true);
      expect(eventPuts).toHaveLength(2);
      for (const [at, store] of stores.entries())
        writeFileSync(join(directory, `completed-${at}.db`), store.driver.db.serialize());
      const beforeCold = [...puts.values()].reduce((sum, value) => sum + value, 0);
      for (const sync of syncs) sync.stop();
      for (let at = 0; at < 2; at++) await reopen(at);
      for (const sync of syncs) await sync.flush();
      expect([...puts.values()].reduce((sum, value) => sum + value, 0) - beforeCold).toBe(0);
      for (const [at, store] of stores.entries())
        writeFileSync(join(directory, `final-${at}.db`), store.driver.db.serialize());
      writeFileSync(
        join(directory, "result.json"),
        canonicalJson({
          backend,
          dry: dry.id,
          veto: veto.id,
          cancelled: cancelled.id,
          execute: execute.id,
          states: states.map(state => Buffer.from(state).toString("hex")),
          lost,
          puts: [...puts],
          coldPuts: 0,
          damagedName,
          status: channels.map(channel => channel.status),
        })
      );
      for (const sync of syncs) sync.stop();
      const detachedDriver = runtime ? runtime.open() : new ReplicaDriver();
      detachedDriver.db.exec(
        historyGcSql +
          "CREATE TABLE private_roots(id TEXT PRIMARY KEY NOT NULL,version_id TEXT NOT NULL REFERENCES content_history_versions(id));CREATE TABLE history_holders(id TEXT PRIMARY KEY NOT NULL,version_id TEXT NOT NULL REFERENCES content_history_versions(id));CREATE TABLE guard_parent(id INTEGER PRIMARY KEY);CREATE TABLE guard_child(id INTEGER REFERENCES guard_parent(id) DEFERRABLE INITIALLY DEFERRED)"
      );
      const detached = await ReplicaStore.open(
        detachedDriver,
        { ...library, actor: "detached" },
        policies,
        originalCheckpoint,
        undefined,
        standardReplicaCodecs,
        options
      );
      try {
        const late = new Y.Doc({ gc: false });
        Y.applyUpdate(late, states[0]!);
        Y.applyUpdate(late, states[1]!);
        const vector = Y.encodeStateVector(late);
        late.getText("text").insert(late.getText("text").length, "解除后的迟到分支");
        const lateState = Y.encodeStateAsUpdate(late, vector),
          expected = late.getText("text").toString();
        late.destroy();
        detached.write(db =>
          db
            .prepare(
              "INSERT INTO content_history_versions VALUES(?,'document','late',-1,?,NULL,0,?,?,'raw',0)"
            )
            .run(
              id("late"),
              id("v1"),
              canonicalJson({ kind: "edit", time: 99, sealed: true, operationId: "late" }),
              lateState
            )
        );
        const frame = detached
          .frames()
          .find(bytes => JSON.parse(Buffer.from(bytes).toString()).event?.id === "detached#1");
        if (!frame) throw new Error("迟到原包不存在");
        const notifications: boolean[] = [];
        for (const [at, store] of stores.entries()) {
          const db = store.driver.db,
            beforeNotices = notifications.length;
          expect(await store.receive(frame)).toBe("known");
          const stop = store.onCommitted(() => {
            if (db.prepare("SELECT 1 FROM content_history_versions WHERE version_key='late'").get())
              notifications.push(
                Number(
                  db
                    .prepare(
                      "SELECT count(*) FROM content_history_versions WHERE version_key IN('v0','v1') AND state IS NULL"
                    )
                    .pluck()
                    .get()
                ) === 0
              );
          });
          db.exec(
            "CREATE TEMP TRIGGER fail_late_hydration AFTER UPDATE OF state ON main.content_history_versions WHEN old.state IS NULL AND new.state IS NOT NULL BEGIN INSERT INTO guard_child VALUES(404);END"
          );
          const before = db.serialize();
          expect(() => store.reconcile()).toThrow(/FOREIGN KEY|787/i);
          expect(db.serialize()).toEqual(before);
          expect(
            db.prepare("SELECT 1 FROM content_history_versions WHERE version_key='late'").get()
          ).toBeUndefined();
          expect(notifications.length).toBe(beforeNotices);
          writeFileSync(join(directory, `late-failed-${at}.db`), db.serialize());
          db.exec("DROP TRIGGER fail_late_hydration");
          store.reconcile();
          const sequence = db
              .prepare("SELECT sequence FROM content_history_versions WHERE version_key='late'")
              .pluck()
              .get(),
            history = db
              .prepare(readHistory.replaceAll("?1", "@document").replaceAll("?2", "@sequence"))
              .all({ document: "document", sequence }) as { state: Uint8Array | null }[],
            replay = new Y.Doc({ gc: false });
          try {
            for (const row of history) {
              if (!row.state) throw new Error("迟到分支祖先缺件");
              Y.applyUpdate(replay, row.state);
            }
            expect(replay.getText("text").toString()).toBe(expected);
            expect(replay.store.pendingStructs ?? replay.store.pendingDs).toBeNull();
          } finally {
            replay.destroy();
          }
          expect(
            db
              .prepare("SELECT state FROM content_history_versions WHERE version_key='unused'")
              .pluck()
              .get()
          ).toBeNull();
          stop();
          writeFileSync(join(directory, `late-final-${at}.db`), db.serialize());
        }
        detached.write(db =>
          db.prepare("INSERT INTO history_holders VALUES('retained',?)").run(id("unused"))
        );
        const retainedFrame = detached
          .frames()
          .find(bytes => JSON.parse(Buffer.from(bytes).toString()).event?.id === "detached#2");
        if (!retainedFrame) throw new Error("声明引用原包不存在");
        for (const [at, store] of stores.entries()) {
          expect(await store.receive(retainedFrame)).toBe("known");
          const db = store.driver.db,
            stop = store.onCommitted(() => {
              if (db.prepare("SELECT 1 FROM history_holders").get())
                notifications.push(
                  db
                    .prepare(
                      "SELECT state FROM content_history_versions WHERE version_key='unused'"
                    )
                    .pluck()
                    .get() instanceof Uint8Array
                );
            });
          store.reconcile();
          expect(
            db
              .prepare("SELECT state FROM content_history_versions WHERE version_key='unused'")
              .pluck()
              .get()
          ).toEqual(Buffer.from(states[0]!));
          stop();
          writeFileSync(join(directory, `retained-final-${at}.db`), db.serialize());
        }
        expect(notifications.length).toBeGreaterThan(0);
        expect(notifications.every(Boolean)).toBe(true);
        for (let round = 0; round < 2; round++) {
          for (const frame of stores[0]!.frames())
            expect(await stores[1]!.receive(frame)).toBe("known");
          for (const frame of stores[1]!.frames())
            expect(await stores[0]!.receive(frame)).toBe("known");
          for (const store of stores) store.reconcile();
        }
        for (const [at, store] of stores.entries())
          writeFileSync(join(directory, `converged-${at}.db`), store.driver.db.serialize());
        for (const bytes of stores[0]!.frames()) {
          const event = JSON.parse(Buffer.from(bytes).toString()).event;
          if (["a#1", "a#2"].includes(event?.id))
            expect(await detached.receive(bytes)).toBe("known");
        }
        const historyBefore = detachedDriver.db
          .prepare("SELECT id,metadata,state,retired FROM content_history_versions ORDER BY id")
          .all();
        detached.reconcile();
        expect(
          detachedDriver.db
            .prepare("SELECT id,metadata,state,retired FROM content_history_versions ORDER BY id")
            .all()
        ).toEqual(historyBefore);
        expect(
          detachedDriver.db
            .prepare("SELECT status FROM replica_applications WHERE event_id='a#2'")
            .pluck()
            .get()
        ).toBe("waiting");
        const unadmitted = detachedDriver.db.serialize();
        writeFileSync(join(directory, "unadmitted.db"), unadmitted);
        detached.close();
        const observerDriver = runtime
          ? runtime.open(unadmitted)
          : new ReplicaDriver({}, Buffer.from(unadmitted));
        observerDriver.db.exec(
          "ALTER TABLE content_history_versions ADD COLUMN additive_payload TEXT"
        );
        const observer = await ReplicaStore.open(
            observerDriver,
            { ...library, actor: "detached" },
            policies,
            undefined,
            undefined,
            standardReplicaCodecs,
            { ...options, previousProfiles: [originalProfile], initialization: "resume" }
          ),
          observerEndpoint = createEndpoint(observer, 53),
          executedPlan = [...replicaLocalFactGcPlans(stores[0]!.driver.db, library)].find(
            plan =>
              decodeReplicaFactGcMark(plan.bytes, { ...library, id: plan.id }).mark.nonce ===
              execute.id
          );
        if (!executedPlan) throw new Error("已执行回收计划不存在");
        let observerSync: AutomaticReplicaSync | undefined;
        try {
          await observerEndpoint.participate({ action: "remember", plan: executedPlan.bytes });
          const records = await readReplicaFactGcControls(
              actual,
              library,
              executedPlan.id,
              () => undefined
            ),
            round = records.find(material => material.value.kind === "quarantine");
          if (!round) throw new Error("核准隔离原件不存在");
          const confirmations = await readReplicaFactGcControls(
              actual,
              library,
              round.id,
              () => undefined
            ),
            authorization = {
              plan: executedPlan.bytes,
              quarantine: round.bytes,
              held: records
                .filter(
                  material => material.value.kind === "reply" && material.value.phase === "held"
                )
                .map(material => material.bytes),
              confirmed: confirmations
                .filter(
                  material => material.value.kind === "reply" && material.value.phase === "confirm"
                )
                .map(material => material.bytes),
            },
            gcFrame = await observerEndpoint.committed({
              plan: executedPlan.bytes,
              issuer: "detached",
            });
          expect(gcFrame).toBeUndefined();
          const originalGc = stores[0]!
            .frames()
            .find(bytes => JSON.parse(Buffer.from(bytes).toString()).event?.id === "a#2");
          if (!originalGc) throw new Error("原回收事务不存在");
          const frameName = [...puts.keys()].find(
            name => name.includes("/events/") && name.endsWith(`${bytesHash(originalGc)}.bin`)
          );
          if (!frameName) throw new Error("已核准事件对象不存在");
          const received = await actual.get(frameName);
          if (!received) throw new Error("已核准事件原件缺失");
          observerDriver.db.exec(
            "CREATE TEMP TRIGGER fail_observer_commit AFTER UPDATE OF state ON main.content_history_versions WHEN old.state IS NULL AND new.state IS NOT NULL BEGIN INSERT INTO guard_child VALUES(404);END"
          );
          const before = observerDriver.db.serialize(),
            noticed: boolean[] = [],
            stop = observer.onCommitted(() =>
              noticed.push(
                Number(
                  observerDriver.db
                    .prepare("SELECT count(*) FROM content_history_versions WHERE state IS NULL")
                    .pluck()
                    .get()
                ) === 0
              )
            );
          writeFileSync(join(directory, "observer-before.db"), before);
          await expect(observerEndpoint.accept({ authorization, frame: received })).rejects.toThrow(
            /FOREIGN KEY|787/i
          );
          expect(observerDriver.db.serialize()).toEqual(before);
          expect(noticed).toEqual([]);
          writeFileSync(join(directory, "observer-failed.db"), observerDriver.db.serialize());
          observerDriver.db.exec("DROP TRIGGER fail_observer_commit");
          const observerChannel = new ReplicaFactGcChannel(
            provider,
            replicaHistoryGcPorts(observerEndpoint, {
              scope: {
                ...library,
                profile: observer.profile.hash,
                checkpoint: observer.publicationCheckpointSource().header.id,
                protocolEpoch: 1,
                schemaRevision: 53,
              },
              actor: "detached",
              local: () => replicaLocalFactGcPlans(observerDriver.db, library),
            }),
            0
          );
          observerSync = new AutomaticReplicaSync(
            observer,
            provider,
            53,
            60000,
            undefined,
            { schemaRevision: 52, profile: originalProfile.hash },
            undefined,
            undefined,
            context => observerChannel.run(context)
          );
          await observerSync.start();
          await observerSync.flush();
          expect(observerChannel.status.find(plan => plan.id === execute.id)?.phase).toBe("done");
          expect(observer.resourceCollectionHeld()).toBe(false);
          expect(
            observerDriver.db
              .prepare("SELECT event_id FROM replica_outbox ORDER BY event_id")
              .pluck()
              .all()
          ).toEqual(["detached#1", "detached#2", "detached#3"]);
          expect(
            Number(
              observerDriver.db
                .prepare("SELECT count(*) FROM content_history_versions WHERE state IS NULL")
                .pluck()
                .get()
            )
          ).toBe(0);
          expect(noticed.length).toBeGreaterThan(0);
          expect(noticed.every(Boolean)).toBe(true);
          stop();
          const observerImage = observerDriver.db.serialize(),
            observerProfile = observer.profile.hash,
            observerFrames = observer.frames().map(bytes => bytesHash(bytes)),
            beforeCold = [...puts.values()].reduce((sum, value) => sum + value, 0);
          writeFileSync(join(directory, "observer-final.db"), observerImage);
          observerSync.stop();
          observer.close();
          const coldDriver = runtime
              ? runtime.open(observerImage)
              : new ReplicaDriver({}, Buffer.from(observerImage)),
            cold = await ReplicaStore.open(
              coldDriver,
              { ...library, actor: "detached" },
              policies,
              undefined,
              undefined,
              standardReplicaCodecs,
              { ...options, previousProfiles: [originalProfile], initialization: "resume" }
            ),
            coldEndpoint = createEndpoint(cold, 53),
            coldChannel = new ReplicaFactGcChannel(
              provider,
              replicaHistoryGcPorts(coldEndpoint, {
                scope: {
                  ...library,
                  profile: cold.profile.hash,
                  checkpoint: cold.publicationCheckpointSource().header.id,
                  protocolEpoch: 1,
                  schemaRevision: 53,
                },
                actor: "detached",
                local: () => replicaLocalFactGcPlans(coldDriver.db, library),
              }),
              0
            ),
            coldSync = new AutomaticReplicaSync(
              cold,
              provider,
              53,
              60000,
              undefined,
              { schemaRevision: 52, profile: originalProfile.hash },
              undefined,
              undefined,
              context => coldChannel.run(context)
            );
          try {
            await coldSync.start();
            await coldSync.flush();
            const coldPuts = [...puts.values()].reduce((sum, value) => sum + value, 0) - beforeCold;
            expect(coldPuts).toBe(0);
            expect(cold.resourceCollectionHeld()).toBe(false);
            expect(cold.frames().map(bytes => bytesHash(bytes))).toEqual(observerFrames);
            writeFileSync(join(directory, "observer-cold.db"), coldDriver.db.serialize());
            writeFileSync(
              join(directory, "observer.json"),
              canonicalJson({
                noticed,
                profile: observerProfile,
                plan: executedPlan.id,
                frames: observerFrames,
                coldPuts,
              })
            );
          } finally {
            coldSync.stop();
            cold.close();
          }
        } finally {
          observerSync?.stop();
          if (observerDriver.db.open) observer.close();
        }
        writeFileSync(
          join(directory, "late.json"),
          canonicalJson({
            expected,
            lateState: Buffer.from(lateState).toString("hex"),
            frame: Buffer.from(frame).toString("hex"),
            notifications,
          })
        );
      } finally {
        if (detachedDriver.db.open) detached.close();
      }
      await verifyHistoryGcRetirement({
        directory,
        runtime,
        policies,
        options,
        ...library,
        provider: actual,
        endpoint: createEndpoint,
      });
      console.info("[history-gc-control]", directory);
    } finally {
      for (const sync of syncs) sync.stop();
      for (const store of stores) store.close();
      await relay.close();
    }
  }, 30000);

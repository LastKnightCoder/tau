// @vitest-environment node
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import {
  factGcControlMaterial,
  publishReplicaFactGcControl,
  type ReplicaFactGcAuthorization,
} from "@tau/database-replication/fact-gc-control";
import { observeReplicaHistoryGc } from "@tau/database-replication/main/history-gc";
import { ReplicaHistoryGcEndpoint } from "@tau/database-replication/main/history-gc-endpoint";
import {
  acceptReplicaHistoryGc,
  admitReplicaHistoryGcPublication,
  planHistoryGcRecovery,
  committedReplicaHistoryGc,
  deferReplicaHistoryGcApply,
  prepareReplicaHistoryGcApply,
  executeReplicaHistoryGc,
} from "@tau/database-replication/main/history-gc-exchange";
import {
  inspectReplicaHistoryGc,
  prepareReplicaHistoryGcMark,
  transitionReplicaHistoryGc,
} from "@tau/database-replication/main/history-gc-participant";
import { historyReplicaProjection } from "@tau/database-replication/main/history-projection";
import { PlannedReplicaEndpoint } from "@tau/database-replication/planned-endpoint";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import {
  AutomaticReplicaSync,
  bytesHash,
  libraryObjectRoot,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { canonicalJson, REPLICA_METADATA } from "@tau/db-schema/replication";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopLocalCapture } from "../../main/modules/database-replication/local-capture";
import { desktopIncrementalPlanner } from "../../main/modules/database-replication/incremental-plan";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import { historyGcPolicies, historyGcSql, seedHistoryGc } from "./history-gc-fixture";

for (const backend of ["node", "wasm"] as const)
  it(`${backend}核准回收事实不夹带用户输入，失败回滚、丢确认重试与迟到分支在效果公开前水合`, async () => {
    const directory = resolve("../../output/replica-business/history-gc-exchange", randomUUID());
    mkdirSync(directory, { recursive: true });
    const runtime = backend === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const drivers = [
      runtime ? runtime.open() : new ReplicaDriver(),
      runtime ? runtime.open() : new ReplicaDriver(),
    ];
    const rules = {
      ...historyGcPolicies,
      guard_parent: { scope: "local" as const },
      guard_child: { scope: "local" as const },
    };
    for (const driver of drivers)
      driver.db.exec(
        historyGcSql +
          "CREATE TABLE guard_parent(id INTEGER PRIMARY KEY);CREATE TABLE guard_child(id INTEGER REFERENCES guard_parent(id) DEFERRABLE INITIALLY DEFERRED)"
      );
    const states = seedHistoryGc(drivers[0]!.db),
      id = (key: string) => canonicalJson(["document", key]);
    const configuration = { source: "history-gc-exchange", epoch: "epoch", actor: "a" };
    let ready = true;
    const options = {
      protocolEpoch: 1,
      projector: historyReplicaProjection,
      admitMaintenancePublication: admitReplicaHistoryGcPublication,
      planMaintenanceRecovery: planHistoryGcRecovery,
      publicationPolicy: () => ({ scopes: () => ["history"], ready: () => ready }),
    };
    let race = false;
    let afterPlanning: (() => void) | undefined;
    const prepareBackgroundPlan: NonNullable<ReplicaStoreOptions["backgroundPlan"]> = async (
      source,
      verified,
      progress,
      request
    ) => {
      const snapshot = await ReplicaStore.open(
        new ReplicaDriver({}, source.driver.db.serialize()),
        source.configuration,
        rules,
        undefined,
        undefined,
        standardReplicaCodecs,
        {
          ...options,
          initialization: "resume",
          diagnosticRole: "candidate",
          deferApply: deferReplicaHistoryGcApply,
        }
      );
      try {
        let image: Buffer | undefined;
        const result = await snapshot.planSnapshot(
          verified,
          () => undefined,
          async mirror => {
            image = mirror.db.serialize();
          },
          progress,
          request?.maintenance
        );
        if (!image) throw new Error("缺少候选镜像");
        if (race) source.driver.db.exec("INSERT INTO guard_parent VALUES(42)");
        afterPlanning?.();
        return { result: structuredClone(result), mirror: new ReplicaDriver({}, image) };
      } finally {
        snapshot.close();
      }
    };
    const stores: ReplicaStore[] = [];
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") }),
      actual = new LoopbackReplicaProvider(relay.url, relay.token);
    const puts = new Map<string, number>();
    let lose = "";
    const provider: ReplicaObjectProvider = {
      get: actual.get.bind(actual),
      list: actual.list.bind(actual),
      async putImmutable(name, bytes) {
        puts.set(name, (puts.get(name) ?? 0) + 1);
        await actual.putImmutable(name, bytes);
        if (lose === name) {
          lose = "";
          throw new Error("gc-upload-ack-lost");
        }
      },
    };
    let sync: AutomaticReplicaSync | undefined;
    const local = { complete: true, versions: [] as string[] };
    try {
      stores.push(
        await ReplicaStore.open(
          drivers[0]!,
          configuration,
          rules,
          undefined,
          undefined,
          standardReplicaCodecs,
          options
        )
      );
      stores.push(
        await ReplicaStore.open(
          drivers[1]!,
          { ...configuration, actor: "b" },
          rules,
          stores[0]!.checkpoint(),
          undefined,
          standardReplicaCodecs,
          runtime
            ? options
            : {
                ...options,
                backgroundPlan: prepareBackgroundPlan,
                prepareApply: prepareReplicaHistoryGcApply,
              }
        )
      );
      const a = stores[0]!,
        b = stores[1]!,
        source = drivers[0]!,
        peer = drivers[1]!;
      a.write(db => {
        for (const key of ["unused", "v0", "v1", "v2"])
          db.prepare("INSERT INTO content_history_retirements VALUES(?,'document',?)").run(
            id(key),
            key
          );
      });
      for (const frame of a.frames()) expect(await b.receive(frame)).toBe("known");
      b.reconcile();
      const settle = () => {
        const packets = stores.map(store =>
          store.preparePeerWatermark({
            schemaRevision: 52,
            publishedSequence: store.peerPosition().localSequence,
            now: 1,
          })
        );
        for (const store of stores) for (const packet of packets) store.receivePeer(packet);
      };
      settle();
      sync = new AutomaticReplicaSync(a, provider, 52, 60000);
      await sync.start();
      const observations = stores.map(store => observeReplicaHistoryGc(store, 52, local));
      const plan = prepareReplicaHistoryGcMark(
        { scope: observations[0]!.scope, peers: a.peerView(), observations },
        "admitted-history-plan"
      );
      for (const store of stores)
        expect(
          transitionReplicaHistoryGc(store, { action: "hold", plan }, 52, local)
        ).toMatchObject({ applied: true, held: true });
      const held = stores.map(store => {
        const inspection = inspectReplicaHistoryGc(store, plan, 52, local);
        return factGcControlMaterial({
          format: "tau-replica-fact-gc",
          version: 1,
          kind: "reply",
          phase: "held",
          subject: bytesHash(plan),
          actor: store.configuration.actor,
          roots: inspection.roots,
          ready: inspection.ready,
          position: inspection.position,
        });
      });
      const quarantine = factGcControlMaterial({
        format: "tau-replica-fact-gc",
        version: 1,
        kind: "quarantine",
        subject: bytesHash(plan),
        issuer: "a",
        held: held.map(receipt => ({
          actor: receipt.value.kind === "reply" ? receipt.value.actor : "",
          receipt: receipt.id,
        })),
      });
      const confirmed = stores.map(store => {
        const inspection = inspectReplicaHistoryGc(store, plan, 52, local);
        return factGcControlMaterial({
          format: "tau-replica-fact-gc",
          version: 1,
          kind: "reply",
          phase: "confirm",
          subject: quarantine.id,
          actor: store.configuration.actor,
          roots: inspection.roots,
          ready: inspection.ready,
          position: inspection.position,
        });
      });
      for (const record of [...held, quarantine, ...confirmed])
        await publishReplicaFactGcControl(provider, configuration, record.value, () => undefined);
      const authorization: ReplicaFactGcAuthorization = {
        plan,
        quarantine: quarantine.bytes,
        held: held.map(record => record.bytes),
        confirmed: confirmed.map(record => record.bytes),
      };
      const before = source.db.serialize();
      expect(() =>
        executeReplicaHistoryGc(
          a,
          { ...authorization, confirmed: authorization.confirmed.slice(0, 1) },
          a.peerView(),
          52,
          local
        )
      ).toThrow();
      expect(source.db.serialize()).toEqual(before);
      ready = false;
      expect(() => executeReplicaHistoryGc(a, authorization, a.peerView(), 52, local)).toThrow(
        "REPLICA_HISTORY_GC_PUBLICATION_BLOCKED"
      );
      expect(source.db.serialize()).toEqual(before);
      ready = true;
      source.db.exec(
        "CREATE TRIGGER gc_commit_failed AFTER UPDATE OF state ON content_history_versions WHEN new.state IS NULL BEGIN INSERT INTO guard_child VALUES(404);END"
      );
      const failed = source.db.serialize();
      expect(() => executeReplicaHistoryGc(a, authorization, a.peerView(), 52, local)).toThrow(
        /FOREIGN KEY|787/i
      );
      expect(source.db.serialize()).toEqual(failed);
      writeFileSync(join(directory, "failed.db"), source.db.serialize());
      source.db.exec(
        "DROP TRIGGER gc_commit_failed;CREATE TRIGGER gc_changed_header AFTER UPDATE OF state ON content_history_versions WHEN new.state IS NULL BEGIN UPDATE content_history_versions SET metadata=json_set(metadata,'$.operationId','unexpected-header-change') WHERE id=new.id;END"
      );
      const changedHeader = source.db.serialize();
      expect(() => executeReplicaHistoryGc(a, authorization, a.peerView(), 52, local)).toThrow(
        "REPLICA_HISTORY_GC_ADMISSION"
      );
      expect(source.db.serialize()).toEqual(changedHeader);
      source.db.exec("DROP TRIGGER gc_changed_header");
      if (backend === "node") {
        // 桌面队列清空后，核准与封存仍须在回收事务内完成。
        const file = join(directory, "queued.db");
        writeFileSync(file, source.db.serialize());
        const driver = new ReplicaDriver({}, file);
        driver.db.exec(
          "CREATE TABLE library_identity(id INTEGER PRIMARY KEY,source_id TEXT NOT NULL)"
        );
        driver.db.prepare("INSERT INTO library_identity VALUES(1,?)").run(configuration.source);
        const policies = { ...rules, library_identity: { scope: "local" as const } };
        const { signal } = new AbortController();
        const queued = await ReplicaStore.open(
          driver,
          configuration,
          policies,
          undefined,
          undefined,
          standardReplicaCodecs,
          {
            ...options,
            initialization: "resume",
            backgroundPlan: prepareBackgroundPlan,
            incrementalPlanner: desktopIncrementalPlanner(policies, signal),
          }
        );
        try {
          queued.reconcile();
          const queue = desktopLocalCapture(queued, "generation", policies, signal);
          const collect = () =>
            executeReplicaHistoryGc(queued, authorization, queued.peerView(), 52, local);
          ready = false;
          expect(collect).toThrow("REPLICA_HISTORY_GC_PUBLICATION_BLOCKED");
          expect(queue.pending()).toBe(false);
          queued.reconcile();
          ready = true;
          const result = collect();
          expect(collect().frame).toEqual(result.frame);
          expect(queue.pending()).toBe(false);
          queued.write(db =>
            db.exec("UPDATE content_history_versions SET sequence=20 WHERE sequence=4")
          );
          expect(queue.pending()).toBe(true);
          expect(() =>
            queued.write(
              () => undefined,
              () => undefined
            )
          ).toThrow("REPLICA_CAPTURE_PENDING");
        } finally {
          queued.close();
        }
      }
      const committed = executeReplicaHistoryGc(a, authorization, a.peerView(), 52, local);
      expect(committed.event).toBe("a#2");
      const after = source.db.serialize();
      expect(executeReplicaHistoryGc(a, authorization, a.peerView(), 52, local).frame).toEqual(
        committed.frame
      );
      expect(source.db.serialize()).toEqual(after);
      const name = `${libraryObjectRoot(configuration.source, configuration.epoch)}data/epoch-1/events/${bytesHash(committed.frame)}.bin`;
      await expect(
        sync.maintain(context => context.publishAdmitted!(committed.frame))
      ).rejects.toThrow("REPLICA_HISTORY_GC_ADMISSION");
      lose = name;
      await expect(
        sync.maintain(context => context.publishAdmitted!(committed.publication))
      ).rejects.toThrow("gc-upload-ack-lost");
      await sync.maintain(context => context.publishAdmitted!(committed.publication));
      expect(puts.get(name)).toBe(1);
      expect(bytesHash((await actual.get(name))!)).toBe(bytesHash(committed.frame));
      const late = new Y.Doc({ gc: false });
      Y.applyUpdate(late, states[0]!);
      Y.applyUpdate(late, states[1]!);
      const vector = Y.encodeStateVector(late);
      late.getText("text").insert(late.getText("text").length, "迟到分支");
      const expected = late.getText("text").toString(),
        lateState = Y.encodeStateAsUpdate(late, vector);
      late.destroy();
      b.write(db =>
        db
          .prepare(
            "INSERT INTO content_history_versions VALUES(?,'document','late',-1,?,NULL,0,?,?,'raw',0)"
          )
          .run(
            id("late"),
            id("v1"),
            canonicalJson({ kind: "edit", time: 99, sealed: true, operationId: "late-operation" }),
            lateState
          )
      );
      const native = new ReplicaDriver({}, Buffer.from(peer.db.serialize()));
      const planning = runtime ?? (await WasmReplicaRuntime.create());
      let retained = false,
        openedProofs = 0,
        closedProofs = 0,
        validProof = true;
      let declaredFacts = false,
        invalidateAfterRead = false;
      const privateVersions = [id("v1")];
      let requireRetention = false,
        commitCalls = 0;
      const planned = new PlannedReplicaEndpoint(
        {
          check() {},
          createDriver: image => planning.open(image),
          async retention(expected) {
            if (retained) throw new Error("overlapping-retention");
            retained = true;
            openedProofs++;
            let validations = 0;
            return {
              local: {
                read: () => ({ complete: true, roots: [] }),
                ...(declaredFacts
                  ? {
                      facts: (_db: unknown, handler: string) => ({
                        complete: handler === "history-payload@1",
                        identities: privateVersions,
                      }),
                    }
                  : {}),
              },
              valid: async () =>
                validProof &&
                native.stamp() === expected &&
                (!invalidateAfterRead || ++validations < 2),
              close: async () => {
                retained = false;
                closedProofs++;
              },
            };
          },
          async request(input) {
            if (input.command === "stamp") return { token: native.stamp() };
            if (input.command === "snapshot")
              return { token: native.stamp(), image: native.db.serialize().toString("base64") };
            if (input.command !== "commit") throw new Error("unexpected-command");
            if (requireRetention && !retained) throw new Error("retention-closed-before-commit");
            if (input.expected !== native.stamp()) return { applied: false };
            commitCalls++;
            native.db
              .transaction(() => {
                native.db.pragma("defer_foreign_keys=ON");
                native.applyVerified(Buffer.from(String(input.bytes), "base64"), [
                  "content_history_versions",
                  "content_history_retirements",
                  ...REPLICA_METADATA,
                ]);
              })
              .immediate();
            return { applied: true, token: native.stamp() };
          },
        },
        b.configuration,
        rules,
        standardReplicaCodecs,
        options
      );
      const collection = new ReplicaHistoryGcEndpoint(planned.collection.bind(planned), 52);
      const plannedSeen: boolean[] = [];
      try {
        await planned.initialize();
        requireRetention = true;
        expect((await collection.observe()).blockers).toContain("local-roots-unconfirmed");
        declaredFacts = true;
        expect((await collection.observe()).roots).toContain(id("v1"));
        privateVersions.length = 0;
        const before = native.db.serialize();
        writeFileSync(join(directory, "planned-before.db"), before);
        const stopPlanned = planned.onCommitted(() =>
          plannedSeen.push(
            retained &&
              Number(
                native.db
                  .prepare(
                    "SELECT count(*) FROM content_history_versions WHERE version_key IN('v0','v1') AND state IS NULL"
                  )
                  .pluck()
                  .get()
              ) === 0
          )
        );
        validProof = false;
        await expect(collection.accept({ authorization, frame: committed.frame })).rejects.toThrow(
          "REPLICA_HISTORY_GC_SOURCE_CHANGED"
        );
        expect(native.db.serialize()).toEqual(before);
        expect(plannedSeen).toEqual([]);
        expect(commitCalls).toBe(0);
        expect(retained).toBe(false);
        validProof = true;
        invalidateAfterRead = true;
        await expect(collection.accept({ authorization, frame: committed.frame })).rejects.toThrow(
          "REPLICA_HISTORY_GC_SOURCE_CHANGED"
        );
        expect(native.db.serialize()).toEqual(before);
        expect(plannedSeen).toEqual([]);
        expect(commitCalls).toBe(0);
        expect(retained).toBe(false);
        invalidateAfterRead = false;
        native.db.exec(
          "CREATE TEMP TRIGGER fail_collection_commit AFTER UPDATE OF state ON main.content_history_versions WHEN NEW.version_key='unused' AND NEW.state IS NULL BEGIN INSERT INTO guard_child VALUES(900); END"
        );
        await expect(
          collection.accept({ authorization, frame: committed.frame })
        ).rejects.toThrow();
        expect(commitCalls).toBe(1);
        expect(native.db.serialize()).toEqual(before);
        expect(plannedSeen).toEqual([]);
        expect(retained).toBe(false);
        writeFileSync(join(directory, "planned-failed.db"), native.db.serialize());
        native.db.exec("DROP TRIGGER fail_collection_commit");
        expect(
          (await collection.accept({ authorization, frame: committed.frame })).restored
        ).toEqual([id("v0"), id("v1")]);
        expect(commitCalls).toBe(2);
        expect(plannedSeen.length).toBeGreaterThan(0);
        expect(plannedSeen.every(Boolean)).toBe(true);
        expect((await collection.restore({ plan })).result).toMatchObject({
          restored: [],
          pending: [],
        });
        expect(
          (await collection.participate({ action: "inspect", plan })).inspection
        ).toMatchObject({
          phase: "held",
          protected: true,
        });
        expect(commitCalls).toBe(2);
        expect(retained).toBe(false);
        expect(openedProofs).toBe(closedProofs);
        writeFileSync(join(directory, "planned-final.db"), native.db.serialize());
        stopPlanned();
      } finally {
        await planned.close();
        native.close();
      }
      const seen: boolean[] = [];
      const stop = b.onCommitted(() =>
        seen.push(
          Number(
            peer.db
              .prepare(
                "SELECT count(*) FROM content_history_versions WHERE version_key IN('v0','v1') AND state IS NULL"
              )
              .pluck()
              .get()
          ) === 0
        )
      );
      if (!runtime) {
        race = true;
        await expect(
          acceptReplicaHistoryGc(b, authorization, committed.frame, 52, local)
        ).rejects.toThrow("REPLICA_PLAN_STALE");
        expect(seen).toEqual([]);
        expect(
          peer.db
            .prepare("SELECT count(*) FROM content_history_versions WHERE state IS NULL")
            .pluck()
            .get()
        ).toBe(0n);
        race = false;
        const draft = new Set<string>();
        const desktop = new ReplicaHistoryGcEndpoint(
          async operation =>
            operation(b, {
              local: {
                read: () => ({ complete: true, roots: [] }),
                facts: () => ({ complete: true, identities: [...draft] }),
              },
              valid: async () => draft.size === 0,
              close: async () => undefined,
            }),
          52
        );
        afterPlanning = () => draft.add(id("v0"));
        await expect(desktop.accept({ authorization, frame: committed.frame })).rejects.toThrow(
          "REPLICA_HISTORY_GC_SOURCE_CHANGED"
        );
        afterPlanning = undefined;
        expect(seen).toEqual([]);
        expect(
          peer.db
            .prepare("SELECT count(*) FROM content_history_versions WHERE state IS NULL")
            .pluck()
            .get()
        ).toBe(0n);
      }
      expect(
        (await acceptReplicaHistoryGc(b, authorization, (await actual.get(name))!, 52, local))
          .restored
      ).toEqual([id("v0"), id("v1")]);
      stop();
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every(Boolean)).toBe(true);
      expect(
        (await acceptReplicaHistoryGc(b, authorization, committed.frame, 52, local)).restored
      ).toEqual([]);
      for (const store of stores) {
        const inspection = inspectReplicaHistoryGc(store, plan, 52, local);
        expect(
          transitionReplicaHistoryGc(
            store,
            {
              action: "release",
              plan,
              verified: { roots: inspection.roots, payloads: inspection.payloadsDigest },
            },
            52,
            local
          )
        ).toMatchObject({ applied: true, held: false });
      }
      for (const frame of b.frames()) expect(await a.receive(frame)).toBe("known");
      a.reconcile();
      settle();
      await sync.flush();
      const beforeCold = [...puts.values()].reduce((sum, count) => sum + count, 0);
      const oldContext = await sync.maintain(async context => context);
      sync.stop();
      await expect(oldContext.publishAdmitted!(committed.publication)).rejects.toThrow();
      a.close({ keepDatabase: true });
      stores[0] = await ReplicaStore.open(
        source,
        configuration,
        rules,
        undefined,
        undefined,
        standardReplicaCodecs,
        { ...options, initialization: "resume" }
      );
      sync = new AutomaticReplicaSync(stores[0]!, provider, 52, 60000);
      await sync.start();
      await sync.flush();
      expect([...puts.values()].reduce((sum, count) => sum + count, 0) - beforeCold).toBe(0);
      for (let at = 0; at < drivers.length; at++)
        writeFileSync(join(directory, `final-${at}.db`), drivers[at]!.db.serialize());
      writeFileSync(
        join(directory, "exchange.json"),
        canonicalJson({
          backend,
          expected,
          plan: Buffer.from(plan).toString("hex"),
          frame: Buffer.from(committed.frame).toString("hex"),
          states: states.map(state => Buffer.from(state).toString("hex")),
          lateState: Buffer.from(lateState).toString("hex"),
          puts: [...puts],
          admittedName: name,
          coldPuts: 0,
          plannedSeen,
          plannedCommitCalls: commitCalls,
          plannedProofs: { opened: openedProofs, closed: closedProofs },
          seen,
        })
      );
      const upgradedDriver = runtime
        ? runtime.open(after)
        : new ReplicaDriver({}, Buffer.from(after));
      upgradedDriver.db.exec(
        "ALTER TABLE content_history_versions ADD COLUMN additive_payload TEXT"
      );
      const upgraded = await ReplicaStore.open(
        upgradedDriver,
        configuration,
        rules,
        undefined,
        undefined,
        standardReplicaCodecs,
        { ...options, previousProfiles: [a.profile], initialization: "resume" }
      );
      let upgradedSync: AutomaticReplicaSync | undefined;
      try {
        upgraded.write(db =>
          db
            .prepare(
              "UPDATE content_history_versions SET additive_payload='preserved-new-field' WHERE version_key='v3'"
            )
            .run()
        );
        upgraded.write(db =>
          db.prepare("DELETE FROM content_history_versions WHERE version_key='unused'").run()
        );
        const rawBefore = upgradedDriver.db.serialize();
        writeFileSync(join(directory, "upgraded-held.db"), rawBefore);
        expect(() =>
          executeReplicaHistoryGc(upgraded, authorization, upgraded.peerView(), 53, local)
        ).toThrow();
        expect(upgradedDriver.db.serialize()).toEqual(rawBefore);
        expect(committedReplicaHistoryGc(upgraded, plan, "a")).toEqual(committed.frame);
        upgradedSync = new AutomaticReplicaSync(upgraded, provider, 53, 60000, undefined, {
          schemaRevision: 52,
          profile: a.profile.hash,
        });
        await upgradedSync.start();
        await upgradedSync.maintain(context => context.publishAdmitted!(committed.publication));
        expect(puts.get(name)).toBe(1);
        expect(
          (await acceptReplicaHistoryGc(upgraded, authorization, committed.frame, 53, local))
            .restored
        ).toEqual([]);
        const inspection = inspectReplicaHistoryGc(upgraded, plan, 53, local);
        expect(
          transitionReplicaHistoryGc(
            upgraded,
            {
              action: "release",
              plan,
              verified: { roots: inspection.roots, payloads: inspection.payloadsDigest },
            },
            53,
            local
          )
        ).toMatchObject({ applied: true, held: false });
        await upgradedSync.flush();
        expect(
          upgradedDriver.db
            .prepare("SELECT additive_payload FROM content_history_versions WHERE version_key='v3'")
            .pluck()
            .get()
        ).toBe("preserved-new-field");
        const oldEvents = source.db
          .prepare("SELECT id,payload FROM replica_events WHERE id IN('a#1','a#2') ORDER BY id")
          .all();
        expect(
          upgradedDriver.db
            .prepare("SELECT id,payload FROM replica_events WHERE id IN('a#1','a#2') ORDER BY id")
            .all()
        ).toEqual(oldEvents);
        expect(
          upgradedDriver.db
            .prepare("SELECT event_id FROM replica_outbox ORDER BY event_id")
            .pluck()
            .all()
        ).toEqual(["a#1", "a#2", "a#3", "a#4"]);
        const upgradedImage = upgradedDriver.db.serialize(),
          upgradedProfile = upgraded.profile;
        writeFileSync(join(directory, "upgraded-final.db"), upgradedImage);
        const beforeReopen = [...puts.values()].reduce((sum, value) => sum + value, 0);
        upgradedSync.stop();
        upgraded.close();
        const coldDriver = runtime
            ? runtime.open(upgradedImage)
            : new ReplicaDriver({}, Buffer.from(upgradedImage)),
          cold = await ReplicaStore.open(
            coldDriver,
            configuration,
            rules,
            undefined,
            undefined,
            standardReplicaCodecs,
            { ...options, previousProfiles: [a.profile], initialization: "resume" }
          ),
          coldSync = new AutomaticReplicaSync(cold, provider, 53, 60000, undefined, {
            schemaRevision: 52,
            profile: a.profile.hash,
          });
        try {
          await coldSync.start();
          await coldSync.flush();
          const coldPuts = [...puts.values()].reduce((sum, value) => sum + value, 0) - beforeReopen;
          expect(coldPuts).toBe(0);
          writeFileSync(join(directory, "upgraded-cold.db"), coldDriver.db.serialize());
          writeFileSync(
            join(directory, "upgrade.json"),
            canonicalJson({
              oldProfile: a.profile.hash,
              newProfile: upgradedProfile.hash,
              coldPuts,
              puts: [...puts],
              gcObject: name,
            })
          );
        } finally {
          coldSync.stop();
          cold.close();
        }
      } finally {
        upgradedSync?.stop();
        if (upgradedDriver.db.open) upgraded.close();
      }
      console.info("[history-gc-exchange]", directory);
    } finally {
      sync?.stop();
      for (const store of stores) store.close();
      await relay.close();
    }
  }, 30000);

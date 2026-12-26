// @vitest-environment node
import { expect, it } from "vitest";
import Database from "better-sqlite3";
import { appendFileSync, mkdirSync, writeFileSync, createReadStream, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { join, resolve, relative, isAbsolute } from "node:path";
import { build, createServer } from "vite";
import { chromium } from "@playwright/test";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { libraryIdentityReplicationPolicy } from "@tau/db-schema/schema/main/11_content_contracts.replication.ts";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import replicaVersion from "@tau/db-schema/schema/replication-version.json";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  compileReplicationProfile,
  encodeReplicaPeerRecord,
  replicaMetadataPolicies,
  type TablePolicy,
  canonicalJson,
} from "@tau/db-schema/replication";
import { ReplicaStore } from "@tau/database-replication/store";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import {
  startLocalReplicaRelay,
  LoopbackReplicaProvider,
} from "../../main/modules/database-replication/local-relay";
import { mountStorage, restrictWorker } from "./native-storage-validation";
import { nativeResourcePort } from "./native-resource-port";
import type { MobileJoinFixture } from "../../../../mobile/validation/replication/join-fixture";
import type {
  MobileCandidateFixture,
  MobileCandidateResult,
} from "../../../../mobile/validation/replication/candidate-fixture";
import { ensureMainSchema } from "../../main/modules/main-schema";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import {
  rememberMainReplicaProfile,
  rememberMainReplicaProfileStep,
  describeMainReplicaSchemaHistory,
  recoverMainReplicaProfile,
  readMainReplicaProfilePath,
} from "@tau/database-replication/main/profile-material";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { nativeRowReader } from "./table-reference-fixture";
import { readReplicaRowWitness } from "@tau/database-replication/row-witness";
import { ReplicaIdentities } from "@tau/database-replication/reference-storage";
import { replicaMetadataStorageReady } from "@tau/database-replication/metadata-maintenance";
import { bytesHash, libraryObjectRoot } from "@tau/database-replication/transport";
import { mainPublishedEventRoots, verifyPublishedFrames } from "./fixture";

it.runIf(process.env.TAU_MOBILE_JOIN_BROWSER === "1")(
  "生产移动首次加入保留原目标、旧队列及失败原件，崩溃重开后原基线与新增修改分别接纳",
  async () => {
    const directory = resolve("../../output/replica-business/mobile-join", randomUUID());
    mkdirSync(directory, { recursive: true });
    const site = join(directory, "site");
    await build({
      configFile: false,
      root: resolve("../mobile"),
      logLevel: "error",
      build: {
        outDir: site,
        rolldownOptions: { input: resolve("../mobile/validation/replication/join.html") },
      },
    });
    const sql =
      schema +
      ";CREATE TABLE join_commit_parent(id INTEGER PRIMARY KEY);CREATE TABLE join_commit_child(id INTEGER PRIMARY KEY,parent INTEGER REFERENCES join_commit_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TABLE join_facts(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL,wide INTEGER NOT NULL,bytes BLOB NOT NULL);CREATE TABLE join_refs(id INTEGER PRIMARY KEY AUTOINCREMENT,owner INTEGER NOT NULL REFERENCES join_facts(id));";
    const initialize = (file: string, generation: string, source = false) => {
      const db = new Database(file);
      db.exec(sql);
      if (source)
        db.prepare("INSERT INTO library_identity VALUES(1,'library','base',NULL,1)").run();
      db.prepare("INSERT INTO schema_meta VALUES('local_generation',?,1)").run(generation);
      db.prepare("INSERT INTO schema_meta VALUES('main_schema_version',?,1)").run(
        String(SCHEMA_REVISION)
      );
      return db;
    };
    const sourceDatabase = initialize(join(directory, "source.db"), "source-generation", true);
    sourceDatabase.exec(
      "INSERT INTO home_panel_layout VALUES('edited',0,0,1),('protected',7,0,1);WITH RECURSIVE n(i) AS(SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1024) INSERT INTO home_panel_layout SELECT 'baseline-'||i,i,0,1 FROM n;INSERT INTO join_facts VALUES(2,'first',9007199254740993,x'00FF'),(50,'second',9223372036854775806,x'FE0100');INSERT INTO join_refs(owner)VALUES(2),(50);"
    );
    const policies: Record<string, TablePolicy> = Object.fromEntries(
      readReplicationCatalog(sourceDatabase).map(table => [
        table.name,
        ["home_panel_layout", "join_facts", "join_refs"].includes(table.name)
          ? {}
          : { scope: "local" },
      ])
    );
    policies.library_identity = libraryIdentityReplicationPolicy;
    const source = await ReplicaStore.open(
      new ReplicaDriver({}, sourceDatabase),
      { source: "library", epoch: "paired", actor: "join-source" },
      policies
    );
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    const sourceSync = new AutomaticReplicaSync(
      source,
      new LoopbackReplicaProvider(relay.url, relay.token),
      SCHEMA_REVISION,
      60000
    );
    let active: { name: string; port: ReturnType<typeof nativeResourcePort> } | undefined;
    const open = (name: string) =>
      nativeResourcePort(directory, join(directory, `${name}-native.log`), {
        test: "database::capture::tests::native_capture_ports",
        environment: { TAU_NATIVE_CAPTURE_DB: join(directory, `${name}.db`) },
        marker: "TAU_NATIVE_CAPTURE_REPLY:",
      });
    const stop = async () => {
      const current = active;
      active = undefined;
      if (current)
        await current.port.close().catch(error => {
          if (!(error instanceof Error) || !/(?:96|98)/.test(error.message)) throw error;
        });
    };
    const fixture: MobileJoinFixture = {
      policies: { ...policies, ...replicaMetadataPolicies },
      configurations: {},
      relayToken: relay.token,
      pairing: JSON.stringify({
        format: "tau-replica-pairing",
        version: 1,
        sourceId: "library",
        epoch: "paired",
        profileHash: source.profile.hash,
        schemaRevision: SCHEMA_REVISION,
      }),
    };
    const hashes: Record<string, string> = {};
    const digest = async (file: string) => {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      return hash.digest("hex");
    };
    for (const name of [
      "dirty",
      "pending",
      "different",
      "race",
      "forged",
      "scope-forged",
      "faults",
    ]) {
      const generation = `join-${name}`;
      const db = initialize(join(directory, `${name}.db`), generation);
      if (name === "dirty") db.exec("INSERT INTO home_panel_layout VALUES('keep-original',19,1,2)");
      if (name === "different")
        db.exec("INSERT INTO library_identity VALUES(1,'another-library','another-base',NULL,9)");
      if (name === "pending")
        db.exec(
          "INSERT INTO replica_inbox(encoding_id,payload,status)VALUES('old-unconfirmed',x'00FF0100','received')"
        );
      db.close();
      hashes[name] = await digest(join(directory, `${name}.db`));
      fixture.configurations[name] = {
        sourceId: "library",
        generation,
        epoch: "paired",
        actor: `join-${name}`,
        profileHash: source.profile.hash,
        tables: source.profile.tables.map(table => table.name).sort(),
      };
    }
    const server = await createServer({
      configFile: false,
      root: site,
      logLevel: "error",
      plugins: [
        {
          name: "join-native-validation",
          configureServer(current) {
            mountStorage(current, () => {
              if (!active) throw new Error("inactive validation peer");
              return active.port;
            });
            current.middlewares.use((request, response, next) => {
              const match =
                /^\/replica-native\/(dirty|pending|different|race|forged|scope-forged|faults)$/.exec(
                  request.url ?? ""
                );
              if (!match) {
                next();
                return;
              }
              void (async () => {
                try {
                  const name = match[1];
                  if (!name) throw new Error("join case name missing");
                  let body = "";
                  for await (const chunk of request) body += String(chunk);
                  const input = JSON.parse(body) as { action: string; name?: string };
                  let result: unknown;
                  if (!active || active.name !== name) {
                    await stop();
                    active = { name, port: open(name) };
                  }
                  if (input.action === "reopen") {
                    await stop();
                    active = { name, port: open(name) };
                    result = true;
                  } else if (input.action === "backup") {
                    if (!input.name || !/^[a-z-]+\.db$/.test(input.name))
                      throw new Error("invalid backup name");
                    const db = new Database(join(directory, `${name}.db`), {
                      readonly: true,
                      fileMustExist: true,
                    });
                    try {
                      await db.backup(join(directory, `${name}-${input.name}`));
                    } finally {
                      db.close();
                    }
                    result = true;
                  } else if (input.action === "editSource") {
                    source.write(db =>
                      db.exec(
                        "UPDATE home_panel_layout SET hidden=1,update_time=2 WHERE panel_id='edited'"
                      )
                    );
                    await sourceDatabase.backup(join(directory, "after-source-edit.db"));
                    await sourceSync.flush();
                    result = true;
                  } else if (input.action === "flushSource") {
                    await sourceSync.flush();
                    result = true;
                  } else result = await active.port.request(input);
                  response.setHeader("content-type", "application/json");
                  response.end(JSON.stringify({ result }));
                } catch (error) {
                  response.statusCode = 500;
                  response.end(
                    JSON.stringify({
                      error: error instanceof Error ? error.message : String(error),
                    })
                  );
                }
              })();
            });
          },
        },
      ],
      server: {
        hmr: false,
        watch: null,
        host: "127.0.0.1",
        port: 0,
        fs: { allow: [resolve("../..")] },
        proxy: { "/objects": relay.url, "/changes": relay.url },
      },
    });
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      await sourceSync.start();
      await sourceDatabase.backup(join(directory, "baseline-source.db"));
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address === "string") throw new Error("join validation server absent");
      browser = await chromium.launch({
        headless: true,
        channel: process.env.TAU_BROWSER_CHANNEL ?? "chrome",
      });
      const page = await browser.newPage();
      await restrictWorker(page, site);
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${address.port}/validation/replication/join.html`);
      await page.waitForFunction(
        () => typeof window.runMobileJoinBrowser === "function",
        {},
        { timeout: 30000 }
      );
      const result = await page.evaluate(value => window.runMobileJoinBrowser(value), fixture);
      expect(errors).toEqual([]);
      await stop();
      await sourceSync.stop();
      await sourceDatabase.backup(join(directory, "final-source.db"));
      for (const name of ["dirty", "pending", "different"])
        expect(await digest(join(directory, `${name}.db`))).toBe(hashes[name]);
      const target = new Database(join(directory, "faults.db"), {
        readonly: true,
        fileMustExist: true,
      });
      try {
        expect(
          target.prepare("SELECT sort,hidden FROM home_panel_layout WHERE panel_id='edited'").get()
        ).toEqual({ sort: 42, hidden: 1 });
        expect(
          target.prepare("SELECT * FROM home_panel_layout ORDER BY panel_id").safeIntegers().all()
        ).toEqual(
          sourceDatabase
            .prepare("SELECT * FROM home_panel_layout ORDER BY panel_id")
            .safeIntegers()
            .all()
        );
        expect(
          target
            .prepare(
              "SELECT p.label,p.wide,p.bytes FROM join_facts p JOIN join_refs r ON r.owner=p.id ORDER BY p.label"
            )
            .safeIntegers()
            .all()
        ).toEqual(
          sourceDatabase
            .prepare(
              "SELECT p.label,p.wide,p.bytes FROM join_facts p JOIN join_refs r ON r.owner=p.id ORDER BY p.label"
            )
            .safeIntegers()
            .all()
        );
        expect(target.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(
          0
        );
        expect(
          target.prepare("SELECT actor_id FROM replica_state WHERE id='main'").pluck().get()
        ).toBe((result.cases.faults as { registration: { actor: string } }).registration.actor);
      } finally {
        target.close();
      }
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify(
          { directory, ...result, originalHashes: hashes, sourceProfile: source.profile.hash },
          null,
          2
        )
      );
      writeFileSync(
        resolve("../../output/replica-business/mobile-join-latest.json"),
        JSON.stringify({ directory }, null, 2)
      );
    } finally {
      await browser?.close();
      await server.close();
      await stop();
      await sourceSync.stop();
      await relay.close();
      source.close();
    }
  },
  480000
);

it.runIf(process.env.TAU_MOBILE_CANDIDATE_BROWSER === "1")(
  "独立候选沿生产工作线程原子加入并保留活动作用域，故障重开不更换原身份或重读已装基线",
  async () => {
    const directory = resolve("../../output/replica-business/mobile-candidate", randomUUID());
    mkdirSync(directory, { recursive: true });
    const site = join(directory, "site");
    await build({
      configFile: false,
      root: resolve("../mobile"),
      logLevel: "error",
      build: {
        outDir: site,
        rolldownOptions: { input: resolve("../mobile/validation/replication/candidate.html") },
      },
    });
    const sourceDb = new Database(join(directory, "source.db"));
    ensureMainSchema(sourceDb);
    ContentIdentityTable.establishBaseline(sourceDb);
    const identity = ContentIdentityTable.library(sourceDb);
    if (!identity) throw new Error("candidate source lacks its ordinary library identity");
    sourceDb.exec(
      "WITH RECURSIVE n(i) AS(SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1024) INSERT INTO home_panel_layout SELECT 'baseline-'||i,i,0,1 FROM n"
    );
    const policies: Record<string, TablePolicy> = Object.fromEntries(
      readReplicationCatalog(sourceDb).map(table => [table.name, { scope: "local" }])
    );
    policies.library_identity = {
      ...libraryIdentityReplicationPolicy,
      rowSnapshot: "immutable-physical@1",
    };
    policies.home_panel_layout = {};
    sourceDb.exec("ALTER TABLE home_panel_layout DROP COLUMN hidden");
    const previous = await ReplicaStore.open(
      new ReplicaDriver({}, sourceDb),
      { source: identity.sourceId, epoch: "candidate-pairing", actor: "candidate-source" },
      policies
    );
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    const provider = new LoopbackReplicaProvider(relay.url, relay.token);
    const oldProfile = previous.profile;
    const anchor = {
      sourceId: identity.sourceId,
      generation: "candidate-source-generation",
      epoch: "candidate-pairing",
      actor: "candidate-source",
      schemaRevision: SCHEMA_REVISION - 1,
      profileHash: oldProfile.hash,
    };
    rememberMainReplicaProfile(sourceDb, oldProfile);
    const originalSync = new AutomaticReplicaSync(previous, provider, SCHEMA_REVISION - 1, 60000);
    await originalSync.start();
    await originalSync.stop();
    const originalObjects = relay.objects() as { name: string; hash: string; bytes: number }[];
    previous.close({ keepDatabase: true });
    sourceDb.exec("ALTER TABLE home_panel_layout ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0");
    const upgradedProfile = await compileReplicationProfile(
      readReplicationCatalog(sourceDb),
      { ...policies, ...replicaMetadataPolicies },
      async bytes => bytesHash(bytes)
    );
    rememberMainReplicaProfileStep(sourceDb, anchor, upgradedProfile, SCHEMA_REVISION);
    const source = await ReplicaStore.open(
      new ReplicaDriver({}, sourceDb),
      { source: identity.sourceId, epoch: anchor.epoch, actor: anchor.actor },
      policies,
      undefined,
      undefined,
      undefined,
      {
        initialization: "resume",
        previousProfiles: [oldProfile],
        schemaHistory: async (db, profile) =>
          (await describeMainReplicaSchemaHistory(db, anchor, profile, SCHEMA_REVISION))?.bytes,
      }
    );
    const history = await describeMainReplicaSchemaHistory(
      sourceDb,
      anchor,
      source.profile,
      SCHEMA_REVISION
    );
    if (!history) throw new Error("upgraded source has no public rule history");
    const dataScope = { schemaRevision: anchor.schemaRevision, profile: anchor.profileHash };
    const sourceSync = new AutomaticReplicaSync(
      source,
      provider,
      SCHEMA_REVISION,
      60000,
      undefined,
      dataScope
    );
    const workingFile = join(directory, "working.db");
    const working = new Database(workingFile);
    ensureMainSchema(working);
    ContentIdentityTable.establishBaseline(working);
    working.exec(
      "INSERT INTO home_panel_layout VALUES('working-input',17,0,1);PRAGMA wal_checkpoint(TRUNCATE)"
    );
    const digest = async (file: string) => {
      const hash = createHash("sha256");
      for await (const bytes of createReadStream(file)) hash.update(bytes);
      return hash.digest("hex");
    };
    const workingHash = await digest(workingFile);
    await working.backup(join(directory, "working-before.db"));
    const names: MobileCandidateFixture["name"][] = [
      "clean",
      "commit",
      "before",
      "after",
      "legacy",
      "cancel",
      "pause",
      "rejoin",
    ];
    for (const name of names) mkdirSync(join(directory, name));
    const file = (name: string) =>
      join(
        directory,
        name,
        "replica-candidates",
        name === "rejoin" ? "rejoin-candidate" : `candidate-${name}`,
        "data.db"
      );
    let active: { name: string; port: ReturnType<typeof nativeResourcePort> } | undefined;
    let terminated = false;
    const start = (name: string) => ({
      name,
      port: nativeResourcePort(join(directory, name), join(directory, name, "native.log"), {
        test: "database::replica_library::tests::native_replica_library_ports",
        executable: process.env.TAU_NATIVE_RESOURCE_EXECUTABLE,
        environment: {},
        marker: "TAU_NATIVE_CANDIDATE_REPLY:",
      }),
    });
    const stop = async () => {
      const current = active;
      active = undefined;
      if (current)
        await current.port.close().catch(error => {
          if (!(error instanceof Error) || !/(?:96|98)/.test(error.message)) throw error;
        });
    };
    const backup = async (name: string, snapshot: string) => {
      const db = new Database(file(name), { readonly: true, fileMustExist: true });
      try {
        await db.backup(join(directory, name, snapshot + ".db"));
      } finally {
        db.close();
      }
    };
    const before = new Set<string>();
    const objectRequests: { method: string; path: string }[] = [];
    const server = await createServer({
      configFile: false,
      root: site,
      logLevel: "error",
      plugins: [
        {
          name: "candidate-native-validation",
          configureServer(current) {
            mountStorage(current, () => {
              if (!active) throw new Error("inactive validation peer");
              return active.port;
            });
            current.middlewares.use((request, response, next) => {
              if (/^\/(objects|changes)(\/|\?|$)/.test(request.url ?? ""))
                objectRequests.push({ method: request.method ?? "", path: request.url ?? "" });
              const match =
                /^\/candidate-native\/(clean|commit|before|after|legacy|cancel|pause|rejoin)$/.exec(
                  request.url ?? ""
                );
              if (!match) {
                next();
                return;
              }
              void (async () => {
                try {
                  const name = match[1];
                  if (!name) throw new Error("candidate case missing");
                  let body = "";
                  for await (const chunk of request) body += String(chunk);
                  const input = JSON.parse(body) as {
                    action: string;
                    name?: string;
                    payload?: { command?: string; payload?: { command?: string } };
                  };
                  let result: unknown;
                  if (input.action === "backup") {
                    if (
                      !input.name ||
                      !/^(before|after-failure|after-install|after-resume)$/.test(input.name)
                    )
                      throw new Error("candidate backup name invalid");
                    await backup(name, input.name);
                    result = true;
                  } else if (input.action === "reopen") {
                    await stop();
                    active = start(name);
                    terminated = false;
                    result = true;
                  } else if (input.action === "leaseClose" && (!active || active.name !== name)) {
                    result = null;
                  } else if (input.action === "leaseClose" && terminated) {
                    await stop();
                    result = null;
                  } else if (
                    input.action === "planning" &&
                    terminated &&
                    (input.payload?.command === "replica_snapshot_release" ||
                      (input.payload?.command === "replica_changeset_transfer" &&
                        input.payload.payload?.command === "release"))
                  ) {
                    // 原生进程死亡已释放登记，孤立缓存由下一次实际启动清理。
                    result = null;
                  } else {
                    if (!active || active.name !== name) {
                      await stop();
                      active = start(name);
                      terminated = false;
                    }
                    if (
                      (input.action === "bootstrapObserve" ||
                        input.action === "bootstrapCommit" ||
                        (input.action === "planning" &&
                          input.payload?.command === "replica_snapshot_open")) &&
                      !before.has(name)
                    ) {
                      await backup(name, "before");
                      before.add(name);
                    }
                    try {
                      result = await active.port.request(input);
                    } catch (error) {
                      if (error instanceof Error && /exited (96|98)\b/.test(error.message))
                        terminated = true;
                      throw error;
                    }
                  }
                  response.setHeader("content-type", "application/json");
                  response.end(JSON.stringify({ result }));
                } catch (error) {
                  response.statusCode = 500;
                  response.setHeader("content-type", "application/json");
                  response.end(
                    JSON.stringify({
                      error: error instanceof Error ? error.message : String(error),
                    })
                  );
                }
              })();
            });
          },
        },
      ],
      server: {
        hmr: false,
        watch: null,
        host: "127.0.0.1",
        port: 0,
        fs: { allow: [resolve("../..")] },
        proxy: { "/objects": relay.url, "/changes": relay.url },
      },
    });
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    const results: { initial: MobileCandidateResult; resumed?: MobileCandidateResult }[] = [];
    try {
      await sourceSync.start();
      await sourceDb.backup(join(directory, "baseline-source.db"));
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address === "string") throw new Error("candidate server absent");
      const origin = `http://127.0.0.1:${address.port}`;
      browser = await chromium.launch({
        headless: true,
        channel: process.env.TAU_BROWSER_CHANNEL ?? "chrome",
      });
      const page = await browser.newPage();
      await restrictWorker(page, site);
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      let rejoinStart = Infinity;
      for (const name of names) {
        let retired: MobileCandidateFixture["retired"];
        if (name === "rejoin") {
          rejoinStart = objectRequests.length;
          const watermark = source.peerView().devices.find(device => device.current)?.watermark;
          if (!watermark) throw new Error("缺少来源水位");
          const actor = "removed";
          const oldRecord = encodeReplicaPeerRecord({ ...watermark, actor, issuer: actor });
          await provider.putImmutable(
            libraryObjectRoot(identity.sourceId, anchor.epoch) +
              "peers/" +
              bytesHash(Buffer.from(actor)) +
              "/" +
              bytesHash(oldRecord) +
              ".json",
            oldRecord
          );
          await sourceSync.flush();
          await sourceSync.retireDevice(actor);
          const digest = source.peerView().retirementDigests?.[0];
          if (!digest) throw new Error("移除原件缺失");
          retired = { actor, digest };
          source.write(db => db.exec("INSERT INTO home_panel_layout VALUES('rejoin-tail',17,1,0)"));
          await sourceSync.flush();
        }
        const fixture: MobileCandidateFixture = {
          retired,
          name,
          pairing: JSON.stringify({
            format: "tau-replica-pairing",
            version: 1,
            sourceId: identity.sourceId,
            epoch: "candidate-pairing",
            profileHash: source.profile.hash,
            schemaRevision: SCHEMA_REVISION,
            dataScope,
            schemaHistory: history.hash,
          }),
          policies: { ...policies, ...replicaMetadataPolicies },
          relayUrl: origin,
          relayToken: relay.token,
        };
        await page.goto(`${origin}/validation/replication/candidate.html`);
        await page.waitForFunction(
          () => typeof window.runMobileCandidateBrowser === "function",
          {},
          { timeout: 30000 }
        );
        const initial = await page.evaluate(
          value => window.runMobileCandidateBrowser(value),
          fixture
        );
        expect(initial.fullGateRetained).toBe(true);
        expect(initial.activeScopePreserved).toBe(true);
        await stop();
        if (name === "legacy") {
          expect(initial.checkpointReads).toBe(0);
          results.push({ initial });
          continue;
        }
        expect(initial.registration.phase).toBe("active");
        expect(initial.nativeCommands).toContain("replica_library_bootstrap_planning");
        expect(initial.nativeCommands).not.toContain("replica_library_bootstrap_observe");
        expect(initial.nativeCommands).not.toContain("replica_library_bootstrap_commit");
        expect(initial.leaseReleased).toBe(true);
        if (retired) {
          const { digest } = retired;
          const target = new Database(file(name), { readonly: true, fileMustExist: true });
          try {
            expect(initial.registration.actor).not.toBe(retired.actor);
            expect(
              target.prepare("SELECT actor_id,next_sequence FROM replica_state").get()
            ).toEqual({
              actor_id: initial.registration.actor,
              next_sequence: 0,
            });
            expect(
              target
                .prepare("SELECT panel_id FROM home_panel_layout WHERE panel_id='rejoin-tail'")
                .pluck()
                .get()
            ).toBe("rejoin-tail");
            expect(target.prepare("SELECT * FROM replica_outbox").all()).toEqual([]);
            expect(
              objectRequests.slice(rejoinStart).some(request => request.path.includes(digest))
            ).toBe(true);
          } finally {
            target.close();
          }
          results.push({ initial });
          continue;
        }
        await page.reload();
        await page.waitForFunction(() => typeof window.runMobileCandidateBrowser === "function");
        const resumed = await page.evaluate(value => window.runMobileCandidateBrowser(value), {
          ...fixture,
          resume: true,
        });
        expect(resumed.checkpointReads).toBe(0);
        expect(resumed.leaseReleased).toBe(true);
        expect(resumed.registration).toEqual(initial.registration);
        expect(resumed.activeScopePreserved).toBe(true);
        await stop();
        const target = new Database(file(name), { readonly: true, fileMustExist: true });
        try {
          const originals = new Map(
            source
              .checkpoint()
              .rows.map(row => [JSON.stringify([row.ref.table, row.ref.key, row.ref.birth]), row])
          );
          expect(replicaMetadataStorageReady(target)).toBe(true);
          const identities = new ReplicaIdentities(target);
          const witnesses = target
            .prepare(
              "SELECT i.row_key,r.baseline FROM replica_identity i JOIN replica_rows r ON r.id=i.id WHERE i.table_name='library_identity' AND r.baseline IS NOT NULL"
            )
            .all() as { row_key: Uint8Array; baseline: Buffer }[];
          expect(witnesses.length).toBeGreaterThan(0);
          for (const record of witnesses) {
            const ref = identities.reference(record.row_key, "library_identity");
            const original = originals.get(JSON.stringify([ref.table, ref.key, ref.birth]));
            if (!original) throw new Error("native witness has no original fact");
            const witness = readReplicaRowWitness(record.baseline);
            expect(witness?.sha256).toBe(
              createHash("sha256").update(canonicalJson(original)).digest("hex")
            );
            expect(
              target
                .prepare(
                  "SELECT profile_hash,event_id,actor,clock,sequence FROM replica_row_origins WHERE id=?"
                )
                .get(witness!.origin)
            ).toEqual({
              profile_hash: oldProfile.hash,
              event_id: original.lifecycleEvent,
              ...original.lifecycle,
            });
          }
          expect(
            target
              .prepare(
                "SELECT id,source_id,baseline_id,create_time FROM library_identity ORDER BY id"
              )
              .safeIntegers()
              .all()
          ).toEqual(
            sourceDb
              .prepare(
                "SELECT id,source_id,baseline_id,create_time FROM library_identity ORDER BY id"
              )
              .safeIntegers()
              .all()
          );
          expect(
            target.prepare("SELECT * FROM home_panel_layout ORDER BY panel_id").safeIntegers().all()
          ).toEqual(
            sourceDb
              .prepare("SELECT * FROM home_panel_layout ORDER BY panel_id")
              .safeIntegers()
              .all()
          );
          expect(
            target
              .prepare("SELECT source_id,baseline_id,create_time FROM library_identity")
              .safeIntegers()
              .all()
          ).toEqual(
            sourceDb
              .prepare("SELECT source_id,baseline_id,create_time FROM library_identity")
              .safeIntegers()
              .all()
          );
          expect(target.prepare("SELECT * FROM replica_events").all()).toEqual([]);
          expect(target.prepare("SELECT * FROM replica_outbox").all()).toEqual([]);
          const checkpointHeader = (db: Database.Database) => {
            const raw = db.prepare("SELECT checkpoint FROM replica_state").pluck().get() as Buffer;
            const { protocol, source, epoch, profile, id } = JSON.parse(
              raw.toString()
            ) as import("@tau/db-schema/replication").ReplicaCheckpoint;
            return { protocol, source, epoch, profile, id };
          };
          // 基线存储可从行内切到分片；身份、业务事实与原事件必须一致。
          expect(checkpointHeader(target)).toEqual(checkpointHeader(sourceDb));
          const path = JSON.parse(
            target
              .prepare("SELECT value FROM schema_meta WHERE key='replica:profile-path'")
              .pluck()
              .get() as string
          );
          expect(path).toMatchObject({
            generation: `candidate-${name}`,
            actor: resumed.registration.actor,
            sourceId: identity.sourceId,
            epoch: anchor.epoch,
          });
          expect(path.steps.map((step: { profile: string }) => step.profile)).toEqual([
            oldProfile.hash,
            source.profile.hash,
          ]);
          expect(
            target
              .prepare("SELECT value FROM schema_meta WHERE key=?")
              .pluck()
              .get(`replica:definition:${oldProfile.hash}`)
          ).toBeUndefined();
          expect(
            target
              .prepare("SELECT value FROM schema_meta WHERE key=?")
              .pluck()
              .get(`replica:compiled:${oldProfile.hash}`)
          ).toBeTypeOf("string");
        } finally {
          target.close();
        }
        results.push({ initial, resumed });
      }
      expect(errors).toEqual([]);
      expect(objectRequests.length).toBeGreaterThan(0);
      const root = libraryObjectRoot(identity.sourceId, anchor.epoch);
      for (const [index, request] of objectRequests.entries()) {
        expect(request.method).toBe("GET");
        const url = new URL(request.path, "http://candidate.test");
        if (url.pathname.startsWith("/objects/")) {
          expect(decodeURIComponent(url.pathname.slice("/objects/".length)).startsWith(root)).toBe(
            true
          );
          expect(url.search).toBe("");
        } else {
          expect(url.pathname).toBe("/objects");
          const prefix = url.searchParams.get("prefix");
          if (index >= rejoinStart) expect(prefix?.startsWith(root)).toBe(true);
          else
            expect([
              `${root}schema/`,
              `${root}data/epoch-${replicaVersion.protocolEpoch}/rollups/manifests/`,
            ]).toContain(prefix);
          expect(
            [...url.searchParams.keys()].every(key => key === "prefix" || key === "after")
          ).toBe(true);
        }
      }
      for (const original of originalObjects)
        expect(
          (relay.objects() as { name: string; hash: string; bytes: number }[]).find(
            object => object.name === original.name
          )
        ).toEqual(original);
      expect(working.open).toBe(true);
      expect(await digest(workingFile)).toBe(workingHash);
      await working.backup(join(directory, "working-after.db"));
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify(
          {
            directory,
            sourceId: identity.sourceId,
            profile: source.profile.hash,
            workingHash,
            results,
            objectRequests,
            constructionOnly: true,
            fullObjectiveComplete: false,
          },
          null,
          2
        )
      );
      console.info(`[mobile-candidate] ${directory}`);
    } finally {
      await browser?.close();
      await server.close();
      await stop();
      await sourceSync.stop();
      await relay.close();
      source.close();
      working.close();
    }
  },
  360000
);

const fullJoinBudget = Number(process.env.TAU_MOBILE_FULL_JOIN_TIMEOUT_MS ?? 3600000);
if (!Number.isSafeInteger(fullJoinBudget) || fullJoinBudget < 60000 || fullJoinBudget > 7200000)
  throw new Error("full-library join validation budget is invalid");

it.runIf(
  Boolean(process.env.TAU_MOBILE_FULL_JOIN_SOURCE && process.env.TAU_MOBILE_FULL_JOIN_RELAY)
)(
  "真实全库从已发布瘦身来源经普通候选加入，自动接收全部事件与原件后冷重开不回传旧事实",
  async () => {
    const sourceFile = resolve(process.env.TAU_MOBILE_FULL_JOIN_SOURCE ?? "");
    const relayInput = resolve(process.env.TAU_MOBILE_FULL_JOIN_RELAY ?? "");
    for (const file of [sourceFile, relayInput]) {
      const within = relative(resolve("../../output/replica-business"), file);
      if (isAbsolute(within) || within.startsWith(".."))
        throw new Error("full join requires isolated validation materials");
    }
    const resume = process.env.TAU_MOBILE_FULL_JOIN_RESUME;
    const directory = resume
      ? resolve(resume)
      : resolve("../../output/replica-business/mobile-full-join", randomUUID());
    const owned = relative(resolve("../../output/replica-business/mobile-full-join"), directory);
    if (isAbsolute(owned) || owned.startsWith(".."))
      throw new Error("full join resume is outside isolated candidates");
    const receiver = join(directory, "receiver");
    mkdirSync(receiver, { recursive: true });
    const checksum = async (file: string) => {
      const hash = createHash("sha256");
      for await (const bytes of createReadStream(file)) hash.update(bytes);
      return hash.digest("hex");
    };
    const sourceHash = await checksum(sourceFile),
      relayHash = await checksum(relayInput);
    const source = new Database(sourceFile, { readonly: true, fileMustExist: true });
    const state = source
      .prepare("SELECT source_id,epoch,actor_id,profile_hash FROM replica_state")
      .get() as {
      source_id: string;
      epoch: string;
      actor_id: string;
      profile_hash: string;
    };
    const profile = await recoverMainReplicaProfile(source, state.profile_hash);
    const audit = auditMainReplicationCatalog(readReplicationCatalog(source));
    expect(audit.issues).toEqual([]);
    expect(source.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(0);
    const stored = JSON.parse(
      source
        .prepare("SELECT value FROM schema_meta WHERE key='replica:profile-path'")
        .pluck()
        .get() as string
    ) as {
      generation: string;
      steps: { profile: string; schemaRevision: number }[];
    };
    const first = stored.steps[0];
    if (!first) throw new Error("full join source lacks its original profile path");
    const anchor = {
      sourceId: state.source_id,
      epoch: state.epoch,
      actor: state.actor_id,
      generation: stored.generation,
      profileHash: first.profile,
      schemaRevision: first.schemaRevision,
    };
    const path = readMainReplicaProfilePath(source, anchor);
    const history = await describeMainReplicaSchemaHistory(
      source,
      anchor,
      profile,
      SCHEMA_REVISION
    );
    const originalRelay = new Database(relayInput, { readonly: true, fileMustExist: true });
    try {
      if (!resume) await originalRelay.backup(join(directory, "relay.db"));
    } finally {
      originalRelay.close();
    }
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    const report: Record<string, unknown> = {
      passed: false,
      source: sourceFile,
      sourceSha256: sourceHash,
      relayInput,
      platform: "production Chrome Worker/WASM with real Rust SQLite; not an actual phone",
      sourceBytes: statSync(sourceFile).size,
      retainedSourceRecords: source.prepare("SELECT count(*) FROM replica_outbox").pluck().get(),
      independentBusinessHistoryReplayPending: true,
      resumedPublishedCandidate: Boolean(resume),
    };
    const commands: { stage: string; action: string; command?: string }[] = [];
    let stage = "candidate",
      peak = 0,
      aggregatePeak = 0,
      recordedAt = 0;
    let port: ReturnType<typeof nativeResourcePort> | undefined;
    let browser: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | undefined;
    let server: Awaited<ReturnType<typeof createServer>> | undefined;
    const started = performance.now();
    const sample = () => {
      const rows = execFileSync("ps", ["-axo", "pid=,ppid=,rss="], { encoding: "utf8" })
        .trim()
        .split("\n")
        .map(line => line.trim().split(/\s+/).map(Number));
      const owned = new Set([process.pid]);
      for (let count = -1; count !== owned.size;) {
        count = owned.size;
        for (const [pid, parent] of rows) if (owned.has(parent)) owned.add(pid);
      }
      let total = 0;
      for (const [pid, , rss] of rows)
        if (owned.has(pid)) {
          peak = Math.max(peak, rss * 1024);
          total += rss * 1024;
        }
      aggregatePeak = Math.max(aggregatePeak, total);
      if (Date.now() - recordedAt >= 10000) {
        recordedAt = Date.now();
        writeFileSync(
          join(directory, "progress.json"),
          JSON.stringify({
            stage,
            elapsedMs: performance.now() - started,
            peakSingleProcessRssBytes: peak,
            peakAggregateRssBytes: aggregatePeak,
            nativeCommands: commands.length,
          })
        );
      }
    };
    const sampling = setInterval(sample, 250);
    const deadline = setTimeout(() => {
      report.validationTimedOut = true;
      void browser?.close();
    }, fullJoinBudget);
    let target = "";
    let failure: unknown;
    let failed = false;
    const cleanupErrors: unknown[] = [];
    const candidate = join(receiver, "replica-candidates", "candidate-clean", "data.db");
    const openCandidate = () =>
      nativeResourcePort(receiver, join(directory, "candidate-native.log"), {
        executable: process.env.TAU_NATIVE_RESOURCE_EXECUTABLE,
        test: "database::replica_library::tests::native_replica_library_ports",
        environment: {},
        marker: "TAU_NATIVE_CANDIDATE_REPLY:",
      });
    const stop = async () => {
      const current = port;
      port = undefined;
      await current?.close();
    };
    try {
      report.publishedSourceFrames = await verifyPublishedFrames(
        source,
        new LoopbackReplicaProvider(relay.url, relay.token),
        mainPublishedEventRoots({ source: state.source_id, epoch: state.epoch }, first)
      );
      // 保留中断现场的旧构建，重开只装载本轮 Worker。
      const site = join(directory, resume ? `site-${randomUUID()}` : "site");
      await build({
        configFile: false,
        root: resolve("../mobile"),
        logLevel: "error",
        build: {
          outDir: site,
          rolldownOptions: {
            input: [
              resolve("../mobile/validation/replication/candidate.html"),
              resolve("../mobile/validation/replication/index.html"),
            ],
            output: { strictExecutionOrder: true },
          },
        },
      });
      port = openCandidate();
      server = await createServer({
        configFile: false,
        root: site,
        logLevel: "error",
        plugins: [
          {
            name: "full-library-join-native",
            configureServer(current) {
              mountStorage(current, () => {
                if (!port) throw new Error("full join native port is closed");
                return port;
              });
              current.middlewares.use((request, response, next) => {
                if (!["/candidate-native/clean", "/replica-native"].includes(request.url ?? "")) {
                  next();
                  return;
                }
                void (async () => {
                  try {
                    let body = "";
                    for await (const chunk of request) body += String(chunk);
                    const input = JSON.parse(body) as {
                      action: string;
                      name?: string;
                      payload?: { command?: string };
                    };
                    commands.push({ stage, action: input.action, command: input.payload?.command });
                    let result: unknown;
                    if (stage === "candidate" && input.action === "backup") {
                      if (!input.name || !/^(after-install|after-resume)$/.test(input.name))
                        throw new Error("invalid candidate backup name");
                      const db = new Database(candidate, { readonly: true, fileMustExist: true });
                      try {
                        await db.backup(join(directory, input.name + ".db"));
                      } finally {
                        db.close();
                      }
                    } else if (input.action === "reopen") {
                      await stop();
                      port =
                        stage === "candidate"
                          ? openCandidate()
                          : nativeResourcePort(receiver, join(directory, "receiver-native.log"), {
                              executable: process.env.TAU_NATIVE_RESOURCE_EXECUTABLE,
                              test: "database::capture::tests::native_capture_ports",
                              environment: { TAU_NATIVE_CAPTURE_DB: target },
                              marker: "TAU_NATIVE_CAPTURE_REPLY:",
                            });
                      result = true;
                    } else {
                      if (!port) throw new Error("full join native port is closed");
                      result = await port.request(input);
                    }
                    response.setHeader("content-type", "application/json");
                    response.end(JSON.stringify({ result }));
                  } catch (error) {
                    response.statusCode = 500;
                    response.setHeader("content-type", "application/json");
                    response.end(
                      JSON.stringify({
                        error: error instanceof Error ? error.message : String(error),
                      })
                    );
                  }
                })();
              });
            },
          },
        ],
        server: {
          host: "127.0.0.1",
          port: resume
            ? (() => {
                const history = new Database(join(directory, "browser-profile/Default/History"), {
                  readonly: true,
                  fileMustExist: true,
                });
                try {
                  const urls = history
                    .prepare("SELECT url FROM urls WHERE url LIKE '%/validation/replication/%'")
                    .pluck()
                    .all() as string[];
                  const origins = [...new Set(urls.map(url => new URL(url).origin))];
                  if (origins.length !== 1 || new URL(origins[0]).hostname !== "127.0.0.1")
                    throw new Error("retained browser origin is ambiguous");
                  return Number(new URL(origins[0]).port);
                } finally {
                  history.close();
                }
              })()
            : 0,
          strictPort: Boolean(resume),
          fs: { allow: [resolve("../..")] },
          proxy: { "/objects": relay.url, "/changes": relay.url },
        },
      });
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address === "string") throw new Error("full join server absent");
      const origin = `http://127.0.0.1:${address.port}`;
      browser = await chromium.launchPersistentContext(join(directory, "browser-profile"), {
        headless: true,
        channel: process.env.TAU_BROWSER_CHANNEL ?? "chrome",
      });
      const page = await browser.newPage();
      await restrictWorker(page, site);
      page.on("console", message => {
        if (message.text().startsWith("[replica:"))
          appendFileSync(join(directory, "worker-diagnostics.log"), message.text() + "\n");
      });
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      const fixture: MobileCandidateFixture = {
        name: "clean",
        pairing: JSON.stringify({
          format: "tau-replica-pairing",
          version: 1,
          sourceId: state.source_id,
          epoch: state.epoch,
          profileHash: profile.hash,
          schemaRevision: SCHEMA_REVISION,
          dataScope: path.steps[0],
          ...(history ? { schemaHistory: history.hash } : {}),
        }),
        policies: audit.policies,
        incompatiblePolicies: { ...audit.policies, home_panel_layout: { scope: "local" } },
        relayUrl: origin,
        relayToken: relay.token,
      };
      await page.goto(`${origin}/validation/replication/candidate.html`);
      await page.waitForFunction(() => typeof window.runMobileCandidateBrowser === "function");
      if (!resume) {
        const result = await page.evaluate(
          value => window.runMobileCandidateBrowser(value),
          fixture
        );
        expect(result.fullGateRetained).toBe(true);
        expect(result.activeScopePreserved).toBe(true);
        expect(result.leaseReleased).toBe(true);
        report.installed = result;
      }
      const published = await page.evaluate(
        value => window.publishMobileCandidateBrowser(value),
        fixture
      );
      expect(published.failed).toBeUndefined();
      expect(published.database).toBe("paired.db");
      expect(published.activeScopePreserved).toBe(true);
      expect(published.fullGateRetained).toBe(true);
      if (!published.registration)
        throw new Error("published candidate lost its durable registration");
      const installed = { registration: published.registration };
      report.installed ??= installed;
      report.installElapsedMs = performance.now() - started;
      report.published = published;
      target = await port.request<string>({ action: "publishedPath", database: "paired.db" });
      const targetScope = relative(receiver, target);
      if (!target || isAbsolute(targetScope) || targetScope.startsWith(".."))
        throw new Error("published database escaped its candidate directory");
      report.target = target;
      await stop();
      stage = "receive";
      port = nativeResourcePort(receiver, join(directory, "receiver-native.log"), {
        executable: process.env.TAU_NATIVE_RESOURCE_EXECUTABLE,
        test: "database::capture::tests::native_capture_ports",
        environment: { TAU_NATIVE_CAPTURE_DB: target },
        marker: "TAU_NATIVE_CAPTURE_REPLY:",
      });
      await page.goto(`${origin}/validation/replication/index.html`);
      await page.waitForFunction(() => typeof window.runReplicationUpgrade === "function");
      expect(report.validationTimedOut).not.toBe(true);
      const resourceIds = source
        .prepare(
          "SELECT blob_id FROM resource_local_files WHERE blob_id NOT IN (SELECT resource_id FROM resource_sync_blacklist WHERE resource_id IS NOT NULL) ORDER BY blob_id"
        )
        .pluck()
        .all() as string[];
      const received = await page.evaluate(input => window.runReplicationUpgrade(input), {
        resourceIds,
        registration: installed.registration,
        policies: audit.policies,
        relayToken: relay.token,
        drainResources: true as const,
        resumeCurrent: true as const,
        expectedProfileHash: profile.hash,
        receiveOnly: true as const,
      });
      expect(received.puts).toEqual([]);
      expect(received.coldPuts).toEqual([]);
      expect(errors).toEqual([]);
      report.received = received;
      report.receiveElapsedMs = performance.now() - started - Number(report.installElapsedMs);
      await stop();
      stage = "verify";
      const db = new Database(target, { readonly: true, fileMustExist: true });
      try {
        const previous = await Promise.all(
          path.steps.slice(0, -1).map(step => recoverMainReplicaProfile(source, step.profile))
        );
        const digest = async (connection: Database.Database) => {
          const hash = createHash("sha256");
          let count = 0;
          for (const page of nativeRowReader(
            connection,
            profile,
            audit.policies,
            previous
          ).currentPages()) {
            for (const row of page) {
              hash.update(canonicalJson(row) + "\n");
              count++;
            }
            // 大库对账不要阻塞评测进程接收心跳和采样。
            await new Promise<void>(resolve => setImmediate(resolve));
          }
          expect(count).toBeGreaterThan(600000);
          return { rows: count, sha256: hash.digest("hex") };
        };
        const expected = await digest(source);
        expect(await digest(db)).toEqual(expected);
        report.logicalState = expected;
        expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(db.pragma("foreign_key_check")).toEqual([]);
        const events = (connection: Database.Database) =>
          connection
            .prepare(
              "SELECT id,actor,sequence,lamport,payload,equivocated FROM replica_events ORDER BY id"
            )
            .safeIntegers()
            .all();
        expect(events(db)).toEqual(events(source));
        expect(db.prepare("SELECT count(*) FROM replica_outbox").pluck().get()).toBe(0);
        expect(db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(0);
        let files = 0,
          bytes = 0;
        const excluded = new Set(
          source
            .prepare(
              "SELECT resource_id FROM resource_sync_blacklist WHERE resource_id IS NOT NULL"
            )
            .pluck()
            .all() as string[]
        );
        let excludedFiles = 0;
        for (const row of source
          .prepare("SELECT blob_id,file_path FROM resource_local_files ORDER BY blob_id")
          .iterate() as Iterable<{ blob_id: string; file_path: string }>) {
          if (excluded.has(row.blob_id)) {
            excludedFiles++;
            continue;
          }
          const path = db
            .prepare("SELECT file_path FROM resource_local_files WHERE blob_id=?")
            .pluck()
            .get(row.blob_id);
          expect(typeof path).toBe("string");
          if (typeof path !== "string") throw new Error("received resource missing");
          const within = relative(receiver, path);
          expect(!isAbsolute(within) && !within.startsWith("..")).toBe(true);
          expect(await checksum(path)).toBe(await checksum(row.file_path));
          bytes += statSync(path).size;
          files++;
        }
        expect(files).toBeGreaterThan(0);
        report.resources = {
          files,
          bytes,
          rawBytesEqual: true,
          explicitlyExcludedSourceFiles: excludedFiles,
        };
      } finally {
        db.close();
      }
      expect(report.validationTimedOut).not.toBe(true);
      report.passed = true;
    } catch (error) {
      failure = error;
      failed = true;
      report.failureName = error instanceof Error ? error.name : "UnknownFailure";
    } finally {
      clearTimeout(deadline);
      clearInterval(sampling);
      sample();
      for (const close of [
        () => browser?.close(),
        () => server?.close(),
        stop,
        () => relay.close(),
        () => source.close(),
      ]) {
        try {
          await close();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (cleanupErrors.length) {
        report.passed = false;
        report.cleanupFailures = cleanupErrors.map(error =>
          error instanceof Error ? error.name : "UnknownFailure"
        );
      }
      report.elapsedMs = performance.now() - started;
      report.peakSingleProcessRssBytes = peak;
      report.peakAggregateRssBytes = aggregatePeak;
      report.memoryScope =
        "250ms sampled harness and descendants; aggregate RSS can double count shared pages";
      report.sourceUnchanged = (await checksum(sourceFile)) === sourceHash;
      report.relayInputUnchanged = (await checksum(relayInput)) === relayHash;
      if (!report.sourceUnchanged || !report.relayInputUnchanged) report.passed = false;
      report.commands = commands;
      report.stage = stage;
      writeFileSync(join(directory, "summary.json"), JSON.stringify(report, null, 2));
      console.info(`[mobile-full-join] ${directory}`);
    }
    if (failed) throw failure;
    if (cleanupErrors.length)
      throw new AggregateError(cleanupErrors, "full join cleanup failed; original report retained");
    expect(report.sourceUnchanged).toBe(true);
    expect(report.relayInputUnchanged).toBe(true);
  },
  fullJoinBudget + 300000
);

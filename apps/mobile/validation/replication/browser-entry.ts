import { deliverBusinessChanges } from "./deliver-business";
import type { FilePlanningFixture } from "./file-planning.worker";
import { browserNativePort } from "./actor-rejoin-entry";
import {
  ReplicaDiagnostics,
  type ReplicaDiagnosticEvent,
} from "@tau/database-replication/diagnostics";
import { readMobileReplicaDiagnostics } from "../../src/services/replica-diagnostics";
import { ReplicaStore } from "@tau/database-replication/store";
import { mainReplicaProtocolOptions } from "@tau/database-replication/main/storage";
import type { CapturedSourceConfiguration } from "@tau/database-replication/captured-source";
import { createMobileCapturePlanner, type ReplicaInvoke } from "../../src/services/replica-capture";
import {
  buildMobileLocalReplay,
  bootstrapMobileReplicaWorker,
  mobileReplicaArchive,
  createMobileReplicaWorker,
  prepareOfflineCaptures,
} from "../../src/services/replica-worker/endpoint";
import { settleLibraryRequests } from "../../src/services/ipc-requests";
import type { MobileReplicaHost } from "../../src/services/replica-host";
import { restoreMobileReplicaRegistration } from "../../src/services/replica-registration";
import { setActiveDatabase, databaseReplacementState } from "../../src/services/database-runtime";
import { prepareActiveMobileReplicaUpgrade } from "../../src/services/replica-upgrade";
import type { ReplicaRegistration } from "@tau/database-replication/registration";
import {
  ReplicaRegistrations,
  replicaRegistrationKey,
  readReplicaRegistration,
} from "@tau/database-replication/registration";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { HttpReplicaProvider } from "@tau/database-replication/http-provider";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import { Buffer } from "@tau/database-replication/bytes";
import {
  canonicalJson,
  encodeReplicaPeerRecord,
  wrapReplicaPublicationFrame,
  type TablePolicy,
} from "@tau/db-schema/replication";

const assert = (condition: unknown, message: string): void => {
  if (!condition) throw new Error(message);
};
export interface BrowserReplicaFixture {
  configuration: CapturedSourceConfiguration;
  policies: Record<string, TablePolicy>;
  schema: string;
  relayToken: string;
}
export async function runMobileArchive(fixture: BrowserReplicaFixture) {
  const { native, transport } = browserNativePort();
  const scope = { database: "library", configuration: fixture.configuration };
  const options = { policies: fixture.policies };
  setActiveDatabase(scope.database);
  const worker = await createMobileReplicaWorker(
    scope,
    { ...options, bootstrap: "create" },
    () => undefined,
    transport
  );
  let sync: AutomaticReplicaSync | undefined;
  try {
    const actor = scope.configuration.actor;
    const token = await window.openArchiveRelay();
    const provider = new HttpReplicaProvider(location.origin, fixture.relayToken, {
      archive: { actor, token },
    });
    const write = (change = "") =>
      native({
        action: "write",
        sql: "UPDATE browser_facts SET score=score+1 WHERE id=1;" + change,
      });
    await write(`INSERT INTO browser_refs(owner) VALUES(1);
      INSERT INTO browser_settings VALUES('mode','local');
      INSERT INTO browser_items(name) VALUES('item');
      INSERT INTO browser_slots(name) VALUES('page')`);
    await write(`DELETE FROM browser_refs WHERE owner=1;
      DELETE FROM browser_settings; DELETE FROM browser_items; DELETE FROM browser_slots`);
    sync = new AutomaticReplicaSync(
      worker.endpoint,
      provider,
      SCHEMA_REVISION,
      60000,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "idle",
      mobileReplicaArchive(
        scope,
        options,
        worker,
        provider,
        SCHEMA_REVISION,
        new AbortController().signal,
        undefined,
        transport
      )
    );
    await sync.start();
    await window.waitForArchive();
    await write();
    await sync.flush();
    await window.waitForLocalCollection();
    await sync.flush();
    await window.waitForRemoteCollection();
    return (await worker.endpoint.peerPosition?.())?.applied[actor];
  } finally {
    await sync?.stop();
    await worker.close();
    setActiveDatabase("");
  }
}

export async function joinMobileArchive(input: {
  fixture: BrowserReplicaFixture;
  token: string;
  archive?: ReplicaRegistration["archive"];
}) {
  const { native, transport } = browserNativePort();
  const { fixture, archive, token } = input;
  const { configuration, policies } = fixture;
  const scope = { database: "library", configuration };
  const provider = new HttpReplicaProvider(location.origin, fixture.relayToken, {
    archive: { actor: configuration.actor, token },
  });
  const profileAnchor = { ...configuration, archive, schemaRevision: SCHEMA_REVISION };
  setActiveDatabase(scope.database);
  try {
    await bootstrapMobileReplicaWorker(
      scope,
      { policies, bootstrap: "join", schemaRevision: SCHEMA_REVISION, profileAnchor },
      () => undefined,
      transport,
      provider
    );
    await native({ action: "reopen" });
    const worker = await createMobileReplicaWorker(
      scope,
      { policies, profileAnchor },
      () => undefined,
      transport
    );
    const sync = new AutomaticReplicaSync(worker.endpoint, provider, SCHEMA_REVISION, 60000);
    try {
      const before = await worker.endpoint.peerPosition?.();
      await sync.start();
      const through = await worker.endpoint.peerPosition?.();
      await native({ action: "write", sql: "UPDATE browser_facts SET score=score+7 WHERE id=1" });
      await sync.flush();
      return {
        before: before?.applied,
        through: through?.applied,
        sequence: await worker.endpoint.localSequence?.(),
      };
    } finally {
      await sync.stop();
      await worker.close();
    }
  } finally {
    setActiveDatabase("");
  }
}

export async function runMobileLocalReplay(fixture: BrowserReplicaFixture) {
  const { native, transport } = browserNativePort();
  const scope = { database: "library", configuration: fixture.configuration };
  const options = { policies: fixture.policies };
  const check = () => undefined;
  const { signal } = new AbortController();
  setActiveDatabase(scope.database);
  let worker: Awaited<ReturnType<typeof createMobileReplicaWorker>> | undefined;
  try {
    worker = await createMobileReplicaWorker(
      scope,
      { ...options, bootstrap: "create" },
      check,
      transport
    );
    for (let i = 1; i <= 4; i++)
      await native({ action: "write", sql: "UPDATE browser_facts SET score=score+1 WHERE id=1" });
    const sync = new AutomaticReplicaSync(
      worker.endpoint,
      new HttpReplicaProvider(location.origin, fixture.relayToken),
      SCHEMA_REVISION,
      60000
    );
    try {
      await sync.start();
      await sync.flush();
    } finally {
      await sync.stop();
    }
    const current = (await worker.endpoint.peerView?.())?.devices.find(d => d.current)?.watermark;
    if (!current || !current.settled || current.applied[current.actor] !== "4")
      throw new Error("本机未确认四笔编辑");
    // 无发布组的连续历史可直接接续。补入完整组后冷启动才需要重新核对旧裁决。
    const manifest = canonicalJson({
      id: "group",
      events: [current.actor + "#1", current.actor + "#2"],
    });
    for (const frame of (await worker.endpoint.frames()).slice(0, 2))
      await worker.endpoint.receive(wrapReplicaPublicationFrame(frame, manifest));
    await worker.endpoint.reconcile();
    const partial = encodeReplicaPeerRecord({
      ...current,
      actor: "slow",
      issuer: "slow",
      applied: { [current.actor]: "2" },
    });
    assert((await worker.endpoint.receivePeer?.(partial)) === "known", "慢端进度未被接纳");
    const groups = await worker.endpoint.rows(
      "SELECT 1 AS present FROM replica_publications LIMIT 1"
    );
    assert(groups.length > 0, "手机未识别需要重放的发布组");
    const inventory = () => native<number>({ action: "snapshotInventory" });
    const active = await inventory();
    assert(active > 0, "前台未持有收件快照");
    let dropped = false;
    const loseArchiveReply: ReplicaInvoke = async <T>(
      command: string,
      args: { payload: unknown }
    ) => {
      const result = await transport<T>(command, args);
      if (command === "replica_snapshot_open") {
        const { purpose } = args.payload as { purpose: { archive: string } };
        assert(
          typeof purpose.archive === "string" && (result as { id?: string }).id === purpose.archive,
          "归档租约回执不匹配"
        );
        assert((await inventory()) === active + 1, "原生归档快照未创建");
        dropped = true;
        throw new Error("injected lost archive open reply");
      }
      return result;
    };
    await buildMobileLocalReplay(scope, options, check, signal, undefined, loseArchiveReply).then(
      () => {
        throw new Error("没有归档租约回执却完成构建");
      },
      () => assert(dropped, "归档未到达回执丢失点")
    );
    assert((await inventory()) === active, "归档回执丢失后仍有孤立文件或误关前台租约");
    assert((await worker.endpoint.peerPosition?.())?.localSequence === "4", "前台输入无法继续读取");
    const cache = await buildMobileLocalReplay(scope, options, check, signal, undefined, transport);
    if (!cache) throw new Error("归档未生成独立本机基线");
    await worker.setLocalReplay(cache);
    await worker.close();
    const verify = async (value: string) => {
      await native({ action: "reopen" });
      worker = await createMobileReplicaWorker(
        scope,
        options,
        check,
        transport,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        value
      );
      try {
        await worker.endpoint.reconcile();
        return (await worker.diagnostics()).replay?.events;
      } finally {
        await worker.close();
      }
    };
    const hit = await verify(cache);
    const fallback = await verify(cache.slice(0, -1));
    return { hit, fallback };
  } finally {
    await worker?.close();
    setActiveDatabase("");
  }
}

export async function runReplicationBrowser(fixture: BrowserReplicaFixture) {
  let closed = false,
    writes = 0,
    faults = 0;
  let injection: "late" | "stale" | "lost" | "crash" | undefined;
  let mobile: Awaited<ReturnType<typeof createMobileReplicaWorker>> | undefined;
  let host: MobileReplicaHost | undefined;
  let readBarrier: { reached(): void; wait: Promise<void> } | undefined;
  let failNextQuery = false;
  let startupBarrier:
    | {
        command: "replica_capture_observe" | "replica_capture_registration";
        reached(): void;
        wait: Promise<void>;
      }
    | undefined;
  let bootstrapBarrier: { reached(): void; wait: Promise<void> } | undefined;
  let bootstrapStreamBarrier:
    | { command: string; lostReply?: boolean; reached(): void; wait: Promise<void> }
    | undefined;
  let legacyBootstrapCalls = 0;
  let fileBarrier:
    | { command: string; lostReply?: boolean; reached(): void; wait: Promise<void> }
    | undefined;
  let receiveFaults = 0,
    crashes = 0,
    notices = 0;
  let heartbeatTicks = 0;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const native = async <T>(input: unknown): Promise<T> => {
    const response = await fetch("/replica-native", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    const value = (await response.json()) as { result?: T; error?: string };
    if (!response.ok || value.error)
      throw new Error(value.error ?? `native failure ${response.status}`);
    return value.result as T;
  };
  setActiveDatabase("library");
  const scope = { database: "library", configuration: fixture.configuration };
  const diagnosticEvents: ReplicaDiagnosticEvent[] = [];
  const diagnostics = new ReplicaDiagnostics(
    {
      source: scope.configuration.sourceId,
      epoch: scope.configuration.epoch,
      actor: scope.configuration.actor,
    },
    event => diagnosticEvents.push(event)
  );
  const transport: ReplicaInvoke = async <T>(
    command: string,
    args: { payload: unknown }
  ): Promise<T> => {
    if (command === "replica_changeset_transfer") {
      const result = await native<T>({ action: "bootstrapStream", payload: args.payload });
      if (
        bootstrapStreamBarrier &&
        bootstrapStreamBarrier.command === Reflect.get(args.payload as object, "command")
      ) {
        const barrier = bootstrapStreamBarrier;
        bootstrapStreamBarrier = undefined;
        barrier.reached();
        await barrier.wait;
        if (barrier.lostReply) throw new Error("injected lost changeset open acknowledgement");
      }
      return result;
    }
    if (command === "replica_bootstrap_observe" || command === "replica_bootstrap_commit")
      legacyBootstrapCalls++;
    const snapshots: Record<string, string> = {
      replica_storage: "storage",
      replica_snapshot_open: "snapshotOpen",
      replica_snapshot_receipt: "snapshotReceipt",
      replica_snapshot_read: "snapshotRead",
      replica_snapshot_release: "snapshotRelease",
    };
    if (snapshots[command]) {
      const result = await native<T>({ action: snapshots[command], payload: args.payload });
      if (
        command === "replica_snapshot_open" &&
        Reflect.get(args.payload as object, "purpose") === "bootstrap" &&
        bootstrapBarrier
      ) {
        const barrier = bootstrapBarrier;
        bootstrapBarrier = undefined;
        barrier.reached();
        await barrier.wait;
      }
      if (
        command === "replica_snapshot_open" &&
        result &&
        typeof result === "object" &&
        Reflect.get(result, "status") === "pages"
      )
        Object.assign(result, { receipt: true });
      if (fileBarrier?.command === command) {
        const barrier = fileBarrier;
        fileBarrier = undefined;
        barrier.reached();
        await barrier.wait;
        if (barrier.lostReply) throw new Error("injected lost snapshot open acknowledgement");
      }
      return result;
    }
    if (command === "replica_diagnostic_query")
      return native({ action: "diagnosticQuery", payload: args.payload });
    if (command === "replica_endpoint") {
      const payload = args.payload as { request: { command: string } };
      if (payload.request.command === "query" && failNextQuery) {
        failNextQuery = false;
        throw new Error("checkpoint page read failed");
      }
      const fault = payload.request.command === "commit" ? injection : undefined;
      if (fault) injection = undefined;
      if (fault === "late")
        await native({
          action: "business",
          kind: "statement",
          sql: "UPDATE browser_facts SET score=score+1 WHERE id=1",
        });
      if (fault === "stale")
        await native({ action: "unmanaged", sql: "UPDATE replica_state SET actor_id=actor_id" });
      const result = await native<T>({
        action: "endpoint",
        payload,
        crashAfter: fault === "crash",
      });
      if (fault === "lost") throw new Error("native receive acknowledgement lost");
      if (payload.request.command === "query" && readBarrier) {
        const barrier = readBarrier;
        readBarrier = undefined;
        barrier.reached();
        await barrier.wait;
      }
      return result;
    }
    const names: Record<string, string> = {
      replica_registration_observe: "registrationObserve",
      replica_registration_prepare: "registrationPrepare",
      replica_pdf_annotations: "pdfAnnotations",
      replica_pdf_sources: "pdfSources",
      replica_pdf_sessions: "pdfSessions",
      library_resource: "libraryResource",
      replica_bootstrap_observe: "bootstrapObserve",
      replica_bootstrap_commit: "bootstrapCommit",
      replica_capture_registration: "registration",
      replica_capture_extend: "extendCapture",
      replica_capture_observe: "observe",
      replica_capture_snapshot: "snapshot",
      replica_capture_inverse: "inverse",
      replica_capture_tail: "tail",
      replica_capture_commit: "convert",
    };
    const action = names[command];
    if (!action) throw new Error("unexpected mobile capture command");
    const value = args.payload as Record<string, unknown>;
    const result = await native<T>(
      action === "tail" ||
        ["registrationPrepare", "pdfAnnotations", "pdfSources", "pdfSessions"].includes(action)
        ? { action, request: value }
        : action === "libraryResource"
          ? { action, payload: value }
          : action === "snapshot"
            ? { action }
            : {
                action,
                ...(action === "registration" && value.profile ? { profile: value.profile } : {}),
                ...(action === "observe" ||
                action === "registration" ||
                action === "bootstrapObserve"
                  ? { scope: value }
                  : value),
              }
    );
    if (startupBarrier?.command === command) {
      const barrier = startupBarrier;
      startupBarrier = undefined;
      barrier.reached();
      await barrier.wait;
    }
    if (command === "replica_bootstrap_observe" && bootstrapBarrier) {
      const barrier = bootstrapBarrier;
      bootstrapBarrier = undefined;
      barrier.reached();
      await barrier.wait;
    }
    return result;
  };
  let unregisteredRefused = false;
  try {
    await createMobileReplicaWorker(
      scope,
      { policies: fixture.policies },
      () => undefined,
      transport
    );
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("REPLICA_CAPTURE_STOPPED"))
      throw error;
    unregisteredRefused = true;
  }
  assert(
    unregisteredRefused &&
      (await native<{ status: string }>({ action: "bootstrapObserve", scope })).status ===
        "snapshot",
    "resume silently reinitialized an unregistered library"
  );
  await native({
    action: "unmanaged",
    sql: "CREATE TEMP TRIGGER fail_bootstrap BEFORE INSERT ON main.replica_capture_state BEGIN SELECT RAISE(ABORT,'bootstrap commit fault');END",
  });
  let bootstrapRefused = false;
  try {
    await createMobileReplicaWorker(
      scope,
      { policies: fixture.policies, bootstrap: "create" },
      () => undefined,
      transport
    );
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("Native apply refused: 4"))
      throw error;
    bootstrapRefused = true;
  }
  assert(
    bootstrapRefused &&
      (await native<{ status: string }>({ action: "bootstrapObserve", scope })).status ===
        "snapshot",
    "failed bootstrap partially activated replication"
  );
  await native({ action: "unmanaged", sql: "DROP TRIGGER fail_bootstrap" });
  let bootstrapReached: () => void = () => undefined;
  let bootstrapRelease: () => void = () => undefined;
  const bootstrapReading = new Promise<void>(resolve => {
    bootstrapReached = resolve;
  });
  const bootstrapRead = new Promise<void>(resolve => {
    bootstrapRelease = resolve;
  });
  bootstrapBarrier = { reached: bootstrapReached, wait: bootstrapRead };
  const bootstrapController = new AbortController();
  const bootstrapping = createMobileReplicaWorker(
    scope,
    { policies: fixture.policies, bootstrap: "create" },
    () => undefined,
    transport,
    bootstrapController.signal
  );
  const bootstrapCanceled = bootstrapping.then(
    () => {
      throw new Error("canceled bootstrap unexpectedly opened");
    },
    error => {
      if (!(error instanceof Error) || !error.message.includes("REPLICA_CLOSED")) throw error;
    }
  );
  await bootstrapReading;
  bootstrapController.abort();
  bootstrapRelease();
  await bootstrapCanceled;
  assert(
    (await native<{ status: string }>({ action: "bootstrapObserve", scope })).status === "snapshot",
    "canceling bootstrap partially activated replication"
  );
  for (const { command, lostReply } of [
    { command: "open" },
    { command: "write" },
    { command: "open", lostReply: true },
  ]) {
    let reached!: () => void, release!: () => void;
    const reading = new Promise<void>(done => {
      reached = done;
    });
    const waiting = new Promise<void>(done => {
      release = done;
    });
    bootstrapStreamBarrier = { command, lostReply, reached, wait: waiting };
    const before = await native<{ stamp: string }>({ action: "snapshot" });
    const controller = new AbortController();
    const starting = createMobileReplicaWorker(
      scope,
      { policies: fixture.policies, bootstrap: "create" },
      () => undefined,
      transport,
      controller.signal
    );
    const canceled = starting.then(
      () => {
        throw new Error("canceled changeset opened");
      },
      error => {
        if (!(error instanceof Error) || !error.message.includes("REPLICA_CLOSED")) throw error;
      }
    );
    await reading;
    controller.abort();
    release();
    await canceled;
    assert(
      (await native<{ stamp: string }>({ action: "snapshot" })).stamp === before.stamp,
      "canceled changeset changed source waterline"
    );
    assert(
      (await native<number>({ action: "bootstrapStreamInventory" })) === 0,
      "canceled changeset retained native staging"
    );
    assert(
      (await native<number>({ action: "snapshotInventory" })) === 0,
      "canceled changeset retained snapshot"
    );
  }
  assert(legacyBootstrapCalls === 0, "formal worker still used whole-image bootstrap");
  const initialized = await createMobileReplicaWorker(
    scope,
    { policies: fixture.policies, bootstrap: "create" },
    () => undefined,
    transport
  );
  await initialized.close();
  assert(
    (await native<{ status: string }>({ action: "bootstrapObserve", scope })).status === "ready",
    "worker did not atomically activate the baseline and capture"
  );
  const bootstrap = {
    streamCanceledOpen: true,
    streamCanceledWrite: true,
    streamLostOpenReply: true,
    legacyWorkerCalls: legacyBootstrapCalls,
    resumePreservesUnregistered: true,
    failurePreserved: true,
    canceledStartupDrained: true,
    activated: true,
  };
  const fileWatermark = () =>
    native<{ token: string }>({
      action: "endpoint",
      payload: { scope, request: { command: "stamp" } },
    });
  for (const { command, lostReply } of [
    { command: "replica_snapshot_open" },
    { command: "replica_snapshot_receipt" },
    { command: "replica_snapshot_open", lostReply: true },
  ]) {
    let reached: () => void = () => undefined,
      release: () => void = () => undefined;
    const reading = new Promise<void>(resolve => {
      reached = resolve;
    });
    const waiting = new Promise<void>(resolve => {
      release = resolve;
    });
    const before = await fileWatermark();
    fileBarrier = { command, lostReply, reached, wait: waiting };
    const controller = new AbortController();
    const opening = createMobileReplicaWorker(
      scope,
      { policies: fixture.policies },
      () => undefined,
      transport,
      controller.signal
    ).then(
      async value => {
        await value.close();
        throw new Error("canceled file snapshot unexpectedly opened");
      },
      error => {
        assert(
          error instanceof Error && error.message.includes("REPLICA_CLOSED"),
          "file snapshot cancellation lost its original failure"
        );
      }
    );
    await reading;
    controller.abort();
    release();
    await opening;
    assert(
      (await fileWatermark()).token === before.token,
      "canceled file snapshot changed native facts or watermarks"
    );
    assert(
      (await native<number>({ action: "snapshotInventory" })) === 0,
      "canceled file snapshot retained its native file"
    );
  }
  const fileSnapshotCancellation = {
    lateOpen: true,
    interruptedRead: true,
    lostOpenReply: true,
    watermarksPreserved: true,
  };
  const { runtime, planner } = await createMobileCapturePlanner(
    scope,
    { policies: fixture.policies, maxBatches: 5 },
    () => {
      if (closed) throw new Error("browser capture scope closed");
    },
    transport
  );
  const stores: ReplicaStore[] = [],
    syncs: AutomaticReplicaSync[] = [];
  let stale = 0;
  try {
    for (let round = 0; round < 32; round++) {
      await native({
        action: "business",
        kind: "transaction",
        sql: `UPDATE browser_facts SET label='原生正文😀-${round}',score=score+1 WHERE id=1;INSERT INTO browser_facts(label,score,note,bytes,wide)VALUES('新增-${round}',${round},'original',x'00FF01',9007199254740993);INSERT INTO browser_refs(owner)VALUES(last_insert_rowid());INSERT INTO browser_owned(owner,native_note)SELECT owner,'native-owned-${round}' FROM browser_refs WHERE id=last_insert_rowid();`,
      });
      writes++;
      if (round % 8 === 3) {
        await native({ action: "failConversion" });
        try {
          await planner.convert();
          throw new Error("conversion fault was swallowed");
        } catch (error) {
          assert(
            error instanceof Error && error.message.includes("native conversion fault"),
            "wrong failure"
          );
          faults++;
        }
        await native({ action: "resumeConversion" });
      }
      const result = await planner.convert();
      assert(result.status === "committed", "browser native capture did not commit");
      if (result.status === "stale") stale++;
    }
    const snapshotCount = planner.diagnostics.snapshots;
    assert((await planner.convert()).status === "idle", "browser idle queue remained");
    assert(planner.diagnostics.snapshots === snapshotCount, "idle browser read copied database");
    assert(planner.diagnostics.tailBatches > 0, "browser never continued native captured inputs");
    const value = await native<{ image: string }>({ action: "snapshot" });
    const sender = await ReplicaStore.open(
      runtime.open(Buffer.from(value.image, "base64")),
      {
        source: fixture.configuration.sourceId,
        epoch: fixture.configuration.epoch,
        actor: fixture.configuration.actor,
      },
      fixture.policies,
      undefined,
      undefined,
      undefined,
      mainReplicaProtocolOptions()
    );
    stores.push(sender);
    for (const actor of ["browser-receiver", "browser-full-replay"]) {
      const driver = runtime.open();
      driver.db.exec(fixture.schema);
      stores.push(
        await ReplicaStore.open(
          driver,
          { source: fixture.configuration.sourceId, epoch: fixture.configuration.epoch, actor },
          fixture.policies,
          sender.checkpoint(),
          undefined,
          undefined,
          {
            ...mainReplicaProtocolOptions(),
            eventWindow: actor === "browser-full-replay" ? false : undefined,
          }
        )
      );
    }
    const receiver = stores[1],
      oracle = stores[2];
    if (!receiver || !oracle) throw new Error("browser receivers absent");
    receiver.write(db =>
      db
        .prepare("UPDATE browser_facts SET note='browser concurrent input' WHERE label='initial'")
        .run()
    );
    // 基线中的原对象已被来源改名，按本机映射中的共同版本寻找，不能假设接收地址是1。
    assert(receiver.frames().length === 1, "browser concurrent baseline row was not found");
    const provider = new HttpReplicaProvider(location.origin, fixture.relayToken);
    for (const store of [sender, receiver]) {
      const sync = new AutomaticReplicaSync(store, provider, SCHEMA_REVISION, 60000);
      syncs.push(sync);
      await sync.start();
    }
    for (let pass = 0; pass < 3; pass++) for (const sync of syncs) await sync.flush();
    for (const frame of [...sender.frames()].reverse()) {
      await oracle.receive(frame);
      await oracle.receive(frame);
    }
    oracle.reconcile();
    const expected = canonicalJson(sender.logicalRows());
    assert(
      canonicalJson(receiver.logicalRows()) === expected &&
        canonicalJson(oracle.logicalRows()) === expected,
      "WASM HTTP peers diverged"
    );
    assert(
      receiver.driver.db
        .prepare("SELECT count(*) FROM browser_facts WHERE note='browser concurrent input'")
        .pluck()
        .get() === 1n,
      "browser concurrent field disappeared"
    );
    assert(
      receiver.driver.db
        .prepare("SELECT wide FROM browser_facts WHERE bytes IS NOT NULL LIMIT 1")
        .pluck()
        .get() === 9007199254740993n,
      "browser rounded wide integer"
    );
    const image = receiver.driver.db.serialize();
    const reopened = await ReplicaStore.open(
      runtime.open(image),
      receiver.configuration,
      fixture.policies
    );
    try {
      assert(canonicalJson(reopened.logicalRows()) === expected, "WASM image reopen lost versions");
    } finally {
      reopened.close();
    }
    for (const store of stores) {
      assert(
        store.driver.db.pragma("integrity_check", { simple: true }) === "ok",
        "WASM integrity failed"
      );
      assert(
        (store.driver.db.pragma("foreign_key_check") as unknown[]).length === 0,
        "WASM foreign keys failed"
      );
    }
    for (const sync of syncs.splice(0).reverse()) await sync.stop();
    await planner.close();
    const openMobile = async () => {
      const value = await createMobileReplicaWorker(
        scope,
        { policies: fixture.policies, maxBatches: 5 },
        () => {
          if (closed) throw new Error("browser capture scope closed");
        },
        transport,
        undefined,
        undefined,
        diagnostics
      );
      value.endpoint.onCommitted(() => {
        notices++;
      });
      return value;
    };
    const originalCapture = scope.configuration;
    scope.configuration = {
      ...originalCapture,
      tables: [...originalCapture.tables, "capture_preparation_receipts"].sort(),
    };
    await native({
      action: "write",
      sql: "UPDATE browser_facts SET label='migration-staged-input' WHERE id=1",
    });
    await native({ action: "failConversion" });
    let migrationRefused = false;
    try {
      await openMobile();
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("native conversion fault"))
        throw error;
      migrationRefused = true;
    }
    const retained = await native<{ configuration: CapturedSourceConfiguration; pending: boolean }>(
      { action: "registration", scope }
    );
    assert(
      migrationRefused &&
        retained.pending &&
        canonicalJson(retained.configuration) === canonicalJson(originalCapture),
      "capture migration swallowed its failure or changed the original configuration"
    );
    await native({ action: "resumeConversion" });
    let migrationReached: () => void = () => undefined;
    let migrationRelease: () => void = () => undefined;
    const migrationReading = new Promise<void>(resolve => {
      migrationReached = resolve;
    });
    const migrationRead = new Promise<void>(resolve => {
      migrationRelease = resolve;
    });
    startupBarrier = {
      command: "replica_capture_observe",
      reached: migrationReached,
      wait: migrationRead,
    };
    const migrationController = new AbortController();
    const migrating = createMobileReplicaWorker(
      scope,
      { policies: fixture.policies, maxBatches: 5 },
      () => undefined,
      transport,
      migrationController.signal
    );
    const migrationCanceled = migrating.then(
      () => {
        throw new Error("canceled capture migration unexpectedly opened");
      },
      error => {
        if (!(error instanceof Error) || !error.message.includes("REPLICA_CLOSED")) throw error;
      }
    );
    await Promise.race([migrationReading, migrationCanceled]);
    migrationController.abort();
    migrationRelease();
    await migrationCanceled;
    const afterCancellation = await native<{
      configuration: CapturedSourceConfiguration;
      pending: boolean;
    }>({ action: "registration", scope });
    assert(
      afterCancellation.pending &&
        canonicalJson(afterCancellation.configuration) === canonicalJson(originalCapture),
      "canceling migration consumed input or replaced the original configuration"
    );
    mobile = await openMobile();
    const adopted = await native<{ configuration: CapturedSourceConfiguration; pending: boolean }>({
      action: "registration",
      scope,
    });
    assert(
      !adopted.pending &&
        canonicalJson(adopted.configuration) === canonicalJson(scope.configuration),
      "worker did not drain and adopt the exact capture dependencies"
    );
    await native({
      action: "write",
      sql: "INSERT INTO capture_preparation_receipts VALUES(1,'prepared')",
    });
    assert(
      (await native<{ pending: boolean }>({ action: "registration", scope })).pending,
      "new local dependency was not captured"
    );
    await mobile.endpoint.reconcile();
    assert(
      !(await native<{ pending: boolean }>({ action: "registration", scope })).pending,
      "local dependency capture was not confirmed"
    );
    // 真实全库曾在连续32轮仍有进展时退出；小批量复现同一个启动边界。
    for (let at = 0; at < 161; at++)
      await native({
        action: "write",
        sql: `UPDATE capture_preparation_receipts SET note='startup-backlog-${at}' WHERE id=1`,
      });
    assert(
      (await native<{ pending: boolean }>({ action: "registration", scope })).pending,
      "startup backlog was not captured"
    );
    await mobile.endpoint.reconcile();
    assert(
      !(await native<{ pending: boolean }>({ action: "registration", scope })).pending,
      "startup stopped while old capture batches were still making progress"
    );
    assert(
      (await mobile.endpoint.rows("SELECT note FROM capture_preparation_receipts WHERE id=1"))[0]
        ?.note === "startup-backlog-160",
      "startup backlog did not retain the last native value"
    );
    const captureRegistration = {
      failurePreserved: true,
      extended: true,
      localDependencyCaptured: true,
      startupBacklogDrained: true,
    };
    heartbeat = setInterval(() => {
      heartbeatTicks++;
    }, 5);
    // 后台暂停保留 Worker，反复恢复时滚动接收可能只核对发布头。
    for (let round = 0; round < 6; round++) {
      const probe = await mobile.endpoint.publicationCheckpointSource?.();
      if (!probe?.header) throw new Error("missing rollup baseline");
      if (round % 2) await probe.pages[Symbol.asyncIterator]().return?.();
      const interrupted = await mobile.endpoint.checkpointSource();
      for await (const page of interrupted.pages) {
        assert(page.length > 0, "empty checkpoint page");
        break;
      }
      const reader = (await mobile.endpoint.checkpointSource()).pages[Symbol.asyncIterator]();
      assert(!(await reader.next()).done, "missing first checkpoint page");
      failNextQuery = true;
      await reader.next().then(
        () => {
          throw new Error("checkpoint read failure was swallowed");
        },
        error => assert(String(error).includes("checkpoint page read failed"), String(error))
      );
    }
    const source = await mobile.endpoint.checkpointSource();
    let checkpointPages = 0,
      checkpointRows = 0;
    for await (const page of source.pages) {
      checkpointPages++;
      checkpointRows += page.length;
    }
    assert(
      checkpointRows === source.rowCount && checkpointPages > 1,
      "worker checkpoint did not stream the complete baseline"
    );
    const publication = await mobile.endpoint.publicationCheckpointSource?.();
    if (!publication) throw new Error("worker publication checkpoint unavailable");
    assert(
      canonicalJson(publication.header) === canonicalJson(source.header) &&
        publication.rowCount === source.rowCount,
      "worker publication baseline changed without an upgrade"
    );
    let publishedRows = 0;
    for await (const page of publication.pages) publishedRows += page.length;
    assert(publishedRows === checkpointRows, "worker publication stream lost baseline rows");
    assert(
      (await mobile.endpoint.retryRejectedInputs?.())?.recovered === 0,
      "worker reported recovery without a rejected input"
    );
    let staleCommits = 0;
    const receiveRoundStart = performance.now();
    for (let round = 0; round < 32; round++) {
      await native({
        action: "business",
        kind: "transaction",
        sql: `UPDATE browser_facts SET label='native-live-${round}',score=score+1 WHERE id=1;UPDATE browser_owned SET native_note='native-live-${round}' WHERE owner IN(SELECT id FROM browser_facts WHERE bytes IS NULL);`,
      });
      const known = new Set(receiver.frames().map(frame => Buffer.from(frame).toString("base64")));
      receiver.write(db => {
        db.prepare("UPDATE browser_facts SET note=? WHERE bytes IS NULL").run(
          `remote-live-${round}`
        );
        const updated = db
          .prepare(
            "UPDATE browser_owned SET remote_note=? WHERE owner IN(SELECT id FROM browser_facts WHERE bytes IS NULL)"
          )
          .run(`remote-live-${round}`);
        assert(
          Number(updated.changes) === 1,
          "remote workload did not update exactly its own parent metadata"
        );
        const inserted = db
          .prepare(
            "INSERT INTO browser_facts(label,score,note,bytes,wide)VALUES(?,?,'remote',x'AB00CD',9007199254740993)"
          )
          .run(`remote-created-${round}`, round);
        db.prepare("INSERT INTO browser_refs(owner)VALUES(?)").run(inserted.lastInsertRowid);
        db.prepare("INSERT INTO browser_owned(owner,remote_note)VALUES(?,?)").run(
          inserted.lastInsertRowid,
          `remote-owned-${round}`
        );
        if (round % 4 === 3) {
          db.prepare(
            "DELETE FROM browser_refs WHERE owner IN(SELECT id FROM browser_facts WHERE label=?)"
          ).run(`remote-created-${round - 1}`);
          db.prepare("DELETE FROM browser_facts WHERE label=?").run(`remote-created-${round - 1}`);
        }
        if (round === 31) {
          const insert = db.prepare(
            "INSERT INTO browser_facts(label,score,note,bytes,wide)VALUES(?,?,'worker bulk input',x'AB00CD',9007199254740993)"
          );
          for (let index = 0; index < 1024; index++) insert.run(`worker-bulk-${index}`, index);
        }
      });
      const fresh = receiver
        .frames()
        .filter(frame => !known.has(Buffer.from(frame).toString("base64")));
      assert(fresh.length === 1, "remote transaction did not produce one event");
      const frame = fresh[0];
      if (!frame) throw new Error("remote event absent");
      const fault = round % 8;
      if (fault === 3)
        await native({
          action: "unmanaged",
          sql: "CREATE TEMP TRIGGER fail_receive BEFORE INSERT ON main.replica_inbox BEGIN SELECT RAISE(ABORT,'native receive fault');END",
        });
      if (fault === 4) injection = "late";
      if (fault === 5) injection = "stale";
      if (fault === 6) injection = "lost";
      const crashSlot = round === 7 || round === 23 ? "0".repeat(64) : undefined;
      if (crashSlot) {
        // 原生进程退出后文件端口也不可用了，先封口再验证跨进程恢复。
        await mobile.rollupPages.write(crashSlot, frame);
        injection = "crash";
      }
      const shouldFail = fault === 3 || fault === 4 || fault === 6 || injection === "crash";
      const before = notices;
      let failed = false;
      try {
        await mobile.endpoint.receive(frame);
      } catch (error) {
        failed = true;
        const message = error instanceof Error ? error.message : String(error);
        assert(
          /Native apply refused|CAPTURE_PENDING|acknowledgement lost|exited 95/.test(message),
          `unexpected receive failure: ${message}`
        );
        assert(notices === before, "failed receive published a speculative notice");
        receiveFaults++;
      }
      assert(failed === shouldFail, "receive fault did not reach native installation");
      if (fault === 3) await native({ action: "unmanaged", sql: "DROP TRIGGER fail_receive" });
      if (crashSlot) {
        staleCommits += (await mobile.diagnostics()).receive.staleCommits;
        await mobile.close();
        await native({ action: "reopen" });
        crashes++;
        mobile = await openMobile();
        const saved = await mobile.rollupPages.read(crashSlot, frame.byteLength);
        assert(
          saved?.length === frame.length && saved.every((byte, i) => byte === frame[i]),
          "verified page lost across worker restart"
        );
        await mobile.rollupPages.clear();
      }
      await mobile.endpoint.receive(frame);
      await mobile.endpoint.receive(frame);
      await mobile.endpoint.reconcile();
    }
    staleCommits += (await mobile.diagnostics()).receive.staleCommits;
    assert(staleCommits >= 4, "native CAS races never rejected stale candidates");
    const liveSync = new AutomaticReplicaSync(
      mobile.endpoint,
      provider,
      SCHEMA_REVISION,
      60000,
      undefined,
      undefined,
      diagnostics
    );
    const peerSync = new AutomaticReplicaSync(receiver, provider, SCHEMA_REVISION, 60000);
    syncs.push(liveSync, peerSync);
    await liveSync.start();
    await peerSync.start();
    for (let pass = 0; pass < 3; pass++) for (const sync of syncs) await sync.flush();
    for (const frame of [...(await mobile.endpoint.frames())].reverse()) {
      await oracle.receive(frame);
      await oracle.receive(frame);
    }
    oracle.reconcile();
    const finalSnapshot = await native<{ image: string }>({ action: "snapshot" });
    const durable = await ReplicaStore.open(
      runtime.open(Buffer.from(finalSnapshot.image, "base64")),
      {
        source: fixture.configuration.sourceId,
        epoch: fixture.configuration.epoch,
        actor: fixture.configuration.actor,
      },
      fixture.policies
    );
    stores.push(durable);
    const finalExpected = canonicalJson(durable.logicalRows());
    assert(
      canonicalJson(receiver.logicalRows()) === finalExpected &&
        canonicalJson(oracle.logicalRows()) === finalExpected,
      "native receive, HTTP peer and full replay diverged"
    );
    assert(
      (await mobile.endpoint.rows("SELECT count(*) AS total FROM replica_capture_batches"))[0]
        ?.total === 0n,
      "remote installation echoed a captured source transaction"
    );
    assert(
      (await mobile.endpoint.rows("SELECT score,note FROM browser_facts WHERE id=1"))[0]?.score ===
        68n,
      "late local write was overwritten or duplicated"
    );
    assert(
      (await mobile.endpoint.rows("SELECT score,note FROM browser_facts WHERE id=1"))[0]?.note ===
        "remote-live-31",
      "remote concurrent field was not installed in the native connection"
    );
    assert(
      (
        await mobile.endpoint.rows(
          "SELECT count(*) AS total FROM browser_facts WHERE label LIKE 'remote-created-%'"
        )
      )[0]?.total === 24n,
      "remote create/delete transactions lost their lifecycle"
    );
    const ownedCommon = await mobile.endpoint.rows(
      "SELECT d.native_note,d.remote_note FROM browser_owned d JOIN browser_facts f ON f.id=d.owner WHERE f.bytes IS NULL"
    );
    assert(
      ownedCommon.length === 1 &&
        ownedCommon[0]?.native_note === "native-live-31" &&
        ownedCommon[0]?.remote_note === "remote-live-31",
      "inferred primary-key owner lost independent concurrent fields"
    );
    const nativeOwned = await mobile.endpoint.rows(
      "SELECT f.label,d.native_note FROM browser_facts f JOIN browser_owned d ON d.owner=f.id WHERE f.label LIKE '新增-%'"
    );
    assert(
      nativeOwned.length === 32 &&
        nativeOwned.every(
          row =>
            typeof row.label === "string" &&
            row.native_note === `native-owned-${row.label.slice(3)}`
        ),
      "native captured owned keys lost their original parents"
    );
    const remoteOwned = await mobile.endpoint.rows(
      "SELECT f.label,d.remote_note FROM browser_facts f JOIN browser_owned d ON d.owner=f.id WHERE f.label LIKE 'remote-created-%'"
    );
    assert(
      remoteOwned.length === 24 &&
        remoteOwned.every(
          row =>
            typeof row.label === "string" &&
            row.remote_note === `remote-owned-${row.label.slice("remote-created-".length)}`
        ),
      "remote owned keys or cascading deletions diverged"
    );
    const receive = {
      rounds: 32,
      faults: receiveFaults,
      crashes,
      staleCommits,
      notices,
      elapsedMs: performance.now() - receiveRoundStart,
      diagnostics: await mobile.diagnostics(),
      nativeHttpAndFullReplayEqual: true,
      inferredOwnedKeys: {
        common: ownedCommon[0],
        nativeRows: nativeOwned.length,
        remoteRows: remoteOwned.length,
      },
    };
    for (const sync of syncs.splice(0).reverse()) await sync.stop();
    let releaseRead: (() => void) | undefined, reachedRead: (() => void) | undefined;
    const reached = new Promise<void>(resolve => {
      reachedRead = resolve;
    });
    const wait = new Promise<void>(resolve => {
      releaseRead = resolve;
    });
    if (!reachedRead || !releaseRead) throw new Error("native read barrier absent");
    readBarrier = { reached: reachedRead, wait };
    const delayedRead = mobile.endpoint.rows("SELECT count(*) AS total FROM replica_events");
    const suppressed = delayedRead.then(
      () => {
        throw new Error("closed endpoint delivered a late native reply");
      },
      error => {
        assert(
          error instanceof Error && error.message.includes("REPLICA_CLOSED"),
          "unexpected closed endpoint failure"
        );
      }
    );
    await reached;
    let drained = false;
    const drain = settleLibraryRequests().then(() => {
      drained = true;
    });
    await Promise.resolve();
    assert(!drained, "library replacement ignored an active native receive request");
    const stopping = mobile.close();
    releaseRead();
    await Promise.all([suppressed, stopping, drain]);
    assert(drained, "closed endpoint leaked a tracked native request");
    let releaseStartup: (() => void) | undefined, reachedStartup: (() => void) | undefined;
    const startupReached = new Promise<void>(resolve => {
      reachedStartup = resolve;
    });
    const startupWait = new Promise<void>(resolve => {
      releaseStartup = resolve;
    });
    if (!releaseStartup || !reachedStartup) throw new Error("startup barrier absent");
    // 空队列启动会跳过捕获观察，登记读取仍是受跟踪的在途原生请求。
    startupBarrier = {
      command: "replica_capture_registration",
      reached: reachedStartup,
      wait: startupWait,
    };
    const startupController = new AbortController();
    const opening = createMobileReplicaWorker(
      scope,
      { policies: fixture.policies },
      () => undefined,
      transport,
      startupController.signal
    );
    const canceledOpening = opening.then(
      async value => {
        await value.close();
        throw new Error("canceled worker startup succeeded");
      },
      error => {
        assert(
          error instanceof Error && error.message.includes("REPLICA_CLOSED"),
          "worker startup returned unexpected cancellation"
        );
      }
    );
    await Promise.race([startupReached, canceledOpening]);
    startupController.abort();
    let startupDrained = false;
    const startupDrain = settleLibraryRequests().then(() => {
      startupDrained = true;
    });
    await Promise.resolve();
    assert(!startupDrained, "canceled startup ignored an active native request");
    releaseStartup();
    await Promise.all([canceledOpening, startupDrain]);
    let providerOpens = 0,
      providerCloses = 0,
      connectionFailures = 0,
      networkFailures = 0;
    let offline = false;
    let failConnection = false;
    let releaseProvider: (() => void) | undefined, reachedProvider: (() => void) | undefined;
    const providerReached = new Promise<void>(resolve => {
      reachedProvider = resolve;
    });
    const providerWait = new Promise<void>(resolve => {
      releaseProvider = resolve;
    });
    const savedScope = {
      sourceId: fixture.configuration.sourceId,
      generation: fixture.configuration.generation,
    };
    const registrationKey = replicaRegistrationKey(savedScope);
    let saved = readReplicaRegistration(
      canonicalJson({
        ...savedScope,
        format: "tau-replica-registration",
        version: 1,
        epoch: fixture.configuration.epoch,
        actor: fixture.configuration.actor,
        profileHash: fixture.configuration.profileHash,
        schemaRevision: SCHEMA_REVISION,
        providerId: "browser.http",
        initialization: "create",
        phase: "requested",
        enabled: false,
        intentId: crypto.randomUUID(),
      }),
      savedScope
    );
    localStorage.setItem(registrationKey, canonicalJson(saved));
    let forgetRegistration = false;
    let confirmationFault: "before" | "lost" | undefined;
    const registrations = new ReplicaRegistrations({
      read: async key =>
        forgetRegistration ? undefined : (localStorage.getItem(key) ?? undefined),
      async compare(key, expected, value) {
        if ((localStorage.getItem(key) ?? undefined) !== expected) return false;
        if (confirmationFault === "before" && JSON.parse(value).phase === "active")
          throw new Error("registration confirmation failed");
        localStorage.setItem(key, value);
        if (confirmationFault === "lost" && JSON.parse(value).phase === "active")
          throw new Error("registration confirmation acknowledgement lost");
        return true;
      },
    });
    const context = { database: "library", generation: savedScope.generation, version: 0 };
    const checkRegistered = () => {
      if (closed) throw new Error("browser host scope closed");
    };
    const observeBefore = await native<{ stamp: string }>({ action: "snapshot" });
    const refusedRegistration = async (
      expected: string,
      policies?: () => typeof fixture.policies,
      io = transport
    ) => {
      let refused = false;
      try {
        const value = await restoreMobileReplicaRegistration({
          context,
          registrations,
          check: checkRegistered,
          provider: async () => {
            throw new Error("rejected registration opened a provider");
          },
          policies,
          transport: io,
        });
        await value?.close();
      } catch (error) {
        refused =
          error instanceof Error && (error.name === expected || error.message.includes(expected));
      }
      assert(refused, `registration did not preserve ${expected}`);
    };
    await refusedRegistration("MainReplicationNotReady");
    forgetRegistration = true;
    await refusedRegistration("REPLICA_REGISTRATION_MIGRATION_REQUIRED", () => fixture.policies);
    forgetRegistration = false;
    await refusedRegistration(
      "REPLICA_REGISTRATION_MIGRATION_REQUIRED",
      () => fixture.policies,
      async <T>(command: string, args: { payload: unknown }) => {
        const value = await transport<T>(command, args);
        if (command === "replica_registration_observe")
          return {
            ...value,
            state: { ...(value as { state: object }).state, actor: "different-actor" },
          } as T;
        return value;
      }
    );
    let observed: () => void = () => undefined,
      releaseObservation: () => void = () => undefined;
    const observedRegistration = new Promise<void>(resolve => {
      observed = resolve;
    });
    const observationWait = new Promise<void>(resolve => {
      releaseObservation = resolve;
    });
    const delayedRegistration = refusedRegistration(
      "DATABASE_REPLACED",
      () => fixture.policies,
      async <T>(command: string, args: { payload: unknown }) => {
        const value = await transport<T>(command, args);
        if (command === "replica_registration_observe") {
          observed();
          await observationWait;
        }
        return value;
      }
    );
    await observedRegistration;
    setActiveDatabase("another-library");
    releaseObservation();
    await delayedRegistration;
    setActiveDatabase("library");
    assert(
      (await native<{ stamp: string }>({ action: "snapshot" })).stamp === observeBefore.stamp,
      "registration rejection mutated original material"
    );
    const openRegistered = () =>
      restoreMobileReplicaRegistration({
        context,
        registrations,
        check: checkRegistered,
        policies: () => fixture.policies,
        transport,
        provider: async (_registration, signal) => {
          if (failConnection) {
            failConnection = false;
            connectionFailures++;
            throw new Error("host provider connection offline");
          }
          providerOpens++;
          if (providerOpens === 1) {
            reachedProvider?.();
            await providerWait;
          }
          const actual = new HttpReplicaProvider(location.origin, fixture.relayToken);
          const check = () => {
            if (signal.aborted) throw new Error("host provider closed");
            if (offline) {
              networkFailures++;
              throw new Error("host provider offline");
            }
          };
          return {
            get: async name => {
              check();
              const value = await actual.get(name);
              check();
              return value;
            },
            putImmutable: async (name, bytes) => {
              check();
              await actual.putImmutable(name, bytes);
              check();
            },
            list: async (prefix, after) => {
              check();
              const value = await actual.list(prefix, after);
              check();
              return value;
            },
            changes: async (prefix, cursor) => {
              check();
              const value = await actual.changes(prefix, cursor);
              check();
              return value;
            },
            close: async () => {
              providerCloses++;
            },
          };
        },
      });
    host = await openRegistered();
    if (!host) throw new Error("saved mobile registration absent");
    await host.resume();
    assert(
      host.status.phase === "stopped" && providerOpens === 0,
      "paused registration opened network or a worker"
    );
    saved = await registrations.update(saved, { enabled: true });
    const automaticPeer = new AutomaticReplicaSync(receiver, provider, SCHEMA_REVISION, 60000);
    syncs.push(automaticPeer);
    await automaticPeer.start();
    for (const fault of ["before", "lost"] as const) {
      confirmationFault = fault;
      let failed = false;
      try {
        await host.resume();
      } catch (error) {
        failed = error instanceof Error && error.message.includes("registration confirmation");
      }
      assert(
        failed && providerOpens === 0,
        "failed registration confirmation published to provider"
      );
      const retained = await registrations.read(savedScope);
      const observedState = await native<{ state: { actor: string } }>({
        action: "registrationObserve",
        generation: savedScope.generation,
      });
      assert(
        retained?.actor === saved.actor &&
          retained.phase === (fault === "before" ? "requested" : "active") &&
          observedState.state.actor === saved.actor,
        "registration confirmation replaced the original identity"
      );
      confirmationFault = undefined;
    }
    const startingHost = host.resume();
    await providerReached;
    const stoppingHost = host.pause();
    if (!releaseProvider) throw new Error("provider startup barrier absent");
    releaseProvider();
    await Promise.all([startingHost, stoppingHost]);
    assert(
      host.status.phase === "stopped" && providerOpens === 1 && providerCloses === 1,
      "pause during startup retained an obsolete provider or worker"
    );
    const waitForHost = () =>
      new Promise<void>((resolve, reject) => {
        if (host?.status.phase === "idle") {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          unsubscribe?.();
          reject(new Error("automatic mobile host did not recover"));
        }, 15000);
        const unsubscribe = host?.onStatus(status => {
          if (status.phase === "idle") {
            clearTimeout(timer);
            unsubscribe?.();
            resolve();
          }
        });
      });
    for (let round = 0; round < 6; round++) {
      await host.pause();
      assert(host.status.phase === "stopped", "paused host remained active");
      await native({
        action: "business",
        kind: "statement",
        sql: "UPDATE browser_facts SET score=score+1 WHERE id=1",
      });
      receiver.write(db =>
        db.prepare("UPDATE browser_facts SET note=? WHERE bytes IS NULL").run(`host-live-${round}`)
      );
      await automaticPeer.flush();
      offline = round % 2 === 1;
      if (round === 0) {
        failConnection = true;
        let failed = false;
        try {
          await host.resume();
          // 连续恢复受前台冷却限制，主动发起这一轮才能确定触达故障提供方。
          await host.syncNow();
        } catch (error) {
          failed =
            error instanceof Error && error.message.includes("host provider connection offline");
        }
        assert(
          failed && host.status.phase === "error",
          "provider connection failure was swallowed"
        );
        await native({
          action: "write",
          sql: "INSERT INTO capture_preparation_receipts VALUES(2,'offline-provider-open')",
        });
        await waitForHost();
      } else if (offline) {
        let failed = false;
        try {
          await host.resume();
          await host.syncNow();
        } catch (error) {
          failed = error instanceof Error && error.message.includes("host provider offline");
        }
        assert(
          failed && host.status.phase === "error",
          "network outage was reported as synchronized"
        );
        offline = false;
        await waitForHost();
      } else {
        await Promise.all([host.resume(), host.resume()]);
        await host.syncNow();
      }
      await automaticPeer.flush();
    }
    forgetRegistration = true;
    let missingActiveRegistration = false;
    try {
      await host.resume();
    } catch (error) {
      missingActiveRegistration =
        error instanceof Error && error.message.includes("REPLICA_REGISTRATION_MIGRATION_REQUIRED");
    }
    forgetRegistration = false;
    assert(
      missingActiveRegistration &&
        host.status.phase === "error" &&
        providerOpens === providerCloses,
      "lost active registration retained a live provider session"
    );
    await host.pause();
    assert(
      providerOpens === 7 && providerCloses === 7,
      "pause or repeated resume leaked a provider session"
    );
    const finalNative = await native<{ image: string }>({ action: "snapshot" });
    const finalDurable = await ReplicaStore.open(
      runtime.open(Buffer.from(finalNative.image, "base64")),
      {
        source: fixture.configuration.sourceId,
        epoch: fixture.configuration.epoch,
        actor: fixture.configuration.actor,
      },
      fixture.policies
    );
    assert(
      finalDurable.driver.db
        .prepare("SELECT note FROM capture_preparation_receipts WHERE id=2")
        .pluck()
        .get() === "offline-provider-open",
      "local input during failed provider connection was lost"
    );
    stores.push(finalDurable);
    for (const frame of [...finalDurable.frames()].reverse()) {
      await oracle.receive(frame);
      await oracle.receive(frame);
    }
    oracle.reconcile();
    assert(
      canonicalJson(finalDurable.logicalRows()) === canonicalJson(receiver.logicalRows()) &&
        canonicalJson(finalDurable.logicalRows()) === canonicalJson(oracle.logicalRows()),
      "automatic host resume did not converge with HTTP and full replay"
    );
    assert(
      finalDurable.driver.db.prepare("SELECT score FROM browser_facts WHERE id=1").pluck().get() ===
        74n,
      "paused source writes were lost or duplicated"
    );
    assert(
      finalDurable.driver.db.prepare("SELECT note FROM browser_facts WHERE id=1").pluck().get() ===
        "host-live-5",
      "paused remote input did not arrive"
    );
    await host.close();
    const confirmed = await registrations.read(savedScope);
    if (!confirmed) throw new Error("confirmed mobile registration missing");
    saved = confirmed;
    assert(
      saved.phase === "active" && saved.actor === fixture.configuration.actor,
      "ready confirmation changed saved identity"
    );
    saved = await registrations.update(saved, { enabled: false });
    await native({
      action: "write",
      sql: "INSERT INTO capture_preparation_receipts VALUES(3,'paused-durable-registration')",
    });
    const beforeRegisteredReopen = await native<{
      configuration: CapturedSourceConfiguration;
      pending: boolean;
    }>({ action: "registration", scope });
    assert(beforeRegisteredReopen.pending, "paused input did not enter durable native capture");
    assert(
      diagnosticEvents.some(
        event =>
          event.phase === "commit" && event.action === "unconfirmed" && event.role === "source"
      ),
      "lost native acknowledgment was incorrectly reported as a confirmed rollback"
    );
    const diagnosticBefore = await native({ action: "observe", scope });
    const diagnosticSummary = await readMobileReplicaDiagnostics(
      {
        database: "library",
        generation: scope.configuration.generation,
        version: databaseReplacementState("library").version,
      },
      () => undefined,
      transport
    );
    const diagnosticAfter = await native({ action: "observe", scope });
    assert(
      canonicalJson(diagnosticBefore) === canonicalJson(diagnosticAfter),
      "diagnostic export changed native pending input or its watermark"
    );
    assert(
      BigInt(diagnosticSummary.state.queues.replica_capture_batches ?? "0") > 0n,
      "paused diagnostic export omitted native unconfirmed input"
    );
    assert(
      diagnosticEvents.some(
        event =>
          event.phase === "commit" && event.role === "candidate" && event.syncRound !== "local"
      ),
      "worker candidate diagnostics lost the transport round"
    );
    assert(
      diagnosticEvents.some(
        event => event.phase === "commit" && event.role === "source" && event.syncRound !== "local"
      ),
      "worker did not distinguish the actual native commit"
    );
    await native({ action: "reopen" });
    host = await openRegistered();
    if (!host) throw new Error("reopened mobile registration absent");
    await host.resume();
    assert(
      host.status.phase === "stopped" &&
        (await native<{ pending: boolean }>({ action: "registration", scope })).pending,
      "paused reopen consumed unconfirmed material"
    );
    saved = await registrations.update(saved, { enabled: true });
    await host.resume();
    await waitForHost();
    await host.close();
    const afterRegisteredReopen = await native<{
      configuration: CapturedSourceConfiguration;
      pending: boolean;
    }>({ action: "registration", scope });
    assert(
      !afterRegisteredReopen.pending &&
        canonicalJson(afterRegisteredReopen.configuration) ===
          canonicalJson(beforeRegisteredReopen.configuration),
      "registered reopen changed capture identity or lost its dependency range"
    );
    assert(
      (await registrations.read(savedScope))?.actor === fixture.configuration.actor,
      "registered reopen allocated another actor"
    );
    clearInterval(heartbeat);
    heartbeat = undefined;
    assert(heartbeatTicks > 0, "main thread did not continue while worker planned");
    return {
      bootstrap,
      fileSnapshotCancellation,
      diagnosticExport: {
        pendingPreserved: true,
        readOnly: true,
        workerRoundCorrelated: true,
        events: diagnosticEvents.length,
      },
      registration: {
        completeGateRetained: true,
        missingIntentPreserved: true,
        wrongIdentityPreserved: true,
        lateLibraryRejected: true,
        pausedQueuePreserved: true,
        reopenUsesSameActor: true,
        activeRegistrationLossStopped: true,
        confirmationFailurePreserved: true,
        confirmationLostAcknowledgementPreserved: true,
      },
      captureRegistration,
      peerImages: [finalDurable, receiver, oracle].map(store => ({
        actor: store.configuration.actor,
        image: Buffer.from(store.driver.db.serialize()).toString("base64"),
      })),
      writes,
      faults,
      stale,
      planner: planner.diagnostics,
      nativeEvents: String(
        sender.driver.db
          .prepare("SELECT count(*) FROM replica_events WHERE actor=?")
          .pluck()
          .get(fixture.configuration.actor)
      ),
      peerEvents: sender.frames().length,
      browserSqlite: runtime.sqlite.version.libVersion,
      wasmNativeCaptureConfirmed: true,
      httpAndFullReplayEqual: true,
      reopenAndTypesPreserved: true,
      receive,
      closedReplySuppressed: true,
      replacementWaitsForNativeRequests: true,
      worker: {
        runtime: "dedicated-worker",
        heartbeatTicks,
        checkpointPages,
        checkpointRows,
        bulkRows: 1024,
        canceledStartupDrained: true,
      },
      lifecycle: {
        cycles: 6,
        providerOpens,
        providerCloses,
        connectionFailures,
        networkFailures,
        automaticRetry: true,
        pauseResumeAndFullReplayEqual: true,
        pausedStartupClosed: true,
      },
      fullObjectiveComplete: false,
    };
  } finally {
    clearInterval(heartbeat);
    for (const sync of syncs.reverse()) await sync.stop();
    await mobile?.close();
    await host?.close();
    await planner.close();
    closed = true;
    setActiveDatabase("");
    for (const store of stores.reverse()) if (store.driver.db.open) store.close();
  }
}

declare global {
  interface Window {
    openArchiveRelay(): Promise<string>;
    waitForArchive(): Promise<void>;
    waitForLocalCollection(): Promise<void>;
    waitForRemoteCollection(): Promise<void>;
    joinMobileArchive: typeof joinMobileArchive;
    runMobileArchive: typeof runMobileArchive;
    runMobileLocalReplay: typeof runMobileLocalReplay;
    runReplicationBrowser: typeof runReplicationBrowser;
    runReplicaFilePlanning: typeof runReplicaFilePlanning;
    runReplicationUpgrade: typeof runReplicationUpgrade;
  }
}
window.joinMobileArchive = joinMobileArchive;
window.runMobileArchive = runMobileArchive;
window.runMobileLocalReplay = runMobileLocalReplay;
window.runReplicationBrowser = runReplicationBrowser;
window.runReplicationUpgrade = runReplicationUpgrade;

export async function runReplicationUpgrade(input: {
  peerFrames?: string[];
  reconcileAfterUpgrade?: boolean;
  localFirst?: boolean;
  registration: ReplicaRegistration;
  prepareOffline?: "once" | "pause";
  policies?: Record<string, TablePolicy>;
  relayToken: string;
  upgradeOnly?: true;
  drainResources?: true;
  resourceIds?: readonly string[];
  resumeCurrent?: true;
  expectedProfileHash?: string;
  receiveOnly?: true;
  coldSource?: true;
}) {
  const native = async <T>(value: unknown): Promise<T> => {
    const response = await fetch("/replica-native", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(value),
    });
    const result = await response.json();
    if (!response.ok || result.error)
      throw new Error(result.error ?? `native failure ${response.status}`);
    return result.result;
  };
  const transport: ReplicaInvoke = async <T>(
    command: string,
    args: { payload: unknown }
  ): Promise<T> => {
    const value = args.payload as Record<string, unknown>;
    if (command === "replica_upgrade") return native({ action: "upgrade", payload: value });
    if (command === "replica_changeset_transfer")
      return native({ action: "bootstrapStream", payload: value });
    const snapshots: Record<string, string> = {
      replica_storage: "storage",
      replica_snapshot_open: "snapshotOpen",
      replica_snapshot_receipt: "snapshotReceipt",
      replica_snapshot_read: "snapshotRead",
      replica_snapshot_release: "snapshotRelease",
    };
    if (snapshots[command]) return native({ action: snapshots[command], payload: value });
    if (command === "replica_endpoint") return native({ action: "endpoint", payload: value });
    if (command === "library_resource")
      return native({ action: "libraryResource", payload: value });
    if (command === "replica_pdf_sessions")
      return native({ action: "pdfSessions", request: value });
    if (command === "replica_registration_observe")
      return native({ action: "registrationObserve", generation: value.generation });
    const action: Record<string, string> = {
      replica_capture_registration: "registration",
      replica_capture_observe: "observe",
      replica_capture_snapshot: "snapshot",
      replica_capture_tail: "tail",
      replica_capture_inverse: "inverse",
      replica_capture_commit: "convert",
    };
    const name = action[command];
    if (!name) throw new Error(`unexpected upgrade command ${command}`);
    return native(
      name === "snapshot"
        ? { action: name }
        : name === "tail"
          ? { action: name, request: value }
          : name === "observe" || name === "registration"
            ? {
                action: name,
                scope: value,
                ...(name === "registration" && value.profile ? { profile: value.profile } : {}),
              }
            : { action: name, ...value }
    );
  };
  const key = replicaRegistrationKey(input.registration);
  const records = new Map([[key, canonicalJson(input.registration)]]);
  const registrations = new ReplicaRegistrations({
    read: async key => records.get(key),
    compare: async (key, expected, value) => {
      if (records.get(key) !== expected) return false;
      records.set(key, value);
      return true;
    },
  });
  setActiveDatabase("library");
  if (input.prepareOffline && input.policies) {
    const {
      observation: { capture },
    } = await transport<{
      observation: { capture: CapturedSourceConfiguration };
    }>("replica_upgrade", { payload: { command: "observe" } });
    const options = { policies: input.policies, profileAnchor: input.registration };
    const scope = { database: "library", configuration: capture };
    const prepare = (signal: AbortSignal, port: ReplicaInvoke) =>
      prepareOfflineCaptures(scope, options, () => undefined, signal, undefined, port);
    if (input.prepareOffline === "pause") {
      const controller = new AbortController();
      const stopAfterCheckpoint: ReplicaInvoke = async <T>(
        command: string,
        args: { payload: unknown }
      ) => {
        const reply = await transport<T>(command, args);
        if (
          command === "replica_snapshot_receipt" &&
          (args.payload as { partial?: boolean }).partial &&
          (reply as { status?: string }).status === "saved"
        )
          controller.abort();
        return reply;
      };
      try {
        await prepare(controller.signal, stopAfterCheckpoint);
        throw new Error("idle worker did not pause");
      } catch (error) {
        if (
          !controller.signal.aborted ||
          !(error instanceof Error) ||
          !error.message.includes("REPLICA_CLOSED")
        )
          throw error;
      }
    } else await prepare(new AbortController().signal, transport);
    setActiveDatabase("");
    return {
      puts: [] as string[],
      profile: capture.profileHash,
      origin: input.registration.profileHash,
    };
  }
  const context = {
    database: "library",
    generation: input.registration.generation,
    version: databaseReplacementState("library").version,
  };
  const old = records.get(key);
  const before = await transport<{ required: boolean; boundary?: unknown }>("replica_upgrade", {
    payload: { command: "observe" },
  });
  assert(
    before.required || input.resumeCurrent || (input.localFirst && before.boundary),
    "old ordinary schema did not request an upgrade"
  );
  if (input.localFirst && before.required)
    await prepareActiveMobileReplicaUpgrade({
      transport,
      registrations,
      localOnly: true,
      ...(input.policies ? { policies: () => input.policies as Record<string, TablePolicy> } : {}),
    });
  if (before.required || (input.localFirst && before.boundary))
    await prepareActiveMobileReplicaUpgrade({
      transport,
      registrations,
      ...(input.policies ? { policies: () => input.policies as Record<string, TablePolicy> } : {}),
    });
  assert(records.get(key) === old, "upgrade replaced the original secure registration");
  const after = await transport<{
    required: boolean;
    boundary?: unknown;
    observation: { capture: CapturedSourceConfiguration };
  }>("replica_upgrade", { payload: { command: "observe" } });
  assert(!after.required && !after.boundary, "upgrade left the ordinary schema incomplete");
  assert(
    input.expectedProfileHash
      ? after.observation.capture.profileHash === input.expectedProfileHash
      : after.observation.capture.profileHash !== input.registration.profileHash,
    "ordinary host did not activate the expected field profile"
  );
  if ((input.peerFrames || input.reconcileAfterUpgrade) && input.policies) {
    const worker = await createMobileReplicaWorker(
      { database: "library", configuration: after.observation.capture },
      {
        policies: input.policies,
        profileAnchor: input.registration,
        ...mainReplicaProtocolOptions(),
      },
      () => undefined,
      transport
    );
    try {
      await worker.endpoint.prepareLocal?.();
      for (;;) {
        const publication = await worker.endpoint.flushPublications?.();
        if (
          !publication ||
          publication.failed.length ||
          (publication.pending && !publication.hasMore)
        )
          throw new Error("移动端发布未完成");
        if (!publication.pending) break;
      }
      if (input.peerFrames) await deliverBusinessChanges(worker.endpoint, input.peerFrames);
      await worker.endpoint.reconcile();
    } finally {
      await worker.close();
    }
  }
  if (input.upgradeOnly) {
    setActiveDatabase("");
    return {
      puts: [] as string[],
      profile: after.observation.capture.profileHash,
      origin: input.registration.profileHash,
    };
  }
  const provider = new HttpReplicaProvider(location.origin, input.relayToken);
  const puts: string[] = [];
  let host: MobileReplicaHost | undefined;
  const restore = async () => {
    const opened = await restoreMobileReplicaRegistration({
      context,
      registrations,
      transport,
      check: () => undefined,
      ...(input.policies ? { policies: () => input.policies as Record<string, TablePolicy> } : {}),
      provider: async () => ({
        get: provider.get.bind(provider),
        list: provider.list.bind(provider),
        changes: provider.changes.bind(provider),
        async putImmutable(name, bytes) {
          puts.push(name);
          await provider.putImmutable(name, bytes);
        },
      }),
    });
    if (!opened) throw new Error("ordinary upgraded host absent");
    host = opened;
    await opened.resume();
    return opened;
  };
  const drainResources = async (current: MobileReplicaHost) => {
    let remainingRounds = (current.status.resources?.pending ?? 0) + 32;
    while (current.status.resources?.pending) {
      assert(
        !current.status.resources.failed.length,
        "full-library resources contain failed material"
      );
      assert(remainingRounds-- > 0, "full-library resource paging did not finish");
      await current.syncNow();
    }
    assert(
      current.status.resources?.pending === 0 && current.status.resources.failed.length === 0,
      "full-library resources did not finish cleanly"
    );
  };
  try {
    assert(
      !input.coldSource || (input.receiveOnly && input.resumeCurrent && input.drainResources),
      "cold source validation requires a receive-only current full-library host"
    );
    const opened = await restore();
    if (input.drainResources) await drainResources(opened);
    // 按需下载时空闲队列不代表原件已经安装。
    for (const id of input.resourceIds ?? []) {
      const file = await opened.resolveResource("tau-resource:" + id);
      assert(typeof file === "string", "requested original not installed");
    }
    if (input.coldSource) {
      assert(puts.length === 0, "cold source republished existing material");
      return {
        puts,
        profile: after.observation.capture.profileHash,
        origin: input.registration.profileHash,
        coldPuts: puts,
      };
    }
    if (!input.receiveOnly)
      await native({
        action: "business",
        kind: "transaction",
        sql: "UPDATE home_panel_layout SET sort=sort+4;UPDATE pdf_annotations SET annotation_key='mobile-upgraded' WHERE id=9",
      });
    await host?.syncNow();
    await host?.close();
    host = undefined;
    await native({ action: "reopen" });
    const cold = puts.length;
    const reopened = await restore();
    if (input.drainResources) await drainResources(reopened);
    assert(puts.length === cold, "cold upgraded host republished existing facts");
    assert(records.get(key) === old, "cold upgraded host rewrote original registration intent");
    return {
      puts,
      profile: after.observation.capture.profileHash,
      origin: input.registration.profileHash,
      coldPuts: puts.slice(cold),
    };
  } finally {
    await host?.close();
    setActiveDatabase("");
  }
}

export function runReplicaFilePlanning(input: FilePlanningFixture): Promise<unknown> {
  const worker = new Worker(new URL("./file-planning.worker.ts", import.meta.url), {
    type: "module",
  });
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data }) => {
      worker.terminate();
      if (data.error) reject(new Error(data.error));
      else resolve(data.result);
    };
    worker.onerror = event => {
      worker.terminate();
      reject(new Error(event.message));
    };
    worker.postMessage(input);
  });
}
window.runReplicaFilePlanning = runReplicaFilePlanning;

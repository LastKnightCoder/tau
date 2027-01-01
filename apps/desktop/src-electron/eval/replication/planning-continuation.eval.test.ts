// @vitest-environment node
import MAIN_SQL from "@tau/db-schema/schema/main.sql?raw";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import { rememberMainReplicaProfile } from "@tau/database-replication/main/profile-material";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import { contentCaptureGroupEnds } from "@tau/database-replication/main/content-publication";
import { previewMobileRepairSnapshot } from "../../../../mobile/src/services/replica-worker/repair";
import { mobileReplicaCodecs } from "../../../../mobile/src/services/replica-codecs";
import { mobileContentReplicaProjection } from "../../../../mobile/src/services/replica-content-projection";
import { openMobileReplicaFileSnapshot } from "../../../../mobile/src/services/replica-file-snapshot";
import {
  jsonValueReplicaCodec,
  standardReplicaCodecs,
  yjsTextReplicaCodec,
} from "@tau/collaboration/replication";
import {
  CapturedSourcePlanner,
  type CapturedSourceAccess,
  type CapturedSourceReceipt,
} from "@tau/database-replication/captured-source";
import type { ReplicaDriver as SharedReplicaDriver } from "@tau/database-replication/driver";
import {
  PlannedReplicaEndpoint,
  type PlannedReplicaAccess,
} from "@tau/database-replication/planned-endpoint";
import {
  AutomaticReplicaSync,
  bytesHash,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import { drainCapturedChanges } from "@tau/database-replication/capture-registration";
import { ReplicaRows } from "@tau/database-replication/rows";
import {
  decodeReplicaSchemaHistory,
  encodeReplicaSchemaHistory,
} from "@tau/database-replication/schema-history";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import {
  canonicalJson,
  decodeReplicaPeerRecord,
  encodeReplicaPeerRecord,
  REPLICA_METADATA,
  sqlValue,
  type ReplicaCheckpoint,
  type ReplicaCheckpointSource,
  type ReplicaCodecs,
  type TablePolicy,
} from "@tau/db-schema/replication";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { ReplayFields } from "../../main/modules/database-replication/replay-fields";

const schema =
  "CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,score INTEGER NOT NULL);";
const configuration = { source: "continuation", epoch: "epoch", actor: "source" };

const metadata = REPLICA_METADATA.filter(
  name => !name.startsWith("replica_capture_") && name !== "replica_install_context"
);
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const owned: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of owned.splice(0).reverse()) await close();
});

it("批量收件丢确认后按原件恢复，合并遇到并发本机修改仍与冷重放一致", async () => {
  const runtime = await WasmReplicaRuntime.create();
  owned.push(() => runtime.closePlanningFiles());
  const f = await fixture(64, driver => driver.db.exec("INSERT INTO facts VALUES(1,'local',0)"), {
    createDriver: image => pageCandidate(runtime, image),
  });
  const peer = await f.peer("remote");
  peer.write(db => db.exec("INSERT INTO facts VALUES(2,'remote',1)"));
  peer.write(db => db.exec("UPDATE facts SET score=2 WHERE id=2"));
  const frames = [...peer.frames()].reverse();
  await f.endpoint.reconcile();
  f.loseAcknowledgement();
  await expect(f.endpoint.receiveBatch(frames, 1)).rejects.toThrow("lost native acknowledgement");
  expect(f.native.db.prepare("SELECT title FROM facts").pluck().all()).toEqual(["local"]);
  const resumed = await f.openEndpoint();
  expect(new Set(await resumed.knownEncodings(frames.map(digest)))).toEqual(
    new Set(frames.map(digest))
  );
  await resumed.receiveBatch(frames, 1);
  const beforeRace = resumed.diagnostics.snapshots;
  f.raceNextInstall("UPDATE facts SET score=7 WHERE id=1");
  await resumed.reconcile();
  expect(resumed.diagnostics.staleCommits).toBe(1);
  expect(resumed.diagnostics.snapshots).toBe(beforeRace);
  expect(f.native.db.prepare("SELECT title,score FROM facts ORDER BY title").all()).toEqual([
    { title: "local", score: 7n },
    { title: "remote", score: 2n },
  ]);
  await f.replay();
});

it("收件和合并分别丢失原生确认时，重开沿用已落库的证明且只应用一次", async () => {
  const runtime = await WasmReplicaRuntime.create();
  owned.push(() => runtime.closePlanningFiles());
  let saved: { token: string; context: string; material: string } | undefined;
  const f = await fixture(64, undefined, {
    createDriver: image => pageCandidate(runtime, image),
    saveAtCommit(token, receipt) {
      saved = { token, ...receipt };
    },
  });
  const peer = await f.peer("remote");
  peer.write(db => db.exec("INSERT INTO facts VALUES(1,'received',1)"));
  const open = () => {
    let restored = false;
    const pageSession: NonNullable<ReplicaStoreOptions["pageSession"]> = {
      scope: () => "recovery",
      check() {
        if (!f.native.db.open) throw new Error("native closed");
      },
      yieldToHost: () => Promise.resolve(),
      receipts: {
        atCommit(_driver, context, encode) {
          const material = encode();
          if (material) return { id: "receive", context, material };
        },
        async read(_driver, token, context) {
          return saved?.token === token && saved.context === context ? saved.material : undefined;
        },
        accepted() {
          restored = true;
        },
        // 真机在原生提交后被终止，异步保存永远没有执行机会。
        schedule: () => undefined,
      },
    };
    return { endpoint: f.openEndpoint({ pageSession }), restored: () => restored };
  };
  const first = await open().endpoint;
  await first.reconcile();
  f.loseAcknowledgement();
  await expect(first.receiveBatch(peer.frames(), 1)).rejects.toThrow("lost native acknowledgement");
  expect(f.native.db.prepare("SELECT title FROM facts").all()).toEqual([]);
  const pending = open();
  const second = await pending.endpoint;
  f.loseAcknowledgement();
  await expect(second.reconcile()).rejects.toThrow("lost native acknowledgement");
  expect(pending.restored()).toBe(true);
  const merged = open();
  await (await merged.endpoint).reconcile();
  expect(merged.restored()).toBe(true);
  expect(f.native.db.prepare("SELECT title FROM facts").pluck().all()).toEqual(["received"]);
  await f.replay();
});

it("连续本机提交使收件安装耗尽重试时保留原包，写入静默后只安装一次", async () => {
  const runtime = await WasmReplicaRuntime.create();
  owned.push(() => runtime.closePlanningFiles());
  const f = await fixture(64, driver => driver.db.exec("INSERT INTO facts VALUES(1,'local',0)"), {
    createDriver: image => pageCandidate(runtime, image),
  });
  const peer = await f.peer("remote");
  peer.write(db => db.exec("INSERT INTO facts VALUES(2,'remote',1)"));
  const frames = peer.frames();
  await f.endpoint.receiveBatch(frames, 1);
  const updates: string[] = [];
  f.endpoint.onCommitted(change => {
    if (change.origin === "remote") updates.push(...change.tables);
  });
  const edit = "UPDATE facts SET score=score+1 WHERE id=1";
  f.raceNextInstall(edit, edit, edit);
  await expect(f.endpoint.reconcile()).rejects.toThrow("手机原生状态持续变化");
  expect(updates).toEqual([]);
  expect(f.native.db.prepare("SELECT title,score FROM facts").all()).toEqual([
    { title: "local", score: 3n },
  ]);
  expect(await f.endpoint.knownEncodings(frames.map(digest))).toEqual(frames.map(digest));
  await f.endpoint.reconcile();
  await f.endpoint.reconcile();
  expect(updates).toEqual(["facts"]);
  expect(f.native.db.prepare("SELECT title,score FROM facts ORDER BY title").all()).toEqual([
    { title: "local", score: 3n },
    { title: "remote", score: 1n },
  ]);
  await f.replay();
});

it.each(["吞掉短读错误", "把短读归为历史损坏"])(
  "分页完整重放时上层%s，仍保留待收原件并允许同一水位重试",
  async handling => {
    const runtime = await WasmReplicaRuntime.create();
    owned.push(() => runtime.closePlanningFiles());
    const initial = "编辑🌱".repeat(4096);
    const middle = initial + "第一笔";
    const final = middle + "第二笔";
    let corrupt = true,
      active = false;
    let historyFailure: string | undefined;
    const f = await fixture(
      64,
      driver => driver.db.prepare("INSERT INTO facts VALUES(1,?,0)").run(initial),
      {
        policies: { facts: { codecs: { title: "yjs-text@2" } } },
        codecs: { "yjs-text@2": yjsTextReplicaCodec },
        createDriver: image => pageCandidate(runtime, image),
        async historyFailure(_driver, _token, _context, save) {
          if (save !== undefined) historyFailure = save;
          return historyFailure;
        },
        async openReplayFields() {
          if (active) throw new Error("上轮文件未释放");
          active = true;
          const file = join(tmpdir(), `tau-inbox-${randomUUID()}.fields`);
          const fields = new ReplayFields(file);
          return {
            stage(row) {
              fields.stage(row);
              if (!corrupt) return;
              const [title] = yjsTextReplicaCodec.toSql(row.fields.title.value);
              if (title.kind !== "text" || title.value !== middle) return;
              // 持续损坏会被后续核验再次发现，单次短读才会暴露上层吞掉异常的风险。
              const contents = readFileSync(file);
              truncateSync(file);
              try {
                yjsTextReplicaCodec.toSql(row.fields.title.value);
              } catch (cause) {
                if (handling === "把短读归为历史损坏")
                  throw new Error("REPLICA_CONTENT_HISTORY_HASH_MISMATCH", { cause });
              } finally {
                writeFileSync(file, contents);
              }
            },
            check: () => fields.check(),
            close() {
              fields.close();
              active = false;
            },
          };
        },
      }
    );
    const author = await f.peer("author");
    author.write(db => db.prepare("UPDATE facts SET title=?").run(middle));
    author.registerPublication({ id: "first", events: ["author#1"] });
    author.write(db => db.prepare("UPDATE facts SET title=?").run(final));
    const frames = author.frames();
    await f.endpoint.receiveBatch(frames, 1);
    const inbox = (status: string) =>
      f.native.db
        .prepare("SELECT event_id,payload FROM replica_inbox WHERE status=? ORDER BY event_id")
        .all(status);
    const queued = inbox("received");
    expect(queued.length).toBeGreaterThan(0);
    const before = f.native.stamp();
    await expect(f.endpoint.reconcile()).rejects.toThrow(/REPLICA_CHANGESET_DAMAGED/);
    expect(active).toBe(false);
    expect(historyFailure).toBeUndefined();
    expect(f.native.stamp()).toBe(before);
    expect(inbox("received")).toEqual(queued);
    expect(f.native.db.prepare("SELECT title FROM facts").pluck().get()).toBe(initial);
    expect(f.native.db.prepare("SELECT event_id FROM replica_applications").all()).toEqual([]);
    corrupt = false;
    await f.endpoint.reconcile();
    expect(active).toBe(false);
    expect(inbox("known")).toEqual(queued);
    expect(f.native.db.prepare("SELECT title FROM facts").pluck().get()).toBe(final);
    await f.replay();
  }
);

it.each(["连续窗口", "迟到提示"])("分页完整重放关闭文件后，%s仍能撤回整组大字段", async path => {
  const runtime = await WasmReplicaRuntime.create();
  owned.push(() => runtime.closePlanningFiles());
  let available = false;
  const f = await fixture(
    64,
    driver => driver.db.prepare("INSERT INTO facts VALUES(1,?,0)").run("原文".repeat(18000)),
    {
      createDriver: image => pageCandidate(runtime, image),
      async openReplayFields() {
        if (!available) throw new Error("本轮没有可用的回放文件");
        return new ReplayFields(join(tmpdir(), `tau-window-${randomUUID()}.fields`));
      },
    }
  );
  const receiver = await f.openEndpoint(
    path === "连续窗口"
      ? {}
      : {
          eventWindow: { maxTransactions: 2 },
          lateEventPolicy: event =>
            event.mutations.every(m => m.kind === "create") ? "independent" : "edit",
        }
  );
  const author = await f.peer("author");
  const late = await f.peer("late");
  author.write(db => db.prepare("UPDATE facts SET title=?").run("新内容".repeat(12000)));
  author.write(db => db.exec("UPDATE facts SET score=7"));
  author.registerPublication({ id: "editor", events: ["author#1", "author#2"] });
  late.write(db => db.exec("UPDATE facts SET title='late'"));
  await receiver.receiveBatch(author.frames(), 1);
  available = true;
  await receiver.reconcile();
  expect(receiver.replayDiagnostics?.mode).toBe("full");
  available = false;
  // 独立事务将旧组挤出较短的连续窗口，迟到提示仍须保留组前值。
  author.write(db => db.exec("INSERT INTO facts(title,score) VALUES('independent',0)"));
  await receiver.receiveBatch(author.frames().slice(-1), 1);
  await receiver.reconcile();
  expect(receiver.replayDiagnostics?.mode).toBe("append");
  await receiver.receiveBatch(late.frames(), 1);
  await receiver.reconcile();
  expect(receiver.replayDiagnostics?.mode).toBe("window");
  expect(f.native.db.prepare("SELECT title,score FROM facts WHERE id=1").get()).toEqual({
    title: "late",
    score: 7n,
  });
  await f.replay();
});

it("分页重规划不能让远端删除留下未改写的孤儿行", async () => {
  const runtime = await WasmReplicaRuntime.create();
  owned.push(() => runtime.closePlanningFiles());
  const f = await fixture(
    64,
    driver => {
      driver.db.exec(
        "ALTER TABLE facts ADD COLUMN parent_id INTEGER REFERENCES facts(id);INSERT INTO facts VALUES(1,'parent',0,NULL)"
      );
    },
    { createDriver: image => pageCandidate(runtime, image) }
  );
  const remote = await f.peer("remote");
  await f.endpoint.reconcile();
  f.write("INSERT INTO facts VALUES(2,'child',1,1)");
  await f.endpoint.reconcile();
  remote.write(db => db.exec("UPDATE facts SET score=4 WHERE id=1"));
  remote.write(db => db.exec("DELETE FROM facts WHERE id=1"));
  for (const frame of remote.frames()) await f.endpoint.receive(frame);
  await f.endpoint.reconcile();
  expect(f.native.db.pragma("foreign_key_check")).toEqual([]);
  expect(f.native.db.prepare("SELECT title FROM facts ORDER BY id").pluck().all()).toEqual([
    "parent",
    "child",
  ]);
  await f.replay();
});

function pageCandidate(
  runtime: WasmReplicaRuntime,
  image: Uint8Array,
  full = false,
  valid = () => true
) {
  const size = new DataView(image.buffer, image.byteOffset).getUint16(16);
  return runtime.openPages(
    {
      pageSize: size,
      pages: image.length / size,
      valid,
      close: () => undefined,
      read(first, count) {
        return new Uint8Array(image.subarray((first - 1) * size, (first - 1 + count) * size));
      },
    },
    pageOverlay(full)
  );
}

function pageOverlay(full = false): Parameters<WasmReplicaRuntime["openPages"]>[1] {
  const slots = new Map<number, Uint8Array>();
  return {
    read(bytes, { at }) {
      const slot = slots.get(at);
      if (!slot) throw new Error("missing private page");
      bytes.set(slot);
      return slot.length;
    },
    write(bytes, { at }) {
      if (full) return 0;
      slots.set(at, bytes.slice());
      return bytes.length;
    },
    close() {
      slots.clear();
    },
  };
}

// Android 长队列反复访问同一批原页时，跨 WebView 读页一度占逆放时间近九成。
it.runIf(process.env.TAU_RECEIPT_BACKLOG === "1")(
  "移动长队列重复扫描减少跨端读页，私有改动与失效租约不污染新快照",
  async () => {
    const native = new ReplicaDriver();
    owned.push(() => native.close());
    const rows = 3584;
    native.db.exec(`${schema}
    WITH RECURSIVE ids(id) AS (
      VALUES(1) UNION ALL SELECT id+1 FROM ids WHERE id<${rows}
    ) INSERT INTO facts SELECT id, zeroblob(3000), 1 FROM ids`);
    const runtime = await WasmReplicaRuntime.create();
    owned.push(() => runtime.closePlanningFiles());
    const pageSize = Number(native.db.pragma("page_size", { simple: true }));
    const scope = {
      database: "test.db",
      configuration: {
        epoch: configuration.epoch,
        actor: configuration.actor,
        sourceId: configuration.source,
        generation: "test",
        profileHash: "facts",
        tables: ["facts"],
      },
    };
    vi.useFakeTimers({ toFake: ["performance"] });
    const scan = async (backlog: boolean, extra: number) => {
      const image = native.db.serialize();
      const id = randomUUID();
      let stale = false;
      let requests = 0,
        bytes = 0;
      vi.stubGlobal(
        "XMLHttpRequest",
        class {
          status = 200;
          response?: ArrayBuffer;
          open() {}
          setRequestHeader(_name: string, header: string) {
            const [lease, first, count] = JSON.parse(header);
            if (lease !== id || stale) this.status = 409;
            const start = (first - 1) * pageSize;
            this.response = new Uint8Array(image.subarray(start, start + count * pageSize)).buffer;
          }
          send() {
            requests++;
            bytes += this.response?.byteLength ?? 0;
          }
        }
      );
      const { driver } = await openMobileReplicaFileSnapshot(
        scope,
        "capture",
        runtime,
        () => undefined,
        async <T>(command: string) => {
          if (command === "replica_snapshot_release") return undefined as T;
          if (command !== "replica_snapshot_open") throw new Error(command);
          return {
            status: "pages",
            stamp: id,
            id,
            url: "local",
            pageSize,
            pages: image.length / pageSize,
          } as T;
        },
        async () => pageOverlay(),
        backlog
      );
      try {
        const total = () => driver.db.prepare("SELECT sum(score) FROM facts").pluck().get();
        expect(total()).toBe(BigInt(rows + extra));
        driver.db.exec("UPDATE facts SET score=8 WHERE id=2048");
        requests = bytes = 0;
        expect(total()).toBe(BigInt(rows + extra + 7));
        const repeat = { requests, bytes };
        stale = true;
        if (backlog) {
          vi.advanceTimersByTime(110_000);
          expect(total).toThrow();
          expect(driver.pages?.failure?.()?.message).toBe("REPLICA_PAGES_STALE");
        }
        expect(driver.pages?.valid()).toBe(false);
        return repeat;
      } finally {
        driver.close();
      }
    };
    try {
      const short = await scan(false, 0);
      const long = await scan(true, 0);
      native.db.exec("UPDATE facts SET score=4 WHERE id=2049");
      await scan(true, 3);
      console.info("移动捕获重复扫描", { short, long });
      expect(long.requests).toBeLessThan(short.requests);
      expect(long.bytes).toBeLessThan(short.bytes);
    } finally {
      vi.unstubAllGlobals();
    }
  }
);

it("移动端分页修复保留离线标题，待收修改只在恢复同步后应用", async () => {
  const native = new ReplicaDriver();
  native.db.exec(MAIN_SQL);
  const sourceId = ContentIdentityTable.establishBaseline(native.db).sourceId;
  native.db.exec(
    "INSERT INTO project_item(id,create_time,update_time,title)VALUES(1,1,1,'tracked')"
  );
  const policies = requireMainReplicationPolicies(readReplicationCatalog(native.db));
  const source = await ReplicaStore.open(
    native,
    { ...configuration, source: sourceId },
    policies,
    undefined,
    undefined,
    mobileReplicaCodecs,
    mainReplicaStoreOptions(policies, { content: mobileContentReplicaProjection })
  );
  owned.push(() => source.close());
  rememberMainReplicaProfile(native.db, source.profile);
  const remoteDriver = new ReplicaDriver();
  remoteDriver.db.exec(MAIN_SQL);
  remoteDriver.db.exec("DELETE FROM excerpt_provider");
  const remote = await ReplicaStore.open(
    remoteDriver,
    { ...configuration, source: sourceId, actor: "remote" },
    policies,
    source.checkpoint(),
    undefined,
    mobileReplicaCodecs,
    mainReplicaStoreOptions(policies, { content: mobileContentReplicaProjection })
  );
  owned.push(() => remote.close());
  source.write(db => db.exec("UPDATE project_item SET title='offline' WHERE id=1"));
  remote.write(db => db.exec("UPDATE project_item SET update_time=2 WHERE id=1"));
  for (const frame of remote.frames()) await source.receive(frame);
  native.db.exec("UPDATE project_item SET title='external' WHERE id=1");
  const runtime = await WasmReplicaRuntime.create();
  owned.push(() => runtime.closePlanningFiles());
  const mirror = pageCandidate(runtime, native.db.serialize());
  const anchor = {
    sourceId,
    generation: "generation",
    profileHash: source.profile.hash,
    actor: configuration.actor,
    epoch: configuration.epoch,
    schemaRevision: SCHEMA_REVISION,
  };
  const preview = await previewMobileRepairSnapshot(
    mirror,
    {
      database: "test.db",
      configuration: { ...anchor, tables: source.profile.tables.map(table => table.name) },
    },
    anchor
  );
  expect(native.db.prepare("SELECT title FROM project_item").pluck().get()).toBe("external");
  native.db.transaction(() =>
    native.applyVerified(
      Buffer.from(preview.changes, "base64"),
      source.profile.tables.map(table => table.name)
    )
  )();
  const read = () => native.db.prepare("SELECT title,update_time FROM project_item").get();
  expect(read()).toEqual({ title: "offline", update_time: 1n });
  source.reconcile();
  source.assertOriginalReplay();
  expect(read()).toEqual({ title: "offline", update_time: 2n });
  for (const frame of source.frames()) await remote.receive(frame);
  remote.reconcile();
  expect(remoteDriver.db.prepare("SELECT title,update_time FROM project_item").get()).toEqual(
    read()
  );
});

it("分页候选在写入溢出和回滚后仍能独立分叉，原页始终不变", async () => {
  const original = new ReplicaDriver();
  original.db.exec(schema + "INSERT INTO facts VALUES(1,'initial',1)");
  const image = original.db.serialize();
  const before = digest(image);
  const runtime = await WasmReplicaRuntime.create();
  const candidate = pageCandidate(runtime, image);
  candidate.db.exec(
    "PRAGMA cache_size=8; UPDATE facts SET title='accepted';BEGIN;UPDATE facts SET title=zeroblob(2400000);ROLLBACK"
  );
  if (!candidate.pages) throw new Error("page fork unavailable");
  const child = candidate.pages.fork();
  child.db.exec("UPDATE facts SET title='child'");
  candidate.db.exec("UPDATE facts SET score=2");
  const read = (db: SharedReplicaDriver) => db.db.prepare("SELECT title,score FROM facts").get();
  expect(read(candidate)).toEqual({ title: "accepted", score: 2n });
  expect(read(child)).toEqual({ title: "child", score: 1n });
  expect(child.db.pragma("integrity_check", { simple: true })).toBe("ok");
  expect(digest(image)).toBe(before);
  candidate.close();
  expect(read(child)).toEqual({ title: "child", score: 1n });
  child.close();
  const limited = pageCandidate(runtime, image, true);
  expect(() =>
    limited.db.exec("PRAGMA cache_size=8;UPDATE facts SET title=zeroblob(2400000)")
  ).toThrow(/full|SQLITE_FULL/i);
  limited.close();
  const reopened = pageCandidate(runtime, image);
  expect(read(reopened)).toEqual({ title: "initial", score: 1n });
  reopened.close();
  await runtime.closePlanningFiles();
  original.close();
});

async function fixture(
  maxBatches = 64,
  initialize?: (driver: ReplicaDriver) => void,
  rules: {
    yieldToHost?: () => Promise<void>;
    captureProgress?: ReplicaStoreOptions["onBootstrapProgress"];
    receipts?: NonNullable<ReplicaStoreOptions["pageSession"]>["receipts"];
    saveAtCommit?: (token: string, receipt: { context: string; material: string }) => void;
    captureOptions?: Pick<ReplicaStoreOptions, "verificationScope" | "projector">;
    checksPendingOnRead?: boolean;
    openReplayFields?: PlannedReplicaAccess["openReplayFields"];
    historyFailure?: PlannedReplicaAccess["historyFailure"];
    openSnapshot?: PlannedReplicaAccess["createDriver"];
    policies?: Record<string, TablePolicy>;
    publicationPolicy?: ReplicaStoreOptions["publicationPolicy"];
    captureGroupEnds?: ReplicaStoreOptions["captureGroupEnds"];
    codecs?: ReplicaCodecs;
    createDriver?: (image: Uint8Array) => SharedReplicaDriver;
  } = {}
) {
  const native = new ReplicaDriver();
  native.db.exec(schema);
  initialize?.(native);
  const policies = rules.policies ?? {},
    codecs = rules.codecs ?? {};
  const tables = [...new Set(["facts", ...Object.keys(policies)])];
  const physicalSchema = (
    native.db
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
      )
      .all() as { sql: string }[]
  )
    .map(row => row.sql)
    .join("; ");
  const baseline = await ReplicaStore.open(
    native,
    configuration,
    policies,
    undefined,
    undefined,
    codecs
  );
  owned.push(() => baseline.close());
  const checkpoint = baseline.checkpoint();
  const scope = {
    sourceId: configuration.source,
    epoch: configuration.epoch,
    actor: configuration.actor,
    generation: "generation",
    profileHash: baseline.profile.hash,
    tables,
  };
  native.db
    .prepare("INSERT INTO replica_capture_state VALUES('main',?,1)")
    .run(JSON.stringify(scope));
  const inverses = new Map<string, Uint8Array>();
  const links: { before: string; after: string; receipt: CapturedSourceReceipt; bytes: Buffer }[] =
    [];
  let lostAcknowledgement = false,
    corruptTail = false;
  const installationRaces: string[] = [];
  let observation: SharedReplicaDriver | undefined;
  let pausedRead: { entered(): void; wait: Promise<void> } | undefined;
  const write = (sql: string) => {
    const before = native.stamp();
    const inverse = new ReplicaDriver({}, native.db.serialize());
    native.start(tables);
    let bytes: Buffer;
    try {
      native.db.transaction(() => native.db.exec(sql))();
      bytes = native.take();
    } finally {
      native.stop();
    }
    const transactionId = randomUUID(),
      payloadHash = digest(bytes);
    const id = String(
      native.db
        .prepare(
          "INSERT INTO replica_capture_batches(transaction_id,configuration,byte_length,part_count,payload_hash)VALUES(?,?,?,?,?)"
        )
        .run(transactionId, JSON.stringify(scope), bytes.length, 1, payloadHash).lastInsertRowid
    );
    native.db
      .prepare("INSERT INTO replica_capture_parts VALUES(?,0,?,?)")
      .run(BigInt(id), bytes, payloadHash);
    inverses.set(id, inverse.diff(native.db.serialize(), tables));
    inverse.close();
    links.push({
      before,
      after: native.stamp(),
      receipt: { id, transactionId, payloadHash },
      bytes,
    });
  };
  const captureRaces: string[] = [];
  let duringProof: string | undefined;
  const access: CapturedSourceAccess = {
    localInverse: rules.createDriver ? true : undefined,
    openSnapshot:
      rules.openSnapshot &&
      (async () => ({
        stamp: native.stamp(),
        driver: rules.openSnapshot!(native.db.serialize()),
      })),
    check() {
      if (!native.db.open) throw new Error("native closed");
    },
    async observe() {
      return {
        stamp: native.stamp(),
        pending: Boolean(native.db.prepare("SELECT 1 FROM replica_capture_batches LIMIT 1").get()),
      };
    },
    async snapshot() {
      return { stamp: native.stamp(), image: native.db.serialize() };
    },
    async inverse(receipt) {
      const bytes = inverses.get(receipt.id);
      if (!bytes) throw new Error("missing original inverse");
      return bytes;
    },
    async tail({ expected, after }) {
      if (after === "0" && duringProof) {
        write(duringProof);
        duringProof = undefined;
      }
      const start = links.findIndex(link => link.before === expected);
      if (start < 0) return { status: "snapshot-required" };
      const tail = links.slice(start);
      if (
        tail.some(
          (link, index) =>
            BigInt(link.receipt.id) <= BigInt(after) ||
            (index > 0 && tail[index - 1].after !== link.before)
        ) ||
        tail.at(-1)?.after !== native.stamp()
      )
        return { status: "snapshot-required" };
      const sequences = Object.fromEntries(
        (
          native.db.prepare("SELECT name,seq FROM sqlite_sequence WHERE name='facts'").all() as {
            name: string;
            seq: bigint;
          }[]
        ).map(row => [row.name, String(row.seq)])
      );
      const batches = corruptTail
        ? tail.map((item, index) => {
            const bytes = Buffer.from(item.bytes);
            if (index === 0) bytes[0] ^= 255;
            return { ...item, bytes };
          })
        : tail;
      corruptTail = false;
      return { status: "ready", stamp: native.stamp(), batches, sequences };
    },
    async commit(input) {
      const concurrent = captureRaces.shift();
      if (concurrent) write(concurrent);
      if (input.expected !== native.stamp()) return null;
      native.db.transaction(() => {
        native.db.pragma("defer_foreign_keys=ON");
        native.applyVerified(input.bytes, metadata);
        for (const receipt of input.receipts)
          native.db
            .prepare("DELETE FROM replica_capture_batches WHERE id=?")
            .run(BigInt(receipt.id));
      })();
      if (input.receipt) rules.saveAtCommit?.(native.stamp(), input.receipt);
      return native.stamp();
    },
  };
  const pageSession = rules.createDriver
    ? {
        scope: () => scope.generation,
        check: access.check,
        receipts: rules.receipts,
        yieldToHost: rules.yieldToHost ?? (() => Promise.resolve()),
      }
    : undefined;
  const planner = new CapturedSourcePlanner(access, {
    storeOptions: {
      ...rules.captureOptions,
      pageSession,
      publicationPolicy: rules.publicationPolicy,
      captureGroupEnds: rules.captureGroupEnds,
      onBootstrapProgress: rules.captureProgress,
    },
    configuration: scope,
    policies,
    codecs,
    maxBatches,
    createDriver(image) {
      observation = rules.createDriver?.(image) ?? new ReplicaDriver({}, Buffer.from(image));
      return observation;
    },
  });
  owned.push(() => planner.close());
  const openEndpoint = async (
    storeOptions: ReplicaStoreOptions = {},
    retention?: PlannedReplicaAccess["retention"]
  ) => {
    const endpoint = new PlannedReplicaEndpoint(
      {
        retention,
        openReplayFields: rules.openReplayFields,
        historyFailure: rules.historyFailure,
        check() {
          if (!native.db.open) throw new Error("native closed");
        },
        allocators: tables,
        checksPendingOnRead: rules.checksPendingOnRead,
        createDriver: image =>
          rules.createDriver?.(image) ?? new ReplicaDriver({}, Buffer.from(image)),
        async prepare(advance, previous) {
          await drainCapturedChanges(planner, access.check, advance, previous);
        },
        async committed(input) {
          await planner.advance(input);
        },
        async request(input) {
          const requireEmpty = () => {
            if (
              rules.checksPendingOnRead &&
              native.db.prepare("SELECT 1 FROM replica_capture_batches LIMIT 1").get()
            )
              throw new Error("REPLICA_CAPTURE_PENDING: 存在待转换的捕获");
          };
          if (input.command === "query") {
            const pause = pausedRead;
            pausedRead = undefined;
            if (pause) {
              pause.entered();
              await pause.wait;
            }
            requireEmpty();
            return {
              rows: (
                native.db.prepare(String(input.sql)).all() as Record<
                  string,
                  null | bigint | number | string | Buffer
                >[]
              ).map(row =>
                Object.fromEntries(
                  Object.entries(row).map(([name, value]) => [name, sqlValue(value)])
                )
              ),
            };
          }
          if (input.command === "stamp") {
            requireEmpty();
            return { token: native.stamp() };
          }
          if (input.command === "snapshot")
            return { token: native.stamp(), image: native.db.serialize().toString("base64") };
          if (input.command !== "commit") throw new Error("unexpected command");
          const race = installationRaces.shift();
          if (race) write(race);
          if (input.expected !== native.stamp()) return { applied: false };
          native.db.transaction(() => {
            native.db.pragma("defer_foreign_keys=ON");
            native.applyVerified(Buffer.from(String(input.bytes), "base64"), [
              ...tables,
              ...metadata,
            ]);
            for (const [table, sequence] of Object.entries(
              input.sequences as Record<string, string>
            )) {
              native.db
                .prepare("UPDATE sqlite_sequence SET seq=MAX(seq,?) WHERE name=?")
                .run(BigInt(sequence), table);
            }
          })();
          if (input.receipt && rules.saveAtCommit)
            rules.saveAtCommit(
              native.stamp(),
              input.receipt as { context: string; material: string }
            );
          if (lostAcknowledgement) {
            lostAcknowledgement = false;
            throw new Error("lost native acknowledgement");
          }
          return { applied: true, token: native.stamp() };
        },
      },
      configuration,
      policies,
      codecs,
      { pageSession, publicationPolicy: rules.publicationPolicy, ...storeOptions }
    );
    owned.push(() => endpoint.close());
    await endpoint.initialize();
    return endpoint;
  };
  const endpoint = await openEndpoint();
  const peer = async (actor: string, seed: ReplicaCheckpoint = checkpoint) => {
    const driver = new ReplicaDriver();
    driver.db.exec(physicalSchema);
    const store = await ReplicaStore.open(
      driver,
      { ...configuration, actor },
      policies,
      seed,
      undefined,
      codecs,
      { eventWindow: false }
    );
    owned.push(() => store.close());
    return store;
  };
  const replay = async () => {
    const store = await peer(randomUUID());
    for (const row of native.db
      .prepare("SELECT payload FROM replica_events ORDER BY actor,sequence")
      .all() as { payload: Buffer }[])
      await store.receive(row.payload);
    store.reconcile();
    expect(store.driver.db.prepare("SELECT title,score FROM facts ORDER BY title").all()).toEqual(
      native.db.prepare("SELECT title,score FROM facts ORDER BY title").all()
    );
    expect(canonicalJson(store.logicalRows())).toBe(
      canonicalJson(new ReplicaRows(native.db, baseline.profile).all("current"))
    );
  };
  return {
    native,
    planner,
    pageSession,
    endpoint,
    openEndpoint,
    observationStamp: () => {
      if (!observation) throw new Error("source observation absent");
      return observation.stamp();
    },
    observationWatermark: () => {
      if (!observation) throw new Error("source observation absent");
      return observation.db
        .prepare("SELECT seq FROM sqlite_sequence WHERE name='facts'")
        .pluck()
        .get();
    },
    peer,
    write,
    replay,
    corruptNextTail() {
      corruptTail = true;
    },
    loseAcknowledgement() {
      lostAcknowledgement = true;
    },
    writeDuringSnapshot(sql: string) {
      access.openSnapshot = async () => {
        const { stamp, image } = await access.snapshot();
        write(sql);
        return { stamp, driver: new ReplicaDriver({}, Buffer.from(image)) };
      };
    },
    raceCaptureCommits(...sql: string[]) {
      captureRaces.push(...sql);
    },
    writeDuringProof(sql: string) {
      duringProof = sql;
    },
    raceNextInstall(...sql: string[]) {
      installationRaces.push(...sql);
    },
    pauseNextRead() {
      let release: () => void = () => {
        throw new Error("read barrier not initialized");
      };
      const wait = new Promise<void>(resolve => {
        release = resolve;
      });
      const entered = new Promise<void>(resolve => {
        pausedRead = { entered: resolve, wait };
      });
      return { entered, release };
    },
    failObservationInstall(
      sql = "CREATE TEMP TRIGGER unexpected_effect AFTER UPDATE ON main.facts BEGIN UPDATE facts SET score=score+100 WHERE id=NEW.id;END"
    ) {
      if (!observation) throw new Error("source observation absent");
      observation.db.exec(sql);
    },
  };
}

it("批量接收设备声明后重开仍保留有效水位，损坏原包阻断回收", async () => {
  const f = await fixture();
  const remote = await f.peer("phone");
  const watermark = remote.preparePeerWatermark({ schemaRevision: 1, now: 1 });
  const broken = new TextEncoder().encode("broken peer");
  const first = decodeReplicaPeerRecord(watermark);
  const records = Array.from({ length: 18 }, (_, index) =>
    encodeReplicaPeerRecord({ ...first, sequence: String(index + 1), updatedAt: index + 1 })
  );
  records.splice(9, 0, broken);
  const results = await f.endpoint.receivePeerBatch(records);
  expect(results.filter(status => status !== "known")).toEqual(["invalid"]);
  expect(results[9]).toBe("invalid");
  expect(results).toHaveLength(records.length);
  const reopened = await f.openEndpoint();
  const view = await reopened.peerView();
  expect(view.devices.find(device => device.actor === "phone")).toMatchObject({
    state: "active",
    watermark: { sequence: "18" },
  });
  expect(view.verified).toBe(false);
  expect(
    f.native.db
      .prepare("SELECT payload FROM replica_peer_records WHERE status='invalid'")
      .pluck()
      .get()
  ).toEqual(Buffer.from(broken));
});

it("规划端物理见证分页保持原检查点字节，来源增量后续读取和冷重开不改写基线", async () => {
  const rules = {
    policies: { facts: { appendOnly: true, rowSnapshot: "immutable-physical@1" as const } },
  };
  const f = await fixture(
    64,
    driver => driver.db.exec("INSERT INTO facts VALUES(1,'baseline',0),(2,'second',1)"),
    rules
  );
  const remote = await f.peer("peer");
  const collect = async (publication = true) => {
    const source = await (publication
      ? f.endpoint.publicationCheckpointSource()
      : f.endpoint.checkpointSource());
    const rows = [];
    for await (const page of source.pages) rows.push(...page);
    expect(rows.length).toBe(source.rowCount);
    return canonicalJson({ ...source.header, rows });
  };
  const original = canonicalJson(remote.checkpoint());
  expect(await collect()).toBe(original);
  expect(await collect(false)).toBe(original);
  const stored = f.native.db.prepare(`SELECT * FROM replica_rows ORDER BY id`).all();
  f.write("INSERT INTO facts VALUES(3,'offline',9)");
  await f.planner.convert();
  expect(await collect()).toBe(original);
  expect(
    f.native.db.prepare(`SELECT * FROM replica_rows WHERE baseline IS NOT NULL ORDER BY id`).all()
  ).toEqual(stored);
  await f.replay();
  const cold = await f.openEndpoint();
  const source = await cold.publicationCheckpointSource(),
    rows = [];
  for await (const page of source.pages) rows.push(...page);
  expect(canonicalJson({ ...source.header, rows })).toBe(original);
});

// 手机连续保存曾为每次改时和每份资源清单单独发件。合并时不能丢历史，不能跨正文。
it.each(["同篇", "同篇分次归档", "清单交错", "跨篇", "含附件", "缺清单"])(
  "正文连续捕获在%s时保留全部原件及接收边界",
  async kind => {
    const runtime = await WasmReplicaRuntime.create();
    owned.push(() => runtime.closePlanningFiles());
    const f = await fixture(
      64,
      driver =>
        driver.db.exec(`
    CREATE TABLE contents(id INTEGER PRIMARY KEY AUTOINCREMENT,update_time INTEGER NOT NULL);
    CREATE TABLE content_documents(content_id INTEGER PRIMARY KEY REFERENCES contents(id),document_id TEXT NOT NULL);
    CREATE TABLE content_document_states(content_id INTEGER PRIMARY KEY REFERENCES content_documents(content_id),state TEXT NOT NULL);
    CREATE TABLE content_history_versions(id TEXT PRIMARY KEY NOT NULL,document_id TEXT NOT NULL,state TEXT NOT NULL);
    CREATE TABLE content_history_resources(version_id TEXT PRIMARY KEY NOT NULL,data TEXT NOT NULL);
    INSERT INTO contents VALUES(1,1),(2,1);
    INSERT INTO content_documents VALUES(1,'a'),(2,'b');
    INSERT INTO content_document_states VALUES(1,'initial');
  `),
      {
        policies: {
          contents: {},
          content_documents: {},
          content_document_states: {},
          content_history_versions: {},
          content_history_resources: {},
        },
        createDriver: image => runtime.open(image),
        captureGroupEnds: contentCaptureGroupEnds,
      }
    );
    f.write("UPDATE contents SET update_time=2 WHERE id=1");
    const multiple = kind === "同篇分次归档" || kind === "清单交错";
    const earlierManifest = `INSERT INTO content_history_resources VALUES('v0','{"resources":[],"unresolved":[]}')`;
    if (multiple) {
      f.write(
        "UPDATE content_document_states SET state='earlier' WHERE content_id=1;INSERT INTO content_history_versions VALUES('v0','a','earlier')"
      );
      if (kind !== "清单交错") f.write(earlierManifest);
    }
    f.write(`UPDATE contents SET update_time=3 WHERE id=${kind === "跨篇" ? 2 : 1}`);
    f.write(
      "UPDATE content_document_states SET state='final' WHERE content_id=1;INSERT INTO content_history_versions VALUES('v1','a','first'),('v2','a','final')"
    );
    f.write(
      `INSERT INTO content_history_resources VALUES('v1','{"resources":[],"unresolved":[]}')`
    );
    if (kind === "清单交错") f.write(earlierManifest);
    if (kind !== "缺清单")
      f.write(
        `INSERT INTO content_history_resources VALUES('v2','{"resources":${kind === "含附件" ? '["blob"]' : "[]"},"unresolved":[]}')`
      );
    await f.endpoint.prepareLocal();
    const frames = await f.endpoint.frames();
    if (kind === "同篇") expect(frames).toHaveLength(1);
    else if (multiple) expect(frames).toHaveLength(2);
    else expect(frames.length).toBeGreaterThan(1);
    const remote = await f.peer("desktop");
    for (const frame of frames) await remote.receive(frame);
    remote.reconcile();
    expect(
      remote.driver.db
        .prepare("SELECT state FROM content_history_versions ORDER BY id")
        .pluck()
        .all()
    ).toEqual(multiple ? ["earlier", "first", "final"] : ["first", "final"]);
    if (multiple)
      expect(
        remote.driver.db
          .prepare("SELECT version_id FROM content_history_resources ORDER BY version_id")
          .pluck()
          .all()
      ).toEqual(["v0", "v1", "v2"]);
    expect(
      remote.driver.db.prepare("SELECT state FROM content_document_states").pluck().get()
    ).toBe("final");
    expect(
      remote.driver.db.prepare("SELECT update_time FROM contents ORDER BY id").pluck().all()
    ).toEqual(kind === "跨篇" ? [2n, 3n] : [3n, 1n]);
    await f.replay();
  }
);

// 真机首批只有本机路径回执，却在消费前重放六十万条无关事实。
it.each(["Node", "WASM"] as const)(
  "%s冷观察的首批纯本机捕获不重读事实，实际COMMIT失败保全队列并可重试",
  async engine => {
    let normalized = 0;
    const codec = jsonValueReplicaCodec();
    const wasm = engine === "WASM" ? await WasmReplicaRuntime.create() : undefined;
    const f = await fixture(
      64,
      driver =>
        driver.db.exec(
          "CREATE TABLE local_cache(id INTEGER PRIMARY KEY,value TEXT);INSERT INTO local_cache VALUES(1,'before');INSERT INTO facts VALUES(1,'\"kept\"',0)"
        ),
      {
        ...(wasm ? { createDriver: (image: Uint8Array) => wasm.open(image) } : {}),
        policies: {
          local_cache: { scope: "local" },
          facts: {
            appendOnly: true,
            rowSnapshot: "immutable-physical@1",
            codecs: { title: "tracked@1" },
          },
        },
        codecs: {
          "tracked@1": {
            ...codec,
            physicalReconstruction: true,
            normalizeSql(values, row) {
              normalized++;
              return codec.normalizeSql?.(values, row) ?? values;
            },
          },
        },
      }
    );
    await f.endpoint.reconcile();
    const before = normalized;
    f.write("UPDATE local_cache SET value='first' WHERE id=1");
    const firstPending = f.native.db.prepare("SELECT * FROM replica_capture_batches").all();
    f.corruptNextTail();
    await expect(f.endpoint.reconcile()).rejects.toThrow("原生捕获尾段与隔离原件不符");
    expect(f.native.db.prepare("SELECT * FROM replica_capture_batches").all()).toEqual(
      firstPending
    );
    expect(normalized).toBe(before);
    await f.endpoint.reconcile();
    expect(normalized).toBe(before);
    expect(f.native.db.prepare("SELECT value FROM local_cache").pluck().get()).toBe("first");
    const original = f.native.db.prepare("SELECT * FROM replica_events ORDER BY id").all();
    f.write("UPDATE local_cache SET value='after' WHERE id=1");
    const batches = () =>
      f.native.db.prepare("SELECT * FROM replica_capture_batches ORDER BY id").all();
    const pending = batches();
    expect(pending).not.toEqual([]);
    f.native.db.exec(
      "CREATE TEMP TRIGGER refuse_local_receipt BEFORE DELETE ON main.replica_capture_batches BEGIN SELECT RAISE(ABORT,'local-receipt-commit-failure');END"
    );
    await expect(f.planner.convert()).rejects.toThrow("local-receipt-commit-failure");
    expect(batches()).toEqual(pending);
    expect(normalized).toBe(before);
    f.native.db.exec("DROP TRIGGER refuse_local_receipt");
    expect(await f.planner.convert()).toMatchObject({ status: "committed", metadataBytes: 0 });
    expect(batches()).toEqual([]);
    expect(normalized).toBe(before);
    expect(f.native.db.prepare("SELECT * FROM replica_events ORDER BY id").all()).toEqual(original);
    expect(f.native.db.prepare("SELECT value FROM local_cache").pluck().get()).toBe("after");
    expect(f.native.db.prepare("SELECT title,score FROM facts").get()).toEqual({
      title: '"kept"',
      score: 0n,
    });
  }
);

it.each(["fact", "metadata"])(
  "本机捕获回放的额外%s副作用必须回滚，原库和队列保全后可重开重试",
  async effect => {
    const f = await fixture(
      64,
      driver =>
        driver.db.exec(
          "CREATE TABLE local_cache(id INTEGER PRIMARY KEY,value TEXT);INSERT INTO local_cache VALUES(1,'before');INSERT INTO facts VALUES(1,'kept',0)"
        ),
      { policies: { local_cache: { scope: "local" } } }
    );
    f.write("UPDATE local_cache SET value='first' WHERE id=1");
    await f.planner.convert();
    const extra =
      effect === "fact"
        ? "UPDATE facts SET score=score+100 WHERE id=1"
        : "UPDATE replica_capture_batches SET transaction_id='unexpected'";
    f.failObservationInstall(
      `CREATE TEMP TRIGGER unexpected_local AFTER UPDATE ON main.local_cache BEGIN ${extra};END`
    );
    f.write("UPDATE local_cache SET value='second' WHERE id=1");
    const pending = f.native.db.prepare("SELECT * FROM replica_capture_batches ORDER BY id").all();
    const events = f.native.db.prepare("SELECT * FROM replica_events ORDER BY id").all();
    await expect(f.planner.convert()).rejects.toThrow("REPLICA_LOCAL_CAPTURE_SIDE_EFFECT");
    expect(f.native.db.prepare("SELECT * FROM replica_capture_batches ORDER BY id").all()).toEqual(
      pending
    );
    expect(f.native.db.prepare("SELECT * FROM replica_events ORDER BY id").all()).toEqual(events);
    expect(f.native.db.prepare("SELECT score FROM facts").pluck().get()).toBe(0n);
    expect(await f.planner.convert()).toMatchObject({ status: "committed", metadataBytes: 0 });
    expect(f.native.db.prepare("SELECT value FROM local_cache").pluck().get()).toBe("second");
    expect(f.native.db.prepare("SELECT score FROM facts").pluck().get()).toBe(0n);
  }
);

// 手机补写会话消息数时，缺少接续证明曾使每笔纯投影更新都启动全库核验。
it("冷捕获只补投影时不核验旧事实，同笔混有业务修改仍核验并生成事件", async () => {
  const runtime = await WasmReplicaRuntime.create();
  owned.push(() => runtime.closePlanningFiles());
  const audits: number[] = [];
  const f = await fixture(
    64,
    driver =>
      driver.db.exec(
        "ALTER TABLE facts ADD COLUMN message_count INTEGER NOT NULL DEFAULT 0; INSERT INTO facts VALUES(1,'original',0,0)"
      ),
    {
      createDriver: image => pageCandidate(runtime, image),
      policies: { facts: { columnScopes: { message_count: "projection" } } },
      captureProgress(progress) {
        if (progress.stage === "verifying-facts") audits.push(progress.completed ?? 0);
      },
    }
  );
  f.write("UPDATE facts SET message_count=7 WHERE id=1");
  expect(await f.planner.convert()).toMatchObject({ status: "committed", metadataBytes: 0 });
  expect(audits).toEqual([]);
  expect(f.native.db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(
    0n
  );
  f.write("UPDATE facts SET message_count=8,title='edited' WHERE id=1");
  expect(await f.planner.convert()).toMatchObject({ status: "committed" });
  expect(audits.at(-1)).toBeGreaterThan(0);
  await f.replay();
  expect(f.native.db.prepare("SELECT title,message_count FROM facts").get()).toEqual({
    title: "edited",
    message_count: 8n,
  });
});

const chatPolicies = {
  chat_session: {
    identity: "natural",
    columnScopes: { session_file: "projection", message_count: "projection" },
    columnDefaults: { session_file: sqlValue("") },
  },
} satisfies Record<string, TablePolicy>;

const initializeChat = (driver: ReplicaDriver) =>
  driver.db.exec(
    "CREATE TABLE chat_session(id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, session_file TEXT NOT NULL DEFAULT '', message_count INTEGER NOT NULL DEFAULT 0);INSERT INTO chat_session VALUES('test','old','test.jsonl',0)"
  );

async function chatProjectionFixture(persistent: boolean) {
  const runtime = await WasmReplicaRuntime.create();
  owned.push(() => runtime.closePlanningFiles());
  let saved: { token: string; context: string; material: string } | undefined;
  const receipts: NonNullable<ReplicaStoreOptions["pageSession"]>["receipts"] = {
    async read(_driver, token, context) {
      return saved?.token === token && saved.context === context ? saved.material : undefined;
    },
    accepted(token) {
      expect(token).toBe(saved?.token);
    },
    schedule(_driver, token, context, encode) {
      const material = encode();
      if (material) saved = { token, context, material };
    },
  };
  const f = await fixture(64, initializeChat, {
    createDriver: image => pageCandidate(runtime, image),
    policies: chatPolicies,
    checksPendingOnRead: true,
    receipts: persistent ? receipts : undefined,
  });
  const session = f.pageSession;
  const { projector } = mainReplicaStoreOptions(chatPolicies, {});
  if (!session || !projector) throw new Error("缺少分页会话或会话投影");
  return { f, session, projector };
}

// 原生队首已确认但进程尚未收到结果。派生列需要修复时不能将事实证明冒充为已完成投影。
it.each([false, true])(
  "捕获提交后丢失确认，重开保留编辑并按需修复文件名（缺失 %s）",
  async missing => {
    const runtime = await WasmReplicaRuntime.create();
    owned.push(() => runtime.closePlanningFiles());
    const { projector } = mainReplicaStoreOptions(chatPolicies, {});
    if (!projector) throw new Error("缺少会话投影");
    const options = { projector, verificationScope: () => "today" };
    let initial: string | undefined;
    let installed: { token: string; context: string; material: string } | undefined;
    let recoveredAsSettled: boolean | undefined;
    const receipts: NonNullable<ReplicaStoreOptions["pageSession"]>["receipts"] = {
      async read(_driver, token, context) {
        if (installed)
          return installed.token === token && installed.context === context
            ? installed.material
            : undefined;
        // 这里模拟原生页差已核对的写前映像。
        return initial;
      },
      accepted(token, settled) {
        if (installed?.token === token) recoveredAsSettled ??= settled;
      },
      atCommit(_driver, context, encode) {
        const material = encode();
        if (material) return { id: "snapshot", context, material };
      },
      schedule(_driver, _token, _context, encode) {
        if (!installed) initial = encode();
      },
    };
    const f = await fixture(1, initializeChat, {
      createDriver: image => pageCandidate(runtime, image),
      policies: chatPolicies,
      receipts,
      captureOptions: options,
      saveAtCommit(token, receipt) {
        installed = { token, ...receipt };
      },
    });
    if (!f.pageSession) throw new Error("缺少分页会话");
    const prior = await f.openEndpoint({ ...options, pageSession: { ...f.pageSession } });
    await prior.reconcile();
    await prior.close();
    installed = undefined;
    f.write("UPDATE chat_session SET title='updated'" + (missing ? ",session_file=''" : ""));
    await f.planner.convert();
    if (!installed) throw new Error("捕获提交前未交接已核验的事实");
    const next = await f.openEndpoint({
      ...options,
      pageSession: { ...f.pageSession },
      projector(db, profile, scope) {
        const projection = projector(db, profile, scope);
        return {
          ...projection,
          apply(changes, source, tables) {
            if (!missing && !changes) throw new Error("没有待修复列却重算了全部投影");
            return projection.apply(changes, source, tables);
          },
        };
      },
    });
    await next.reconcile();
    expect(recoveredAsSettled).toBe(false);
    expect(f.native.db.prepare("SELECT title,session_file FROM chat_session").get()).toEqual({
      title: "updated",
      session_file: "test.jsonl",
    });
    expect(await next.frames()).toHaveLength(1);
  }
);

function chatTransport() {
  const objects = new Map<string, Uint8Array>();
  const provider: ReplicaObjectProvider = {
    get: async name => objects.get(name),
    list: async prefix => ({ names: [...objects.keys()].filter(name => name.startsWith(prefix)) }),
    putImmutable: async (name, bytes) => {
      objects.set(name, bytes.slice());
    },
    watch(_prefix, _changed, state) {
      state?.("connected");
      return () => undefined;
    },
  };
  return { objects, provider };
}

// 收件已经协调后，附件阶段仍可能发生本机写入，原生通知可以晚于本轮返回。
it.each(["计数", "文件名", "编辑", "混合"])(
  "附件阶段晚到的%s在报告完成前与本机及远端对账",
  async mode => {
    const { f, projector } = await chatProjectionFixture(true);
    const endpoint = await f.openEndpoint({ verificationScope: () => "today", projector });
    const { objects, provider } = chatTransport();
    const editing = mode === "编辑" || mode === "混合";
    let write = false;
    const sync = new AutomaticReplicaSync(endpoint, provider, 1, undefined, async () => {
      if (write) {
        write = false;
        const fields = ["message_count=5"];
        if (mode === "文件名" || mode === "混合") fields.push("session_file=''");
        if (editing) fields.push("title='edited'");
        f.write("UPDATE chat_session SET " + fields.join(",") + " WHERE id='test'");
      }
      return { examined: 0, pending: 0, failed: [] };
    });
    owned.push(() => sync.stop());
    await sync.start({ foreground: false });
    await sync.syncNow();
    write = true;
    await sync.syncNow();
    expect(sync.status).toMatchObject({ phase: "idle", pendingLocal: false });
    expect(
      f.native.db.prepare("SELECT session_file,title,message_count FROM chat_session").get()
    ).toEqual({
      session_file: "test.jsonl",
      title: editing ? "edited" : "old",
      message_count: 5n,
    });
    const events = [...objects.keys()].filter(name => name.startsWith(sync.eventsRoot));
    if (editing) {
      const frames = await endpoint.frames();
      expect(frames).toHaveLength(1);
      expect(events).toEqual(frames.map(frame => sync.eventsRoot + bytesHash(frame) + ".bin"));
    } else expect(events).toEqual([]);
    // 队列已经排空才送达的通知不能再启动空轮次。
    const completed = sync.status.recentRounds?.[0]?.roundId;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    sync.localCommitted();
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(sync.status.phase).toBe("idle"));
    expect(sync.status.recentRounds?.[0]?.roundId).toBe(completed);
  }
);

it("空闲时计数通知和真实编辑重叠，编辑仍能通过推送通道发送", async () => {
  const { f, projector } = await chatProjectionFixture(true);
  const endpoint = await f.openEndpoint({ verificationScope: () => "today", projector });
  const { objects, provider } = chatTransport();
  const sync = new AutomaticReplicaSync(endpoint, provider, 1);
  owned.push(() => sync.stop());
  await sync.start({ foreground: false });
  await sync.syncNow();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  f.write("UPDATE chat_session SET message_count=7 WHERE id='test'");
  sync.localCommitted();
  f.write("UPDATE chat_session SET title='fresh' WHERE id='test'");
  sync.localCommitted();
  await vi.waitFor(() => {
    expect([...objects.keys()].filter(name => name.startsWith(sync.eventsRoot))).toHaveLength(1);
    expect(sync.status).toMatchObject({ phase: "idle", pendingLocal: false });
  });
  const remote = await f.peer("reader");
  for (const [key, bytes] of objects)
    if (key.startsWith(sync.eventsRoot)) await remote.receive(bytes);
  remote.reconcile();
  expect(remote.driver.db.prepare("SELECT title,message_count FROM chat_session").get()).toEqual({
    title: "fresh",
    message_count: 0n,
  });
  expect(f.native.db.prepare("SELECT message_count FROM chat_session").pluck().get()).toBe(7n);
});

it("有远端缺片时收尾仍发出独立编辑，补齐前保留等待", async () => {
  const { f, projector } = await chatProjectionFixture(true);
  const endpoint = await f.openEndpoint({ verificationScope: () => "today", projector });
  const remote = await f.peer("remote");
  remote.write(db => db.exec("INSERT INTO facts VALUES(1,'remote',1)"));
  const [first] = remote.frames();
  if (!first) throw new Error("远端首笔修改未生成原件");
  remote.write(db => db.exec("UPDATE facts SET score=2 WHERE id=1"));
  const second = remote.frames().find(frame => bytesHash(frame) !== bytesHash(first));
  if (!second) throw new Error("远端后续修改未生成原件");
  const { objects, provider } = chatTransport();
  let edit = false;
  const sync = new AutomaticReplicaSync(endpoint, provider, 1, undefined, async () => {
    if (edit) {
      edit = false;
      f.write("UPDATE chat_session SET title='late' WHERE id='test'");
    }
    return { examined: 0, pending: 0, failed: [] };
  });
  owned.push(() => sync.stop());
  await sync.start({ foreground: false });
  await sync.syncNow();
  objects.set(sync.eventsRoot + bytesHash(second) + ".bin", second);
  edit = true;
  await sync.syncNow();
  expect(sync.status.phase).toBe("waiting");
  for (const [key, bytes] of objects)
    if (key.startsWith(sync.eventsRoot)) await remote.receive(bytes);
  remote.reconcile();
  expect(remote.driver.db.prepare("SELECT title FROM chat_session").pluck().get()).toBe("late");
  objects.set(sync.eventsRoot + bytesHash(first) + ".bin", first);
  await sync.syncNow();
  expect(sync.status).toMatchObject({ phase: "idle", pendingLocal: false });
  expect(f.native.db.prepare("SELECT score FROM facts").pluck().get()).toBe(2n);
});

// 连续补写消息数曾丢失已确认前缀，空收件随即重建全部派生数据。
it.each(["进程内", "重启后"])("确认计数时多次追加，%s重开只处理实际受影响的投影", async restart => {
  const { f, session, projector } = await chatProjectionFixture(restart === "重启后");
  let initial = true;
  const open = (cold = false) =>
    f.openEndpoint({
      pageSession: cold ? { ...session } : session,
      verificationScope: () => "today",
      projector(db, profile, scope) {
        const chat = projector(db, profile, scope);
        return {
          ...chat,
          apply(changes, source, tables) {
            if (!initial && !changes) throw new Error("连续本机投影丢失变更范围");
            return chat.apply(changes, source, tables);
          },
        };
      },
    });
  const endpoint = await open();
  await endpoint.reconcile();
  initial = false;
  const increment = "UPDATE chat_session SET message_count=message_count+1 WHERE id='test'";
  f.write(increment);
  f.raceCaptureCommits(increment, increment, increment, increment);
  await endpoint.prepareLocal();
  await endpoint.close();
  const next = await open(restart === "重启后");
  await next.reconcile();
  expect(f.native.db.prepare("SELECT message_count FROM chat_session").pluck().get()).toBe(5n);
  expect(f.native.db.prepare("SELECT id FROM replica_capture_batches").all()).toEqual([]);
  expect(await next.frames()).toEqual([]);
});

it("真实编辑分批确认后仍能定向刷新，后到的投影修复不会丢失", async () => {
  // 手机正文归档时资源记录抢先提交，首批已经产生发件，不能只接续纯本机前缀。
  const { f, projector } = await chatProjectionFixture(false);
  let ready = false;
  const endpoint = await f.openEndpoint({
    verificationScope: () => "today",
    projector(db, profile, scope) {
      const chat = projector(db, profile, scope);
      return {
        ...chat,
        apply(changes, source, tables) {
          if (ready && !changes) throw new Error("连续提交不应重建全部投影");
          return chat.apply(changes, source, tables);
        },
      };
    },
  });
  await endpoint.reconcile();
  ready = true;
  f.write("UPDATE chat_session SET title='edited' WHERE id='test'");
  f.raceCaptureCommits("UPDATE chat_session SET session_file='' WHERE id='test'");
  await endpoint.prepareLocal();
  await endpoint.reconcile();
  expect(f.native.db.prepare("SELECT title,session_file FROM chat_session").get()).toEqual({
    title: "edited",
    session_file: "test.jsonl",
  });
  expect(await endpoint.frames()).toHaveLength(1);
});

// 没有生成发件也可能需要修复投影，空文件名不能随完整回执被永久确认。
it.each(["进程内", "重启后"])("会话文件名被清空，%s仍按会话身份恢复且不生成发件", async restart => {
  const { f, session, projector } = await chatProjectionFixture(true);
  const options = { verificationScope: () => "today", projector };
  const active = await f.openEndpoint(options);
  await active.reconcile();
  f.write("UPDATE chat_session SET session_file='',message_count=3 WHERE id='test'");
  await active.prepareLocal();
  let next = active;
  if (restart === "重启后") {
    await active.close();
    next = await f.openEndpoint({ ...options, pageSession: { ...session } });
  }
  await next.reconcile();
  expect(f.native.db.prepare("SELECT session_file,message_count FROM chat_session").get()).toEqual({
    session_file: "test.jsonl",
    message_count: 3n,
  });
  expect(await next.frames()).toEqual([]);
});

it("连续抢占期间混入真实编辑，排空后只发布一次并能从历史恢复", async () => {
  const runtime = await WasmReplicaRuntime.create();
  owned.push(() => runtime.closePlanningFiles());
  const f = await fixture(
    64,
    driver =>
      driver.db.exec(
        "ALTER TABLE facts ADD COLUMN message_count INTEGER NOT NULL DEFAULT 0; INSERT INTO facts VALUES(1,'original',0,0)"
      ),
    {
      createDriver: image => pageCandidate(runtime, image),
      policies: { facts: { columnScopes: { message_count: "projection" } } },
    }
  );
  await f.endpoint.reconcile();
  f.write("UPDATE facts SET message_count=1 WHERE id=1");
  f.raceCaptureCommits(
    "UPDATE facts SET message_count=2 WHERE id=1",
    "UPDATE facts SET title='edited' WHERE id=1"
  );
  await f.endpoint.prepareLocal();
  await f.endpoint.reconcile();
  await f.replay();
  expect(await f.endpoint.frames()).toHaveLength(1);
  expect(f.native.db.prepare("SELECT title,message_count FROM facts").get()).toEqual({
    title: "edited",
    message_count: 2n,
  });
});

// 本机资源路径曾令已确认尾段失效全部事实证明，真实大库因此每几份附件重复核验六十万行。
it.each(["Node", "COW"])(
  "%s 已确认的本机资料及纯投影列尾段不重读无关事实，真正事实变化和未知写入仍重新核验",
  async engine => {
    const wasm = engine === "COW" ? await WasmReplicaRuntime.create() : undefined;
    if (wasm) owned.push(() => wasm.closePlanningFiles());
    let normalized = 0,
      unrelatedNormalized = 0;
    const original = jsonValueReplicaCodec();
    const f = await fixture(
      64,
      driver =>
        driver.db.exec(
          "CREATE TABLE local_cache(id INTEGER PRIMARY KEY,value TEXT);INSERT INTO local_cache VALUES(1,'before');ALTER TABLE facts ADD COLUMN cached_path TEXT"
        ),
      {
        ...(wasm ? { createDriver: (image: Uint8Array) => pageCandidate(wasm, image) } : {}),
        policies: {
          facts: { codecs: { title: "tracked@1" }, columnScopes: { cached_path: "projection" } },
          local_cache: { scope: "local" },
        },
        codecs: {
          "tracked@1": {
            ...original,
            normalizeSql(values, row) {
              normalized++;
              if (values[0]?.kind === "text" && values[0].value === '"unrelated"')
                unrelatedNormalized++;
              return original.normalizeSql?.(values, row) ?? values;
            },
          },
        },
      }
    );
    f.write("INSERT INTO facts(id,title,score) VALUES(1,'\"kept\"',0),(2,'\"unrelated\"',0)");
    await f.endpoint.reconcile();
    const before = normalized;
    expect(before).toBeGreaterThan(0);
    f.write("UPDATE local_cache SET value='after' WHERE id=1");
    await f.endpoint.reconcile();
    expect(normalized).toBe(before);
    expect(f.native.db.prepare("SELECT value FROM local_cache").pluck().get()).toBe("after");
    expect(f.native.db.prepare("SELECT title FROM facts").pluck().get()).toBe('"kept"');
    const unrelatedBefore = unrelatedNormalized,
      frames = f.native.db.prepare("SELECT payload FROM replica_events ORDER BY id").pluck().all();
    f.write("UPDATE facts SET cached_path='local-file' WHERE id=1");
    await f.endpoint.reconcile();
    expect(unrelatedNormalized).toBe(unrelatedBefore);
    expect(f.native.db.prepare("SELECT cached_path FROM facts WHERE id=1").pluck().get()).toBe(
      "local-file"
    );
    expect(
      f.native.db.prepare("SELECT payload FROM replica_events ORDER BY id").pluck().all()
    ).toEqual(frames);
    const remote = await f.peer("projection-then-remote");
    for (const frame of frames) await remote.receive(frame as Buffer);
    remote.reconcile();
    remote.write(db => db.exec("UPDATE facts SET score=4 WHERE title='\"kept\"'"));
    const unrelatedBeforeReceive = unrelatedNormalized;
    for (const frame of remote.frames()) await f.endpoint.receive(frame);
    await f.endpoint.reconcile();
    expect(unrelatedNormalized).toBe(unrelatedBeforeReceive);
    expect(f.native.db.prepare("SELECT score,cached_path FROM facts WHERE id=1").get()).toEqual({
      score: 4n,
      cached_path: "local-file",
    });
    const unrelatedBeforeCapture = unrelatedNormalized;
    f.write("UPDATE facts SET title='\"changed\"' WHERE id=1");
    await f.endpoint.reconcile();
    expect(unrelatedNormalized).toBe(unrelatedBeforeCapture);
    expect(normalized).toBeGreaterThan(before);
    expect(f.native.db.prepare("SELECT title FROM facts").pluck().get()).toBe('"changed"');
    await f.replay();
    f.native.db.exec("UPDATE facts SET title='invalid-json' WHERE id=1");
    await expect(f.endpoint.reconcile()).rejects.toThrow(SyntaxError);
    expect(f.native.db.prepare("SELECT title FROM facts").pluck().get()).toBe("invalid-json");
  }
);

// 真实大库重放相同分配水位曾误改观察戳，下一笔捕获因此重复核验旧事实。
it("重复确认分配水位保持观察不变，较小水位不回退且已删编号不复用", async () => {
  const f = await fixture();
  f.write(
    "INSERT INTO facts VALUES(1,'kept',0);INSERT INTO facts VALUES(17,'deleted',0);DELETE FROM facts WHERE id=17"
  );
  expect(await f.planner.convert()).toMatchObject({ status: "committed", pending: false });
  const original = f.observationStamp();
  const confirm = (sequence: string, expected = f.native.stamp()) =>
    f.planner.advance({
      expected,
      token: f.native.stamp(),
      bytes: new Uint8Array(),
      sequences: { facts: sequence },
    });
  expect(await confirm("17")).toBe(true);
  expect(f.observationStamp()).toBe(original);
  expect(await confirm("13")).toBe(true);
  expect(f.observationStamp()).toBe(original);
  const expected = f.native.stamp();
  f.native.db.prepare("UPDATE sqlite_sequence SET seq=19 WHERE name='facts'").run();
  expect(await confirm("19", expected)).toBe(true);
  expect(f.observationWatermark()).toBe(19n);
  const advanced = f.observationStamp();
  expect(await confirm("19")).toBe(true);
  expect(f.observationStamp()).toBe(advanced);
  await f.endpoint.write(db => db.exec("INSERT INTO facts(title,score)VALUES('next',1)"));
  expect(f.native.db.prepare("SELECT id FROM facts WHERE title='next'").pluck().get()).toBe(20n);
  await f.replay();
});

it("规划端升级和丢确认后仍发布原基线，派生分页与旧收件重试保留离线修改", async () => {
  const f = await fixture(64, driver => driver.db.exec("INSERT INTO facts VALUES(1,'baseline',0)"));
  const previous = f.endpoint.profile;
  const collect = async (input: Promise<ReplicaCheckpointSource>) => {
    const source = await input;
    const rows = [];
    for await (const page of source.pages) rows.push(...page);
    expect(rows.length).toBe(source.rowCount);
    return { ...source.header, rows };
  };
  const original = await collect(f.endpoint.checkpointSource());
  const baselineBytes = () => ({
    checkpoint: f.native.db.prepare("SELECT checkpoint FROM replica_state").pluck().get(),
    rows: f.native.db
      .prepare(
        "SELECT id AS row_key,baseline FROM replica_rows WHERE baseline IS NOT NULL ORDER BY row_key"
      )
      .all(),
  });
  const frozenBaseline = baselineBytes();
  const remote = await f.peer("remote");
  remote.close({ keepDatabase: true });
  const ddl = "ALTER TABLE facts ADD COLUMN extra TEXT NOT NULL DEFAULT 'legacy'";
  remote.driver.db.exec(ddl);
  const options = {
    initialization: "resume",
    resolvePreviousProfiles: async () => [previous],
  } as const;
  const upgradedRemote = await ReplicaStore.open(
    remote.driver,
    remote.configuration,
    {},
    undefined,
    undefined,
    {},
    options
  );
  owned.push(() => upgradedRemote.close());
  upgradedRemote.write(db => db.exec("UPDATE facts SET title='remote',extra='new value'"));
  const newer = upgradedRemote.frames();
  for (const bytes of newer) expect(await f.endpoint.receive(bytes)).toBe("incompatible");
  await f.endpoint.write(db => db.exec("UPDATE facts SET score=7"));
  const frozenQueue = f.native.db.prepare("SELECT * FROM replica_outbox ORDER BY rowid").all();
  const frozenEvents = f.native.db
    .prepare("SELECT id,payload FROM replica_events ORDER BY id")
    .all();
  await f.endpoint.close();
  f.native.db.exec(ddl);
  f.loseAcknowledgement();
  await expect(f.openEndpoint(options)).rejects.toThrow("lost native acknowledgement");
  expect(baselineBytes()).toEqual(frozenBaseline);
  expect(f.native.db.prepare("SELECT * FROM replica_outbox ORDER BY rowid").all()).toEqual(
    frozenQueue
  );
  expect(f.native.db.prepare("SELECT id,payload FROM replica_events ORDER BY id").all()).toEqual(
    frozenEvents
  );
  let endpoint = await f.openEndpoint(options);
  expect(await collect(endpoint.publicationCheckpointSource())).toEqual(original);
  const derived = await collect(endpoint.checkpointSource());
  expect(derived).toEqual(upgradedRemote.checkpoint());
  expect(derived.profile).toBe(upgradedRemote.profile.hash);
  expect(derived.rows).not.toEqual(original.rows);
  f.loseAcknowledgement();
  await expect(endpoint.retryRejectedInputs()).rejects.toThrow("lost native acknowledgement");
  await endpoint.retryRejectedInputs();
  await endpoint.reconcile();
  expect(await endpoint.rows("SELECT title,score,extra FROM facts")).toEqual([
    { title: "remote", score: 7n, extra: "new value" },
  ]);
  expect(await endpoint.backlog()).toEqual({
    waiting: false,
    invalid: false,
    incompatible: false,
    conflict: false,
  });
  for (const bytes of newer)
    expect(
      f.native.db
        .prepare("SELECT payload,status FROM replica_inbox WHERE encoding_id=?")
        .get(digest(bytes))
    ).toEqual({ payload: Buffer.from(bytes), status: "known" });
  for (const frame of await endpoint.frames()) await upgradedRemote.receive(frame);
  upgradedRemote.reconcile();
  expect(upgradedRemote.driver.db.prepare("SELECT title,score,extra FROM facts").all()).toEqual(
    f.native.db.prepare("SELECT title,score,extra FROM facts").all()
  );
  await endpoint.close();
  endpoint = await f.openEndpoint(options);
  expect(await collect(endpoint.publicationCheckpointSource())).toEqual(original);
  expect(await collect(endpoint.checkpointSource())).toEqual(derived);
  expect(baselineBytes()).toEqual(frozenBaseline);
  expect(f.native.db.prepare("SELECT * FROM replica_outbox ORDER BY rowid").all()).toEqual(
    frozenQueue
  );

  const proof = await encodeReplicaSchemaHistory({
    source: configuration.source,
    epoch: configuration.epoch,
    steps: [
      { schemaRevision: 1, profile: previous },
      { schemaRevision: 2, profile: upgradedRemote.profile },
    ],
  });
  const history = decodeReplicaSchemaHistory(proof.bytes, proof.hash, {
    source: configuration.source,
    epoch: configuration.epoch,
    origin: { schemaRevision: 1, profile: previous.hash },
    target: { schemaRevision: 2, profile: upgradedRemote.profile.hash },
  });
  const joiningOptions = {
    ...options,
    resolvePreviousProfiles: async () => history.steps.slice(0, -1).map(step => step.profile),
  };
  const emptyCurrent = () => {
    const driver = new ReplicaDriver();
    driver.db.exec(schema + ddl);
    owned.push(() => {
      if (driver.db.open) driver.close();
    });
    return driver;
  };
  const joiningDriver = emptyCurrent();
  const joiningConfiguration = { ...configuration, actor: "joining" };
  const source = await endpoint.publicationCheckpointSource();
  await expect(
    ReplicaStore.open(
      joiningDriver,
      joiningConfiguration,
      {},
      {
        ...source,
        pages: (async function* () {
          yield* source.pages;
          throw new Error("checkpoint stream interrupted");
        })(),
      },
      undefined,
      {},
      { ...joiningOptions, initialization: "create" }
    )
  ).rejects.toThrow("checkpoint stream interrupted");
  expect(joiningDriver.db.prepare("SELECT * FROM facts").all()).toEqual([]);
  expect(
    joiningDriver.db
      .prepare(
        "SELECT id AS row_key,baseline FROM replica_rows WHERE baseline IS NOT NULL ORDER BY row_key"
      )
      .all()
  ).toEqual(frozenBaseline.rows);
  const joining = await ReplicaStore.open(
    joiningDriver,
    joiningConfiguration,
    {},
    await endpoint.publicationCheckpointSource(),
    undefined,
    {},
    { ...joiningOptions, initialization: "create" }
  );
  expect(joiningDriver.db.prepare("SELECT title,score,extra FROM facts").all()).toEqual([
    { title: "baseline", score: 0n, extra: "legacy" },
  ]);
  expect(await collect(Promise.resolve(joining.publicationCheckpointSource()))).toEqual(original);
  const inlineDriver = emptyCurrent();
  const inline = await ReplicaStore.open(
    inlineDriver,
    { ...configuration, actor: "inline-joining" },
    {},
    original,
    undefined,
    {},
    { ...joiningOptions, initialization: "create" }
  );
  owned.push(() => inline.close());
  expect(inlineDriver.db.prepare("SELECT title,score,extra FROM facts").all()).toEqual([
    { title: "baseline", score: 0n, extra: "legacy" },
  ]);
  expect(await collect(Promise.resolve(inline.publicationCheckpointSource()))).toEqual(original);
  joining.close({ keepDatabase: true });
  const reopened = await ReplicaStore.open(
    joiningDriver,
    joiningConfiguration,
    {},
    undefined,
    undefined,
    {},
    joiningOptions
  );
  owned.push(() => reopened.close());
  expect(await collect(Promise.resolve(reopened.publicationCheckpointSource()))).toEqual(original);
  expect(joiningDriver.db.prepare("SELECT * FROM replica_outbox").all()).toEqual([]);
  for (const frame of await endpoint.frames()) await reopened.receive(frame);
  reopened.reconcile();
  expect(joiningDriver.db.prepare("SELECT title,score,extra FROM facts").all()).toEqual([
    { title: "remote", score: 7n, extra: "new value" },
  ]);
});

// 跨日曾使没有新增写入的整库重新对账。日期刷新仍须经过原生提交，且不能冒充用户修改。
it("分页重开跨日只刷新日期投影，校验环境改变仍需重新核验事实", async () => {
  const runtime = await WasmReplicaRuntime.create();
  owned.push(() => runtime.closePlanningFiles());
  const f = await fixture(
    64,
    driver => {
      driver.db.exec(
        "ALTER TABLE facts ADD COLUMN today TEXT;INSERT INTO facts VALUES(1,'kept',1,NULL)"
      );
    },
    {
      createDriver: image => pageCandidate(runtime, image),
      policies: { facts: { columnScopes: { today: "projection" } } },
    }
  );
  let saved: { token: string; context: string; material: string } | undefined;
  let activeDay = "";
  let onlyDay = false;
  const open = (day: string, environment: string, requireDayOnly: boolean) => {
    activeDay = day;
    onlyDay = requireDayOnly;
    return f.openEndpoint({
      verificationScope: () => activeDay,
      projector(database) {
        const refresh = () => {
          database
            .prepare("UPDATE facts SET today=? WHERE today IS NOT ?")
            .run(activeDay, activeDay);
          return ["facts"];
        };
        return {
          tables: ["facts"],
          refreshDay: refresh,
          apply() {
            if (onlyDay) throw new Error("不应重建无关投影");
            return refresh();
          },
        };
      },
      pageSession: {
        scope: () => JSON.stringify([environment, activeDay]),
        dailyReceiptScope: () => environment,
        check: () => {},
        yieldToHost: async () => {
          if (onlyDay) throw new Error("跨日不应重扫事实");
        },
        receipts: {
          async read(_driver, token, context) {
            return saved?.token === token && saved.context === context ? saved.material : undefined;
          },
          accepted() {
            if (!onlyDay) throw new Error("错误沿用了另一个校验环境的回执");
          },
          schedule(_driver, token, context, encode) {
            const material = encode();
            if (material) saved = { token, context, material };
          },
        },
      },
    });
  };
  for (const [day, zone, reuse] of [
    ["2026-12-14", "east", false],
    ["2026-12-15", "east", true],
    ["2026-12-16", "west", false],
  ] as const) {
    const endpoint = await open(day, zone, reuse);
    await endpoint.reconcile();
    if (reuse) {
      // 同一工作线程跨日后仍能续签，下一次回拨也只处理日期依赖。
      activeDay = "2026-12-16";
      await endpoint.refreshProjections();
      expect(f.native.db.prepare("SELECT today FROM facts").pluck().get()).toBe(activeDay);
      activeDay = day;
      await endpoint.refreshProjections();
    }
    await endpoint.close();
    expect(f.native.db.prepare("SELECT title,today FROM facts").get()).toEqual({
      title: "kept",
      today: day,
    });
    expect(f.native.db.prepare("SELECT id FROM replica_events").all()).toEqual([]);
  }
});

it("分页接续后新增和删除的私有行仍与可发送事实隔离", async () => {
  const runtime = await WasmReplicaRuntime.create();
  owned.push(() => runtime.closePlanningFiles());
  const f = await fixture(
    1,
    driver => {
      driver.db.exec("INSERT INTO facts VALUES(1,'old-private',1),(2,'public',0)");
    },
    {
      createDriver: image => pageCandidate(runtime, image),
      policies: { facts: { codecs: { score: "private@1" } } },
      codecs: {
        "private@1": {
          ...standardReplicaCodecs["max-integer@1"],
          localSql: values => values[0]?.kind === "integer" && values[0].value === "1",
        },
      },
    }
  );
  await f.endpoint.reconcile();
  f.write("DELETE FROM facts WHERE id=1");
  f.write("INSERT INTO facts VALUES(3,'new-private',1)");
  await f.endpoint.reconcile();
  // 只替换原生回执存取边界；每个新会话必须从已核验的原生映像恢复私有地址。
  let saved: { token: string; context: string; material: string } | undefined;
  const session = (cold: boolean): NonNullable<ReplicaStoreOptions["pageSession"]> => ({
    scope: () => "private",
    check: () => {
      if (!f.native.db.open) throw Error("closed");
    },
    yieldToHost: async () => {
      if (cold) throw Error("unexpected full audit");
    },
    receipts: {
      async read(_driver, token, context) {
        return saved?.token === token && saved.context === context ? saved.material : undefined;
      },
      accepted(token) {
        expect(token).toBe(f.native.stamp());
      },
      schedule(_driver, token, context, encode) {
        const material = encode();
        if (material) saved = { token, context, material };
      },
    },
  });
  const prior = await f.openEndpoint({ pageSession: session(false) });
  await prior.reconcile();
  await prior.close();
  const reopened = await f.openEndpoint({ pageSession: session(true) });
  await reopened.reconcile();
  expect(f.native.db.prepare("SELECT id FROM replica_events").all()).toEqual([]);
  f.write("UPDATE facts SET title='changed' WHERE id=2");
  await reopened.reconcile();
  const peer = await f.peer("private-peer");
  for (const frame of f.native.db.prepare("SELECT payload FROM replica_events").pluck().all())
    await peer.receive(frame as Buffer);
  peer.reconcile();
  expect(peer.driver.db.prepare("SELECT title FROM facts").pluck().all()).toEqual(["changed"]);
  expect(f.native.db.prepare("SELECT title FROM facts ORDER BY id").pluck().all()).toEqual([
    "changed",
    "new-private",
  ]);
  // 进程可能在收件落库后、协调前退出。回执只能免去事实对账，不能跳过未应用的输入。
  peer.write(db => db.exec("UPDATE facts SET score=5 WHERE title='changed'"));
  peer.write(db => db.exec("INSERT INTO facts(title,score) VALUES('late',2)"));
  await reopened.receiveBatch(peer.frames(), 1);
  await reopened.close();
  const resumed = await f.openEndpoint({ pageSession: session(true) });
  await resumed.reconcile();
  expect(f.native.db.prepare("SELECT title,score FROM facts ORDER BY title").all()).toEqual([
    { title: "changed", score: 5n },
    { title: "late", score: 2n },
    { title: "new-private", score: 1n },
  ]);
});

it("分页核验中断不发布半份证明，跨批确认后遇到原生链外写入仍拒绝覆盖", async () => {
  const runtime = await WasmReplicaRuntime.create();
  owned.push(() => runtime.closePlanningFiles());
  let cancel = true;
  const f = await fixture(
    1,
    driver => {
      driver.db.exec("INSERT INTO facts VALUES(1,'one',0),(2,'two',0),(3,'three',0)");
    },
    {
      createDriver: image => pageCandidate(runtime, image),
      yieldToHost: async () => {
        if (cancel) throw new Error("cancel-audit");
      },
    }
  );
  await expect(f.endpoint.reconcile()).rejects.toThrow("cancel-audit");
  await expect(f.endpoint.reconcile()).rejects.toThrow("cancel-audit");
  cancel = false;
  await f.endpoint.reconcile();
  cancel = true;
  f.write("UPDATE facts SET score=7 WHERE id=1");
  f.write("UPDATE facts SET score=9 WHERE id=2");
  await f.endpoint.reconcile();
  await f.replay();
  cancel = false;
  f.native.db.exec("UPDATE facts SET title='unmanaged' WHERE id=3");
  f.write("UPDATE facts SET score=11 WHERE id=1");
  const pending = f.native.db.prepare("SELECT transaction_id FROM replica_capture_batches").all();
  expect(pending).not.toEqual([]);
  await expect(f.endpoint.reconcile()).rejects.toThrow("未进入复制事务");
  expect(f.native.db.prepare("SELECT transaction_id FROM replica_capture_batches").all()).toEqual(
    pending
  );
  expect(f.native.db.prepare("SELECT title FROM facts WHERE id=3").pluck().get()).toBe("unmanaged");
});

it("启动时先排空本机队列，冷重放成功后下一笔独立修改不再重读旧组", async () => {
  const runtime = await WasmReplicaRuntime.create();
  owned.push(() => runtime.closePlanningFiles());
  const f = await fixture(64, undefined, {
    createDriver: image => pageCandidate(runtime, image),
    publicationPolicy: () => ({ scopes: () => [], ready: () => true }),
  });
  f.write("INSERT INTO facts VALUES(1,'offline',0)");
  await f.planner.convert();
  await f.endpoint.reconcile();
  expect(f.endpoint.replayDiagnostics?.mode).toBe("full");
  f.write("UPDATE facts SET score=1 WHERE id=1");
  await f.endpoint.reconcile();
  expect(f.endpoint.replayDiagnostics).toMatchObject({ mode: "append", events: 0 });
  const cold = await f.peer("cold");
  for (const frame of await f.endpoint.frames()) await cold.receive(frame);
  cold.reconcile();
  expect(cold.driver.db.prepare("SELECT score FROM facts").pluck().get()).toBe(1n);
  await f.replay();
});

it("冻结后追加的本机写入沿原生证明接续，原捕获和接收副本都不必重建", async () => {
  const f = await fixture();
  const snapshots = f.endpoint.diagnostics.snapshots;
  f.write("INSERT INTO facts VALUES(1,'offline',0)");
  f.writeDuringSnapshot("UPDATE facts SET score=7 WHERE id=1");
  await f.endpoint.reconcile();
  expect(f.native.db.prepare("SELECT title,score FROM facts").get()).toEqual({
    title: "offline",
    score: 7n,
  });
  expect(f.native.db.prepare("SELECT id FROM replica_capture_batches").all()).toEqual([]);
  expect(f.endpoint.diagnostics.snapshots).toBe(snapshots);
  await f.replay();
});

it("取证时追加的编辑可接续，旧接收副本和过期页不使已确认的捕获重新核验整库", async () => {
  const runtime = await WasmReplicaRuntime.create();
  owned.push(() => runtime.closePlanningFiles());
  let generation = 0;
  const f = await fixture(64, driver => driver.db.exec("INSERT INTO facts VALUES(1,'local',0)"), {
    createDriver: image => pageCandidate(runtime, image),
    openSnapshot(image) {
      const opened = generation;
      return pageCandidate(runtime, image, false, () => opened === generation);
    },
    captureProgress(progress) {
      if (progress.stage === "verifying-facts") throw new Error("可证明的连续编辑触发了完整核验");
    },
  });
  await f.endpoint.reconcile();
  const edit = "UPDATE facts SET score=score+1 WHERE id=1";
  f.write(edit);
  f.writeDuringProof(edit);
  expect(await f.planner.convert()).toMatchObject({ status: "committed", pending: false });
  // 来源已确认，但接收副本还停在编辑前，原分页租约也已失效。
  generation++;
  f.write(edit);
  await f.endpoint.prepareLocal();
  expect(f.native.db.prepare("SELECT id FROM replica_capture_batches").all()).toEqual([]);
  expect(f.native.db.prepare("SELECT score FROM facts").pluck().get()).toBe(3n);
  await f.replay();
});

it("捕获提交被连续追加抢先后只确认原队首，断链时丢弃未确认结果", async () => {
  const f = await fixture();
  const increment = "UPDATE facts SET score=score+1 WHERE id=1";
  f.write("INSERT INTO facts VALUES(1,'first',0)");
  f.raceCaptureCommits(increment, increment);
  expect(await f.planner.convert()).toMatchObject({ status: "stale", converted: 0 });
  const queued = () =>
    f.native.db.prepare("SELECT id FROM replica_capture_batches ORDER BY id").pluck().all();
  const original = queued();
  expect(original).toHaveLength(3);
  const snapshots = f.planner.diagnostics.snapshots;
  expect(await f.planner.convert()).toMatchObject({
    status: "committed",
    converted: 1,
    pending: true,
  });
  expect(queued()).toEqual(original.slice(1));
  expect(f.planner.diagnostics.snapshots).toBe(snapshots);
  f.raceCaptureCommits(increment, increment);
  expect(await f.planner.convert()).toMatchObject({ status: "stale", converted: 0 });
  f.native.db.exec("UPDATE replica_state SET revision=revision+1");
  await f.endpoint.reconcile();
  expect(f.planner.diagnostics.snapshots).toBeGreaterThan(snapshots);
  expect(queued()).toEqual([]);
  expect(f.native.db.prepare("SELECT score FROM facts").pluck().get()).toBe(4n);
  await f.replay();
});

it("离线队列跨页时，复制期间追加的修改排在原队列末尾且不重读整库", async () => {
  const f = await fixture();
  f.write("INSERT INTO facts VALUES(1,'offline',0)");
  // 跨过首批 128 条原件，后续增量依赖最后一条的前值。
  for (let score = 1; score <= 128; score++) f.write("UPDATE facts SET score=score+1 WHERE id=1");
  f.writeDuringSnapshot("UPDATE facts SET score=score+1 WHERE id=1");
  const first = await f.planner.convert();
  expect(first).toMatchObject({ status: "committed", pending: true });
  const snapshots = f.planner.diagnostics.snapshots;
  await f.endpoint.reconcile();
  expect(f.planner.diagnostics.snapshots).toBe(snapshots);
  expect(f.native.db.prepare("SELECT score FROM facts").pluck().get()).toBe(129n);
  expect(f.native.db.prepare("SELECT id FROM replica_capture_batches").all()).toEqual([]);
  await f.replay();
}, 30000);

it("原生确认的远端增量能推进空闲来源观察，随后本地写入按准确尾段继续且与完整重放一致", async () => {
  const f = await fixture();
  f.write("INSERT INTO facts VALUES(1,'local',0)");
  await f.planner.convert();
  const remote = await f.peer("remote");
  for (const row of f.native.db.prepare("SELECT payload FROM replica_events").all() as {
    payload: Buffer;
  }[])
    await remote.receive(row.payload);
  remote.reconcile();
  await f.endpoint.reconcile();
  const sourceSnapshots = f.planner.diagnostics.snapshots;
  const receiveSnapshots = f.endpoint.diagnostics.snapshots;
  for (let round = 0; round < 4; round++) {
    remote.write(db => db.prepare("UPDATE facts SET title=? WHERE id=1").run(`remote-${round}`));
    for (const frame of remote.frames()) await f.endpoint.receive(frame);
    await f.endpoint.reconcile();
    f.write(`UPDATE facts SET score=${round + 1} WHERE id=1`);
    await f.endpoint.reconcile();
  }
  expect(f.planner.diagnostics.snapshots).toBe(sourceSnapshots);
  expect(f.planner.diagnostics.installs).toBeGreaterThan(0);
  expect(f.endpoint.diagnostics.snapshots).toBe(receiveSnapshots);
  expect(f.endpoint.diagnostics.captures).toBeGreaterThan(0);
  expect(f.native.db.prepare("SELECT title,score FROM facts").get()).toEqual({
    title: "remote-3",
    score: 4n,
  });
  await f.replay();
});

it("空闲准备的写前分支拒绝损坏的尾段，耐久原件仍可再次转换并与完整重放一致", async () => {
  const runtime = await WasmReplicaRuntime.create();
  owned.push(() => runtime.closePlanningFiles());
  const createDriver = (image: Uint8Array) => pageCandidate(runtime, image);
  const f = await fixture(64, undefined, { createDriver, openSnapshot: createDriver });
  await f.endpoint.reconcile();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  f.planner.prepareBranch(f.native.stamp());
  await vi.runOnlyPendingTimersAsync();
  expect(await f.planner.convert()).toMatchObject({ status: "idle" });
  f.write("INSERT INTO facts VALUES(1,'first',3)");
  const original = () => f.native.db.prepare("SELECT * FROM replica_capture_parts").all();
  const pending = original();
  expect(pending.length).toBeGreaterThan(0);
  f.corruptNextTail();
  await expect(f.planner.convert()).rejects.toThrow("原生捕获尾段身份、顺序或摘要错误");
  expect(original()).toEqual(pending);
  await f.endpoint.reconcile();
  expect(original()).toEqual([]);
  await f.replay();
});

it("读取同伴水位期间新增捕获，按新队列推进已核验的副本并返回完整连续序号", async () => {
  const runtime = await WasmReplicaRuntime.create();
  owned.push(() => runtime.closePlanningFiles());
  const f = await fixture(64, undefined, {
    checksPendingOnRead: true,
    createDriver: image => pageCandidate(runtime, image),
  });
  f.write("INSERT INTO facts VALUES(1,'before',0)");
  await f.endpoint.reconcile();
  const snapshots = f.endpoint.diagnostics.snapshots;
  const barrier = f.pauseNextRead();
  const reading = f.endpoint.peerPosition();
  await barrier.entered;
  f.write("UPDATE facts SET score=9 WHERE id=1");
  barrier.release();
  expect(await reading).toMatchObject({ localSequence: "2", applied: { source: "2" } });
  expect(f.endpoint.diagnostics.snapshots).toBe(snapshots);
  expect(f.native.db.prepare("SELECT score FROM facts").pluck().get()).toBe(9n);
  await f.replay();
});

it("发件读取的来源准备与后续接收规划保持串行，等待中的读取不会被后来的写入越过", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  f.write("INSERT INTO facts VALUES(1,'before',0)");
  await f.endpoint.reconcile();
  const barrier = f.pauseNextRead();
  const reading = f.endpoint.rows("SELECT title FROM facts");
  await barrier.entered;
  const writing = f.endpoint.write(db => db.exec("UPDATE facts SET title='after' WHERE id=1"));
  setTimeout(barrier.release, 1);
  await vi.advanceTimersByTimeAsync(1);
  const rows = await reading;
  await writing;
  expect(rows).toEqual([{ title: "before" }]);
  expect(f.native.db.prepare("SELECT title FROM facts").pluck().get()).toBe("after");
  await f.replay();
});

it("同事务创建后删除的编号水位随准确尾段保留，接收缓存随后创建不会复用该编号", async () => {
  const f = await fixture();
  f.write("INSERT INTO facts VALUES(1,'first',0)");
  await f.endpoint.reconcile();
  const snapshots = f.endpoint.diagnostics.snapshots;
  f.write(
    "INSERT INTO facts VALUES(9007199254740993,'temporary',0);DELETE FROM facts WHERE id=9007199254740993;UPDATE facts SET score=2 WHERE id=1"
  );
  await f.endpoint.reconcile();
  await f.endpoint.write(db =>
    db.exec("INSERT INTO facts(title,score)VALUES('after transient',0)")
  );
  expect(
    f.native.db.prepare("SELECT id FROM facts WHERE title='after transient'").pluck().get()
  ).toBe(9007199254740994n);
  expect(f.endpoint.diagnostics.snapshots).toBe(snapshots);
  await f.replay();
});

it("丢失确认或水位不匹配时放弃观察，重读耐久数据后继续保留远端和本地修改", async () => {
  const f = await fixture();
  f.write("INSERT INTO facts VALUES(1,'local',0)");
  await f.planner.convert();
  const beforeLost = f.planner.diagnostics.snapshots;
  f.loseAcknowledgement();
  await expect(
    f.endpoint.write(db => db.exec("UPDATE facts SET title='remote durable' WHERE id=1"))
  ).rejects.toThrow("lost native acknowledgement");
  f.write("UPDATE facts SET score=9 WHERE id=1");
  expect((await f.planner.convert()).status).toBe("committed");
  expect(f.planner.diagnostics.snapshots).toBeGreaterThan(beforeLost);
  const beforeMismatch = f.planner.diagnostics.snapshots;
  await f.planner.advance({
    expected: "unproven",
    token: f.native.stamp(),
    bytes: new Uint8Array(),
    sequences: {},
  });
  f.write("UPDATE facts SET score=10 WHERE id=1");
  await f.planner.convert();
  expect(f.planner.diagnostics.snapshots).toBeGreaterThan(beforeMismatch);
  expect(f.native.db.prepare("SELECT title,score FROM facts").get()).toEqual({
    title: "remote durable",
    score: 10n,
  });
  await f.replay();
});

it("来源积压只转换一页时拒绝套入远端提交证明，原批次能从耐久原件重新转换", async () => {
  const f = await fixture(1);
  f.write("INSERT INTO facts VALUES(1,'first',0)");
  f.write("UPDATE facts SET score=1 WHERE id=1");
  // 实际大库曾因捕获回执展开完整基线而占用多GB；提交回执只需要本轮结果。
  const exports = (["checkpoint", "frames"] as const).map(method =>
    vi.spyOn(ReplicaStore.prototype, method).mockImplementation(() => {
      throw new Error("capture receipt must not export the full library");
    })
  );
  let result;
  try {
    result = await f.planner.convert();
  } finally {
    for (const exported of exports) exported.mockRestore();
  }
  const snapshots = f.planner.diagnostics.snapshots;
  expect(result.status === "committed" && result.pending).toBe(true);
  expect(
    await f.planner.advance({
      expected: f.native.stamp(),
      token: "unreachable-install",
      bytes: new Uint8Array(),
      sequences: {},
    })
  ).toBe(false);
  await f.planner.convert();
  expect(f.planner.diagnostics.snapshots).toBeGreaterThan(snapshots);
  expect(f.native.db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(
    0n
  );
  await f.replay();
});

it.each(["Node", "COW"])(
  "%s 规划后迟到的本地写入使旧提交失效，重试保留两个字段且不错误推进来源观察",
  async engine => {
    const wasm = engine === "COW" ? await WasmReplicaRuntime.create() : undefined;
    if (wasm) owned.push(() => wasm.closePlanningFiles());
    const f = await fixture(
      64,
      undefined,
      wasm ? { createDriver: image => pageCandidate(wasm, image) } : {}
    );
    f.write("INSERT INTO facts VALUES(1,'first',0)");
    await f.planner.convert();
    f.raceNextInstall("UPDATE facts SET score=7 WHERE id=1");
    await f.endpoint.write(db => db.exec("UPDATE facts SET title='remote' WHERE id=1"));
    expect(f.endpoint.diagnostics.staleCommits).toBe(1);
    f.write("UPDATE facts SET score=8 WHERE id=1");
    await f.planner.convert();
    expect(f.native.db.prepare("SELECT title,score FROM facts").get()).toEqual({
      title: "remote",
      score: 8n,
    });
    await f.replay();
  }
);

it("隔离观察出现额外触发器副作用时丢弃缓存，已成功的主库提交仍返回成功并能继续转换", async () => {
  const f = await fixture();
  f.write("INSERT INTO facts VALUES(1,'first',0)");
  await f.planner.convert();
  const snapshots = f.planner.diagnostics.snapshots;
  f.failObservationInstall();
  await f.endpoint.write(db => db.exec("UPDATE facts SET title='durable' WHERE id=1"));
  f.write("UPDATE facts SET score=2 WHERE id=1");
  await f.planner.convert();
  expect(f.planner.diagnostics.snapshots).toBeGreaterThan(snapshots);
  expect(f.native.db.prepare("SELECT title,score FROM facts").get()).toEqual({
    title: "durable",
    score: 2n,
  });
  await f.replay();
});

it("规划端只有本机完整根仍不能授权，原生见证失效或读取失败时保全原库并释放观察", async () => {
  const f = await fixture(64, driver =>
    driver.db.exec("INSERT INTO facts(title,score)VALUES('kept',1)")
  );
  const source = await f.endpoint.checkpointSource();
  const roots: import("@tau/db-schema/replication").RowReference[] = [];
  for await (const page of source.pages) roots.push(...page.map(row => row.ref));
  const local = { read: () => ({ complete: true, roots }) };
  const noProof = await f.openEndpoint({ localRoots: local });
  expect(await noProof.retentionRoots("facts")).toMatchObject({
    complete: false,
    blockers: expect.arrayContaining(["local-roots-unconfirmed"]),
  });
  const open = new Set<object>();
  let valid = true,
    fail = false;
  const endpoint = await f.openEndpoint({}, async () => {
    const handle = {};
    open.add(handle);
    return {
      local,
      valid: async () => {
        if (fail) throw new Error("native unavailable");
        return valid;
      },
      close: async () => {
        open.delete(handle);
      },
    };
  });
  const original = f.native.db.serialize();
  expect(await endpoint.retentionRoots("facts")).toMatchObject({ complete: true, roots });
  valid = false;
  expect(await endpoint.retentionRoots("facts")).toMatchObject({
    complete: false,
    blockers: expect.arrayContaining(["source-changed"]),
  });
  fail = true;
  await expect(endpoint.retentionRoots("facts")).rejects.toThrow("native unavailable");
  expect(open.size).toBe(0);
  expect(f.native.db.serialize()).toEqual(original);
});

it("规划端查询当前原生参与状态，捕获新输入时继续保留栅栏且不依赖旧候选缓存", async () => {
  const f = await fixture();
  const indexed = await f.openEndpoint({ protocolEpoch: 1 });
  f.native.db.exec(
    "CREATE TEMP TABLE index_parent(id INTEGER PRIMARY KEY);CREATE TEMP TABLE index_child(id INTEGER REFERENCES index_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER index_target_failed AFTER INSERT ON replica_reference_targets BEGIN INSERT INTO index_child VALUES(404);END"
  );
  const original = f.native.db.serialize();
  await expect(indexed.prepareReferenceTarget("facts")).rejects.toThrow();
  expect(f.native.db.serialize()).toEqual(original);
  expect(f.native.db.prepare("SELECT target_table FROM replica_reference_targets").all()).toEqual(
    []
  );
  f.native.db.exec("DROP TRIGGER index_target_failed");
  await indexed.prepareReferenceTarget("facts");
  expect(f.native.db.prepare("SELECT target_table FROM replica_reference_targets").all()).toEqual([
    { target_table: "facts" },
  ]);
  await expect(indexed.prepareReferenceTarget("foreign")).rejects.toThrow(
    "REPLICA_REFERENCE_INVALID"
  );
  expect(await f.endpoint.resourceCollectionHeld()).toBe(false);
  const fence = Buffer.alloc(32, 7);
  f.native.db.prepare("INSERT INTO replica_resource_gc_fences VALUES(?,x'FF')").run(fence);
  expect(await f.endpoint.resourceCollectionHeld()).toBe(true);
  f.write("INSERT INTO facts(title,score)VALUES('input while held',7)");
  expect(await f.endpoint.resourceCollectionHeld()).toBe(true);
  expect(f.native.db.prepare("SELECT title,score FROM facts").get()).toEqual({
    title: "input while held",
    score: 7n,
  });
  expect(f.native.db.prepare("SELECT count(*) FROM replica_outbox").pluck().get()).toBe(1n);
  f.native.db.prepare("DELETE FROM replica_resource_gc_fences WHERE plan_hash=?").run(fence);
  expect(await f.endpoint.resourceCollectionHeld()).toBe(false);
  expect(f.native.db.prepare("SELECT count(*) FROM replica_outbox").pluck().get()).toBe(1n);
});

it.runIf(process.env.TAU_CONTINUATION_STRESS === "1")(
  "多轮离线同号创建、乱序重传和安装抢占后，各表事实与冷重放一致",
  async () => {
    const runtime = await WasmReplicaRuntime.create();
    owned.push(() => runtime.closePlanningFiles());
    const f = await fixture(
      16,
      driver =>
        driver.db.exec(`
      CREATE TABLE attachments(id INTEGER PRIMARY KEY AUTOINCREMENT, note_id INTEGER NOT NULL REFERENCES facts(id), address TEXT NOT NULL);
      CREATE TABLE plugin_kv(key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
      INSERT INTO facts VALUES(1,'shared',0);
      INSERT INTO plugin_kv VALUES('shared','initial');
    `),
      {
        policies: { attachments: {}, plugin_kv: { identity: "natural" } },
        createDriver: image => pageCandidate(runtime, image),
      }
    );
    const remote = await f.peer("remote");
    let seed = 20261217;
    const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    const local = f.native.db;
    const sql = (actor: string, index: number) => {
      const title = actor + "-" + index;
      return `
        INSERT INTO facts(title,score) VALUES('${title}',${random()});
        INSERT INTO attachments(note_id,address) VALUES(last_insert_rowid(),'tau-resource:${digest(Buffer.from(title))}');
        UPDATE plugin_kv SET value='${title}-${random()}' WHERE key='shared';
        UPDATE facts SET score=score+1 WHERE title='${actor}-${random() % (index + 1)}';
        DELETE FROM attachments WHERE note_id IN (SELECT id FROM facts WHERE title='${actor}-${random() % (index + 1)}');
      `;
    };
    const known = new Set<string>();
    let installed = 0;
    for (let round = 0; round < 16; round++) {
      for (let offset = 0; offset < 16; offset++) {
        const index = round * 16 + offset;
        f.write(sql("mobile", index));
        remote.write(db => db.exec(sql("desktop", index)));
      }
      const batch = remote
        .frames()
        .filter(frame => !known.has(digest(frame)))
        .reverse();
      expect(batch.length).toBeGreaterThan(0);
      await f.endpoint.receiveBatch(batch, 1);
      await f.endpoint.receiveBatch(batch, 1);
      f.raceNextInstall("UPDATE facts SET score=score+1 WHERE title='shared'");
      await f.endpoint.reconcile();
      expect(local.prepare("SELECT score FROM facts WHERE title='shared'").pluck().get()).toBe(
        BigInt(round + 1)
      );
      for (const frame of batch) known.add(digest(frame));
      for (const frame of (await f.endpoint.frames()).reverse()) {
        if (known.has(digest(frame))) continue;
        await remote.receive(frame);
        await remote.receive(frame);
        known.add(digest(frame));
        installed++;
      }
      remote.reconcile();
      expect(local.pragma("foreign_key_check")).toEqual([]);
      expect(remote.driver.db.pragma("foreign_key_check")).toEqual([]);
      expect(new ReplicaRows(local, remote.profile).all("current")).toEqual(remote.logicalRows());
      expect(local.prepare("SELECT count(*) FROM replica_events").pluck().get()).toBe(
        BigInt(known.size)
      );
    }
    expect(f.endpoint.diagnostics.staleCommits).toBeGreaterThan(0);
    expect(local.prepare("SELECT count(*) FROM facts").pluck().get()).toBe(513n);
    expect(local.prepare("SELECT 1 FROM replica_capture_batches").get()).toBeUndefined();
    expect(
      local
        .prepare(
          "SELECT actor FROM replica_events GROUP BY actor HAVING min(sequence)<>1 OR count(DISTINCT sequence)<>max(sequence)"
        )
        .all()
    ).toEqual([]);
    await f.replay();
    console.info("offline convergence", {
      events: known.size,
      installed,
      stale: f.endpoint.diagnostics.staleCommits,
    });
  },
  600000
);

// @vitest-environment node
import { mobileContentMetrics } from "../../../../mobile/src/app/plugins/content";
import { archiveHash, fillArchive, measureReplay, replayMiB } from "./layout-replay-benchmark";
import { businessSource, businessFiles, savePeer } from "./business-layout";
import { seedOldUpgrade } from "./upgrade-seed";
import { mountStorage, restrictWorker } from "./native-storage-validation";
import { expect, it } from "vitest";
import Database from "better-sqlite3";
import { ContentDocumentTable } from "../../main/modules/tables/content-document";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  constants,
  appendFileSync,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { build, createServer } from "vite";
import { chromium } from "@playwright/test";
import type { WorkerReplicaReply } from "../../../../mobile/src/services/replica-worker/protocol";
import {
  parseMainReplicaProfilePath,
  readCapturePolicies,
  rememberCapturePolicies,
  recoverMainReplicaProfile,
} from "@tau/database-replication/main/profile-material";
import { mainReplicaCaptureTables } from "@tau/database-replication/main/storage";
import { readReplicationCatalog, databaseProfile } from "@tau/database-replication/catalog";
import {
  auditMainReplicationCatalog,
  declaredMainReplicationPolicies,
} from "@tau/db-schema/main-replication";
import { canonicalJson, canonicalReplicationTable } from "@tau/db-schema/replication";
import type { ReplicaRegistration } from "@tau/database-replication/registration";
import { nativeResourceDirectory, nativeResourcePort } from "./native-resource-port";
import {
  startLocalReplicaRelay,
  LoopbackReplicaProvider,
} from "../../main/modules/database-replication/local-relay";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { sealLayout } from "../../main/modules/database-replication/capture-layout";
import { mainPublishedEventRoots, verifyPublishedFrames } from "./fixture";

const validationBudget = Number(process.env.TAU_MOBILE_FULL_UPGRADE_TIMEOUT_MS ?? 1800000);
if (
  !Number.isSafeInteger(validationBudget) ||
  validationBudget < 60000 ||
  validationBudget > 7200000
)
  throw new Error("full-library validation budget is invalid");

async function sha256(path: string) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest("hex");
}

function assertPlanningFilesReleased(file: string) {
  for (const suffix of ["planning-snapshots", "planning-changes"]) {
    const directory = file.replace(/\.db$/, "." + suffix);
    if (existsSync(directory)) expect(readdirSync(directory)).toEqual([]);
  }
}

const pageBridge = process.env.TAU_FACT_PAGE_BENCH !== "0";
const layoutReplay = !!businessSource || process.env.TAU_MOBILE_LAYOUT_REPLAY === "1";
const coldOnly = !!process.env.TAU_MOBILE_FULL_COLD_DB;
if (coldOnly && process.env.TAU_MOBILE_FULL_UPGRADE_DB)
  throw new Error("queue upgrade and confirmed cold recovery require separate runs");

it.runIf(
  layoutReplay || !!(process.env.TAU_MOBILE_FULL_UPGRADE_DB || process.env.TAU_MOBILE_FULL_COLD_DB)
)(
  layoutReplay
    ? "分代回放通过生产 Worker 与 Rust 端口确认并发追加的离线编辑"
    : coldOnly
      ? "真实全库已确认来源以当前生产构建冷恢复，原状态与资源零重传"
      : "真实全库的既有发件经生产Worker文件升级保全，并先确认真实原生捕获",
  async ({ onTestFinished }) => {
    const source = businessSource
      ? businessFiles().source
      : layoutReplay
        ? resolve("../../output/replica-business", randomUUID(), "source.db")
        : resolve(
            process.env.TAU_MOBILE_FULL_COLD_DB ?? process.env.TAU_MOBILE_FULL_UPGRADE_DB ?? ""
          );
    let archive: string | undefined;
    const reopened =
      layoutReplay && !businessSource && !replayMiB
        ? process.env.TAU_MOBILE_REOPEN_LAYOUT
        : undefined;
    const legacy =
      layoutReplay && !businessSource && !replayMiB && process.env.TAU_MOBILE_LEGACY_LAYOUT === "1";
    const scenario =
      layoutReplay && !businessSource && !replayMiB
        ? process.env.TAU_MOBILE_LAYOUT_CASE
        : undefined;
    const single = scenario === "same";
    const extend = scenario === "same-multi";
    const sameProfile = single || scenario === "same-empty" || extend;
    const emptyWriter = scenario === "empty" || scenario === "same-empty";
    const legacyTables = scenario === "legacy-tables";
    const unverifiedTables = scenario === "legacy-unverified";
    const unverifiedColumn = scenario === "legacy-unverified-column";
    const addedTables = legacyTables || unverifiedTables;
    const addedColumn = legacy || unverifiedColumn;
    const released = legacy || legacyTables;
    if (scenario && !(sameProfile || emptyWriter || addedTables || unverifiedColumn))
      throw new Error("未识别的移动升级场景");
    if (layoutReplay && !businessSource) {
      mkdirSync(join(source, ".."), { recursive: true });
      onTestFinished(() => rmSync(join(source, ".."), { recursive: true, force: true }));
      const registration = await seedOldUpgrade(
        source,
        12,
        3,
        false,
        sameProfile
          ? "local-only"
          : addedTables
            ? "before-tables"
            : addedColumn
              ? "before-deletion-key"
              : undefined
      );
      const seed = new Database(source);
      if (reopened) {
        // 上一次升级只增加了本机表，完成后旧指纹仍只保留初次登记的定义。
        const key = "replica:definition:" + registration.profileHash;
        const definition = JSON.parse(
          seed.prepare("SELECT value FROM schema_meta WHERE key=?").pluck().get(key) as string
        );
        if (reopened === "segment")
          rememberCapturePolicies(
            seed,
            await recoverMainReplicaProfile(seed, registration.profileHash),
            registration.schemaRevision + 1
          );
        delete definition.policies.migration_meta;
        definition.catalog = definition.catalog.filter(
          (table: { name: string }) => table.name !== "migration_meta"
        );
        seed
          .prepare("UPDATE schema_meta SET value=? WHERE key=?")
          .run(canonicalJson(definition), key);
        if (reopened === "segment") {
          seed.exec(
            "CREATE TABLE pad(bytes BLOB); INSERT INTO pad VALUES(zeroblob(67108864)); DROP TABLE pad"
          );
        }
      }
      if (replayMiB) archive = fillArchive(seed);
      seed.exec("DELETE FROM replica_capture_state");
      seed
        .prepare("INSERT INTO schema_meta VALUES('local_generation',?,1)")
        .run(registration.generation);
      seed.close();
    }
    const fullNetwork = process.env.TAU_MOBILE_FULL_NETWORK === "1";
    const resumedUpgrade = process.env.TAU_MOBILE_FULL_UPGRADE_RESUME;
    if (resumedUpgrade) {
      if (coldOnly || fullNetwork)
        throw new Error("interrupted storage upgrade needs its own validation scope");
      const witness = JSON.parse(readFileSync(join(resumedUpgrade, "summary.json"), "utf8"));
      expect(witness.validationTimedOut && witness.sourceUnchanged).toBe(true);
      expect(source).toBe(resolve(resumedUpgrade, "main.db"));
      expect(witness.commands.some((item: { command: string }) => item.command === "convert")).toBe(
        true
      );
    }
    const localFirst = process.env.TAU_MOBILE_UPGRADE_EDITS === "1";
    if (
      businessSource &&
      (fullNetwork ||
        coldOnly ||
        localFirst ||
        resumedUpgrade ||
        replayMiB ||
        process.env.TAU_MOBILE_FULL_UPGRADE_IDLE)
    )
      throw new Error("业务大库仅在独立的本地回放验收中使用");
    const damagedReplay = localFirst && process.env.TAU_MOBILE_BREAK_REPLAY === "damaged";
    const restartReplay =
      damagedReplay || (localFirst && process.env.TAU_MOBILE_BREAK_REPLAY === "1");
    let attemptStart = 0;
    let restarting = restartReplay && process.env.TAU_MOBILE_BREAK_WITH_EDITS !== "1";
    if (
      localFirst &&
      (coldOnly || resumedUpgrade || fullNetwork || process.env.TAU_MOBILE_FULL_UPGRADE_IDLE)
    )
      throw new Error("local editing requires an isolated upgrade");
    const addTransaction = !coldOnly && !resumedUpgrade && !localFirst;
    const idle = process.env.TAU_MOBILE_FULL_UPGRADE_IDLE;
    const currentSchema = idle === "current";
    const extraEdits = businessSource
      ? 48
      : currentSchema
        ? 330
        : layoutReplay
          ? single
            ? 0
            : 32
          : Number(addTransaction);
    const interruptIdle = idle === "resume" || idle === "stale-prefix";
    if (
      idle &&
      (fullNetwork ||
        !addTransaction ||
        !["clean", "edit", "resume", "stale", "stale-prefix", "current"].includes(idle))
    )
      throw new Error("idle verification requires an isolated upgrade");
    if (coldOnly && !fullNetwork) throw new Error("cold recovery requires full network");
    const resumedRelay = process.env.TAU_MOBILE_FULL_RELAY_DB;
    const within = relative(resolve("../../output/replica-business"), source);
    if (isAbsolute(within) || within.startsWith(".."))
      throw new Error("only authorized isolated validation input is allowed");
    const root = resolve("../../output/replica-business/mobile-full-upgrade", randomUUID());
    mkdirSync(root, { recursive: true });
    const file = join(root, "main.db");
    if (archive || businessSource)
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    let meter: ReturnType<typeof measureReplay> | undefined;
    const edits: number[] = [];
    const injectFaults = layoutReplay && !replayMiB && !businessSource && !reopened && !single;
    const largeCapture = injectFaults && process.env.TAU_MOBILE_LARGE_CAPTURE === "1";
    const layoutEdits = businessSource
      ? 27
      : extend
        ? 6
        : layoutReplay
          ? injectFaults
            ? 4
            : 3
          : 0;
    const originalHash = await sha256(source);
    const original = new Database(source, { readonly: true, fileMustExist: true });
    const sourceCookie = Number(original.pragma("schema_version", { simple: true }));
    try {
      let remaining = Number.POSITIVE_INFINITY,
        advancedAt = performance.now();
      await original.backup(file, {
        progress(progress) {
          if (progress.remainingPages < remaining) {
            remaining = progress.remainingPages;
            advancedAt = performance.now();
          } else if (performance.now() - advancedAt > 10000)
            throw new Error(
              "isolated validation input backup made no progress; original source preserved"
            );
          return 4096;
        },
      });
    } finally {
      original.close();
    }
    const db = new Database(file);
    // SQLite backup 为副本重建结构计数；这里只恢复同份快照的计数，不修改原捕获登记。
    db.unsafeMode(true);
    try {
      db.pragma(`schema_version=${sourceCookie}`);
    } finally {
      db.unsafeMode(false);
    }
    expect(Number(db.pragma("schema_version", { simple: true }))).toBe(sourceCookie);
    const existingBatches = Number(
      db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()
    );
    const state = db
      .prepare("SELECT source_id,epoch,actor_id,profile_hash FROM replica_state")
      .get() as {
      source_id: string;
      epoch: string;
      actor_id: string;
      profile_hash: string;
    };
    const profile = await recoverMainReplicaProfile(db, state.profile_hash);
    if (!profile.definition) throw new Error("original declaration material missing");
    const capturedCookie = db
      .prepare("SELECT schema_cookie FROM replica_capture_state WHERE id='main'")
      .pluck()
      .get() as number | undefined;
    if (capturedCookie !== undefined && Number(capturedCookie) !== sourceCookie) {
      const actual = readReplicationCatalog(db),
        names = actual.map(table => table.name),
        normalize = (catalog: ReadonlyArray<(typeof actual)[number]>) =>
          catalog
            .map(table => canonicalReplicationTable(table, names))
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      expect(canonicalJson(normalize(actual))).toBe(
        canonicalJson(normalize(profile.definition.catalog))
      );
      db.unsafeMode(true);
      try {
        db.pragma(`schema_version=${Number(capturedCookie)}`);
      } finally {
        db.unsafeMode(false);
      }
    }
    const generation = db
      .prepare("SELECT value FROM schema_meta WHERE key='local_generation'")
      .pluck()
      .get() as string;
    const revision = Number(
      db.prepare("SELECT value FROM schema_meta WHERE key='main_schema_version'").pluck().get()
    );
    const pathMaterial = db
      .prepare("SELECT value FROM schema_meta WHERE key='replica:profile-path'")
      .pluck()
      .get() as string | undefined;
    const origin = pathMaterial
      ? (JSON.parse(pathMaterial).steps?.[0] as { profile: string; schemaRevision: number })
      : { profile: state.profile_hash, schemaRevision: revision };
    if (!origin) throw new Error("original fixture registration binding missing");
    const originalPath = parseMainReplicaProfilePath(pathMaterial, {
      sourceId: state.source_id,
      epoch: state.epoch,
      actor: state.actor_id,
      generation,
      profileHash: origin.profile,
      schemaRevision: origin.schemaRevision,
    });
    expect(originalPath.steps.at(-1)).toEqual({
      profile: state.profile_hash,
      schemaRevision: revision,
    });
    const scope = {
      database: "library",
      configuration: {
        sourceId: state.source_id,
        epoch: state.epoch,
        actor: state.actor_id,
        generation,
        profileHash: state.profile_hash,
        tables: mainReplicaCaptureTables(profile.definition.policies),
      },
    };
    if (reopened)
      db.prepare("UPDATE schema_meta SET value=? WHERE key='main_schema_version'").run(
        String(revision + 1)
      );
    if (unverifiedColumn) {
      // 合成未发行中间代。新列没有声明见证，不能沿用旧表规则推断其同步范围。
      db.exec("ALTER TABLE pomodoro_presets ADD COLUMN deletion_key TEXT");
      db.prepare("UPDATE schema_meta SET value=? WHERE key='main_schema_version'").run(
        String(revision + 1)
      );
    }
    const originalCaptureConfigured = Boolean(
      db.prepare("SELECT 1 FROM replica_capture_state").get()
    );
    if (!originalCaptureConfigured) {
      if (existingBatches) throw new Error("original capture queue has no owner configuration");
      // 授权副本的旧发件来自此前验收，尚无移动捕获登记；本场景显式补足测试宿主配置。
      db.prepare("INSERT INTO replica_capture_state VALUES('main',?,?)").run(
        JSON.stringify(scope.configuration),
        db.pragma("schema_version", { simple: true })
      );
    }
    const immutable = (database: Database.Database) => ({
      checkpoint: database.prepare("SELECT hex(checkpoint) FROM replica_state").pluck().get(),
      // 大库逐笔对账，避免测试宿主保留两份全库十六进制正文。
      events: Array.from(
        database
          .prepare("SELECT id,payload FROM replica_events ORDER BY id")
          .iterate() as Iterable<{ id: string; payload: Buffer }>,
        row => ({ id: row.id, payload: createHash("sha256").update(row.payload).digest("hex") })
      ),
      outbox: database.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all() as {
        event_id: string;
      }[],
    });
    const sealed =
      injectFaults && !largeCapture && !addedColumn && !addedTables
        ? canonicalJson({
            revision,
            profile: state.profile_hash,
            policies: profile.definition.policies,
          })
        : undefined;
    const rules = sealed ? createHash("sha256").update(sealed).digest("hex") : undefined;
    if (layoutReplay && !reopened && !single && !released && !unverifiedTables) {
      if (sealed)
        db.prepare("INSERT INTO schema_meta VALUES(?,?,1)").run(
          "replica:capture-layout:rules:" + rules,
          sealed
        );
      db.prepare("INSERT INTO schema_meta VALUES('replica:mobile-pending-upgrade',?,1)").run(
        JSON.stringify({
          id: randomUUID(),
          revision: unverifiedColumn ? revision + 1 : revision,
          rules,
          through: 0,
          original: scope.configuration,
          tables: scope.configuration.tables,
          archive: null,
        })
      );
    }
    const old = immutable(db);
    const originals = () =>
      db
        .prepare(
          "SELECT id,transaction_id,payload_hash,part,bytes FROM replica_capture_batches JOIN replica_capture_parts ON batch_id=id ORDER BY id,part"
        )
        .all();
    let appended: ReturnType<typeof originals> = [];
    const approvedWriter = () =>
      db
        .prepare(
          `SELECT 1 FROM schema_meta WHERE key='replica:mobile-pending-upgrade'
        AND json_extract(value,'$.replay.segment')=json_extract(value,'$.layout')`
        )
        .get();
    // 当前构建也是 59，用双端共用的封口格式创建物理目录不变的下一段。
    const sealNext = () => {
      const marker = db
        .prepare("SELECT value FROM schema_meta WHERE key='replica:mobile-pending-upgrade'")
        .pluck()
        .get() as string;
      const pending = JSON.parse(marker);
      const capture = { ...scope.configuration, tables: pending.tables };
      const seal = sealLayout(db, capture, marker, pending.revision);
      db.transaction(() => {
        const layout = seal.install(capture, pending.revision);
        db.prepare("UPDATE schema_meta SET value=? WHERE key='replica:mobile-pending-upgrade'").run(
          JSON.stringify({ ...pending, layout })
        );
      })();
    };
    if (coldOnly) {
      expect(existingBatches).toBe(0);
      expect(originalCaptureConfigured).toBe(true);
    }
    expect(old.outbox.length).toBeGreaterThan(0);
    const rows = Number(db.prepare("SELECT count(*) FROM replica_rows").pluck().get());
    if (localFirst || businessSource) {
      expect(statSync(source).size).toBeGreaterThan(1024 ** 3);
      expect(rows).toBeGreaterThan(18000);
      expect(old.events.length).toBeGreaterThan(5600);
    } else if (!layoutReplay) expect(rows).toBeGreaterThan(600000);
    const audit = auditMainReplicationCatalog(readReplicationCatalog(db));
    const inspector = new ReplicaDriver();
    let originalBatchesPrivate = true;
    let originalFactBatches = 0;
    const catalog = new Map(readReplicationCatalog(db).map(table => [table.name, table]));
    try {
      for (const batch of db
        .prepare("SELECT id FROM replica_capture_batches ORDER BY id")
        .all() as {
        id: number;
      }[]) {
        const parts = db
          .prepare("SELECT bytes FROM replica_capture_parts WHERE batch_id=? ORDER BY part")
          .pluck()
          .all(batch.id) as Buffer[];
        const changes = inspector.inspect(Buffer.concat(parts));
        if (changes.some(row => audit.policies[row.table]?.scope !== "local"))
          originalBatchesPrivate = false;
        if (
          changes.some(row => {
            const table = profile.tables.find(table => table.name === row.table);
            if (!table) return false;
            if (row.operation !== "update") return true;
            const columns = new Set(table.fields.flatMap(field => field.columns));
            return catalog
              .get(row.table)
              ?.columns.some(
                (column, index) =>
                  !row.primaryKey[index] &&
                  row.newValues[index] !== undefined &&
                  columns.has(column.name)
              );
          })
        )
          originalFactBatches++;
      }
    } finally {
      inspector.close();
    }
    if (fullNetwork) {
      const isolated = (file: string) => {
        const within = relative(resolve("../../output/replica-business"), file);
        if (isAbsolute(within) || within.startsWith(".."))
          throw new Error("full-library material is not an isolated validation copy");
      };
      const resources = join(nativeResourceDirectory(root, state.source_id), "blobs");
      mkdirSync(resources, { recursive: true });
      for (const row of db
        .prepare("SELECT blob_id,file_path FROM resource_local_files")
        .iterate() as Iterable<{ blob_id: string; file_path: string }>) {
        if (!/^[a-f0-9]{64}$/.test(row.blob_id)) throw new Error("invalid resource identity");
        isolated(row.file_path);
        copyFileSync(
          row.file_path,
          join(resources, `${row.blob_id}.bin`),
          constants.COPYFILE_FICLONE
        );
      }
      const sessions = process.env.TAU_MOBILE_FULL_SESSION_DIRECTORY;
      if (!sessions)
        throw new Error("full-network validation requires isolated original session files");
      isolated(resolve(sessions));
      const target = join(root, "sessions", "library");
      mkdirSync(target, { recursive: true });
      for (const row of db.prepare("SELECT session_file FROM chat_session").iterate() as Iterable<{
        session_file: string;
      }>) {
        if (basename(row.session_file) !== row.session_file || row.session_file.startsWith("."))
          throw new Error("invalid original session file name");
        copyFileSync(
          join(sessions, row.session_file),
          join(target, row.session_file),
          constants.COPYFILE_FICLONE
        );
      }
    }
    const startNative = () =>
      nativeResourcePort(root, join(root, "native.log"), {
        executable: process.env.TAU_NATIVE_RESOURCE_EXECUTABLE,
        test: "database::capture::tests::native_capture_ports",
        environment: {
          TAU_NATIVE_CAPTURE_DB: file,
          ...(localFirst || (layoutReplay && (businessSource || replayMiB) && pageBridge)
            ? { TAU_FACT_PAGE_BENCH: "1" }
            : {}),
        },
        marker: "TAU_NATIVE_CAPTURE_REPLY:",
      });
    let native = startNative();
    let writeIndex = 0;
    const edit = async () => {
      const index = writeIndex++;
      const started = performance.now();
      const result = await native.request({
        action: "business",
        kind: "transaction",
        sql: businessSource
          ? `UPDATE contents SET update_time=update_time+2 WHERE id=${1 + (index % 32)}; UPDATE home_panel_layout SET sort=sort+1 WHERE panel_id='${index % 8}'`
          : layoutReplay
            ? "UPDATE home_panel_layout SET sort=sort+1 WHERE panel_id='0'" +
              (addedTables && index === 0
                ? ";INSERT INTO workspace_preferences VALUES('offline','draft',1);INSERT INTO todo_recurrence_projection_state VALUES(10,1,NULL)"
                : "") +
              (addedColumn && index === 0
                ? ";INSERT INTO pomodoro_presets(name,mode,create_time,update_time,deletion_key) VALUES('draft','focus',1,1,'unpublished')"
                : "") +
              (largeCapture && index === 0
                ? ";INSERT INTO pomodoro_presets(name,mode,create_time,update_time) SELECT printf('%.*c',720000,column1),'focus',1,1 FROM (VALUES('x'),('y'),('z'))"
                : "")
            : "UPDATE contents SET update_time=update_time+1 WHERE id=(SELECT MIN(id) FROM contents)",
      });
      if (meter) edits.push(performance.now() - started);
      return result;
    };
    let browser: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | undefined;
    let server: Awaited<ReturnType<typeof createServer>> | undefined;
    let relay: Awaited<ReturnType<typeof startLocalReplicaRelay>> | undefined;
    const commands: { command: string; part?: string; purpose?: string; bytes?: number }[] = [];
    const report: Record<string, unknown> = {
      passed: false,
      scenario,
      source,
      root,
      sourceBytes: statSync(source).size,
      snapshotCookieRebasedFromCompleteOriginalCatalog:
        capturedCookie !== undefined && Number(capturedCookie) !== sourceCookie,
      fullNetwork,
      resumedInterruptedUpgrade: Boolean(resumedUpgrade),
      coldOnly,
      sourceSha256: originalHash,
      baselineRows: rows,
      originalCaptureConfigured,
      originalOutbox: old.outbox.length,
      originalNativeBatches: existingBatches,
      originalBatchesPrivate,
      originalFactBatches,
      addedNativeTransactions: extraEdits,
      queueProvenance: "isolated source retains original events and capture batches",
      platform: "production Chrome dedicated Worker/WASM and real Rust SQLite; not a phone process",
    };
    let started = 0;
    const edited = new Map<number, string>();
    const reads: number[] = [],
      saves: number[] = [];
    const saveParagraphs = async () => {
      const documents = db
        .prepare("SELECT id FROM contents ORDER BY id LIMIT 25")
        .pluck()
        .all() as number[];
      expect(documents).toHaveLength(25);
      const save = async (id: number) => {
        const at = performance.now();
        await native.request({ action: "readContent", id });
        reads.push(performance.now() - at);
        const row = ContentDocumentTable.read(db, id);
        if (!row) throw new Error("document missing");
        const content = structuredClone(row.content),
          leaf = content[0]?.children?.[0];
        if (typeof leaf?.text !== "string") throw new Error("fixture paragraph missing");
        leaf.text = "[正文编辑]" + leaf.text;
        edited.set(id, leaf.text);
        const payload = {
          contentId: id,
          content,
          contracts: row.contracts,
          expectedRevision: row.revision,
          expectedDocumentId: row.documentId,
          expectedSourceId: state.source_id,
          expectedDatabaseName: "library",
          expectedGeneration: generation,
          count: mobileContentMetrics.count(content),
        };
        const write = performance.now();
        await native.request({ action: "updateContent", payload });
        saves.push(performance.now() - write);
        expect(ContentDocumentTable.read(db, id)?.content[0]?.children?.[0]?.text).toBe(leaf.text);
      };
      const concurrency = process.env.TAU_MOBILE_CONCURRENT_EDITS === "1" ? 3 : 1;
      report.concurrentEditors = concurrency;
      for (let i = 0; i < documents.length; i += concurrency)
        await Promise.all(documents.slice(i, i + concurrency).map(save));
    };
    let editing: Promise<void> | undefined;
    let processPeak = 0,
      aggregatePeak = 0;
    const peakRssByProcessType: Record<string, number> = {};
    const samplingStarted = Date.now();
    console.info("[upgrade-root]", root);
    let phase: "baseline" | "upgrade" | "offline" | "done" = "baseline";
    const memory = { baseline: 0, upgrade: 0, offline: 0 };
    if (localFirst) report.processRss = memory;
    let recordedAt = 0;
    const sample = () => {
      const rows = execFileSync("ps", ["-axo", "pid=,ppid=,rss=,comm="], { encoding: "utf8" })
        .trim()
        .split("\n")
        .map(line => {
          const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
          if (!match) throw new Error("validation memory sample is malformed");
          return {
            pid: Number(match[1]),
            parent: Number(match[2]),
            rss: Number(match[3]) * 1024,
            kind: basename(match[4]),
          };
        });
      const owned = new Set([process.pid]);
      for (let before = -1; before !== owned.size;) {
        before = owned.size;
        for (const { pid, parent } of rows) if (owned.has(parent)) owned.add(pid);
      }
      let total = 0,
        mobile = 0;
      for (const { pid, rss, kind } of rows)
        if (owned.has(pid)) {
          processPeak = Math.max(processPeak, rss);
          peakRssByProcessType[kind] = Math.max(peakRssByProcessType[kind] ?? 0, rss);
          total += rss;
          if (
            kind.includes("Renderer") ||
            kind === basename(process.env.TAU_NATIVE_RESOURCE_EXECUTABLE ?? "") ||
            kind.startsWith("mobile_lib-")
          )
            mobile += rss;
        }
      if (phase !== "done" && mobile > 0) {
        if (phase === "baseline") memory.baseline = mobile;
        else memory[phase] = Math.max(memory[phase], mobile);
        if (localFirst)
          appendFileSync(
            join(root, "memory.jsonl"),
            JSON.stringify([Date.now(), phase, mobile]) + "\n"
          );
      }
      aggregatePeak = Math.max(aggregatePeak, total);
      if (Date.now() - recordedAt >= 10000) {
        recordedAt = Date.now();
        writeFileSync(
          join(root, "progress.json"),
          JSON.stringify({
            source,
            sourceSha256: originalHash,
            fullNetwork,
            originalOutbox: old.outbox.length,
            originalNativeBatches: existingBatches,
            originalBatchesPrivate,
            elapsedMs: Date.now() - samplingStarted,
            peakSingleProcessRssBytes: processPeak,
            peakAggregateRssBytes: aggregatePeak,
            peakRssByProcessType,
            memoryScope: report.memoryScope ?? "250ms sampled harness and descendants",
            nativeCommands: commands.length,
          })
        );
      }
    };
    const sampling = setInterval(sample, 250);
    const deadline = setTimeout(() => {
      report.validationTimedOut = true;
      void browser?.close().catch(error => {
        report.timeoutCloseError = error instanceof Error ? error.message : String(error);
      });
    }, validationBudget);
    try {
      if (released || unverifiedTables) {
        const policies = declaredMainReplicationPolicies();
        await native.request({
          action: "upgrade",
          payload: {
            command: "begin",
            scope,
            tables: mainReplicaCaptureTables(policies),
            policies,
          },
        });
        // 已发版的旧标记没有封存声明，写入时复制指纹仍是迁移前的版本。
        db.exec(`UPDATE schema_meta SET value=json_remove(value,'$.rules') WHERE key='replica:mobile-pending-upgrade';
          DELETE FROM schema_meta WHERE key GLOB 'replica:capture-layout:rules:*'`);
        if (unverifiedTables)
          db.exec(`UPDATE schema_meta SET value=json_set(value,'$.revision',58) WHERE key='replica:mobile-pending-upgrade';
            UPDATE schema_meta SET value='58' WHERE key='main_schema_version'`);
      }
      if (idle !== "edit") for (let i = 0; i < extraEdits; i++) await edit();
      expect(Number(db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get())).toBe(
        existingBatches + (idle === "edit" ? 0 : extraEdits)
      );
      if (released) {
        sealNext();
        await edit();
      }
      const { required: upgradeRequired } = await native.request<{ required: boolean }>({
        action: "upgrade",
        payload: { command: "observe" },
      });
      if (!fullNetwork) expect(upgradeRequired).toBe(!currentSchema && !released);
      report.ordinaryUpgradeRequired = upgradeRequired;
      await db.backup(join(root, "before.db"));
      const site = join(root, "site");
      await build({
        configFile: false,
        root: resolve("../mobile"),
        logLevel: "error",
        build: {
          outDir: site,
          rolldownOptions: {
            input: resolve("../mobile/validation/replication/index.html"),
            output: { strictExecutionOrder: true },
          },
        },
      });
      if (fullNetwork) {
        const relayFile = join(root, "relay.db");
        if (resumedRelay) {
          const within = relative(resolve("../../output/replica-business"), resolve(resumedRelay));
          if (isAbsolute(within) || within.startsWith(".."))
            throw new Error("resumed relay is not an isolated validation copy");
          const originalRelay = new Database(resumedRelay, {
            readonly: true,
            fileMustExist: true,
          });
          try {
            await originalRelay.backup(relayFile);
          } finally {
            originalRelay.close();
          }
        }
        relay = await startLocalReplicaRelay({ database: relayFile });
        report.originalRemoteObjects = relay.objects();
      }
      server = await createServer({
        configFile: false,
        root: site,
        logLevel: "error",
        plugins: [
          {
            name: "full-library-upgrade-native",
            configureServer(current) {
              mountStorage(current, () => native);
              current.middlewares.use((request, response, next) => {
                if (request.url !== "/replica-native") {
                  next();
                  return;
                }
                void (async () => {
                  try {
                    let body = "";
                    for await (const chunk of request) body += String(chunk);
                    const input = JSON.parse(body) as {
                      action: string;
                      payload?: { command?: string; purpose?: string; bytes?: number };
                    };
                    commands.push({
                      command: input.action,
                      part: input.payload?.command,
                      purpose: input.payload?.purpose,
                      ...(input.action === "bootstrapStream" && input.payload?.command === "open"
                        ? { bytes: input.payload.bytes }
                        : {}),
                    });
                    if (
                      extend &&
                      !report.extended &&
                      input.action === "upgrade" &&
                      input.payload?.command === "handoff" &&
                      approvedWriter()
                    )
                      throw new Error("before-handoff");
                    if (
                      injectFaults &&
                      report.interrupted &&
                      input.action === "upgrade" &&
                      input.payload?.command === "handoff"
                    ) {
                      if (!report.storageFull) {
                        report.storageFull = true;
                        throw new Error("REPLICA_STORAGE_FULL");
                      }
                      if (!report.finalEdit) {
                        await edit();
                        report.finalEdit = true;
                      }
                    }
                    const result = await native.request(input);
                    if (input.action === "snapshotOpen" || input.action === "snapshotRelease")
                      meter?.sample();
                    if (
                      layoutReplay &&
                      !report.interrupted &&
                      (!extend || report.extended) &&
                      (!(released || (sameProfile && !single)) || approvedWriter()) &&
                      ((input.action === "bootstrapStream" &&
                        input.payload?.command === "commit") ||
                        (input.action === "upgrade" &&
                          input.payload?.command === "replay" &&
                          result !== null &&
                          typeof result === "object" &&
                          Reflect.get(result, "status") === "installed")) &&
                      (sameProfile ||
                        db.prepare("SELECT profile_hash FROM replica_state").pluck().get() !==
                          state.profile_hash)
                    ) {
                      await editing;
                      report.interrupted = true;
                      throw new Error("layout-commit-reply-lost");
                    }
                    if (
                      layoutReplay &&
                      input.action === "upgrade" &&
                      input.payload?.command === "begin"
                    ) {
                      if (reopened) {
                        const marker = JSON.parse(
                          db
                            .prepare(
                              "SELECT value FROM schema_meta WHERE key='replica:mobile-pending-upgrade'"
                            )
                            .pluck()
                            .get() as string
                        );
                        expect(Boolean(marker.layout)).toBe(reopened === "segment");
                        expect(Boolean(marker.archive)).toBe(reopened === "archive");
                      }
                      if (!emptyWriter) await edit();
                    }
                    if (
                      layoutReplay &&
                      !report.appended &&
                      input.action === "snapshotOpen" &&
                      input.payload?.purpose === "upgrade" &&
                      (!emptyWriter ||
                        !db.prepare("SELECT 1 FROM replica_capture_batches LIMIT 1").get())
                    ) {
                      report.appended = true;
                      await edit();
                      if (emptyWriter) {
                        await edit();
                        appended = originals();
                        expect(
                          db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()
                        ).toBe(2);
                      }
                      if (businessSource) {
                        editing = (async () => {
                          for (let i = 0; i < 24; i++) await edit();
                          await saveParagraphs();
                        })();
                        void editing.catch(() => undefined);
                      }
                    }
                    if (
                      input.action === "upgrade" &&
                      input.payload?.command === "replay" &&
                      result &&
                      typeof result === "object"
                    ) {
                      const status = Reflect.get(result, "status");
                      if (status === "started")
                        report.diskResumed = Reflect.get(result, "completed");
                      if (status === "installed") report.diskInstalled = true;
                    }
                    if (
                      localFirst &&
                      input.action === "upgrade" &&
                      input.payload?.command === "begin"
                    ) {
                      report.readyMs ??= performance.now() - started;
                    }
                    if (
                      localFirst &&
                      !restarting &&
                      !editing &&
                      (input.action === "snapshotRelease" ||
                        (input.action === "upgrade" &&
                          input.payload?.command === "replay" &&
                          Reflect.get(result as object, "status") === "started")) &&
                      commands.slice(attemptStart).some(c => c.purpose === "upgrade")
                    ) {
                      editing = saveParagraphs();
                      void editing.catch(() => undefined);
                    }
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
          ...(relay ? { proxy: { "/objects": relay.url, "/changes": relay.url } } : {}),
        },
      });
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address === "string") throw new Error("upgrade server absent");
      const errors: string[] = [];
      const openBrowser = async () => {
        browser = await chromium.launchPersistentContext(join(root, "browser-profile"), {
          headless: true,
          channel: process.env.TAU_BROWSER_CHANNEL ?? "chrome",
        });
        const page = browser.pages()[0] ?? (await browser.newPage());
        await restrictWorker(page, site);
        page.on("pageerror", error => errors.push(error.message));
        page.on("console", message => {
          const line = message.text();
          if (line.startsWith("[replica:"))
            appendFileSync(join(root, "worker-diagnostics.log"), line + "\n");
        });
        await page.goto(`http://127.0.0.1:${address.port}/validation/replication/index.html`);
        return page;
      };
      let page = await openBrowser();
      report.browserStorage = {
        context: "isolated persistent disk profile; default browser quota",
        before: await page.evaluate(() => navigator.storage.estimate()),
      };
      await page.waitForFunction(() => typeof window.runReplicationUpgrade === "function");
      // 在核验已经读过一部分行后切后台，必须收到暂停确认才能恢复。
      const pause =
        process.env.TAU_MOBILE_FULL_UPGRADE_PAUSE === "1" &&
        (await page.evaluateHandle(() => {
          const audit = { paused: 0, resumed: 0, completed: 0, total: 0, restarted: false };
          window.Worker = class extends Worker {
            constructor(...args: ConstructorParameters<typeof Worker>) {
              super(...args);
              let verifying = false;
              this.addEventListener("message", ({ data }: MessageEvent<WorkerReplicaReply>) => {
                if (
                  data.type === "diagnostic" &&
                  data.event.reason === "logical-storage-and-profile"
                )
                  verifying = data.event.state === "requested";
                if (!verifying) return;
                if (data.type === "upgradePaused" && audit.paused) {
                  audit.resumed = audit.completed;
                  window.dispatchEvent(new Event("pageshow"));
                }
                if (data.type !== "progress" || data.progress.stage !== "verifying-facts") return;
                const { completed = 0, total = 0 } = data.progress;
                if (completed < audit.completed) audit.restarted = true;
                audit.completed = completed;
                audit.total = total;
                if (!audit.paused && completed >= total / 2 && completed < total) {
                  audit.paused = completed;
                  window.dispatchEvent(new Event("pagehide"));
                }
              });
            }
          };
          return audit;
        }));
      const registration: ReplicaRegistration = {
        format: "tau-replica-registration",
        version: 1,
        sourceId: state.source_id,
        generation,
        epoch: state.epoch,
        actor: state.actor_id,
        profileHash: origin.profile,
        schemaRevision: origin.schemaRevision,
        providerId: "fixture.storage",
        initialization: "create",
        phase: "active",
        enabled: true,
        intentId: "full-library-upgrade",
      };
      if (idle) {
        const preparing = performance.now();
        const policies = profile.definition.policies;
        const prepare = (prepareOffline: "pause" | "once") =>
          page.evaluate(input => window.runReplicationUpgrade(input), {
            registration,
            policies,
            prepareOffline,
            relayToken: "unused-upgrade-only",
          });
        const invalidate = () =>
          expect(
            db
              .prepare(
                "UPDATE schema_meta SET updated_at=updated_at+1 WHERE key='main_schema_version'"
              )
              .run().changes
          ).toBe(1);
        if (interruptIdle) {
          await prepare("pause");
          await native.crash();
          if (idle === "stale-prefix") invalidate();
          native = startNative();
          report.restartedAtCheckpoint = true;
        }
        const prepared = await prepare("once");
        report.idleElapsedMs = performance.now() - preparing;
        report.idle = idle;
        expect(prepared.puts).toEqual([]);
        expect(db.prepare("SELECT 1 FROM replica_capture_batches LIMIT 1").get()).toBeUndefined();
        expect(await native.request({ action: "snapshotInventory" })).toBe(0);
        if (interruptIdle) {
          const resumed = readFileSync(join(root, "worker-diagnostics.log"), "utf8")
            .split("\n")
            .find(line => line.includes('"reason":"receipt-resumed"'));
          report.resumedRows = resumed ? JSON.parse(resumed.slice(resumed.indexOf("{"))).count : 0;
          if (idle === "stale-prefix") expect(resumed).toBeUndefined();
          else expect(report.resumedRows).toBeGreaterThan(0);
        }
        // 绕过受管写入制造一处水位之外的变化，旧回执必须失效。
        if (idle === "stale") invalidate();
        if (idle === "edit") await edit();
        await native.close();
        native = startNative();
        report.beforeUpgradeCommands = commands.splice(0);
      }
      sample();
      phase = "upgrade";
      if (archive || businessSource)
        meter = measureReplay(file, [
          join(root, "main.planning-snapshots"),
          join(root, "main.planning-changes"),
          join(root, "browser-profile/Default/File System"),
          join(root, "browser-profile/Default/WebStorage"),
        ]);
      started = performance.now();
      expect(report.validationTimedOut).not.toBe(true);
      if (restartReplay) {
        const counter = await page.evaluateHandle(() => {
          const state = { done: 0, total: 0 };
          window.Worker = class extends Worker {
            constructor(...args: ConstructorParameters<typeof Worker>) {
              super(...args);
              this.addEventListener("message", ({ data }: MessageEvent<WorkerReplicaReply>) => {
                if (
                  data.type === "progress" &&
                  data.progress.stage === "applying" &&
                  data.progress.total
                ) {
                  state.done = data.progress.completed ?? 0;
                  state.total = data.progress.total;
                }
              });
            }
          };
          return state;
        });
        const work = page.evaluate(input => window.runReplicationUpgrade(input), {
          registration,
          localFirst: true,
          upgradeOnly: true as const,
          relayToken: "unused-upgrade-only",
        });
        await Promise.race([
          page.waitForFunction(
            state => state.total > 0 && state.done > state.total / 3 && state.done < state.total,
            counter,
            { timeout: validationBudget }
          ),
          work.then(() => {
            throw new Error("no intermediate replay checkpoint");
          }),
        ]);
        report.interruptedReplay = await counter.jsonValue();
        console.log("interrupted", report.interruptedReplay);
        const interrupted = work.catch(() => undefined);
        await browser?.close();
        await interrupted;
        await native.close();
        if (damagedReplay && report.diskResumed !== undefined) {
          const directory = join(root, "replica-verification");
          const files = readdirSync(directory).filter(name =>
            /^replay-[0-9a-f-]{36}\.db$/.test(name)
          );
          expect(files).toHaveLength(1);
          const [fileName] = files;
          if (!fileName) throw new Error("missing replay workspace");
          const workspace = new Database(join(directory, fileName), { fileMustExist: true });
          try {
            expect(
              workspace.prepare("UPDATE cursor SET digest=zeroblob(32) WHERE through>0").run()
                .changes
            ).toBe(1);
            report.damagedReplay = true;
          } finally {
            workspace.close();
          }
        }
        native = startNative();
        attemptStart = commands.length;
        page = await openBrowser();
        if (damagedReplay && report.diskResumed === undefined) {
          // 已通过的事实核验仍可复用，损坏的回放前缀不能作为已完成的事务。
          report.damagedReplay = await page.evaluate(async () => {
            const directory = await navigator.storage.getDirectory();
            for await (const key of directory.keys()) {
              if (!key.startsWith("tau-upgrade-replay-")) continue;
              const file = await directory.getFileHandle(key);
              const writable = await file.createWritable();
              await writable.write("{");
              await writable.close();
              return true;
            }
            return false;
          });
          expect(report.damagedReplay).toBe(true);
        }
        restarting = false;
        await page.waitForFunction(() => typeof window.runReplicationUpgrade === "function");
      }
      if (layoutReplay) {
        const resume = () =>
          page.evaluate(input => window.runReplicationUpgrade(input), {
            registration,
            localFirst: true,
            upgradeOnly: true as const,
            relayToken: "unused-upgrade-only",
          });
        if (sealed || reopened === "segment") {
          // 即使原规则恰好可编译，也不能在写入代见证损坏时回退并确认该代。
          const key = sealed
            ? "replica:capture-layout:rules:" + rules
            : `replica:definition:${state.profile_hash}:rules:${revision + 1}`;
          const intact = db
            .prepare("SELECT value FROM schema_meta WHERE key=?")
            .pluck()
            .get(key) as string;
          const replace = db.prepare("UPDATE schema_meta SET value=? WHERE key=?");
          const receipt = () =>
            db
              .prepare(
                "SELECT id,transaction_id,payload_hash FROM replica_capture_batches ORDER BY id"
              )
              .all();
          const original = receipt();
          expect(original.length).toBeGreaterThan(0);
          replace.run("{}", key);
          await expect(resume()).rejects.toThrow(
            sealed ? "REPLICA_PROFILE_MATERIAL_MISSING" : "REPLICA_PROFILE_MATERIAL_DAMAGED"
          );
          const retained = receipt();
          expect(retained.slice(0, original.length)).toEqual(original);
          expect(retained.length - original.length).toBe(writeIndex - extraEdits);
          expect(immutable(db)).toEqual(old);
          replace.run(intact, key);
        }
        if (unverifiedTables || unverifiedColumn) {
          // 规则没有可核实的发行版本，必须留下原件且允许继续编辑。
          const saved = originals();
          expect(saved.length).toBeGreaterThan(0);
          await expect(resume()).rejects.toThrow(
            unverifiedColumn ? "REPLICA_PROFILE_CHANGED" : "REPLICA_PROFILE_MATERIAL_MISSING"
          );
          expect(db.prepare("SELECT profile_hash FROM replica_state").pluck().get()).toBe(
            state.profile_hash
          );
          expect(
            db
              .prepare(
                "SELECT json_extract(value,'$.replay') FROM schema_meta WHERE key='replica:mobile-pending-upgrade'"
              )
              .pluck()
              .get()
          ).toBeNull();
          await edit();
          if (unverifiedColumn)
            expect(
              db
                .prepare("SELECT deletion_key FROM pomodoro_presets WHERE name='draft'")
                .pluck()
                .get()
            ).toBe("unpublished");
          expect(originals().slice(0, saved.length)).toEqual(saved);
          expect(db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(
            writeIndex
          );
          expect(immutable(db)).toEqual(old);
          assertPlanningFilesReleased(file);
          report.passed = true;
          return;
        }
        if (extend) {
          // 已确认到核准位置，移交前的离线追加在下一版本成为未核准的历史尾部。
          await expect(resume()).rejects.toThrow("before-handoff");
          expect(originals()).toEqual([]);
          expect(
            db
              .prepare(
                `SELECT json_extract(m.value,'$.replay.through')=json_extract(p.value,'$.last')
                 FROM schema_meta m, schema_meta p
                 WHERE m.key='replica:mobile-pending-upgrade' AND p.key='replica:layout-prefix'`
              )
              .pluck()
              .get()
          ).toBe(1);
          await edit();
          sealNext();
          await edit();
          report.extended = true;
        }
        await expect(resume()).rejects.toThrow("layout-commit-reply-lost");
        if (emptyWriter) {
          expect(report.appended).toBe(true);
          expect(appended.length).toBeGreaterThan(0);
          expect(originals()).toEqual(appended);
        }
        if (sameProfile) {
          expect(
            commands.findLast(c => c.command === "bootstrapStream" && c.part === "open")?.bytes
          ).toBe(0);
          expect(db.prepare("SELECT profile_hash FROM replica_state").pluck().get()).toBe(
            state.profile_hash
          );
        }
        await browser?.close();
        await native.close();
        native = startNative();
        await edit();
        page = await openBrowser();
        await page.waitForFunction(() => typeof window.runReplicationUpgrade === "function");
        if (injectFaults) {
          const queue = () =>
            db
              .prepare(
                "SELECT id,transaction_id,payload_hash FROM replica_capture_batches ORDER BY id"
              )
              .all();
          const pending = queue();
          expect(pending.length).toBeGreaterThan(0);
          await expect(resume()).rejects.toThrow("REPLICA_STORAGE_FULL");
          expect(queue()).toEqual(pending);
          // 模拟队首被改写，移交不能吞掉损坏的原件或在其后追加的编辑。
          const first = pending[0] as { id: number; transaction_id: string };
          const replace = db.prepare(
            "UPDATE replica_capture_batches SET transaction_id=? WHERE id=?"
          );
          replace.run(randomUUID(), first.id);
          await expect(resume()).rejects.toThrow("REPLICA_UPGRADE_STALE");
          replace.run(first.transaction_id, first.id);
          expect(queue().slice(0, pending.length)).toEqual(pending);
          expect(queue()).toHaveLength(pending.length + 1);
        }
      }
      report.upgrade = await page.evaluate(input => window.runReplicationUpgrade(input), {
        registration,
        ...(localFirst || layoutReplay ? { localFirst: true } : { policies: audit.policies }),
        relayToken: relay?.token ?? "unused-upgrade-only",
        ...(fullNetwork
          ? { drainResources: true as const, resumeCurrent: true as const }
          : { upgradeOnly: true as const }),
        ...(coldOnly ? { receiveOnly: true as const, coldSource: true as const } : {}),
        ...(reopened === "archive" || single ? { resumeCurrent: true as const } : {}),
        ...(sameProfile ? { expectedProfileHash: state.profile_hash } : {}),
        ...(currentSchema
          ? { resumeCurrent: true as const, expectedProfileHash: state.profile_hash }
          : {}),
      });
      if (layoutReplay) {
        if (emptyWriter) expect(originals().slice(0, appended.length)).toEqual(appended);
        if (reopened) {
          const currentHash = db
            .prepare("SELECT profile_hash FROM replica_state")
            .pluck()
            .get() as string;
          const currentRevision = Number(
            db
              .prepare("SELECT value FROM schema_meta WHERE key='main_schema_version'")
              .pluck()
              .get()
          );
          const installed = readCapturePolicies(db, currentHash, currentRevision);
          if (!installed) throw new Error("收尾后写入代声明丢失");
          expect((await databaseProfile(db, installed)).hash).toBe(currentHash);
        }
        expect(
          db.prepare("SELECT key FROM schema_meta WHERE key='replica:mobile-pending-upgrade'").get()
        ).toBeUndefined();
        expect(
          db
            .prepare(
              "SELECT count(*) FROM replica_capture_batches WHERE json_type(configuration,'$.writeLayout') IS NOT NULL"
            )
            .pluck()
            .get()
        ).toBe(0);
        await page.evaluate(input => window.runReplicationUpgrade(input), {
          registration,
          policies: auditMainReplicationCatalog(readReplicationCatalog(db)).policies,
          prepareOffline: "once" as const,
          relayToken: "unused-upgrade-only",
        });
      }
      report.upgradeElapsedMs = performance.now() - started;
      if (meter) {
        meter.finish(
          businessSource ? "business-mobile" : pageBridge ? "mobile-bridge" : "mobile-restart",
          {
            edits,
            saves,
            reads,
            requests: commands.filter(c => c.command === "snapshotOpen" && c.purpose === "upgrade")
              .length,
          }
        );
        meter = undefined;
        if (archive) expect(archiveHash(db)).toBe(archive);
      }
      if (restartReplay) {
        const resumed = readFileSync(join(root, "worker-diagnostics.log"), "utf8")
          .split("\n")
          .find(line => line.includes('"reason":"replay-resumed"'));
        report.resumedReplay = resumed ? JSON.parse(resumed.slice(resumed.indexOf("{"))).count : 0;
        if (damagedReplay) expect(report.resumedReplay).toBe(0);
        else
          expect(report.resumedReplay).toBeGreaterThanOrEqual(
            (report.interruptedReplay as { done: number }).done
          );
      }
      if (localFirst) {
        await editing;
        expect(report.readyMs).toBeTypeOf("number");
        expect(saves).toHaveLength(25);
        Object.assign(report, { reads, saves });
        expect(
          db.prepare("SELECT 1 FROM schema_meta WHERE key='replica:mobile-pending-upgrade'").get()
        ).toBeUndefined();
        expect(
          db
            .prepare(
              "SELECT 1 FROM replica_capture_batches WHERE configuration<>(SELECT configuration FROM replica_capture_state WHERE id='main')"
            )
            .get()
        ).toBeUndefined();
        expect(db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(
          edited.size
        );
        report.upgradePeakRss = { ...peakRssByProcessType };
        sample();
        phase = "offline";
        const drainAt = performance.now();
        const historyOffset = statSync(join(root, "worker-diagnostics.log")).size;
        await page.evaluate(input => window.runReplicationUpgrade(input), {
          registration,
          policies: auditMainReplicationCatalog(readReplicationCatalog(db)).policies,
          prepareOffline: "once" as const,
          relayToken: "unused-upgrade-only",
        });
        report.drainMs = performance.now() - drainAt;
        const idleLog = readFileSync(join(root, "worker-diagnostics.log"))
          .subarray(historyOffset)
          .toString();
        report.reusedUpgradeFacts = idleLog.includes('"reason":"receipt-facts"');
        report.repeatedAudit = idleLog.includes('"step":"fact-audit"');
        report.repeatedReplay = idleLog.includes('"mode":"full"');
        expect(report.repeatedReplay).toBe(false);
        sample();
        phase = "done";
        for (const [id, text] of edited)
          expect(ContentDocumentTable.read(db, id)?.content[0]?.children?.[0]?.text).toBe(text);
      }
      if (pause) {
        const audit = await pause.jsonValue();
        report.auditPause = audit;
        expect(audit.paused).toBeGreaterThan(0);
        expect(audit.resumed).toBeGreaterThanOrEqual(audit.paused);
        expect(audit.resumed).toBeLessThan(audit.total);
        expect(audit.completed).toBe(audit.total);
        expect(audit.restarted).toBe(false);
      }
      expect(errors).toEqual([]);
      expect(auditMainReplicationCatalog(readReplicationCatalog(db)).issues).toEqual([]);
      const current = immutable(db);
      expect(current.checkpoint).toEqual(old.checkpoint);
      const byId = new Map(current.events.map(event => [event.id, event.payload]));
      for (const event of old.events) expect(byId.get(event.id)).toBe(event.payload);
      if (fullNetwork || largeCapture) {
        // 来源索引随原事件保留，发布确认以提供方原字节和冷重开零PUT核验。
        const previousEvents = new Set(old.events.map(event => event.id));
        expect(current.outbox).toEqual(
          [
            ...old.outbox,
            ...current.events
              .filter(event => !previousEvents.has(event.id))
              .map(event => ({ event_id: event.id })),
          ].sort((left, right) =>
            left.event_id < right.event_id ? -1 : left.event_id === right.event_id ? 0 : 1
          )
        );
      }
      if (largeCapture) {
        // 流式批次可以拆成多个事件，每个新事件都须有且只有一条待发原件。
        expect(current.events.length).toBeGreaterThanOrEqual(
          old.events.length + originalFactBatches + extraEdits + edited.size + layoutEdits
        );
      } else if (fullNetwork) {
        if (coldOnly) {
          expect(current.events).toEqual(old.events);
          expect((report.upgrade as { puts: string[] }).puts).toEqual([]);
        } else if (originalBatchesPrivate)
          expect(current.events.length).toBe(old.events.length + 2);
        else
          expect(current.events.length).toBeGreaterThanOrEqual(
            old.events.length + originalFactBatches + 2
          );
        expect((report.upgrade as { coldPuts: string[] }).coldPuts).toEqual([]);
        if (!relay) throw new Error("full network relay absent");
        report.publishedFramesVerified = await verifyPublishedFrames(
          db,
          new LoopbackReplicaProvider(relay.url, relay.token),
          mainPublishedEventRoots({ source: state.source_id, epoch: state.epoch }, origin)
        );
        report.remoteObjects = relay?.objects();
      } else {
        const outbox = new Set(current.outbox.map(event => event.event_id));
        for (const event of old.outbox) expect(outbox.has(event.event_id)).toBe(true);
        expect(current.events.length).toBe(
          old.events.length + originalFactBatches + extraEdits + edited.size + layoutEdits
        );
        expect(current.outbox.length).toBe(
          old.outbox.length + originalFactBatches + extraEdits + edited.size + layoutEdits
        );
      }
      if (layoutReplay) {
        if (businessSource) {
          await editing;
          expect(edited.size).toBe(25);
          for (const [id, text] of edited)
            expect(
              ContentDocumentTable.read(db, id)?.content[0]?.children?.[0]?.text === text
            ).toBe(true);
        } else
          expect(
            db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='0'").pluck().get()
          ).toBe(1 + extraEdits + layoutEdits);
        if (legacy) {
          expect(
            db.prepare("SELECT deletion_key FROM pomodoro_presets WHERE name='draft'").pluck().get()
          ).toBe("unpublished");
          expect(
            db
              .prepare(
                `SELECT json_extract(m.value,'$.fields.deletion_key.values[0].value')
                 FROM replica_events e, json_each(CAST(e.payload AS TEXT),'$.mutations') m
                 WHERE json_extract(m.value,'$.row.table')='pomodoro_presets'`
              )
              .pluck()
              .all()
          ).toEqual(["unpublished"]);
        }
        if (legacyTables) {
          expect(
            db.prepare("SELECT value FROM workspace_preferences WHERE key='offline'").pluck().get()
          ).toBe("draft");
          expect(
            db
              .prepare(
                `SELECT json_extract(m.value,'$.row.table') FROM replica_events e,
                 json_each(CAST(e.payload AS TEXT),'$.mutations') m
                 WHERE json_extract(m.value,'$.row.table') IN ('workspace_preferences','todo_recurrence_projection_state')`
              )
              .pluck()
              .all()
          ).toEqual(["workspace_preferences"]);
        }
        if (largeCapture)
          expect(
            db
              .prepare(
                "SELECT substr(name,1,1) FROM pomodoro_presets WHERE length(name)=720000 AND name=printf('%.*c',720000,substr(name,1,1)) ORDER BY name"
              )
              .pluck()
              .all()
          ).toEqual(["x", "y", "z"]);
        expect(
          db
            .prepare(
              "SELECT key FROM schema_meta WHERE key='replica:layout-prefix' OR key GLOB 'replica:capture-layout:*'"
            )
            .all()
        ).toEqual([]);
      }
      expect(Number(db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get())).toBe(
        0
      );
      expect(db.prepare("SELECT materialized FROM replica_state").pluck().get()).toEqual(
        Buffer.from("replica-rows-v3")
      );
      expect(await native.request({ action: "snapshotInventory" })).toBe(0);
      expect(await native.request({ action: "bootstrapStreamInventory" })).toBe(0);
      assertPlanningFilesReleased(file);
      expect(
        commands.some(item => item.command === "snapshotOpen" && item.purpose === "upgrade")
      ).toBe(released || (upgradeRequired && (!idle || idle === "stale")));
      expect(
        report.diskInstalled === true ||
          commands.some(item => item.command === "bootstrapStream" && item.part === "commit")
      ).toBe(released || (upgradeRequired && (!idle || idle === "stale")));
      if (idle)
        expect(commands.some(item => item.command === "upgrade" && item.part === "addColumn")).toBe(
          !currentSchema
        );
      expect(
        commands.some(
          item => item.command === "upgrade" && ["preview", "commit"].includes(item.part ?? "")
        )
      ).toBe(false);
      expect(commands.some(item => item.command === "snapshot")).toBe(false);
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(report.validationTimedOut).not.toBe(true);
      report.passed = true;
      report.retainedSourceRecords = current.outbox.length;
    } finally {
      meter?.finish("mobile-interrupted", { edits });
      clearTimeout(deadline);
      clearInterval(sampling);
      sample();
      if (localFirst && memory.baseline) {
        report.additionalRssBytes = Math.max(
          0,
          Math.max(memory.upgrade, memory.offline) - memory.baseline
        );
        report.memoryBudgetMet = Number(report.additionalRssBytes) <= 200 * 1024 * 1024;
      }
      report.peakSingleProcessRssBytes = processPeak;
      report.peakAggregateRssBytes = aggregatePeak;
      report.peakRssByProcessType = peakRssByProcessType;
      report.memoryScope =
        "250ms sampled harness and descendants; aggregate RSS may double count shared pages";
      if (browser && !browser.pages().every(page => page.isClosed()))
        report.browserStorageAfter = await browser
          .pages()[0]
          ?.evaluate(() => navigator.storage.estimate())
          .catch(() => undefined);
      await browser?.close();
      await server?.close();
      await relay?.close();
      await native.close();
      if (db.open) {
        db.pragma("wal_checkpoint(TRUNCATE)");
        db.close();
      }
      report.targetBytes = statSync(file).size;
      report.sourceUnchanged = (await sha256(source)) === originalHash;
      report.commands = commands;
      writeFileSync(join(root, "summary.json"), JSON.stringify(report, null, 2));
      expect(report.sourceUnchanged).toBe(true);
      if (businessSource && report.passed) savePeer(file, businessFiles().mobile);
      console.info("[mobile-full-upgrade]", root);
    }
  },
  validationBudget + 300000
);

it.runIf(!!process.env.TAU_MOBILE_FULL_COMPLETED_RUN)(
  "完整冷恢复已完成时独立复核清理与剩余门禁，未创建的规划目录有效而残留文件仍拒绝",
  async () => {
    const root = resolve(process.env.TAU_MOBILE_FULL_COMPLETED_RUN ?? "");
    const within = relative(resolve("../../output/replica-business"), root);
    if (isAbsolute(within) || within.startsWith(".."))
      throw new Error("completed verification requires isolated validation material");
    const report = JSON.parse(readFileSync(join(root, "summary.json"), "utf8")) as {
      passed: boolean;
      fullNetwork: boolean;
      coldOnly: boolean;
      source: string;
      sourceSha256: string;
      sourceUnchanged: boolean;
      ordinaryUpgradeRequired: boolean;
      validationTimedOut?: boolean;
      publishedFramesVerified: number;
      upgrade: { puts: string[]; coldPuts: string[] };
      commands: { command: string; purpose?: string; part?: string }[];
    };
    expect(report.fullNetwork && report.coldOnly && report.sourceUnchanged).toBe(true);
    expect(report.validationTimedOut).not.toBe(true);
    expect(report.ordinaryUpgradeRequired).toBe(false);
    expect(report.upgrade.puts).toEqual([]);
    expect(report.upgrade.coldPuts).toEqual([]);
    expect(report.publishedFramesVerified).toBeGreaterThan(0);
    expect(await sha256(report.source)).toBe(report.sourceSha256);
    const contract = join(root, `cleanup-contract-${randomUUID()}.db`),
      changes = contract.replace(/\.db$/, ".planning-changes");
    assertPlanningFilesReleased(contract);
    mkdirSync(changes);
    try {
      assertPlanningFilesReleased(contract);
      writeFileSync(join(changes, "unfinished.bin"), Buffer.of(1));
      expect(() => assertPlanningFilesReleased(contract)).toThrow();
    } finally {
      rmSync(changes, { recursive: true });
    }
    const file = join(root, "main.db"),
      native = nativeResourcePort(root, join(root, "completed-verification-native.log"), {
        executable: process.env.TAU_NATIVE_RESOURCE_EXECUTABLE,
        test: "database::capture::tests::native_capture_ports",
        environment: { TAU_NATIVE_CAPTURE_DB: file },
        marker: "TAU_NATIVE_CAPTURE_REPLY:",
      });
    try {
      expect(await native.request({ action: "snapshotInventory" })).toBe(0);
      expect(await native.request({ action: "bootstrapStreamInventory" })).toBe(0);
      assertPlanningFilesReleased(file);
      expect(
        report.commands.some(item => item.command === "snapshotOpen" && item.purpose === "upgrade")
      ).toBe(false);
      expect(
        report.commands.some(item => item.command === "bootstrapStream" && item.part === "commit")
      ).toBe(false);
      expect(
        report.commands.some(
          item => item.command === "upgrade" && ["preview", "commit"].includes(item.part ?? "")
        )
      ).toBe(false);
      expect(report.commands.some(item => item.command === "snapshot")).toBe(false);
    } finally {
      await native.close();
    }
    const db = new Database(file, { readonly: true, fileMustExist: true });
    try {
      expect(db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(0);
      expect(db.prepare("SELECT materialized FROM replica_state").pluck().get()).toEqual(
        Buffer.from("replica-rows-v3")
      );
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
    }
    writeFileSync(
      join(root, "completed-run-verification.json"),
      JSON.stringify(
        {
          passed: true,
          originalHarnessPassed: report.passed,
          originalSummaryRetained: true,
          fullNetworkCompleted: true,
          allPuts: 0,
          temporaryArtifactsReleased: true,
          absentEmptyAndRetainedArtifactContractVerified: true,
          remainingColdAssertionsVerified: true,
          dataIntegrityRequiresIndependentAudit: true,
        },
        null,
        2
      )
    );
  },
  300000
);

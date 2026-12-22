// @vitest-environment node
import { encodeReplicaEvent, sqlValue } from "@tau/db-schema/replication";
import type { ReplicaDiagnosticEvent } from "@tau/database-replication/diagnostics";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { replicaImageScope } from "@tau/database-replication/driver";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import type Database from "better-sqlite3";
import { join, resolve } from "node:path";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { build } from "esbuild";
import { upgradeWorkers } from "./activation-worker-fixture";
import { openUpgradeFixture } from "./deferred-upgrade-fixture";
import { it, vi } from "vitest";
import { audit, identity, open, day, type History, type generate } from "./receipt-release";

vi.mock("electron");

const historySize = Number(process.env.TAU_RECEIPT_EVENTS ?? 5416);
const releases = {
  "v0.77.9": "791cbe489104939b8965d179c523945552d495fd",
  "v0.77.10": "fa5709d02c607e393a7827e49b21eae1f450c816",
  "v0.77.11": "bd92e9e9876a6df35a0fffa6a81f400312eaf654",
  "v0.77.12": "3c2c485cc8b3945737b49e0e6c37003366f7abc4",
};

// 旧版本只能读取标签内的工作区源码。第三方依赖及 SQLite 原生绑定复用本机安装。
async function release(directory: string, tag: string, commit: string, forUpgrade = false) {
  const root = resolve(__dirname, "../../../../..");
  const digest = execFileSync("git", ["rev-parse", tag + "^{}"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  assert.equal(digest, commit);
  const archive = execFileSync(
    "git",
    [
      "archive",
      commit,
      "packages",
      "apps/desktop/src-electron/main",
      "apps/desktop/shared",
      "apps/desktop/src/utils",
      "apps/desktop/tsconfig.json",
    ],
    { cwd: root, maxBuffer: 96 * 1024 * 1024 }
  );
  execFileSync("tar", ["-xf", "-", "-C", directory], { input: archive });
  mkdirSync(join(directory, "node_modules"));
  symlinkSync(join(directory, "packages"), join(directory, "node_modules/@tau"), "junction");
  const base = join(directory, "apps/desktop/src-electron/eval/replication");
  mkdirSync(base, { recursive: true });
  copyFileSync(join(__dirname, "receipt-release.ts"), join(base, "receipt-release.ts"));
  const output = join(directory, "fixture.cjs");
  const built = await build({
    absWorkingDir: directory,
    stdin: {
      contents: `import {parentPort,workerData} from "node:worker_threads";
      import {generate} from "./receipt-release";
      (async()=>{ const results=[];
        for(const {dir,name,count,forUpgrade} of workerData)results.push(await generate(dir,name,count,forUpgrade));
        parentPort.postMessage(results);
      })()`,
      loader: "ts",
      resolveDir: base,
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: output,
    metafile: true,
    tsconfig: join(directory, "apps/desktop/tsconfig.json"),
    nodePaths: [
      "database-replication",
      "db-schema",
      "collaboration",
      "database",
      "shared",
      "i18n",
    ].map(p => join(root, "packages", p, "node_modules")),
    external: ["better-sqlite3", "electron", "electron-log", "sqlite-vec"],
    loader: { ".sql": "text" },
    logOverride: { "empty-import-meta": "silent" },
  });
  const paths = Object.keys(built.metafile.inputs);
  for (const path of paths) assert(!path.startsWith("../") || path.includes("node_modules/"), path);
  for (const required of [
    "packages/database-replication/src/store.ts",
    "packages/db-schema/src/replication/merge.ts",
    "apps/desktop/src-electron/main/modules/database-replication/verified-image.ts",
  ])
    assert(paths.includes(required), required);
  const names: History[] = [
    "concurrent",
    "late",
    "recreated",
    "group",
    "document",
    "missing",
    "conflict",
    "ordered",
  ];
  const workerData = names.map(name => {
    const dir = join(directory, name);
    mkdirSync(dir);
    return { dir, name, count: historySize, forUpgrade };
  });
  const worker = new Worker(output, { workerData });
  try {
    const [result] = await once(worker, "message");
    return result as Awaited<ReturnType<typeof generate>>[];
  } finally {
    await worker.terminate();
  }
}
// 仅用于测量候选条件。账本没有未决项不能单独证明两代算法等价。
function settled(db: Database.Database, profile: string) {
  return !!db
    .prepare(`SELECT 1 FROM replica_state s WHERE s.id='main'
    AND s.source_id=? AND s.epoch=? AND s.actor_id=? AND s.profile_hash=?
    AND NOT EXISTS(SELECT 1 FROM replica_events e LEFT JOIN replica_applications a ON a.event_id=e.id
      WHERE e.equivocated<>0 OR a.status IS NOT 'applied')
    AND NOT EXISTS(SELECT 1 FROM replica_inbox i LEFT JOIN replica_events e ON e.id=i.event_id
      WHERE i.status<>'known' OR e.id IS NULL)
    AND NOT EXISTS(SELECT 1 FROM replica_publication_members m
      LEFT JOIN replica_publications p ON p.id=m.publication_id WHERE p.id IS NULL
      OR NOT EXISTS(SELECT 1 FROM json_each(p.manifest,'$.events') WHERE value=m.event_id))
    AND NOT EXISTS(SELECT 1 FROM replica_publications p JOIN json_each(p.manifest,'$.events') j
      LEFT JOIN replica_publication_members m ON m.event_id=j.value AND m.publication_id=p.id
      LEFT JOIN replica_events e ON e.id=m.event_id WHERE e.id IS NULL)
    AND NOT EXISTS(SELECT 1 FROM replica_capture_batches)
    AND NOT EXISTS(SELECT 1 FROM replica_publication_pending)
    AND NOT EXISTS(SELECT 1 FROM replica_publication_disputes)
    AND NOT EXISTS(SELECT 1 FROM replica_rollup_state)
    AND NOT EXISTS(SELECT 1 FROM replica_unknown_state)`)
    .get(identity.source, identity.epoch, identity.actor, profile);
}

type Sample = Awaited<ReturnType<typeof generate>>;

// 只在一次性的副本中尝试旧作用域，不转交旧尾段和准入提示，不签发可供应用使用的回执。
class TrialDriver extends ReplicaDriver {
  result?: { matched: boolean; clean: boolean; imageMs: number; ledgerMs: number };
  constructor(
    readonly sample: Sample,
    directory: string,
    byRow: boolean
  ) {
    super({ verificationHost: { getPath: () => directory } }, join(directory, "trial.db"));
    this.scope = replicaImageScope(identity, sample.profile, 1, byRow);
  }
  private readonly scope: string;
  override get verifiedImage(): ReplicaDriver["verifiedImage"] {
    const verify = super.verifiedImage;
    return (requested, context, operation) => {
      if (
        !verify ||
        operation !== "read" ||
        context !== day ||
        requested !== replicaImageScope(identity, this.sample.profile, 1, true)
      )
        return false;
      return this.db.transaction(() => {
        const stamp = this.stamp();
        const start = performance.now();
        const matched = verify(this.scope, context, "read") === true;
        const checked = performance.now();
        const clean = settled(this.db, this.sample.profile);
        this.result = {
          matched,
          clean,
          imageMs: checked - start,
          ledgerMs: performance.now() - checked,
        };
        return matched && clean && stamp === this.stamp();
      })();
    };
  }
}

async function measure(driver: ReplicaDriver, sample: Sample, reuse: boolean) {
  const trace: ReplicaDiagnosticEvent[] = [];
  const start = performance.now();
  const store = await open(driver, identity.actor, trace);
  try {
    await store.prepareOpening(() => Promise.resolve());
    const elapsed = performance.now() - start;
    assert.deepEqual(audit(store), sample.original);
    if (reuse) {
      assert(trace.some(e => e.reason === "receipt-hit"));
      assert.equal(store.replayDiagnostics.events, 0);
    } else {
      assert.equal(store.replayDiagnostics.mode, "full");
      assert.equal(store.replayDiagnostics.events, sample.originalEvents);
    }
    if (reuse) {
      // 同一终值可能隐藏了错误的版本来源，继续接收一笔后再从原基线核对。
      const row = store.logicalRows().find(r => r.ref.table === "todo_group");
      assert(row);
      const frame = encodeReplicaEvent({
        ...identity,
        actor: "next",
        profile: sample.profile,
        protocol: 1,
        id: "next#1",
        sequence: "1",
        clock: sample.scenario === "ordered" ? String(sample.originalEvents + 1) : "2",
        dependencies: [],
        mutations: [
          {
            kind: "update",
            row: row.ref,
            fields: { title: { kind: "values", values: [sqlValue("next")] } },
          },
        ],
      });
      assert.equal(await store.receive(frame, 1), "known");
      store.reconcile();
      assert.equal(store.peerPosition().applied.next, "1");
      store.assertOriginalReplay();
      assert.equal(store.replayDiagnostics.events, sample.originalEvents + 1);
    }
    return elapsed;
  } finally {
    store.close();
  }
}
async function examine(directory: string, tag: string, sample: Sample) {
  const { file, scenario, original, profile } = sample;
  const path = join(directory, scenario);

  const positive = scenario !== "missing" && scenario !== "conflict";
  const opened = await open(file, identity.actor, []);
  let events: number;
  try {
    assert.equal(opened.profile.hash, profile);
    assert.deepEqual(audit(opened), original);
    const db = opened.driver.db;
    events = Number(db.prepare("SELECT count(*) FROM replica_events").pluck().get());
    assert.equal(original.position.settled, positive);
    assert(db.prepare("SELECT 1 FROM replica_outbox").get());
    assert(db.prepare("SELECT 1 FROM replica_inbox").get());
    assert(!db.prepare("SELECT 1 FROM replica_inbox WHERE status<>'known'").get());
    if (scenario === "recreated")
      assert.equal(db.prepare("SELECT muted FROM walk_visits").pluck().get(), 0n);
    if (scenario === "late")
      assert.equal(db.prepare("SELECT muted FROM walk_visits").pluck().get(), 1n);
    if (scenario === "document")
      assert.equal(db.prepare("SELECT count(*) FROM content_document_states").pluck().get(), 24n);
    if (scenario === "missing" || scenario === "conflict")
      assert(
        db
          .prepare("SELECT 1 FROM replica_applications WHERE status=?")
          .get(scenario === "missing" ? "waiting" : "conflict")
      );
    if (scenario === "concurrent") assert(original.position.applied.tablet === "1");
    if (scenario === "ordered") assert.equal(events, historySize);
    // 从原检查点强制规划，先对账再计时，避免把已修复的状态当成样本。
    opened.assertOriginalReplay();
    assert.equal(opened.replayDiagnostics.events, events);
    assert.deepEqual(audit(opened), original);
  } finally {
    opened.close();
  }

  const results = [];
  // 临时库的签发能力随对应的历史运行时代码返回。
  const byRow = sample.byRow;
  for (let round = 0; round < (scenario === "ordered" ? 3 : 1); round++) {
    const trial = join(path, String(round));
    mkdirSync(trial);
    cpSync(join(path, "replica-verification"), join(trial, "replica-verification"), {
      recursive: true,
    });
    const control = join(trial, "control.db");
    copyFileSync(file, control);
    copyFileSync(file, join(trial, "trial.db"));
    const candidate = new TrialDriver(sample, trial, byRow);
    const baseline = () => measure(new ReplicaDriver({}, control), sample, false);
    const first = round % 2 === 0 ? await baseline() : undefined;
    const candidateMs = await measure(candidate, sample, positive);
    const fullMs = first ?? (await baseline());
    assert(candidate.result);
    assert.equal(candidate.result.matched, true, scenario);
    assert.equal(candidate.result.clean, positive, scenario);
    results.push({ ...candidate.result, fullMs, candidateMs });
  }
  if (scenario === "ordered") {
    const trial = join(path, "changed");
    mkdirSync(trial);
    copyFileSync(file, join(trial, "trial.db"));
    cpSync(join(path, "replica-verification"), join(trial, "replica-verification"), {
      recursive: true,
    });
    const changed = new TrialDriver(sample, trial, byRow);
    try {
      changed.db.exec("UPDATE todo_group SET title='outside' WHERE id=1");
      assert.equal(
        changed.verifiedImage?.(replicaImageScope(identity, profile, 1, true), day, "read"),
        false
      );
      assert.equal(changed.result?.matched, false);
      assert.equal(changed.result?.clean, true);
    } finally {
      changed.close();
    }
  }
  return {
    tag,
    scenario,
    events,
    dbBytes: statSync(file).size,
    modes: sample.modes,
    byRow,
    position: original.position,
    results,
  };
}

it.runIf(process.env.TAU_RECEIPT_COMPAT === "1")(
  "历史回执的多设备结算结果与当前原基线完整重放一致",
  async () => {
    const output = resolve(__dirname, "../../../output/replica-performance");
    mkdirSync(output, { recursive: true });
    assert(Number.isSafeInteger(historySize) && historySize > 1);
    const samples = [];
    for (const [tag, commit] of Object.entries(releases)) {
      const directory = mkdtempSync(join(output, "release-"));
      try {
        const cases = await release(directory, tag, commit);
        for (const sample of cases) {
          console.info("对账", tag, sample.scenario, sample.modes);
          samples.push(await examine(directory, tag, sample));
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
    writeFileSync(
      join(output, "receipt-compatibility.json"),
      JSON.stringify(
        {
          releases,
          platform: process.platform,
          arch: process.arch,
          node: process.version,
          samples,
        },
        null,
        2
      )
    );
  },
  600000
);

it.runIf(process.env.TAU_DESKTOP_UPGRADE_RELEASES === "1").for(Object.entries(releases))(
  "%s 原版生成的资料库后台升级并重放后，业务内容、身份、历史原包和未决裁决不变",
  { timeout: 600000 },
  async ([tag, commit], { onTestFinished }) => {
    const workers = await upgradeWorkers(onTestFinished);
    const directory = mkdtempSync(join(workers.directory, "previous-"));
    const cases = await release(directory, tag, commit, true);
    assert(cases.length > 0);
    for (const sample of cases) {
      const registration = {
        format: "tau-replica-registration",
        version: 1,
        sourceId: identity.source,
        actor: identity.actor,
        epoch: identity.epoch,
        generation: "bench",
        providerId: "test",
        initialization: "create",
        phase: "active",
        enabled: true,
        intentId: "upgrade",
        profileHash: sample.profile,
        schemaRevision: sample.revision,
      } as const;
      const fixture = await openUpgradeFixture(
        sample.file,
        registration,
        workers.directory,
        workers
      );
      const { store, queue, db } = fixture;
      try {
        assert.equal(queue.pending(), true);
        assert.throws(() => store.framesPage(), /REPLICA_CAPTURE_PENDING/);
        await store.reconcileRemote();
        assert.equal(queue.pending(), false);
        assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
        assert.deepEqual(audit(store), sample.original, sample.scenario);
        store.assertOriginalReplay();
        assert.deepEqual(audit(store), sample.original, sample.scenario);
        console.info("UPGRADE_COMPAT", tag, sample.scenario, sample.originalEvents);
      } finally {
        fixture.close();
      }
    }
  }
);

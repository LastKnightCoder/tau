// @vitest-environment node
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { inlineDocumentReferences } from "@tau/collaboration/replication";
import { drainCapturedChanges } from "@tau/database-replication/capture-registration";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { standaloneImage } from "@tau/database-replication/physical";
import {
  mainReplicaCaptureTables,
  mainReplicaStoreOptions,
} from "@tau/database-replication/main/storage";
import { ReplicaStore } from "@tau/database-replication/store";
import { bytesHash, AutomaticReplicaSync } from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { bindInlineResources } from "@tau/db-schema/inline-resources";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import { canonicalJson } from "@tau/db-schema/replication";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { rootPayload, STORAGE_PROTOCOL } from "@tau/db-schema/sync-protocol";
import {
  createMobileCapturePlanner,
  type ReplicaInvoke,
} from "../../../../mobile/src/services/replica-capture";
import { createMobileReplicaEndpoint } from "../../../../mobile/src/services/replica-endpoint";
import type { CaptureIssue } from "@tau/database-replication/captured-source";
import { mobileReplicaCodecs } from "../../../../mobile/src/services/replica-codecs";
import { mobileContentReplicaProjection } from "../../../../mobile/src/services/replica-content-projection";
import { originalCaptureOptions } from "../../../../mobile/src/services/replica-worker/upgrade";
import { createReplicaChangesetFile } from "../../main/modules/database-replication/changeset-file";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { initializeReplicaMainSchema } from "../../main/modules/main-schema";
import { nativeResourcePort } from "./native-resource-port";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");

const json = (value: unknown) => "'" + JSON.stringify(value).replaceAll("'", "''") + "'";
const manifest = {
  format: STORAGE_PROTOCOL.format,
  version: STORAGE_PROTOCOL.version,
  name: "resource",
  size: 1,
  chunks: [{ size: 1, sha256: "a".repeat(64) }],
  rootHash: "b".repeat(64),
};
manifest.rootHash = bytesHash(rootPayload(manifest));
const local = "tau-resource:" + manifest.rootHash;
const url = "https://cdn.example.org/原图.png?v=2";

// 旧端换源后沿用原契约，下一次只改文字时，变化里没有契约列。
async function legacy() {
  const nodes = [
    { type: "image", url: local, previewUrl: local },
    { type: "inline-image", url: local },
    { type: "video-screenshot", url: local },
    { type: "audio", src: local },
    { type: "video", src: url },
    { type: "file-attachment", filePath: local, localFilePath: local },
  ].map((node, i) => ({
    ...node,
    collabId: "original-" + i,
    children: [{ type: "formatted", text: "" }],
  }));
  const { content, contracts } = await bindInlineResources(nodes);
  Object.assign(content[0], { url });
  Object.assign(content[1], { url });
  Object.assign(content[2], { url });
  Object.assign(content[3], { src: url });
  Object.assign(content[4], { src: local });
  Object.assign(content[5], { localFilePath: url });
  return { content, contracts };
}

async function fixture(directory: string) {
  const file = join(directory, "main.db");
  const db = new Database(file);
  db.exec(
    schema +
      ";INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1)"
  );
  const policies = requireMainReplicationPolicies(readReplicationCatalog(db));
  const options = mainReplicaStoreOptions(policies, { content: mobileContentReplicaProjection });
  const store = await ReplicaStore.open(
    new ReplicaDriver({}, db),
    { source: "library", epoch: "test", actor: "phone" },
    policies,
    undefined,
    undefined,
    mobileReplicaCodecs,
    options
  );
  const { profile } = store;
  const checkpoint = store.checkpoint();
  store.close({ keepDatabase: true });
  const configuration = {
    sourceId: "library",
    epoch: "test",
    actor: "phone",
    generation: "generation",
    profileHash: profile.hash,
    tables: mainReplicaCaptureTables(policies),
  };
  db.prepare(
    "INSERT INTO replica_capture_state VALUES('main',?,(SELECT schema_version FROM pragma_schema_version))"
  ).run(JSON.stringify(configuration));
  const scope = { database: "library", configuration };
  const start = () =>
    nativeResourcePort(directory, join(directory, "native.log"), {
      test: "database::capture::tests::native_capture_ports",
      environment: { TAU_NATIVE_CAPTURE_DB: file },
      marker: "TAU_NATIVE_CAPTURE_REPLY:",
    });
  let port = start();
  const runtime = await WasmReplicaRuntime.create();
  const write = (sql: string) => port.request({ action: "write", sql });
  const check = () => {
    if (!db.open) throw new Error("隔离库已关闭");
  };
  const access =
    (beforeCommit?: (input: Record<string, unknown>) => unknown): ReplicaInvoke =>
    async (command, { payload }) => {
      const input = payload as Record<string, unknown>;
      switch (command) {
        case "replica_endpoint":
          return port.request({ action: "endpoint", payload });
        case "replica_capture_tail":
          return port.request({ action: "tail", request: payload });
        case "replica_capture_observe":
          return port.request({ action: "observe", scope: payload });
        case "replica_capture_snapshot":
          return port.request({ action: "snapshot" });
        case "replica_capture_commit":
          await beforeCommit?.(input);
          return port.request({ action: "convert", ...input });
        case "replica_changeset_transfer":
          return port.request({ action: "bootstrapStream", payload });
        default:
          throw Error(command);
      }
    };
  const run = async (beforeCommit?: (input: Record<string, unknown>) => unknown) => {
    const { planner } = await createMobileCapturePlanner(
      scope,
      originalCaptureOptions(profile, []),
      check,
      access(beforeCommit),
      {
        runtime,
        spools: async () => {
          const spool = createReplicaChangesetFile(directory);
          return { create: async () => spool, close: async () => spool.close() };
        },
      }
    );
    try {
      if (beforeCommit) return await planner.convert();
      await drainCapturedChanges(planner, check);
    } finally {
      await planner.close();
    }
  };
  return {
    db,
    write,
    run,
    get port() {
      return port;
    },
    async restart() {
      await port.close();
      port = start();
    },
    supply(decision: { digest: string; issue: CaptureIssue }) {
      return port.request<string>({
        action: "supplyCapture",
        payload: { database: scope.database, generation: configuration.generation, ...decision },
      });
    },
    repair() {
      return port.request<{ digest: string; issues: CaptureIssue[]; count: number } | null>({
        action: "repairCapture",
        payload: { database: scope.database, generation: configuration.generation },
      });
    },
    open: () =>
      createMobileReplicaEndpoint(
        scope,
        { policies, codecs: mobileReplicaCodecs, storeOptions: options },
        check,
        access(),
        { runtime }
      ),
    async desktop() {
      const receiver = new ReplicaDriver();
      initializeReplicaMainSchema(receiver.db, "desktop");
      return ReplicaStore.open(
        receiver,
        { source: "library", epoch: "test", actor: "desktop" },
        policies,
        checkpoint,
        undefined,
        desktopReplicaCodecs,
        desktopMainReplicaStoreOptions(policies)
      );
    },
    async verifyReceiver() {
      const source = await ReplicaStore.open(
        new ReplicaDriver({}, standaloneImage(db.serialize())),
        { source: "library", epoch: "test", actor: "phone" },
        policies,
        undefined,
        undefined,
        mobileReplicaCodecs,
        options
      );
      const receiver = new ReplicaDriver();
      try {
        initializeReplicaMainSchema(receiver.db, "desktop");
        const desktop = await ReplicaStore.open(
          receiver,
          { source: "library", epoch: "test", actor: "desktop" },
          policies,
          source.checkpoint(),
          undefined,
          desktopReplicaCodecs,
          desktopMainReplicaStoreOptions(policies)
        );
        try {
          const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
          const provider = new LoopbackReplicaProvider(relay.url, relay.token);
          const sessions = [source, desktop].map(
            store => new AutomaticReplicaSync(store, provider, 1, 600000)
          );
          try {
            for (const session of sessions) await session.start();
            for (const session of sessions) await session.flush();
            expect(canonicalJson(desktop.logicalRows())).toEqual(
              canonicalJson(source.logicalRows())
            );
          } finally {
            for (const session of sessions) await session.stop();
            await relay.close();
          }
        } finally {
          desktop.close();
        }
      } finally {
        source.close();
        if (receiver.db.open) receiver.close();
      }
    },
    async close() {
      await port.close();
      db.close();
    },
  };
}

function state(db: Database.Database) {
  return [
    "project",
    "replica_capture_batches",
    "replica_capture_parts",
    "resource_blobs",
    "replica_state",
    "replica_events",
    "replica_outbox",
  ].map(table =>
    db
      .prepare("SELECT * FROM " + table + " ORDER BY rowid")
      .safeIntegers(true)
      .all()
  );
}
function insertProject(content: unknown, contracts: unknown) {
  return `INSERT INTO project(id,title,create_time,update_time,desc,desc_contracts)VALUES(1,'旧项目',1,2,${json(content)},${json(contracts)})`;
}
const original =
  "INSERT INTO resource_blobs VALUES('" +
  manifest.rootHash +
  "','" +
  canonicalJson(manifest) +
  "');";
it("恢复时若有新写入或确认失败，原队列与正文仍在，重试按原顺序确认且保留可重开的备份", async () => {
  const directory = mkdtempSync(join(tmpdir(), "inline-capture-"));
  const x = await fixture(directory);
  try {
    const { content, contracts } = await legacy();
    await x.write(original + insertProject(content, contracts));
    content[0].children[0].text = "离线修改";
    expect(
      await x.run(() => x.write("UPDATE project SET desc=" + json(content) + " WHERE id=1"))
    ).toMatchObject({ status: "stale" });
    const pending = state(x.db);
    expect(pending[1]).toHaveLength(2);
    await expect(
      x.run(input => {
        input.recovery = "0".repeat(64);
      })
    ).rejects.toThrow("REPLICA_CAPTURE_INVALID");
    expect(state(x.db)).toEqual(pending);
    const changed = new ReplicaDriver({}, standaloneImage(x.db.serialize()));
    try {
      changed.startDelta(["project"]);
      changed.db.exec("UPDATE project SET desc=replace(desc,'离线修改','意外改写')");
      const bytes = changed.takeDelta().toString("base64");
      await expect(
        x.run(input => {
          input.bytes = bytes;
        })
      ).rejects.toThrow("REPLICA_CAPTURE_INVALID");
      expect(state(x.db)).toEqual(pending);
    } finally {
      changed.stopDelta();
      changed.close();
    }
    const blocked = join(directory, "backup");
    writeFileSync(blocked, "blocked");
    await expect(x.run()).rejects.toThrow("REPLICA_BACKUP_FAILED");
    expect(state(x.db)).toEqual(pending);
    rmSync(blocked);
    await x.port.request({ action: "failConversion" });
    await expect(x.run()).rejects.toThrow("native conversion fault");
    expect(state(x.db)).toEqual(pending);
    await x.port.request({ action: "resumeConversion" });
    await x.run();
    const complete = state(x.db);
    expect(complete[1]).toEqual([]);
    expect(complete[2]).toEqual([]);
    expect(complete[3]).toEqual(pending[3]);
    expect(complete[6]).toHaveLength(2);
    const row = complete[0][0] as { desc: string; desc_contracts: string };
    const nodes = JSON.parse(row.desc),
      dict = JSON.parse(row.desc_contracts);
    expect(
      nodes.map((node: { tauContract: string }) => dict[node.tauContract].dataVersion)
    ).toEqual([3, 2, 2, 2, 1, 4]);
    expect(inlineDocumentReferences({ content: nodes, contracts: dict })).toHaveLength(3);
    const originalFields = (node: Record<string, unknown>) => ({ ...node, tauContract: undefined });
    expect(nodes.map(originalFields)).toEqual(content.map(originalFields));
    const saved = readdirSync(directory, { recursive: true, encoding: "utf8" }).filter(name =>
      name.includes("before-recovery-")
    );
    expect(saved).toHaveLength(1);
    const backup = new Database(join(directory, saved[0]), { readonly: true });
    try {
      expect(state(backup)).toEqual(pending);
    } finally {
      backup.close();
    }
    await x.run();
    expect(state(x.db)).toEqual(complete);
  } finally {
    await x.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 120000);

it("同一捕获中的批注、条目说明和测验各字段独立恢复，流式提交保留其他内容", async () => {
  const directory = mkdtempSync(join(tmpdir(), "inline-stream-"));
  const x = await fixture(directory);
  try {
    const { content, contracts } = await legacy();
    const notes = [{ id: "source", note: content, contracts, quote: "仍在" }];
    const data = {
      answerRich: content,
      answerRichContracts: contracts,
      explanationRich: content,
      explanationRichContracts: contracts,
      answer: "答案",
      offsetX: 0.000001,
      width: 1,
      caption: '数字 "1e-6" 和 1.0',
    };
    // 旧手机用指数记法，新增的契约数字不能挤占正文中原有的数值位置。
    const legacyData = json(data)
      .replace('"offsetX":0.000001', '"offsetX":1e-6')
      .replace('"width":1', '"width":1.0');
    const body = json(content),
      dict = json(contracts);
    await x.write(
      original +
        `
      INSERT INTO database_item(id,title,create_time,update_time,desc,desc_contracts) VALUES(8,'条目',1,2,${body},${dict});
      INSERT INTO vibe_learning_project(id,title,create_time,update_time,desc,desc_contracts) VALUES(9,'学习项目',1,2,${body},${dict});
      INSERT INTO vl_quiz_set(id,project_id,name,resource_ids,create_time,update_time) VALUES(81,9,'旧测验','[]',1,2);
      INSERT INTO vl_quiz_item(id,quiz_set_id,type,prompt,prompt_contracts,detail,detail_contracts,data,create_time,update_time) VALUES(91,81,'qa',${body},${dict},${body},${dict},${legacyData},1,2);
      INSERT INTO flashcard_decks(id,name,create_time,update_time) VALUES(1,'离线牌组',1,2);
      INSERT INTO flashcards(id,deck_id,type,prompt,prompt_contracts,detail,detail_contracts,data,create_time,update_time,due_time,schedule_seed,schedule_srs)
        VALUES(1,1,'qa',${body},${dict},${body},${dict},${legacyData},1,2,1,
        '{"version":1,"srs":{"learning":null,"lapses":0},"dueTime":1,"lastReviewTime":null,"reviewCount":0,"stability":null,"difficulty":null,"status":"new"}','{"lapses":0,"learning":null}');
      INSERT INTO pdfs(id,create_time,update_time,is_local,file_path,remote_url)VALUES(90,1,2,0,'','https://example.org/historical.pdf');
      INSERT INTO pdf_annotations(id,create_time,update_time,pdf_id,page_num,annotation_payload,annotation_key,notes)VALUES(92,1,2,90,1,'{"id":"old-engine"}','old-engine',${json(notes)});
      INSERT INTO ebooks(id,create_time,update_time,is_local,file_name,remote_url)VALUES(9,1,2,0,'book.epub','https://example.org/book.epub');
      INSERT INTO ebook_annotations(id,create_time,update_time,book_id,cfi,notes)VALUES(93,1,2,9,'cfi',${json(notes)});
    `
    );
    const description = "旧资料".repeat(60000);
    await x.write(insertProject([{ ...content[0], description }], contracts));
    await x.run();
    const read = (table: string, column: string) =>
      JSON.parse(x.db.prepare(`SELECT ${column} FROM ${table}`).pluck().get() as string);
    const expected = read("database_item", "desc");
    const bound = read("database_item", "desc_contracts");
    expect(inlineDocumentReferences({ content: expected, contracts: bound })).toHaveLength(3);
    expect(read("project", "desc")).toEqual([{ ...expected[0], description }]);
    expect(read("vibe_learning_project", "desc")).toEqual(expected);
    for (const table of ["pdf_annotations", "ebook_annotations"])
      expect(read(table, "notes")).toEqual([{ ...notes[0], note: expected, contracts: bound }]);
    for (const table of ["flashcards", "vl_quiz_item"]) {
      for (const field of ["prompt", "detail"]) expect(read(table, field)).toEqual(expected);
      const raw = x.db.prepare(`SELECT data FROM ${table}`).pluck().get() as string;
      expect(raw).toContain('"offsetX":1e-6');
      expect(raw).toContain('"width":1.0');
      expect(read(table, "data")).toEqual({
        ...data,
        answerRich: expected,
        answerRichContracts: bound,
        explanationRich: expected,
        explanationRichContracts: bound,
      });
    }
    expect(state(x.db)[1]).toEqual([]);
    await x.verifyReceiver();
  } finally {
    await x.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 120000);

it.each([
  "https://cdn.example.org/temporary?expires=100",
  "/private/unknown",
  "tau-resource:" + "0".repeat(64),
])(
  "有不可确认的地址时保留整批修改 %s",
  async address => {
    const directory = mkdtempSync(join(tmpdir(), "inline-blocked-"));
    const x = await fixture(directory);
    try {
      const { content, contracts } = await legacy();
      Object.assign(content[4], { src: address });
      await x.write(original + insertProject(content, contracts));
      const pending = state(x.db);
      await x.run();
      const held = await x.repair();
      expect(held).toMatchObject({ count: 1, issues: [{ table: "project", path: "src" }] });
      if (held && address.startsWith("tau-resource:")) {
        writeFileSync(join(directory, "supply.dat"), "wrong file");
        await expect(x.supply({ digest: held.digest, issue: held.issues[0] })).rejects.toThrow(
          "RESOURCE_CONFLICT"
        );
        expect(await x.repair()).toEqual(held);
      }
      expect(state(x.db)).toEqual(pending);
    } finally {
      await x.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  120000
);

it.each(['"width":2,"width":1', '"width":0.123456789012345678901', '"width":1e-3000'])(
  "旧正文存在重复键或数值转换会丢精度时不确认原批次 %s",
  async literal => {
    const dir = mkdtempSync(join(tmpdir(), "inline-number-"));
    const x = await fixture(dir);
    try {
      const { content, contracts } = await legacy();
      await x.write(
        insertProject([{ ...content[1], width: 1 }], contracts).replace('"width":1', literal)
      );
      const pending = state(x.db);
      await expect(x.run()).rejects.toThrow("无损");
      expect(state(x.db)).toEqual(pending);
    } finally {
      await x.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120000
);

it("留置期间登记本机文件不发事件，相关编辑只轮替最近副本并保留首次原文", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inline-backup-"));
  const x = await fixture(dir);
  const backups = () =>
    readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(
      name => name.includes("before-recovery-") && name.endsWith(".db")
    );
  try {
    const { content, contracts } = await legacy();
    await x.write(original);
    await x.run();
    await x.write(insertProject([{ ...content[3], src: "/private/missing.wav" }], contracts));
    const initial = state(x.db);
    await x.run();
    const held = await x.repair();
    expect(held?.count).toBe(1);
    await x.write(
      `INSERT INTO resource_local_files VALUES('${manifest.rootHash}', '/cache/private')`
    );
    await x.restart();
    const mobile = await x.open();
    await mobile.close();
    expect(await x.repair()).toEqual(held);
    expect(state(x.db)).toEqual(initial);
    const first = backups()[0];
    let latest = initial;
    for (const title of ["编辑一", "编辑二", "编辑三"]) {
      await x.write(`UPDATE project SET title='${title}' WHERE id=1`);
      latest = state(x.db);
      await x.run();
    }
    await x.restart();
    await x.run();
    expect(state(x.db)).toEqual(latest);
    const files = backups();
    expect(files).toHaveLength(2);
    expect(files).toContain(first);
    for (const name of files) {
      const copy = new Database(join(dir, name), { readonly: true });
      try {
        expect(copy.pragma("quick_check", { simple: true })).toBe("ok");
        // 仅通过完整性检查的副本仍可能因在线复制重置结构计数而拒绝下一笔捕获。
        expect(
          copy
            .prepare("SELECT schema_cookie FROM replica_capture_state WHERE id='main'")
            .pluck()
            .get()
        ).toBe(copy.pragma("schema_version", { simple: true }));
        expect(state(copy)).toEqual(name === first ? initial : latest);
      } finally {
        copy.close();
      }
    }
  } finally {
    await x.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 120000);

it("旧换源后又积压多页离线修改，末次改字仍接在原历史上", async () => {
  const directory = mkdtempSync(join(tmpdir(), "inline-queue-"));
  const x = await fixture(directory);
  try {
    const { content, contracts } = await legacy();
    await x.write(insertProject([content[3]], contracts));
    for (let i = 1; i <= 256; i++)
      await x.write("UPDATE project SET title='编辑" + i + "' WHERE id=1");
    await x.run();
    expect(x.db.prepare("SELECT title FROM project").pluck().get()).toBe("编辑256");
    expect(x.db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(0n);
    expect(x.db.prepare("SELECT count(*) FROM replica_outbox").pluck().get()).toBe(257n);
  } finally {
    await x.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 120000);

it("隔离异常和同一行的后继编辑，跨重启只发独立事务，补件失败可重试并保留远端冲突历史", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inline-hold-"));
  const x = await fixture(dir);
  const desk = await x.desktop();
  const relay = await startLocalReplicaRelay({ database: join(dir, "relay.db") });
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const desktop = new AutomaticReplicaSync(desk, provider, 1, 600000);
  let mobile: Awaited<ReturnType<typeof x.open>> | undefined,
    phone: AutomaticReplicaSync | undefined;
  const start = async () => {
    mobile = await x.open();
    phone = new AutomaticReplicaSync(mobile.endpoint, provider, 1, 600000);
    await phone.start();
  };
  const stop = async () => {
    await phone?.stop();
    await mobile?.close();
    mobile = undefined;
    phone = undefined;
  };
  const title = (db: Database.Database) =>
    db.prepare("SELECT title FROM project WHERE id=1").pluck().get();
  const description = (db: Database.Database) =>
    JSON.parse(db.prepare("SELECT desc FROM project WHERE id=1").pluck().get() as string);
  try {
    const input = await bindInlineResources([
      { type: "audio", src: url, collabId: "voice", children: [{ text: "", type: "formatted" }] },
    ]);
    await x.write(insertProject(input.content, input.contracts));
    await start();
    await desktop.start();
    await desktop.flush();
    expect(title(desk.driver.db)).toBe("旧项目");
    await stop();
    const temporary = "https://cdn.example.org/temp.mp3?expires=1";
    const body = [{ ...input.content[0], src: temporary }];
    await x.write("UPDATE project SET desc=" + json(body) + ",title='手机历史' WHERE id=1");
    await x.write(
      "INSERT INTO flashcard_decks(name,create_time,update_time)VALUES('独立牌组',1,2)"
    );
    const originals = state(x.db);
    // 水位失效时不确认候选中的任何事务。
    expect(
      await x.run(() => x.write("UPDATE project SET title='手机最新' WHERE id=1"))
    ).toMatchObject({ status: "stale" });
    const pending = state(x.db);
    await x.port.request({ action: "failConversion" });
    await expect(x.run()).rejects.toThrow("native conversion fault");
    expect(state(x.db)).toEqual(pending);
    expect(await x.repair()).toBeNull();
    await x.port.request({ action: "resumeConversion" });
    await x.run();
    const held = await x.repair();
    if (!held) throw new Error("未保留异常事务");
    expect(held.count).toBe(2);
    expect(state(x.db)[2][0]).toEqual(originals[2][0]);
    expect(JSON.stringify(held)).not.toContain(temporary);
    await x.restart();
    await start();
    await desktop.flush();
    expect(desk.driver.db.prepare("SELECT name FROM flashcard_decks").pluck().get()).toBe(
      "独立牌组"
    );
    expect(title(desk.driver.db)).toBe("旧项目");
    desk.write(db => db.exec("UPDATE project SET title='桌面同字段修改' WHERE id=1"));
    await desktop.flush();
    await phone?.flush();
    expect(title(x.db)).toBe("手机最新");
    expect(description(x.db)).toEqual(body);
    expect(x.db.prepare("SELECT count(*) FROM replica_inbox").pluck().get()).toBeGreaterThan(0n);
    await stop();
    await x.restart();
    expect(await x.repair()).toEqual(held);
    const decision = { digest: held.digest, issue: held.issues[0] };
    const file = Buffer.from("original audio file");
    writeFileSync(join(dir, "supply.dat"), file);
    const beforeSupply = state(x.db);
    await expect(x.supply({ ...decision, digest: "0".repeat(64) })).rejects.toThrow("INVALID");
    expect(state(x.db)).toEqual(beforeSupply);
    const supplied = await x.supply(decision);
    const savedManifest = JSON.parse(
      x.db
        .prepare("SELECT manifest FROM resource_blobs WHERE id=?")
        .pluck()
        .get(supplied.slice("tau-resource:".length)) as string
    );
    expect(savedManifest.chunks).toEqual([{ size: file.length, sha256: bytesHash(file) }]);
    await expect(x.supply(decision)).rejects.toThrow("INVALID");
    await x.restart();
    const beforeRetry = state(x.db);
    await x.port.request({ action: "failConversion" });
    await expect(x.run()).rejects.toThrow("native conversion fault");
    expect(state(x.db)).toEqual(beforeRetry);
    await x.port.request({ action: "resumeConversion" });
    await x.run();
    expect(await x.repair()).toBeNull();
    expect(state(x.db)[1]).toEqual([]);
    await start();
    await desktop.flush();
    await phone?.flush();
    await desktop.flush();
    expect(title(x.db)).toEqual(title(desk.driver.db));
    expect(description(x.db)[0].src).toBe(supplied);
    expect(description(x.db)).toEqual(description(desk.driver.db));
    const history = Buffer.concat(desk.frames().map(bytes => Buffer.from(bytes))).toString();
    for (const text of ["桌面同字段修改", "手机历史", "手机最新"]) expect(history).toContain(text);
    expect(history).not.toContain(temporary);
    expect(desk.backlog().invalid).toBe(false);
    const completed = state(x.db);
    await stop();
    await x.restart();
    await x.run();
    expect(state(x.db)).toEqual(completed);
  } finally {
    await stop();
    await desktop.stop();
    await relay.close();
    desk.close();
    await x.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 120000);

it("异常事务内的其他行和跨表共用原件都留在本机，隔离后新增的无关修改仍能放行", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inline-dependencies-"));
  const x = await fixture(dir);
  try {
    const { content, contracts } = await legacy();
    Object.assign(content[0], { url: "/device/only.png" });
    Object.assign(content[3], { src: "/device/voice.wav" });
    const deck = (id: number) =>
      "INSERT INTO flashcard_decks(id,name,create_time,update_time)VALUES(" +
      id +
      ",'deck-" +
      id +
      "',1,2)";
    await x.write(original + insertProject([content[0], content[3]], contracts) + ";" + deck(7));
    await x.write(
      `INSERT INTO database_item(id,title,create_time,update_time,desc,desc_contracts)VALUES(8,'依赖同一文件',1,2,${json([content[5]])},${json(contracts)})`
    );
    const pending = state(x.db);
    await x.run();
    const held = await x.repair();
    if (!held) throw new Error("异常原件未隔离");
    expect(held.count).toBe(2);
    expect(state(x.db)).toEqual(pending);
    await x.restart();
    await x.write(deck(8));
    await x.run();
    expect(await x.repair()).toEqual(held);
    expect(state(x.db)[2]).toEqual(pending[2]);
    const source = await x.open();
    try {
      const page = await source.endpoint.framesPage();
      const events = Buffer.concat(page.frames.map(bytes => Buffer.from(bytes))).toString();
      expect(events).toContain("deck-8");
      expect(events).not.toContain("deck-7");
      expect(events).not.toContain("依赖同一文件");
      expect(events).not.toContain("only.png");
    } finally {
      await source.close();
    }
    writeFileSync(join(dir, "supply.dat"), "user selected image");
    const image = await x.supply({ digest: held.digest, issue: held.issues[0] });
    await x.run();
    await x.restart();
    const second = await x.repair();
    if (!second) throw new Error("同一笔中的音频地址未处理");
    expect(second.issues).toMatchObject([{ position: 2, kind: "audio" }]);
    expect(state(x.db)[0]).toEqual(pending[0]);
    writeFileSync(join(dir, "supply.dat"), "user selected audio");
    const voice = await x.supply({ digest: second.digest, issue: second.issues[0] });
    await x.run();
    expect(await x.repair()).toBeNull();
    expect(
      JSON.parse(x.db.prepare("SELECT desc FROM project").pluck().get() as string)
    ).toMatchObject([{ url: image, previewUrl: local }, { src: voice }]);
    await x.verifyReceiver();
  } finally {
    await x.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 120000);

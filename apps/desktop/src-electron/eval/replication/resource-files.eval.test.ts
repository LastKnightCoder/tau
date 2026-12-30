// @vitest-environment node
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";
import { ReplicaStore } from "@tau/database-replication/store";
import {
  AutomaticReplicaSync,
  libraryObjectRoot,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import {
  canonicalJson,
  createUnavailableResource,
  readResourceManifest,
  readResourceMaterial,
  resourceReferenceId,
  type ReplicaCheckpoint,
  type TableDefinition,
  type TablePolicy,
} from "@tau/db-schema/replication";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { CHUNK_BYTES } from "@tau/db-schema/sync-protocol";
import { ContentPluginRegistry } from "@tau/plugins/content";
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { noteValidationPolicies } from "../../main/modules/database-replication/content-validation";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { DesktopReplicaHost } from "../../main/modules/database-replication/host";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import {
  prepareLegacyPdfAnnotations,
  prepareLegacyPdfBookmarks,
  prepareLegacyPdfSources,
} from "../../main/modules/database-replication/prepare-pdf-sources";
import { ReplicaResourceFiles } from "../../main/modules/database-replication/resource-files";
import { prepareReplicaFileSource } from "../../main/modules/database-replication/resource-source";
import { ensureMainSchema } from "../../main/modules/main-schema";
import PdfTable from "../../main/modules/tables/pdf";
import { exchange } from "./fixture";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");

import { rememberUnavailableResource } from "@tau/database-replication/main/unavailable-resources";
import { MobileReplicaResources } from "../../../../mobile/src/services/replica-resources";
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});
const config = { source: "resources", epoch: "epoch" };
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function catalogPolicies(
  catalog: readonly TableDefinition[],
  selected: readonly string[] = ["resource_blobs"]
): Record<string, TablePolicy> {
  const audit = auditMainReplicationCatalog(catalog);
  if (selected.includes("pdf_annotations"))
    return {
      ...noteValidationPolicies(catalog, false, true),
      ...Object.fromEntries(
        selected
          .filter(name => name !== "entity_identities")
          .map(name => [name, audit.policies[name]])
      ),
    };
  return Object.fromEntries(
    catalog.map(table => [
      table.name,
      selected.includes(table.name) ? audit.policies[table.name] : { scope: "local" },
    ])
  );
}
async function peer(
  path: string,
  actor: string,
  checkpoint?: ReplicaCheckpoint,
  fullReplay = false,
  selected?: readonly string[]
) {
  const db = new Database(path);
  db.exec(schema);
  const store = await ReplicaStore.open(
    new ReplicaDriver({}, db),
    { ...config, actor },
    catalogPolicies(readReplicationCatalog(db), selected),
    checkpoint,
    undefined,
    desktopReplicaCodecs,
    { eventWindow: fullReplay ? false : undefined }
  );
  cleanup.push(() => {
    if (db.open) store.close();
  });
  store.reconcile();
  return store;
}
function directory(kind: string) {
  const path = resolve(`../../output/replica-business/${kind}`, randomUUID());
  mkdirSync(path, { recursive: true });
  return path;
}

it("旧缺件描述跨端保留且不冒充空文件或就绪回执，篡改与未知队列拒绝原处覆盖", async () => {
  const path = directory("legacy-unavailable-resource"),
    db = new Database(join(path, "old.db"));
  cleanup.push(() => {
    if (db.open) db.close();
  });
  db.exec(schema);
  db.exec("INSERT INTO library_identity VALUES(1,'resources','base',NULL,1)");
  const original = "~/.editor/resources/历史缺失.png";
  const reference = rememberUnavailableResource(db, original, () => undefined),
    id = resourceReferenceId(reference);
  const raw = db
    .prepare("SELECT manifest FROM resource_blobs WHERE id=?")
    .pluck()
    .get(id) as string;
  expect(JSON.parse(raw)).toEqual(createUnavailableResource("resources", original, hash));
  expect(() => readResourceManifest(JSON.parse(raw), hash)).toThrow();
  expect(() => readResourceMaterial({ ...JSON.parse(raw), size: 0, chunks: [] }, hash)).toThrow(
    "RESOURCE_INVALID"
  );
  expect(() =>
    readResourceMaterial({ ...JSON.parse(raw), sourceId: "another-library" }, hash)
  ).toThrow("RESOURCE_INVALID");
  expect(rememberUnavailableResource(db, original, () => undefined)).toBe(reference);
  db.exec(
    "CREATE TABLE replica_legacy_queue(payload BLOB);INSERT INTO replica_legacy_queue VALUES(x'00FF80')"
  );
  const untouched = db.serialize();
  expect(() =>
    rememberUnavailableResource(db, "~/.editor/resources/another.png", () => undefined)
  ).toThrow("RESOURCE_MIGRATION_REQUIRED");
  expect(db.serialize().equals(untouched)).toBe(true);
  db.exec("DROP TABLE replica_legacy_queue");
  const store = await ReplicaStore.open(
    new ReplicaDriver({}, db),
    { ...config, actor: "left" },
    catalogPolicies(readReplicationCatalog(db)),
    undefined,
    undefined,
    desktopReplicaCodecs
  );
  cleanup.push(() => store.close());
  const remote = memoryProvider(),
    files = new ReplicaResourceFiles(store, join(path, "left"), remote.provider);
  expect(await files.transfer(reference)).toBe(true);
  await expect(files.resolve(reference)).rejects.toThrow("RESOURCE_ORIGINAL_UNAVAILABLE");
  expect(remote.reads).toEqual([]);
  expect(remote.writes).toEqual([]);
  const target = await peer(join(path, "target.db"), "right", store.checkpoint());
  expect(
    target.driver.db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(id)
  ).toBe(raw);
  const nativeCalls: string[] = [];
  const mobile = new MobileReplicaResources(
    {
      database: "library",
      configuration: {
        sourceId: config.source,
        generation: "generation",
        epoch: config.epoch,
        actor: "mobile",
        profileHash: target.profile.hash,
        tables: [...target.profile.tables.map(table => table.name), "resource_local_files"],
      },
    },
    { rows: async sql => target.driver.db.prepare(sql).all() as Record<string, unknown>[] },
    remote.provider,
    () => undefined,
    async command => {
      nativeCalls.push(command);
      throw new Error("缺件描述不能请求原生原字节");
    }
  );
  expect((await mobile.sync()).pending).toBe(0);
  expect(nativeCalls).toEqual([]);
  expect(target.driver.db.prepare("SELECT 1 FROM resource_local_files").get()).toBeUndefined();
});
function memoryProvider() {
  const objects = new Map<string, Uint8Array>(),
    reads: string[] = [],
    writes: string[] = [];
  const provider: ReplicaObjectProvider = {
    async get(name) {
      reads.push(name);
      return objects.get(name) && new Uint8Array(objects.get(name) ?? []);
    },
    async putImmutable(name, bytes) {
      writes.push(name);
      const known = objects.get(name);
      if (known && hash(known) !== hash(bytes)) throw new Error("immutable conflict");
      objects.set(name, new Uint8Array(bytes));
    },
    async list(prefix) {
      return { names: [...objects.keys()].filter(name => name.startsWith(prefix)).sort() };
    },
  };
  return { objects, reads, writes, provider };
}

it("旧 PDF 先保全原行与文件，再从原库登记；重开重试不重复归档，跨端仍能读取原字节", async () => {
  const path = directory("pdf-source-upgrade"),
    filename = join(path, "left.db"),
    db = new Database(filename);
  cleanup.push(() => {
    if (db.open) db.close();
  });
  ensureMainSchema(db);
  const source = ContentIdentityTable.establishBaseline(db).sourceId;
  const local = join(path, "旧文件.pdf"),
    bytes = Buffer.from("%PDF-1.7\n原始文件\0\xff", "utf8"),
    originalBytes = Buffer.from([0, 255, 128, 23]);
  writeFileSync(local, bytes);
  const capture = join(path, "截图.png"),
    captureBytes = Buffer.from([137, 80, 78, 71, 0, 255, 128]);
  writeFileSync(capture, captureBytes);
  db.prepare(
    "INSERT INTO pdfs(id,create_time,update_time,is_local,file_path,content,tags)VALUES(7,9007199254740993,2,1,?,?,'[]')"
  ).run(local, originalBytes);
  const files = new ReplicaResourceFiles(
    { driver: { db }, write: body => db.transaction(() => body(db))() },
    join(path, "left-files")
  );
  const input = {
    source,
    files,
    directory: join(path, "download"),
    localPath: (value: string) => (value === local || value === capture ? value : null),
    download: async () => {
      throw new Error("unexpected network");
    },
    check: () => undefined,
  };
  const page = await prepareLegacyPdfSources(db, input);
  expect(page.hasMore).toBe(false);
  const item = page.prepared[0];
  if (!item) throw new Error("PDF 没有完成资源准备");
  const saved = new RecoveryRowStore(db, source, new Set(["pdfs"])).read(item.original);
  const originals = Object.fromEntries(
    saved.header.columns.map((column, index) => [column.name, saved.values[index]])
  );
  expect(originals.create_time).toEqual({ type: "integer", value: "9007199254740993" });
  expect(originals.file_path).toEqual({ type: "text", bytes: new Uint8Array(Buffer.from(local)) });
  expect(originals.content).toEqual({ type: "blob", bytes: new Uint8Array(originalBytes) });
  expect(
    db.prepare("SELECT file_path,create_time,content FROM pdfs WHERE id=7").safeIntegers(true).get()
  ).toEqual({ file_path: item.reference, create_time: 9007199254740993n, content: originalBytes });
  expect(readFileSync(local)).toEqual(bytes);
  const catalog = await new ContentPluginRegistry().prepareElementContracts([
      { id: "tau.paragraph", elements: [{ type: "paragraph", dataVersion: 1, kind: "block" }] },
      {
        id: "tau.image",
        elements: [
          {
            type: "image",
            dataVersion: 1,
            kind: "block",
            isVoid: true,
            resources: [{ path: "url", kind: "image" }],
          },
        ],
      },
    ]),
    oldNotes = JSON.stringify([
      {
        id: "original-note",
        note: [
          { type: "paragraph", children: [{ text: "旧笔记原文", bold: true }] },
          { type: "image", url: capture, uninterpreted: capture, children: [{ text: "" }] },
        ],
      },
    ]),
    id = 9007199254740993n;
  db.prepare(
    'INSERT INTO pdf_annotations(id,create_time,update_time,pdf_id,page_num,annotation_payload,notes,area_data,color)VALUES(?,9007199254740995,2,7,0,\'{"id":"old-engine","pageIndex":0}\',?,?,?)'
  ).run(id, oldNotes, JSON.stringify({ captureUrl: capture, rect: { x: 1 } }), originalBytes);
  db.exec(
    "INSERT INTO pdf_annotations(id,create_time,update_time,pdf_id,page_num,annotation_payload,notes)VALUES(2,1,2,999,0,'{\"id\":\"orphan\"}','[]'),(3,1,2,7,0,CAST(x'FF0080' AS TEXT),'[]')"
  );
  const damagedNotes = JSON.stringify([
    { id: "damaged", note: [{ type: "paragraph", children: false }] },
  ]);
  db.prepare(
    'INSERT INTO pdf_annotations(id,create_time,update_time,pdf_id,page_num,annotation_payload,notes)VALUES(4,1,2,7,0,\'{"id":"invalid-tree"}\',?)'
  ).run(damagedNotes);
  const annotationBefore = db
      .prepare("SELECT * FROM pdf_annotations ORDER BY id")
      .safeIntegers(true)
      .all(),
    access = {
      check: input.check,
      content: (
        nodes: readonly unknown[],
        contracts?: import("@tau/db-schema/content-contracts").ContentContractDictionary
      ) => catalog.createDocument(nodes as never, contracts),
      resource: (reference: string) => prepareReplicaFileSource(reference, input),
    },
    annotationInput = { source, access };
  await expect(
    prepareLegacyPdfAnnotations(db, {
      source,
      access: {
        ...access,
        resource: async () => {
          throw new Error("fixture missing original");
        },
      },
    })
  ).rejects.toThrow("fixture missing original");
  expect(db.prepare("SELECT * FROM pdf_annotations WHERE id=?").safeIntegers(true).get(id)).toEqual(
    annotationBefore.find(row => (row as { id: bigint }).id === id)
  );
  const damagedArchive = db
      .prepare("SELECT id FROM recovery_records WHERE component_id='pdf_annotations:4'")
      .pluck()
      .get() as string,
    damagedRow = new RecoveryRowStore(db, source, new Set(["pdf_annotations"])).read(
      damagedArchive
    );
  expect(
    damagedRow.values[damagedRow.header.columns.findIndex(column => column.name === "notes")]
  ).toEqual({ type: "text", bytes: new Uint8Array(Buffer.from(damagedNotes)) });
  const archivesBefore = db
    .prepare("SELECT count(*) FROM recovery_records WHERE reason_code='legacy-pdf-annotation'")
    .pluck()
    .get();
  db.exec(
    "CREATE TEMP TRIGGER fail_annotation_prepare BEFORE UPDATE ON pdf_annotations BEGIN SELECT RAISE(ABORT,'annotation archive rollback');END"
  );
  await expect(prepareLegacyPdfAnnotations(db, annotationInput)).rejects.toThrow(
    "annotation archive rollback"
  );
  expect(
    db
      .prepare("SELECT count(*) FROM recovery_records WHERE reason_code='legacy-pdf-annotation'")
      .pluck()
      .get()
  ).toBe(archivesBefore);
  expect(
    db.prepare("SELECT annotation_key FROM pdf_annotations WHERE id=?").pluck().get(id)
  ).toBeNull();
  db.exec("DROP TRIGGER fail_annotation_prepare");
  expect(await prepareLegacyPdfAnnotations(db, annotationInput)).toEqual({
    prepared: 1,
    recovered: 0,
  });
  const annotation = db.prepare("SELECT * FROM pdf_annotations").safeIntegers(true).get() as {
      notes: string;
      area_data: string;
      annotation_key: string;
      create_time: bigint;
    },
    preparedNotes = JSON.parse(annotation.notes),
    captureReference = preparedNotes[0].note[1].url,
    originalAnnotation = db
      .prepare("SELECT id FROM recovery_records WHERE reason_code='legacy-pdf-annotation'")
      .pluck()
      .get() as string,
    archivedAnnotation = new RecoveryRowStore(db, source, new Set(["pdf_annotations"])).read(
      originalAnnotation
    );
  expect(annotation.create_time).toBe(9007199254740995n);
  expect(preparedNotes[0].note[0].children).toEqual([{ text: "旧笔记原文", bold: true }]);
  expect(preparedNotes[0].note[1].uninterpreted).toBe(capture);
  expect(preparedNotes[0].note[1].tauContract).toEqual(expect.any(String));
  expect(JSON.parse(annotation.area_data).captureUrl).toBe(captureReference);
  expect(readFileSync((await files.resolve(captureReference))!)).toEqual(captureBytes);
  const originalColumns = Object.fromEntries(
    archivedAnnotation.header.columns.map((column, index) => [
      column.name,
      archivedAnnotation.values[index],
    ])
  );
  expect(originalColumns.notes).toEqual({
    type: "text",
    bytes: new Uint8Array(Buffer.from(oldNotes)),
  });
  expect(originalColumns.color).toEqual({ type: "blob", bytes: new Uint8Array(originalBytes) });
  expect(await prepareLegacyPdfAnnotations(db, annotationInput)).toEqual({
    prepared: 0,
    recovered: 0,
  });
  expect(db.prepare("SELECT * FROM pdf_annotations").safeIntegers(true).get()).toEqual(annotation);
  expect(await files.transfer(item.reference)).toBe(false);
  const bookmark =
    '{"title":"legacy","target":{"type":"destination","destination":{"pageIndex":0,"view":[]}},"children":[],"legacy":{"uninterpreted":true}}';
  db.prepare("INSERT INTO pdf_bookmarks VALUES(10,1,2,7,?)").run(bookmark);
  db.exec(
    "INSERT INTO pdf_bookmarks VALUES(11,3,4,999,'{\"title\":\"orphan\"}'),(12,5,6,7,CAST(x'FF0080' AS TEXT));CREATE TEMP TRIGGER fail_bookmark_prepare BEFORE DELETE ON pdf_bookmarks BEGIN SELECT RAISE(ABORT,'bookmark archive rollback');END"
  );
  const bookmarksBefore = db
      .prepare("SELECT id,CAST(bookmark_payload AS BLOB) AS payload FROM pdf_bookmarks ORDER BY id")
      .all(),
    archiveCount = db.prepare("SELECT count(*) FROM recovery_records").pluck().get();
  expect(() => prepareLegacyPdfBookmarks(db, input)).toThrow("bookmark archive rollback");
  expect(
    db
      .prepare("SELECT id,CAST(bookmark_payload AS BLOB) AS payload FROM pdf_bookmarks ORDER BY id")
      .all()
  ).toEqual(bookmarksBefore);
  expect(db.prepare("SELECT count(*) FROM recovery_records").pluck().get()).toBe(archiveCount);
  db.exec("DROP TRIGGER fail_bookmark_prepare");
  const orphan = prepareLegacyPdfBookmarks(db, { ...input, limit: 1 }),
    damaged = prepareLegacyPdfBookmarks(db, { ...input, limit: 1 });
  expect(orphan.hasMore).toBe(true);
  expect(damaged.hasMore).toBe(false);
  expect(prepareLegacyPdfBookmarks(db, input)).toEqual({ recovered: [], hasMore: false });
  const bookmarkArchive = new RecoveryRowStore(db, source, new Set(["pdf_bookmarks"])),
    recoveredBookmarks = [...orphan.recovered, ...damaged.recovered].map(id => ({
      id,
      original: bookmarkArchive.read(id),
    }));
  expect(recoveredBookmarks.map(row => row.original.header.reason)).toEqual([
    "orphan-pdf-bookmark",
    "invalid-pdf-bookmark",
  ]);
  const raw = recoveredBookmarks[1].original;
  expect(
    raw.values[raw.header.columns.findIndex(column => column.name === "bookmark_payload")]
  ).toEqual({ type: "text", bytes: Uint8Array.of(255, 0, 128) });
  expect(db.prepare("SELECT bookmark_payload FROM pdf_bookmarks").pluck().all()).toEqual([
    bookmark,
  ]);
  db.close();
  const reopened = new Database(filename);
  try {
    expect(
      await prepareLegacyPdfSources(reopened, {
        ...input,
        files: new ReplicaResourceFiles(
          { driver: { db: reopened }, write: body => reopened.transaction(() => body(reopened))() },
          join(path, "left-files")
        ),
      })
    ).toEqual({ prepared: [], unavailable: [], hasMore: false });
  } finally {
    reopened.close();
  }
  const selected = [
      "library_identity",
      "entity_identities",
      "resource_blobs",
      "pdfs",
      "pdf_bookmarks",
      "pdf_annotations",
      "recovery_records",
      "recovery_record_parts",
    ],
    left = await peer(filename, "left", undefined, false, selected),
    right = await peer(join(path, "right.db"), "right", left.checkpoint(), false, selected),
    remote = memoryProvider(),
    sender = new ReplicaResourceFiles(left, join(path, "left-files"), remote.provider),
    receiver = new ReplicaResourceFiles(right, join(path, "right-files"), remote.provider);
  const pendingLibrary = right.driver.readTables(() => PdfTable.getPdfLibrary(right.driver.db));
  expect(pendingLibrary.tables).toEqual(
    expect.arrayContaining(["main.pdfs", "main.resource_local_files"])
  );
  expect(pendingLibrary.value.find(pdf => pdf.filePath === item.reference)).toMatchObject({
    fileMissing: false,
    filePending: true,
  });
  await sender.transfer(item.reference);
  await sender.transfer(captureReference);
  expect(await receiver.transfer(item.reference)).toBe(true);
  expect(
    PdfTable.getPdfLibrary(right.driver.db).find(pdf => pdf.filePath === item.reference)
  ).toMatchObject({ fileMissing: false, filePending: false });
  const resolved = await receiver.resolve(item.reference);
  if (!resolved) throw new Error("接收端 PDF 原件未就绪");
  expect(readFileSync(resolved)).toEqual(bytes);
  const pdfAt = (store: ReplicaStore) => {
    const pdf = PdfTable.getPdfLibrary(store.driver.db).find(
      row => row.filePath === item.reference
    );
    if (!pdf) throw new Error("原件的当前PDF拥有者缺失");
    return pdf;
  };
  const counts = [
    [left, 12],
    [right, 7],
  ] as const;
  for (const [store, count] of counts) {
    const pdf = pdfAt(store);
    const frames = store.frames();
    store.write(db =>
      PdfTable.saveThumbnail(db, pdf.id, new Uint8Array([1]), count, {
        filePath: pdf.filePath,
        isLocal: pdf.isLocal,
        remoteUrl: pdf.remoteUrl || "",
      })
    );
    expect(store.frames()).toEqual(frames);
  }
  left.write(db =>
    db.prepare("UPDATE pdfs SET category='跨端元信息' WHERE id=?").run(pdfAt(left).id)
  );
  for (const frame of left.frames()) expect(await right.receive(frame)).toBe("known");
  right.reconcile();
  expect(pdfAt(right).category).toBe("跨端元信息");
  expect(Number(pdfAt(left).pageCount)).toBe(12);
  expect(Number(pdfAt(right).pageCount)).toBe(7);
  expect(await receiver.transfer(captureReference)).toBe(true);
  expect(readFileSync((await receiver.resolve(captureReference))!)).toEqual(captureBytes);
  expect(
    new RecoveryRowStore(right.driver.db, source, new Set(["pdf_annotations"])).read(
      originalAnnotation
    )
  ).toEqual(archivedAnnotation);
  const receivedAnnotation = right.driver.db
    .prepare("SELECT notes,annotation_key FROM pdf_annotations")
    .get() as { notes: string; annotation_key: string };
  expect(JSON.parse(receivedAnnotation.notes)).toEqual(preparedNotes);
  expect(receivedAnnotation.annotation_key).toBe(annotation.annotation_key);
  expect(
    new RecoveryRowStore(right.driver.db, source, new Set(["pdfs"])).read(item.original)
  ).toEqual(saved);
  expect(right.driver.db.prepare("SELECT file_path FROM pdfs").pluck().all()).toEqual([
    item.reference,
  ]);
  expect(
    right.driver.db.prepare("SELECT bookmark_payload FROM pdf_bookmarks").pluck().all()
  ).toEqual([bookmark]);
  for (const row of recoveredBookmarks)
    expect(
      new RecoveryRowStore(right.driver.db, source, new Set(["pdf_bookmarks"])).read(row.id)
    ).toEqual(row.original);
});

it("旧 PDF 下载、并发改写和业务提交失败保留原行，未知未确认队列拒绝迁移，修复后可原处重试", async () => {
  const path = directory("pdf-source-retry"),
    db = new Database(join(path, "main.db"));
  cleanup.push(() => {
    if (db.open) db.close();
  });
  ensureMainSchema(db);
  const source = ContentIdentityTable.establishBaseline(db).sourceId;
  db.exec(
    "INSERT INTO pdfs(id,create_time,update_time,is_local,file_path,remote_url,tags)VALUES(3,1,2,1,'https://example.test/snapshot.pdf','https://example.test/original.pdf','[]')"
  );
  const before = db.prepare("SELECT * FROM pdfs").get(),
    files = new ReplicaResourceFiles(
      { driver: { db }, write: body => db.transaction(() => body(db))() },
      join(path, "files")
    ),
    input = {
      source,
      files,
      directory: join(path, "download"),
      localPath: () => null,
      check: () => undefined,
      download: async () => new Response("incomplete", { headers: { "content-length": "100" } }),
    };
  await expect(prepareLegacyPdfSources(db, input)).rejects.toThrow("未完整下载");
  expect(db.prepare("SELECT * FROM pdfs").get()).toEqual(before);
  expect(db.prepare("SELECT count(*) FROM recovery_records").pluck().get()).toBe(0);
  expect(readdirSync(input.directory)).toEqual([]);
  input.download = async () => {
    db.exec("UPDATE pdfs SET category='concurrent' WHERE id=3");
    return new Response("current bytes");
  };
  await expect(prepareLegacyPdfSources(db, input)).rejects.toThrow("原行已变化");
  expect(db.prepare("SELECT file_path FROM pdfs").pluck().get()).toBe(
    "https://example.test/snapshot.pdf"
  );
  input.download = async () => new Response("current bytes");
  db.exec(
    "CREATE TEMP TRIGGER fail_pdf_source BEFORE UPDATE OF file_path ON pdfs BEGIN SELECT RAISE(ABORT,'pdf source commit failed'); END"
  );
  await expect(prepareLegacyPdfSources(db, input)).rejects.toThrow("pdf source commit failed");
  expect(db.prepare("SELECT count(*) FROM recovery_records").pluck().get()).toBe(0);
  expect(db.prepare("SELECT file_path FROM pdfs").pluck().get()).toBe(
    "https://example.test/snapshot.pdf"
  );
  db.exec("DROP TRIGGER fail_pdf_source");
  const ready = await prepareLegacyPdfSources(db, input);
  expect(ready.prepared.map(row => row.id)).toEqual(["3"]);
  expect(db.prepare("SELECT remote_url,category FROM pdfs").get()).toEqual({
    remote_url: "https://example.test/original.pdf",
    category: "concurrent",
  });
  db.exec(
    "INSERT INTO pdfs(id,create_time,update_time,is_local,remote_url,tags)VALUES(4,1,2,0,'https://example.test/second.pdf','[]'); CREATE TABLE replica_unknown_queue(payload BLOB); INSERT INTO replica_unknown_queue VALUES(x'00FF80')"
  );
  const queued = db.prepare("SELECT * FROM pdfs ORDER BY id").all();
  await expect(prepareLegacyPdfSources(db, input)).rejects.toThrow("显式迁移");
  expect(db.prepare("SELECT payload FROM replica_unknown_queue").pluck().get()).toEqual(
    Buffer.from([0, 255, 128])
  );
  expect(db.prepare("SELECT * FROM pdfs ORDER BY id").all()).toEqual(queued);
});

it("分片上传中断、坏片与晚到补片后从原文件继续，只有完整校验后才报告可用", async () => {
  const path = directory("resource-files-recovery"),
    remote = memoryProvider(),
    left = await peer(join(path, "left.db"), "left"),
    right = await peer(join(path, "right.db"), "right", left.checkpoint());
  const input = join(path, "input.bin"),
    bytes = Buffer.concat([
      Buffer.alloc(CHUNK_BYTES, 11),
      Buffer.alloc(CHUNK_BYTES, 22),
      Buffer.alloc(257, 33),
    ]);
  writeFileSync(input, bytes);
  const source = new ReplicaResourceFiles(left, join(path, "left-files"), remote.provider),
    reference = await source.importFile(input);
  const before = left.frames();
  expect(await source.importFile(input)).toBe(reference);
  expect(left.frames()).toEqual(before);
  const durable = () =>
    [
      "replica_rows",
      "replica_events",
      "replica_outbox",
      "resource_blobs",
      "resource_local_files",
    ].map(table => left.driver.db.prepare(`SELECT * FROM ${table}`).all());
  const unchanged = durable();
  for (let read = 0; read < 3; read++) {
    const resolved = await source.resolve(reference);
    if (!resolved) throw new Error("已保全原件没有就绪");
    expect(hash(readFileSync(resolved))).toBe(hash(bytes));
  }
  expect(durable()).toEqual(unchanged);
  await exchange(left, right, true);
  const id = resourceReferenceId(reference),
    manifest = JSON.parse(
      String(
        right.driver.db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(id)
      )
    );
  expect(right.driver.db.prepare("SELECT count(*) FROM resource_local_files").pluck().get()).toBe(
    0n
  );
  const put = remote.provider.putImmutable;
  let fail = true;
  remote.provider.putImmutable = async (name, data) => {
    if (name.includes(manifest.chunks[1].sha256) && fail) throw new Error("upload interrupted");
    return put(name, data);
  };
  await expect(source.transfer(reference)).rejects.toThrow("upload interrupted");
  let receiver = new ReplicaResourceFiles(right, join(path, "right-files"), remote.provider);
  expect(await receiver.transfer(reference)).toBe(false);
  expect(await receiver.resolve(reference, undefined, false)).toBeUndefined();
  const retained = join(path, "right-files", "chunks", `${manifest.chunks[0].sha256}.part`);
  expect(hash(readFileSync(retained))).toBe(hash(bytes.subarray(0, CHUNK_BYTES)));
  const chunkTwo = `${libraryObjectRoot(config.source, config.epoch)}resources/chunks/${manifest.chunks[1].sha256}.bin`;
  remote.objects.set(chunkTwo, new Uint8Array(CHUNK_BYTES).fill(44));
  receiver = new ReplicaResourceFiles(right, join(path, "right-files"), remote.provider);
  await expect(receiver.transfer(reference)).rejects.toThrow("校验失败");
  expect(await receiver.resolve(reference, undefined, false)).toBeUndefined();
  remote.objects.delete(chunkTwo);
  fail = false;
  await source.transfer(reference);
  const firstReads = remote.reads.filter(name => name.includes(manifest.chunks[0].sha256)).length;
  expect(await receiver.transfer(reference)).toBe(true);
  expect(remote.reads.filter(name => name.includes(manifest.chunks[0].sha256)).length).toBe(
    firstReads
  );
  const restored = await receiver.resolve(reference);
  if (!restored) throw new Error("资源仍未就绪");
  expect(hash(readFileSync(restored))).toBe(hash(bytes));
  writeFileSync(restored, Buffer.alloc(bytes.length, 55));
  expect(await receiver.resolve(reference, undefined, false)).toBeUndefined();
  expect(await receiver.transfer(reference)).toBe(true);
  expect(hash(readFileSync(restored))).toBe(hash(bytes));
  expect(canonicalJson(left.logicalRows())).toBe(canonicalJson(right.logicalRows()));
  expect(right.driver.db.pragma("integrity_check", { simple: true })).toBe("ok");
  expect(right.driver.db.pragma("foreign_key_check")).toEqual([]);
  writeFileSync(
    join(path, "summary.json"),
    JSON.stringify(
      {
        path,
        sourceBytes: bytes.length,
        reference,
        fragments: 3,
        resumedFromVerifiedChunk: true,
        damagedChunkRejected: true,
        damagedFileRepaired: true,
        fullObjectiveComplete: false,
      },
      null,
      2
    )
  );
});

it("来源清单提交失败或资料库取消时不产生半份资源，空文件与元数据伪造也保持契约", async () => {
  const path = directory("resource-files-transaction"),
    remote = memoryProvider(),
    store = await peer(join(path, "main.db"), "left"),
    files = new ReplicaResourceFiles(store, join(path, "files"), remote.provider),
    input = join(path, "input.bin");
  writeFileSync(input, Buffer.from("原始资源"));
  store.driver.db.exec(
    "CREATE TEMP TRIGGER fail_resource BEFORE INSERT ON resource_blobs BEGIN SELECT RAISE(ABORT,'resource commit interrupted');END"
  );
  await expect(files.importFile(input)).rejects.toThrow("resource commit interrupted");
  expect(store.driver.db.prepare("SELECT count(*) FROM resource_blobs").pluck().get()).toBe(0n);
  expect(store.frames()).toEqual([]);
  store.driver.db.exec("DROP TRIGGER fail_resource");
  let canceled = false;
  await expect(
    files.importFile(input, () => {
      if (canceled) throw new Error("scope canceled");
      canceled = true;
    })
  ).rejects.toThrow("scope canceled");
  expect(store.frames()).toEqual([]);
  const reference = await files.importFile(input),
    id = resourceReferenceId(reference),
    before = canonicalJson(store.logicalRows());
  expect(() =>
    store.write(db =>
      db
        .prepare("UPDATE resource_blobs SET manifest=json_set(manifest,'$.size',99) WHERE id=?")
        .run(id)
    )
  ).toThrow();
  expect(canonicalJson(store.logicalRows())).toBe(before);
  const forged = JSON.parse(
    String(
      store.driver.db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(id)
    )
  );
  forged.rootHash = "0".repeat(64);
  expect(() =>
    store.write(db =>
      db
        .prepare("INSERT INTO resource_blobs VALUES(?,?)")
        .run(forged.rootHash, JSON.stringify(forged))
    )
  ).toThrow("清单");
  expect(canonicalJson(store.logicalRows())).toBe(before);
  expect(() =>
    store.write(db => db.prepare("DELETE FROM resource_blobs WHERE id=?").run(id))
  ).toThrow();
  writeFileSync(input, Buffer.alloc(0));
  const empty = await files.importFile(input);
  expect(empty).not.toBe(reference);
  expect(await files.transfer(empty)).toBe(true);
  const resolved = await files.resolve(empty);
  if (!resolved) throw new Error("空文件没有就绪");
  expect(statSync(resolved).size).toBe(0);
});

it("从旧布局补清单时同名原件迟到且内容冲突，不能覆盖来件或登记清单", async () => {
  const path = directory("resource-recovery-conflict");
  const seed = new ReplicaResourceFiles(
    await peer(join(path, "seed.db"), "seed"),
    join(path, "seed")
  );
  const original = Buffer.from("original");
  const source = join(path, "source.bin");
  writeFileSync(source, original);
  const id = resourceReferenceId(await seed.importFile(source));
  const store = await peer(join(path, "target.db"), "target");
  const files = new ReplicaResourceFiles(store, path);
  const flat = join(path, `tau-blob-${id}.bin`);
  const blob = join(path, "blobs", `${id}.bin`);
  const conflict = Buffer.from("conflict");
  writeFileSync(flat, original);
  let arrived = false;
  const check = () => {
    if (arrived || !existsSync(join(path, "chunks", `${hash(original)}.part`))) return;
    writeFileSync(blob, conflict, { flag: "wx" });
    arrived = true;
  };
  await expect(files.importFile(flat, check, id)).rejects.toThrow();
  expect(arrived).toBe(true);
  expect(readFileSync(blob)).toEqual(conflict);
  expect(readFileSync(flat)).toEqual(original);
  expect(store.driver.db.prepare("SELECT id FROM resource_blobs").all()).toEqual([]);
});

it("正式宿主通过实际 HTTP 自动同步清单与文件，重开从同一资源身份恢复并保留原连接", async () => {
  const path = directory("resource-host-http"),
    relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const sender = new DesktopReplicaHost(() => undefined),
    receiver = new DesktopReplicaHost(() => undefined);
  cleanup.push(() => sender.close("library"));
  cleanup.push(() => receiver.close("library"));
  const sourceDb = new Database(join(path, "sender.db"));
  sourceDb.exec(schema);
  const targetDb = new Database(join(path, "receiver.db"));
  targetDb.exec(schema);
  const sourceIdentity = randomUUID(),
    targetIdentity = randomUUID();
  sourceDb.function("resource_connection_identity", () => sourceIdentity);
  targetDb.function("resource_connection_identity", () => targetIdentity);
  const registration = (actor: string) => ({
    configuration: { ...config, actor },
    schemaRevision: 1,
    join: false,
    provider: async () => new LoopbackReplicaProvider(relay.url, relay.token),
    policies: catalogPolicies,
    resourceDirectory: join(path, `${actor}-files`),
  });
  // 设备只接收过覆盖同步，未打开过原件就成为增量来源。
  const legacy = new Database(":memory:");
  legacy.exec(schema);
  const incoming = join(path, "incoming.pdf");
  writeFileSync(incoming, "%PDF-1.7\n来自覆盖同步的原件");
  const seed = new ReplicaResourceFiles(
    { driver: { db: legacy }, write: body => legacy.transaction(() => body(legacy))() },
    join(path, "previous-files")
  );
  const previous = await seed.importFile(incoming);
  const id = resourceReferenceId(previous);
  const manifest = legacy.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(id);
  legacy.close();
  sourceDb.prepare("INSERT INTO resource_blobs VALUES(?,?)").run(id, manifest);
  const dir = registration("sender").resourceDirectory;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "tau-blob-" + id + ".bin"), readFileSync(incoming));
  sender.register("library", registration("sender"));
  receiver.register("library", registration("receiver"));
  const sourceConnection = await sender.open("library", sourceDb, {
    databaseName: "library",
    connectionId: "source-original",
  });
  await sender.start("library");
  // 目标通过正式共同检查点加入，不能把独立新库按表名拼接。
  receiver.register("library", { ...registration("receiver"), join: true });
  const targetConnection = await receiver.open("library", targetDb, {
    databaseName: "library",
    connectionId: "target-original",
  });
  await receiver.start("library");
  const input = join(path, "business.bin");
  writeFileSync(input, Buffer.from("HTTP实际资源".repeat(8192)));
  const reference = await sender.importResource("library", input);
  await sender.syncNow("library");
  await receiver.syncNow("library");
  await vi.waitFor(
    async () => {
      expect(await receiver.resolveResource("library", reference)).toBeDefined();
    },
    { timeout: 20000, interval: 50 }
  );
  const output = await receiver.resolveResource("library", reference);
  if (!output) throw new Error("HTTP资源缺失");
  // 暂停时打开尚未下载的 PDF 曾把已关闭会话的 AbortError 透传给阅读器。
  await receiver.pause("library");
  expect(await receiver.resolveResource("library", reference)).toBe(output);
  await expect(receiver.resolveResource("library", previous)).rejects.toThrow(
    /REPLICA_REGISTRATION_PAUSED/
  );
  expect(receiver.status("library").phase).toBe("stopped");
  await receiver.start("library");
  const received = await receiver.resolveResource("library", previous);
  if (!received) throw new Error("增量同步遗漏了从未打开的覆盖同步原件");
  expect(readFileSync(received)).toEqual(readFileSync(incoming));
  expect(hash(readFileSync(output))).toBe(hash(readFileSync(input)));
  expect(sourceConnection.prepare("SELECT resource_connection_identity()").pluck().get()).toBe(
    sourceIdentity
  );
  expect(targetConnection.prepare("SELECT resource_connection_identity()").pluck().get()).toBe(
    targetIdentity
  );
  await receiver.close("library");
  const reopened = new Database(join(path, "receiver.db"));
  reopened.exec(schema);
  await receiver.open("library", reopened, {
    databaseName: "library",
    connectionId: "target-reopened",
  });
  await receiver.start("library");
  expect(await receiver.resolveResource("library", reference)).toBe(output);
  writeFileSync(
    join(path, "summary.json"),
    JSON.stringify(
      {
        path,
        reference,
        actualHttp: true,
        productionHost: true,
        reopened: true,
        sourcePathAbsentFromWire: true,
        fullObjectiveComplete: false,
      },
      null,
      2
    )
  );
  writeFileSync(
    "../../output/replica-business/resource-host-http-latest.json",
    JSON.stringify({ path, reference }, null, 2)
  );
}, 60000);

it.runIf(Boolean(process.env.TAU_REPLICA_RESOURCE_SOURCE))(
  "真实本机资源只读导入，经三端 HTTP 传输和重开后逐字节一致",
  async () => {
    const source = process.env.TAU_REPLICA_RESOURCE_SOURCE;
    if (!source) throw new Error("缺少只读资源目录");
    const path = directory("resource-files-business"),
      relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
    cleanup.push(() => relay.close());
    const left = await peer(join(path, "left.db"), "left"),
      right = await peer(join(path, "right.db"), "right", left.checkpoint()),
      third = await peer(join(path, "third.db"), "third", left.checkpoint());
    const provider = new LoopbackReplicaProvider(relay.url, relay.token),
      files = new ReplicaResourceFiles(left, join(path, "left-files"), provider);
    const sample = readdirSync(source)
      .map(name => join(source, name))
      .filter(
        file =>
          statSync(file).isFile() &&
          statSync(file).size > 0 &&
          statSync(file).size <= 32 * 1024 * 1024
      )
      .sort((a, b) => statSync(b).size - statSync(a).size)
      .slice(0, 8);
    expect(sample.length).toBeGreaterThan(0);
    const records: { reference: string; hash: string; size: number }[] = [];
    for (const input of sample) {
      const originalHash = hash(readFileSync(input)),
        reference = await files.importFile(input);
      expect(hash(readFileSync(input))).toBe(originalHash);
      records.push({ reference, hash: originalHash, size: statSync(input).size });
    }
    const syncs = [left, right, third].map((store, at) => {
      const resources = new ReplicaResourceFiles(
        store,
        join(path, `${["left", "right", "third"][at]}-files`),
        new LoopbackReplicaProvider(relay.url, relay.token)
      );
      const sync = new AutomaticReplicaSync(
        store,
        new LoopbackReplicaProvider(relay.url, relay.token),
        1,
        60000,
        check => resources.sync(check, 16)
      );
      cleanup.push(() => sync.stop());
      return { sync, resources };
    });
    for (const { sync } of syncs) await sync.start();
    for (const { sync } of syncs) await sync.flush();
    for (const { resources } of syncs)
      for (const expected of records) {
        const local = await resources.resolve(expected.reference);
        if (!local) throw new Error("实际资源未就绪");
        expect(hash(readFileSync(local))).toBe(expected.hash);
      }
    for (const { sync } of syncs) await sync.stop();
    right.close();
    const reopened = await peer(join(path, "right.db"), "right");
    const restoredFiles = new ReplicaResourceFiles(reopened, join(path, "right-files"), provider);
    for (const expected of records) {
      const local = await restoredFiles.resolve(expected.reference);
      if (!local) throw new Error("重开后的实际资源未就绪");
      expect(hash(readFileSync(local))).toBe(expected.hash);
    }
    for (const store of [left, reopened, third]) {
      expect(canonicalJson(store.logicalRows())).toBe(canonicalJson(left.logicalRows()));
      expect(store.driver.db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(store.driver.db.pragma("foreign_key_check")).toEqual([]);
    }
    for (const input of sample)
      expect(hash(readFileSync(input))).toBe(records[sample.indexOf(input)]?.hash);
    const report = {
      path,
      resources: records,
      files: records.length,
      bytes: records.reduce((sum, item) => sum + item.size, 0),
      peers: 3,
      actualHttp: true,
      sourceUnchanged: true,
      fullObjectiveComplete: false,
    };
    writeFileSync(join(path, "summary.json"), JSON.stringify(report, null, 2));
    writeFileSync(
      "../../output/replica-business/resource-files-business-latest.json",
      JSON.stringify(report, null, 2)
    );
  },
  180000
);

it.runIf(process.env.TAU_RESOURCE_FILES_STRESS === "1")(
  "多端资源分片复用在迟到、坏片、清单回滚与重开后收敛且独立附件继续",
  async () => {
    const path = directory("resource-files-pressure"),
      relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
    cleanup.push(() => relay.close());
    const provider = new LoopbackReplicaProvider(relay.url, relay.token),
      left = await peer(join(path, "left.db"), "left"),
      checkpoint = left.checkpoint();
    let right = await peer(join(path, "right.db"), "right", checkpoint);
    const third = await peer(join(path, "third.db"), "third", checkpoint),
      oracle = await peer(join(path, "oracle.db"), "oracle", checkpoint, true);
    const source = new ReplicaResourceFiles(left, join(path, "left-files"), provider),
      records: { reference: string; hash: string; size: number }[] = [];
    const common = Buffer.alloc(CHUNK_BYTES, 73);
    let sourceRollbacks = 0;
    for (let at = 0; at < 24; at++) {
      const input = join(path, "input.bin"),
        bytes = Buffer.concat([common, Buffer.alloc(1024 + at, at)]);
      writeFileSync(input, bytes);
      if (at % 6 === 0) {
        left.driver.db.exec(
          "CREATE TEMP TRIGGER fail_resource BEFORE INSERT ON resource_blobs BEGIN SELECT RAISE(ABORT,'pressure import rollback');END"
        );
        await expect(source.importFile(input)).rejects.toThrow("pressure import rollback");
        left.driver.db.exec("DROP TRIGGER fail_resource");
        sourceRollbacks++;
      }
      records.push({
        reference: await source.importFile(input),
        hash: hash(bytes),
        size: bytes.length,
      });
    }
    await exchange(left, right, true);
    await exchange(left, third, true);
    await exchange(left, oracle, true);
    for (const record of records) expect(await source.transfer(record.reference)).toBe(true);
    const delayed = new Set<string>(),
      corrupt = new Set<string>(),
      reads: string[] = [];
    for (const [at, record] of records.entries()) {
      const manifest = JSON.parse(
        String(
          left.driver.db
            .prepare("SELECT manifest FROM resource_blobs WHERE id=?")
            .pluck()
            .get(resourceReferenceId(record.reference))
        )
      );
      if (at % 6 === 0) delayed.add(manifest.chunks[1].sha256);
      if (at % 6 === 1) corrupt.add(manifest.chunks[1].sha256);
    }
    const uploads: string[] = [];
    const put = provider.putImmutable.bind(provider);
    provider.putImmutable = async (name, bytes) => {
      uploads.push(name);
      return put(name, bytes);
    };
    const faultedProvider: ReplicaObjectProvider = {
      ...provider,
      get: async name => {
        reads.push(name);
        const key = name.slice(name.lastIndexOf("/") + 1, -4);
        if (delayed.has(key)) return;
        if (corrupt.has(key)) return new Uint8Array([0, 1, 2]);
        return provider.get(name);
      },
      putImmutable: provider.putImmutable.bind(provider),
      list: provider.list.bind(provider),
    };
    let receiving = new ReplicaResourceFiles(right, join(path, "right-files"), faultedProvider),
      bad = 0,
      waiting = 0,
      ready = 0;
    for (const record of records) {
      try {
        if (await receiving.transfer(record.reference)) ready++;
        else waiting++;
      } catch (error) {
        expect(String(error)).toContain("校验失败");
        bad++;
      }
    }
    expect(ready).toBe(16);
    expect(waiting).toBe(4);
    expect(bad).toBe(4);
    expect(right.driver.db.prepare("SELECT count(*) FROM resource_local_files").pluck().get()).toBe(
      16n
    );
    expect(uploads).toEqual([]);
    right.close();
    right = await peer(join(path, "right.db"), "right");
    delayed.clear();
    corrupt.clear();
    receiving = new ReplicaResourceFiles(right, join(path, "right-files"), faultedProvider);
    // 新连接重新核实提供方可见性，随后复用同一份共享片见证；冷恢复仍不得 PUT。
    expect(await receiving.transfer(records[0]!.reference)).toBe(true);
    const commonReads = reads.filter(name => name.includes(hash(common))).length;
    const thirdFiles = new ReplicaResourceFiles(third, join(path, "third-files"), provider);
    for (const record of records) {
      expect(await receiving.transfer(record.reference)).toBe(true);
      expect(await thirdFiles.transfer(record.reference)).toBe(true);
      for (const files of [receiving, thirdFiles]) {
        const local = await files.resolve(record.reference);
        if (!local) throw new Error("压力附件未就绪");
        expect(hash(readFileSync(local))).toBe(record.hash);
      }
    }
    expect(reads.filter(name => name.includes(hash(common))).length).toBe(commonReads);
    let progress = await receiving.sync(() => undefined, 4);
    for (let page = 1; page < Math.ceil(records.length / 4); page++)
      progress = await receiving.sync(() => undefined, 4);
    expect(progress.pending).toBe(0);
    expect((await receiving.sync(() => undefined, 4)).pending).toBe(0);
    expect(uploads).toEqual([]);
    for (const store of [left, right, third, oracle]) {
      expect(canonicalJson(store.logicalRows())).toBe(canonicalJson(oracle.logicalRows()));
      expect(store.outcomes().every(outcome => outcome.status === "applied")).toBe(true);
      expect(store.driver.db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(store.driver.db.pragma("foreign_key_check")).toEqual([]);
    }
    const report = {
      path,
      records,
      files: records.length,
      totalLogicalBytes: records.reduce((sum, record) => sum + record.size, 0),
      sourceRollbacks,
      delayedChunks: 4,
      corruptChunks: 4,
      independentFilesCompleted: 16,
      reopened: true,
      commonChunkReusedAfterReopen: true,
      coldReopenPutRequests: uploads.length,
      peers: 3,
      completeReplayOracle: true,
      fullObjectiveComplete: false,
    };
    writeFileSync(join(path, "summary.json"), JSON.stringify(report, null, 2));
    writeFileSync(
      "../../output/replica-business/resource-files-pressure-latest.json",
      JSON.stringify(report, null, 2)
    );
  },
  240000
);

it.runIf(Boolean(process.env.TAU_REPLICA_BUSINESS_SOURCE))(
  "真实旧库添加资源与历史清单时原正文和历史保全，升级中断后原复制队列能完整重试",
  async () => {
    const sourceFile = process.env.TAU_REPLICA_BUSINESS_SOURCE;
    if (!sourceFile) throw new Error("缺少只读资料来源");
    const path = directory("resource-schema-business"),
      source = new Database(sourceFile, { readonly: true, fileMustExist: true });
    const before = source
        .prepare(
          "SELECT id,create_time,update_time,content,count,ref_count FROM contents ORDER BY id"
        )
        .all(),
      sourceHash = hash(readFileSync(sourceFile));
    try {
      await source.backup(join(path, "main.db"));
    } finally {
      source.close();
    }
    const db = new Database(join(path, "main.db"));
    cleanup.push(() => {
      db.close();
    });
    ensureMainSchema(db);
    expect(
      db
        .prepare(
          "SELECT id,create_time,update_time,content,count,ref_count FROM contents ORDER BY id"
        )
        .all()
    ).toEqual(before);
    db.exec(`INSERT INTO content_history_versions(id,document_id,sequence,version_key,checkpoint,metadata,state)
      SELECT json_array(document_id,'base:upgrade-probe'),document_id,COALESCE((SELECT MAX(sequence)+1 FROM content_history_versions v WHERE v.document_id=d.document_id),0),'base:upgrade-probe',1,'{"kind":"baseline","operationId":"upgrade-probe"}',x'0102FF'
      FROM content_documents d ORDER BY content_id LIMIT 1`);
    const archive = () => db.prepare("SELECT * FROM content_history_versions ORDER BY id").all(),
      archived = archive();
    expect(archived.length).toBeGreaterThan(0);
    db.exec(
      "DROP TABLE content_history_resources;DROP TABLE resource_local_files;DROP TABLE resource_blobs;DELETE FROM schema_meta WHERE key='main_schema_hash';INSERT INTO replica_state VALUES('main','source','epoch','profile','actor',1,1,1,x'CAFE',x'BEEF');INSERT INTO replica_events(id,actor,sequence,lamport,payload)VALUES('actor#1','actor',1,1,x'00FF');INSERT INTO replica_outbox VALUES('actor#1');CREATE TEMP TRIGGER resource_schema_fail BEFORE INSERT ON schema_meta WHEN NEW.key='main_schema_hash' BEGIN SELECT RAISE(ABORT,'resource schema interrupted');END;"
    );
    expect(() => ensureMainSchema(db)).toThrow("resource schema interrupted");
    expect(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='resource_blobs'").get()
    ).toBeUndefined();
    expect(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='content_history_resources'").get()
    ).toBeUndefined();
    expect(archive()).toEqual(archived);
    db.exec("DROP TRIGGER resource_schema_fail");
    ensureMainSchema(db);
    ensureMainSchema(db);
    expect(archive()).toEqual(archived);
    expect(db.prepare("SELECT version_id FROM content_history_resources").all()).toEqual([]);
    expect(
      db.prepare("SELECT hex(payload) FROM replica_events WHERE id='actor#1'").pluck().get()
    ).toBe("00FF");
    expect(db.prepare("SELECT event_id FROM replica_outbox").pluck().all()).toEqual(["actor#1"]);
    expect(
      db
        .prepare(
          "SELECT id,create_time,update_time,content,count,ref_count FROM contents ORDER BY id"
        )
        .all()
    ).toEqual(before);
    expect(hash(readFileSync(sourceFile))).toBe(sourceHash);
    const report = {
      path,
      originalContents: before.length,
      sourceHash,
      sourceUnchanged: true,
      upgradeRollback: true,
      pendingQueuePreserved: true,
      historicalRowsPreserved: archived.length,
      historyInventoryAdditive: true,
      fullObjectiveComplete: false,
    };
    writeFileSync(join(path, "summary.json"), JSON.stringify(report, null, 2));
    writeFileSync(
      "../../output/replica-business/resource-schema-business-latest.json",
      JSON.stringify(report, null, 2)
    );
  },
  90000
);

it.runIf(!!process.env.TAU_REAL_SYNC_SOURCE)(
  "真实隔离副本升级保留发布账目、选择和资源排除意图",
  async () => {
    const source = process.env.TAU_REAL_SYNC_SOURCE;
    if (!source) throw new Error("缺少授权隔离副本");
    const original = new Database(source, { readonly: true, fileMustExist: true });
    const fingerprint = (db: Database.Database, table: string, columns: readonly string[]) => {
      const checksum = createHash("sha256");
      const projection = columns
        .map(column => `typeof(${column})||':'||hex(CAST(${column} AS BLOB))`)
        .join(",");
      for (const row of db
        .prepare(`SELECT ${projection} FROM ${table} ORDER BY id`)
        .raw()
        .iterate())
        checksum.update(JSON.stringify(row));
      return checksum.digest("hex");
    };
    const columns = {
      publish_history: ["file_path", "content_hash", "publish_time"],
      publish_selections: ["parent_path", "selected", "update_time"],
      resource_sync_blacklist: ["file_name", "create_time", "update_time"],
      transcriptions: [
        "source_type",
        "source_path",
        "text",
        "segments",
        "create_time",
        "update_time",
      ],
    };
    const before = Object.fromEntries(
      Object.entries(columns).map(([table, fields]) => [
        table,
        {
          count: original.prepare(`SELECT count(*) FROM ${table}`).pluck().get(),
          digest: fingerprint(original, table, fields),
        },
      ])
    );
    const sourceHash = hash(readFileSync(source)),
      root = directory("actual-publishing-upgrade"),
      file = join(root, "main.db");
    await original.backup(file);
    original.close();
    const copy = new Database(file);
    cleanup.push(() => {
      copy.close();
    });
    ensureMainSchema(copy);
    const after = Object.fromEntries(
      Object.entries(columns).map(([table, fields]) => [
        table,
        {
          count: copy.prepare(`SELECT count(*) FROM ${table}`).pluck().get(),
          digest: fingerprint(copy, table, fields),
        },
      ])
    );
    expect(after).toEqual(before);
    expect(
      copy
        .prepare("PRAGMA table_info(resource_sync_blacklist)")
        .all()
        .some(
          (row: unknown) =>
            typeof row === "object" && row !== null && "name" in row && row.name === "resource_id"
        )
    ).toBe(true);
    expect(hash(readFileSync(source))).toBe(sourceHash);
    writeFileSync(
      join(root, "verification.json"),
      JSON.stringify(
        {
          before,
          after,
          originalUnchanged: true,
          scope:
            "saved output paths, hashes, selection intent, exclusion intent and transcription payload; logical source identity replay remains global acceptance",
        },
        null,
        2
      )
    );
  }
);

it("移动资源清单超过原生查询预算时，排除项恢复后仍能按本地分片找回", async () => {
  const path = directory("mobile-resource-exclusion"),
    db = new Database(join(path, "main.db"));
  cleanup.push(() => {
    if (db.open) db.close();
  });
  ensureMainSchema(db);
  const files = new ReplicaResourceFiles(
    { driver: { db }, write: body => db.transaction(() => body(db))() },
    join(path, "files")
  );
  const file = join(path, "original.bin");
  writeFileSync(file, Buffer.from([0, 255, 128, 9]));
  const reference = await files.importFile(file),
    id = resourceReferenceId(reference);
  const store = await ReplicaStore.open(
    new ReplicaDriver({}, db),
    { ...config, actor: "actor" },
    catalogPolicies(readReplicationCatalog(db)),
    undefined,
    undefined,
    desktopReplicaCodecs
  );
  cleanup.push(() => {
    if (db.open) store.close();
  });
  db.prepare(
    "INSERT INTO resource_sync_blacklist(file_name,resource_id,create_time,update_time)VALUES('original.bin',?,1,1)"
  ).run(id);
  // 旧库的缓存哈希曾撑破原生只读 SQL 的 64 KiB 上限，导致整轮调度失败。
  db.prepare("DELETE FROM resource_local_files WHERE blob_id=?").run(id);
  const chunks = Array.from({ length: 1024 }, (_, index) => hash(Buffer.from(String(index))));
  chunks.push(hash(readFileSync(file)));
  const unavailable = async () => {
    throw new Error("native transport unavailable");
  };
  let recovered = false;
  let target = "A";
  const remote = memoryProvider();
  const mobile = new MobileReplicaResources(
    {
      database: "main.db",
      configuration: {
        sourceId: "source",
        generation: "generation",
        epoch: "epoch",
        actor: "actor",
        profileHash: "profile",
        tables: ["resource_blobs", "resource_local_files", "resource_sync_blacklist"],
      },
    },
    {
      async rows(sql) {
        if (Buffer.byteLength(sql) > 64 * 1024) throw new Error("REPLICA_QUERY_INVALID");
        return db.prepare(sql).all() as Record<string, unknown>[];
      },
    },
    {
      ...remote.provider,
      get targetIdentity() {
        return target;
      },
    },
    () => undefined,
    async <T>(_command: string, args: { payload: unknown }): Promise<T> => {
      const payload = args.payload as { action: string };
      if (payload.action === "cacheInventory") return { usedBytes: 8, blobs: [], chunks } as T;
      if (recovered && payload.action === "readSyncState")
        return { held: false, evicted: false } as T;
      if (recovered && payload.action === "readSyncInput")
        return { path: file, chunk: readFileSync(file).toString("base64") } as T;
      return unavailable();
    }
  );
  expect(await mobile.sync()).toMatchObject({ pending: 0, failed: [] });
  db.prepare("DELETE FROM resource_sync_blacklist").run();
  const progress = await mobile.sync();
  expect(progress.pending).toBe(1);
  expect(progress.failed).toEqual([{ id, error: "native transport unavailable" }]);
  recovered = true;
  expect(await mobile.sync()).toMatchObject({ pending: 0, failed: [] });
  const chunk = [...remote.objects.keys()].find(name =>
    name.endsWith(hash(readFileSync(file)) + ".bin")
  );
  if (!chunk) throw new Error("原目标未收到分片");
  // 同库更换目录且两边均无回收标记，原目录的发布确认不能掩盖新目录缺片。
  remote.objects.clear();
  target = "B";
  expect(await mobile.sync()).toMatchObject({ pending: 0, failed: [] });
  expect(Buffer.from(remote.objects.get(chunk) ?? [])).toEqual(readFileSync(file));
});

it.each(["node", "wasm"])(
  "%s：物理清单尚未接管为事实时两端均不读取或发送原件，正式基线接管后正常传输",
  async backend => {
    const path = directory("resource-fact-scope"),
      driver =
        backend === "wasm" ? (await WasmReplicaRuntime.create()).open() : new ReplicaDriver({}),
      db = driver.db,
      remote = memoryProvider();
    db.exec(schema);
    cleanup.push(() => {
      if (db.open) driver.close();
    });
    const configuration = { ...config, actor: "left" };
    const local = new ReplicaResourceFiles(
      {
        driver: { db },
        configuration,
        write: body => db.transaction(() => body(db))(),
      },
      join(path, "files"),
      remote.provider
    );
    const input = join(path, "original.bin"),
      bytes = Buffer.from([0, 128, 255, 7, 19]);
    writeFileSync(input, bytes);
    const reference = await local.importFile(input),
      id = resourceReferenceId(reference);
    const raw = db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(id);
    const native: string[] = [];
    const mobile = new MobileReplicaResources(
      {
        database: "main.db",
        configuration: {
          sourceId: config.source,
          epoch: config.epoch,
          actor: "mobile",
          generation: "generation",
          profileHash: "profile",
          tables: ["resource_blobs", "resource_local_files"],
        },
      },
      { rows: async sql => db.prepare(sql).all() as Record<string, unknown>[] },
      remote.provider,
      () => undefined,
      async command => {
        native.push(command);
        throw new Error("本机原件不能发起原生网络准备");
      }
    );
    expect(await local.transfer(reference)).toBe(false);
    expect(await local.sync()).toMatchObject({ examined: 0, pending: 0, failed: [] });
    expect(await mobile.sync()).toMatchObject({ examined: 0, pending: 0, failed: [] });
    expect(remote.reads).toEqual([]);
    expect(remote.writes).toEqual([]);
    expect(native).toEqual([]);
    expect(readFileSync(input)).toEqual(bytes);
    expect(db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(id)).toBe(raw);
    const store = await ReplicaStore.open(
      driver,
      configuration,
      catalogPolicies(readReplicationCatalog(db)),
      undefined,
      undefined,
      desktopReplicaCodecs
    );
    cleanup.push(() => {
      if (db.open) store.close();
    });
    const shared = new ReplicaResourceFiles(store, join(path, "files"), remote.provider);
    expect(await shared.transfer(reference)).toBe(true);
    expect(remote.writes.length).toBeGreaterThan(0);
    expect(remote.objects.size).toBeGreaterThan(0);
    expect(readFileSync((await shared.resolve(reference))!)).toEqual(bytes);
    expect((await shared.sync()).pending).toBe(0);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  }
);

it("本机命中不等远端回收，等长改写后重新核验并从本机分片恢复", async () => {
  const path = directory("local-read"),
    store = await peer(join(path, "main.db"), "reader"),
    remote = memoryProvider(),
    files = new ReplicaResourceFiles(store, join(path, "files"), remote.provider, undefined, 0);
  const input = join(path, "input");
  const bytes = Buffer.from("original");
  writeFileSync(input, bytes);
  const reference = await files.importFile(input);
  const listed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  remote.provider.list = async () => {
    listed.resolve();
    await release.promise;
    return { names: [] };
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const file = await files.resolve(reference);
    if (!file) throw new Error("本机附件未就绪");
    await vi.advanceTimersByTimeAsync(2000);
    await listed.promise;
    writeFileSync(file, Buffer.alloc(bytes.length, 42));
    const restored = await files.resolve(reference);
    if (!restored) throw new Error("恢复失败");
    expect(readFileSync(restored)).toEqual(bytes);
    expect(files.retentionPins().ids).toContain(resourceReferenceId(reference));
  } finally {
    release.resolve();
    await files.close();
    vi.useRealTimers();
  }
});

async function cachePair() {
  const root = directory("cache-reads"),
    database = join(root, "main.db"),
    folder = join(root, "files"),
    store = await peer(database, "cache"),
    { provider } = memoryProvider(),
    files = new ReplicaResourceFiles(store, folder, provider, undefined, 0);
  const refs = new Map<string, Buffer>();
  for (const name of ["left", "right"]) {
    const input = join(root, name);
    const bytes = Buffer.from(name);
    writeFileSync(input, bytes);
    const ref = await files.importFile(input);
    await files.transfer(ref);
    refs.set(ref, bytes);
  }
  // 没有访问记录时按资源 ID 排序，先访问原本会被淘汰的那份。
  const [first, second] = [...refs.keys()].sort();
  return { database, folder, store, provider, files, first, second, refs };
}

it("打开后立即关库，重开回收仍优先保留最后访问的附件", async () => {
  const { database, folder, store, provider, files, first, second, refs } = await cachePair();
  const original = refs.get(first);
  if (!original) throw new Error("缺少最近访问的原件");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await files.resolve(first);
    await files.close();
  } finally {
    vi.useRealTimers();
  }
  store.close();
  const reopened = await peer(database, "cache");
  const reader = new ReplicaResourceFiles(
    reopened,
    folder,
    provider,
    undefined,
    original.length * 2
  );
  await reader.trimCache();
  expect(await reader.resolve(second, undefined, false)).toBeUndefined();
  const retained = await reader.resolve(first, undefined, false);
  if (!retained) throw new Error("最近访问的附件被提前回收");
  expect(readFileSync(retained)).toEqual(original);
  await reader.close();
});

it("索引只保护借用的附件，最后一个读取者退出后才可回收", async () => {
  const { files, first, second } = await cachePair();
  const firstReader = new AbortController(),
    secondReader = new AbortController();
  try {
    const local = await files.resolve(first, undefined, { localUntil: firstReader.signal });
    if (!local) throw new Error("缺少索引原件");
    const bytes = readFileSync(local);
    await files.resolve(first, undefined, { localUntil: secondReader.signal });
    firstReader.abort();
    await files.trimCache();
    expect(await files.resolve(second, undefined, false)).toBeUndefined();
    expect(readFileSync(local)).toEqual(bytes);
    expect(files.retentionPins()).toEqual({ complete: true, ids: [resourceReferenceId(first)] });
    secondReader.abort();
    await files.trimCache();
    expect(await files.resolve(first, undefined, false)).toBeUndefined();
  } finally {
    firstReader.abort();
    secondReader.abort();
    await files.close();
  }
});

it("整批会话读取结束后才回收缓存，未上传原件只核验一次且原字节保留", async () => {
  // 旧库超出配额时，逐片段回收曾让一次会话重建重复请求全部冷候选。
  const path = directory("session-cache-batch"),
    store = await peer(join(path, "main.db"), "cache"),
    remote = memoryProvider(),
    files = new ReplicaResourceFiles(store, join(path, "files"), remote.provider, undefined, 0);
  const originals = [
    Buffer.from("first"),
    Buffer.from("second"),
    Buffer.from("unpublished"),
  ] as const;
  const references: string[] = [];
  for (const [index, bytes] of originals.entries()) {
    const file = join(path, `original-${index}.bin`);
    writeFileSync(file, bytes);
    references.push(await files.importFile(file));
  }
  await files.readBatch(async () => {
    await files.readBatch(async () => {
      for (const [index, reference] of references.slice(0, 2).entries()) {
        const file = await files.resolve(reference);
        if (!file) throw new Error("会话原件丢失");
        expect(readFileSync(file)).toEqual(originals[index]);
        expect(remote.reads).toEqual([]);
      }
    });
    expect(remote.reads).toEqual([]);
  });
  const unpublished = `${libraryObjectRoot(config.source, config.epoch)}resources/chunks/${hash(originals[2])}.bin`;
  expect(remote.reads).toEqual([unpublished]);
  remote.reads.length = 0;
  await expect(
    files.readBatch(async () => {
      await files.resolve(references[0]!);
      throw new Error("会话读取中断");
    })
  ).rejects.toThrow("会话读取中断");
  expect(remote.reads).toEqual([unpublished]);
  for (const [index, reference] of references.entries())
    expect(
      readFileSync(join(path, "files", "blobs", `${resourceReferenceId(reference)}.bin`))
    ).toEqual(originals[index]);
});

it("容量回收只淘汰远端原字节已确认的冷副本，保留在用与未上传原件并能按需取回", async () => {
  const path = directory("resource-cache"),
    store = await peer(join(path, "main.db"), "cache"),
    remote = memoryProvider();
  const files = new ReplicaResourceFiles(store, join(path, "files"), remote.provider, undefined, 0);
  const originals = [
    Buffer.from([0, 255, 1, 2, 3]),
    Buffer.from([128, 0, 4, 5, 6, 7]),
    Buffer.from([254, 0, 9, 10]),
  ];
  const references: string[] = [];
  let importWasUnconfirmed = false;
  for (const [index, bytes] of originals.entries()) {
    const file = join(path, `original-${index}.bin`);
    writeFileSync(file, bytes);
    references.push(
      await files.importFile(file, () => {
        importWasUnconfirmed ||= !files.retentionPins().complete;
      })
    );
  }
  const [hot, cold, unconfirmed] = references;
  const coldBytes = originals[1];
  if (!hot || !cold || !unconfirmed || !coldBytes) throw new Error("缺少缓存契约材料");
  await files.transfer(hot);
  const hotPath = await files.resolve(hot);
  await files.transfer(cold);
  if (!hotPath) throw new Error("在用文件未就绪");
  expect(importWasUnconfirmed).toBe(true);
  expect(files.retentionPins()).toEqual({ complete: true, ids: [resourceReferenceId(hot)] });
  const packets = store.driver.db
    .prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id")
    .all();
  const objects = new Map([...remote.objects].map(([name, bytes]) => [name, Buffer.from(bytes)]));
  const fence = Buffer.alloc(32, 7);
  store.driver.db.prepare("INSERT INTO replica_resource_gc_fences VALUES(?,x'FF')").run(fence);
  const fencedColdPath = store.driver.db
    .prepare("SELECT file_path FROM resource_local_files WHERE blob_id=?")
    .pluck()
    .get(resourceReferenceId(cold)) as string;
  const reads = remote.reads.length;
  expect((await files.trimCache())?.reclaimedBytes).toBe(0);
  expect(remote.reads.length).toBe(reads);
  expect(readFileSync(fencedColdPath)).toEqual(coldBytes);
  writeFileSync(join(path, "held.sqlite"), store.driver.db.serialize());
  expect(
    store.driver.db
      .prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id")
      .all()
  ).toEqual(packets);
  store.driver.db.prepare("DELETE FROM replica_resource_gc_fences WHERE plan_hash=?").run(fence);
  const result = await files.trimCache();
  expect(result?.reclaimedBytes).toBe(coldBytes.length * 2);
  expect(result?.blocked).toBe(1);
  expect(readFileSync(hotPath)).toEqual(originals[0]);
  expect(
    store.driver.db
      .prepare("SELECT evicted FROM replica_resource_cache WHERE blob_id=?")
      .get(resourceReferenceId(cold))
  ).toEqual({ evicted: 1n });
  const coldPath = join(path, "files", "blobs", `${resourceReferenceId(cold)}.bin`);
  expect(readdirSync(join(path, "files", "blobs"))).not.toContain(
    `${resourceReferenceId(cold)}.bin`
  );
  expect(await files.transfer(cold)).toBe(true);
  expect(readdirSync(join(path, "files", "blobs"))).not.toContain(
    `${resourceReferenceId(cold)}.bin`
  );
  const retrieved = await files.resolve(cold);
  expect(retrieved).toBe(coldPath);
  expect(readFileSync(coldPath)).toEqual(originals[1]);
  expect(
    readFileSync(join(path, "files", "blobs", `${resourceReferenceId(unconfirmed)}.bin`))
  ).toEqual(originals[2]);
  for (const [index, bytes] of originals.entries())
    expect(readFileSync(join(path, `original-${index}.bin`))).toEqual(bytes);
  expect(new Map([...remote.objects].map(([name, bytes]) => [name, Buffer.from(bytes)]))).toEqual(
    objects
  );
  expect(
    store.driver.db
      .prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id")
      .all()
  ).toEqual(packets);
  expect(await files.trimCache()).toMatchObject({ reclaimedBytes: 0, blocked: 1 });
  writeFileSync(
    join(path, "expected.json"),
    JSON.stringify(
      {
        references,
        originals: originals.map(bytes => hash(bytes)),
        packets,
        reclamation: result,
        remote: Object.fromEntries([...objects].map(([name, bytes]) => [name, hash(bytes)])),
      },
      null,
      2
    )
  );
  console.info(`[stage5-desktop-cache] ${path}`);
});

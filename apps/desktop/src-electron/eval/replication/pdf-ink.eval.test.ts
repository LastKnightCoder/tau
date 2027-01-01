// @vitest-environment node
import { chromium } from "@playwright/test";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { rememberMainReplicaProfile } from "@tau/database-replication/main/profile-material";
import { mainReplicaCaptureTables } from "@tau/database-replication/main/storage";
import { ReplicaStore } from "@tau/database-replication/store";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { compileReplicationProfile, replicaMetadataPolicies } from "@tau/db-schema/replication";
import { decodeInk, decodeMask, type PdfInkPage } from "@tau/pdf-ink/contract";
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import type { BusinessBrowserFixture } from "../../../../mobile/validation/replication/business-entry";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { initializeReplicaMainSchema } from "../../main/modules/main-schema";
import {
  commitPdfInk,
  pendingPdfInk,
  readPdfInkPage,
  stagePdfInk,
} from "../../main/modules/tables/pdf-ink";
import {
  cutAt,
  packet,
  workbook,
  writeStroke,
} from "../../main/modules/tables/__tests__/pdf-ink-fixture";
import { upgradeWorkers } from "./activation-worker-fixture";
import { createBusinessBrowserServer } from "./business-browser-fixture";
import { openUpgradeFixture } from "./deferred-upgrade-fixture";
import { seedOldUpgrade } from "./upgrade-seed";
import { exchange } from "./fixture";
import { nativeResourcePort } from "./native-resource-port";
import { ordinary } from "./table-reference-fixture";

vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");

const worksheet = `INSERT INTO pdfs(id,create_time,update_time,is_local,file_path,file_name,remote_url,content_hash,tags)
  VALUES(1,${workbook.createdAt},20,0,'','worksheet.pdf','${workbook.remoteUrl}','${workbook.revision}','[]')`;

const erase = (id: string, x?: number) =>
  packet(id, {
    kind: "erase",
    erasures: [{ id, strokeId: "line", mask: x === undefined ? null : cutAt(x) }],
  });
const restore = (id: string) =>
  packet("undo-" + id, {
    kind: "restore",
    targets: [{ id, strokeId: "line" }],
  });
const move = (placement: string, expected: string, dx: number, dy: number) =>
  packet(placement, {
    kind: "move",
    moves: [{ strokeId: "line", expected, placement, dx, dy }],
  });

function book(db: Database.Database) {
  const id = db.prepare("SELECT id FROM pdfs WHERE remote_url=?").pluck().get(workbook.remoteUrl);
  if (typeof id !== "number") throw new Error("接收端缺少书目");
  return { ...workbook, pdfId: id };
}

it("已登记的旧书库升级期间可接收新笔，旧版建书和新版手写原包均能重放", async ({
  onTestFinished,
}) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "pdf.db");
  const registration = await seedOldUpgrade(file, 1, 0, false, "before-pdf-ink");
  const upgraded = await openUpgradeFixture(file, registration, workers.directory, workers);
  onTestFinished(() => upgraded.close());
  const writer = managedReplicaDatabase(upgraded.store);
  const source = {
    ...workbook,
    createdAt: 1,
    sourceId: registration.sourceId,
    remoteUrl: "https://example.org/book.pdf",
  };
  const first = { source, packet: writeStroke("line") };
  stagePdfInk(writer, first);
  expect(commitPdfInk(writer, first)).toBe("saved");
  await upgraded.store.reconcileRemote();
  expect((await upgraded.store.flushPublicationsRemote()).pending).toBe(false);
  expect(upgraded.queue.pending()).toBe(false);
  upgraded.store.assertOriginalReplay();

  const driver = new ReplicaDriver({});
  initializeReplicaMainSchema(driver.db, "second");
  const { policies } = auditMainReplicationCatalog(readReplicationCatalog(driver.db));
  const receiver = await ReplicaStore.open(
    driver,
    { ...upgraded.store.configuration, actor: "peer" },
    policies,
    upgraded.store.checkpoint(),
    undefined,
    desktopReplicaCodecs,
    {
      ...desktopMainReplicaStoreOptions(policies),
      previousProfiles: upgraded.store.previousProfiles,
      initialization: "create",
    }
  );
  onTestFinished(() => receiver.close());
  await exchange(upgraded.store, receiver, true);
  const second = ordinary(driver.db);
  const pdfId = Number(
    second.prepare("SELECT id FROM pdfs WHERE title='previous edition'").pluck().get()
  );
  const expected = readPdfInkPage(writer, source, 6);
  expect(expected.strokes.map(stroke => stroke.id)).toEqual(["line"]);
  expect(readPdfInkPage(second, { ...source, pdfId }, 6)).toEqual(expected);
  receiver.assertOriginalReplay();
}, 60000);

async function openReaders(onTestFinished: (cleanup: () => void) => void) {
  const output = resolve("../../output/replica-business");
  mkdirSync(output, { recursive: true });
  const directory = mkdtempSync(join(output, "pdf-ink-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "main.db");
  const db = new Database(file);
  onTestFinished(() => {
    if (db.open) db.close();
  });
  initializeReplicaMainSchema(db, "generation");
  db.exec("INSERT INTO library_identity VALUES(1,'library','baseline',NULL,1)");
  const catalog = readReplicationCatalog(db);
  const { policies, issues } = auditMainReplicationCatalog(catalog);
  expect(issues).toEqual([]);
  const profile = await compileReplicationProfile(
    catalog,
    { ...policies, ...replicaMetadataPolicies },
    async bytes => createHash("sha256").update(bytes).digest("hex")
  );
  const scope = { source: "library", epoch: randomUUID() };
  const configuration = {
    sourceId: scope.source,
    generation: "generation",
    epoch: scope.epoch,
    actor: "mobile",
    profileHash: profile.hash,
    tables: mainReplicaCaptureTables(policies),
  };
  const port = nativeResourcePort(directory, join(directory, "native.log"), {
    executable: process.env.TAU_NATIVE_RESOURCE_EXECUTABLE,
    test: "database::capture::tests::native_capture_ports",
    environment: { TAU_NATIVE_CAPTURE_DB: file },
    marker: "TAU_NATIVE_CAPTURE_REPLY:",
  });
  onTestFinished(() => port.close());
  await port.request({ action: "configure", configuration });
  const options = desktopMainReplicaStoreOptions(policies);
  const initial = await ReplicaStore.open(
    new ReplicaDriver({}, file),
    { ...scope, actor: "mobile" },
    policies,
    undefined,
    undefined,
    desktopReplicaCodecs,
    options
  );
  initial.write(connection => rememberMainReplicaProfile(connection, initial.profile));
  const checkpoint = initial.checkpoint();
  initial.close();
  const open = async (actor: string, producer = false) => {
    const driver = new ReplicaDriver({}, join(directory, actor + ".db"));
    initializeReplicaMainSchema(driver.db, actor);
    const store = await ReplicaStore.open(
      driver,
      { ...scope, actor },
      policies,
      checkpoint,
      undefined,
      desktopReplicaCodecs,
      {
        ...options,
        eventWindow: actor === "full" ? false : undefined,
        // 异常发送端沿用同一份真实声明、身份和编码，允许构造旧客户端留下的坏事实。
        projector: producer ? undefined : options.projector,
      }
    );
    onTestFinished(() => store.close());
    return store;
  };
  const desktop = await open("desktop");
  const desktopDb = managedReplicaDatabase(desktop);
  const full = await open("full");
  const fullDb = ordinary(full.driver.db);
  const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
  onTestFinished(() => relay.close());
  const server = await createBusinessBrowserServer(directory, relay.url, input =>
    port.request(input)
  );
  onTestFinished(() => server.close());
  await server.listen();
  const origin = server.resolvedUrls?.local[0];
  if (!origin) throw new Error("移动 Worker 未就绪");
  const browser = await chromium.launch({
    headless: true,
    channel: process.env.TAU_BROWSER_CHANNEL,
  });
  onTestFinished(() => browser.close());
  const page = await browser.newPage();
  await page.goto(new URL("validation/replication/business.html", origin).href);
  const fixture: BusinessBrowserFixture = {
    scope: { database: "library", configuration },
    options: { policies, maxBatches: 31 },
    relayToken: relay.token,
  };
  await page.evaluate(value => window.mobileBusiness.open(value), fixture);
  const sync = new AutomaticReplicaSync(
    desktop,
    new LoopbackReplicaProvider(relay.url, relay.token),
    1,
    600000
  );
  onTestFinished(() => sync.stop());
  const native = <T>(method: string, packet?: string, source = workbook) =>
    port.request<T>({
      action: "business",
      kind: "pdfInk",
      request: { method, packet, source, pageIndex: 6 },
    });
  const mobile = async (packet: string) => {
    await native("stage", packet);
    expect(await native("commit", packet)).toBe("saved");
  };
  const write = (packet: string, source = book(desktopDb)) => {
    const input = { source, packet };
    stagePdfInk(desktopDb, input);
    expect(commitPdfInk(desktopDb, input)).toBe("saved");
  };
  // 每次比对后让桌面离线，各端只能基于上一轮结果提交。
  const settle = async () => {
    await page.evaluate(() => window.mobileBusiness.flush());
    await sync.start();
    await sync.flush();
    await page.evaluate(() => window.mobileBusiness.flush());
    await sync.flush();
    await sync.stop();
    await exchange(desktop, full, true);
  };
  const compare = async () => {
    await settle();
    const actual = readPdfInkPage(desktopDb, book(desktopDb), 6);
    expect(await native<PdfInkPage>("read")).toEqual(actual);
    expect(readPdfInkPage(fullDb, book(fullDb), 6)).toEqual(actual);
    return actual;
  };

  const other = { ...workbook, remoteUrl: "https://example.org/other.pdf" };
  desktopDb.prepare(worksheet.replace(workbook.remoteUrl, other.remoteUrl)).run();
  write(writeStroke("different-book"), other);
  await port.request({ action: "business", kind: "statement", sql: worksheet });
  const line = writeStroke("line");
  await native("stage", line);
  await port.request({ action: "reopen" });
  expect(await native("pending")).toEqual([line]);
  await mobile(line);
  await mobile(writeStroke("dot", 6, true));
  const first = await compare();
  expect(book(desktopDb).pdfId).not.toBe(workbook.pdfId);
  expect(first.strokes.map(s => s.id)).toEqual(["dot", "line"]);

  return {
    fixture,
    desktop,
    desktopDb,
    full,
    fullDb,
    db,
    port,
    open,
    page,
    native,
    first,
    mobile,
    write,
    settle,
    compare,
    other,
    relay,
    sync,
  };
}

it.runIf(process.env.TAU_MOBILE_PDF_INK === "1")(
  "移动 Rust 捕获、移动 Worker 和桌面在异号 PDF 上交错擦移，撤销与完整重放一致",
  async ({ onTestFinished }) => {
    const {
      desktop,
      desktopDb,
      full,
      fullDb,
      db,
      port,
      page,
      native,
      first,
      mobile,
      write,
      settle,
      compare,
      other,
    } = await openReaders(onTestFinished);
    const dot = decodeInk(first.strokes[0].ink);
    expect([...dot.rows]).toEqual([65, 84, -1, 0]);
    expect(dot.data.brush.motionScale).toBe(1.5);
    expect([...decodeInk(first.strokes[1].ink).rows]).toEqual([8, 40, 0, 0, 94, 40, 0.75, 12]);
    expect(
      desktopDb
        .prepare("SELECT 1 FROM pdf_ink_operations WHERE pdf_id=?")
        .get(book(desktopDb).pdfId)
    ).toBeUndefined();

    write(erase("left", 24));
    await mobile(erase("right", 64));
    await mobile(move("move", "line", 17, -4));
    const edited = await compare();
    expect(edited.strokes[1]).toMatchObject({ dx: 17, dy: -4, placement: "move" });
    expect(
      edited.erasures.map(e => (e.mask === null ? null : [...decodeMask(e.mask).rows]))
    ).toEqual([
      [24, 35, 24, 45],
      [64, 35, 64, 45],
    ]);
    write(restore("left"));
    write(erase("hide-desktop"));
    await mobile(erase("hide-mobile"));
    const hidden = await compare();
    expect(hidden.erasures.map(e => e.id)).toEqual(["hide-desktop", "hide-mobile", "right"]);
    write(restore("hide-desktop"));
    const stillHidden = await compare();
    expect(stillHidden.erasures.filter(e => e.mask === null).map(e => e.id)).toEqual([
      "hide-mobile",
    ]);
    await mobile(restore("hide-mobile"));
    const visible = await compare();
    expect(visible.erasures.map(e => e.id)).toEqual(["right"]);

    write(move("desktop-move", "move", 11, 22));
    await mobile(move("mobile-move", "move", 33, 44));
    const winner = (await compare()).strokes[1];
    expect([
      ["desktop-move", 11, 22],
      ["mobile-move", 33, 44],
    ]).toContainEqual([winner.placement, winner.dx, winner.dy]);
    // 两端从同一位置分别转动、平移，不能因其中一组后到而吞掉另一组的修改。
    const transform = JSON.stringify({
      version: 1,
      id: "turn",
      scale: 2,
      rotation: 90,
      tx: 200,
      ty: 5,
    });
    await mobile(
      packet("rotate", {
        kind: "transform",
        transforms: [
          { strokeId: "line", expected: winner.placement, expectedTransform: null, transform },
        ],
      })
    );
    write(move("slide", winner.placement, 7, 10));
    const placed = await compare();
    expect(placed.strokes[1]).toEqual({ ...winner, placement: "slide", dx: 7, dy: 10, transform });
    expect(placed.erasures).toEqual(visible.erasures);
    await port.request({ action: "reopen" });
    expect((await native<PdfInkPage>("read")).strokes[1]).toEqual(placed.strokes[1]);
    expect(await native("delete")).toBe(1);
    await settle();
    for (const connection of [desktopDb, fullDb]) {
      expect(connection.prepare("SELECT remote_url FROM pdfs").pluck().all()).toEqual([
        other.remoteUrl,
      ]);
      expect(connection.prepare("SELECT stroke_id FROM pdf_ink_strokes").pluck().all()).toEqual([
        "different-book",
      ]);
      expect(connection.prepare("SELECT 1 FROM pdf_ink_erasures").get()).toBeUndefined();
    }
    expect(readPdfInkPage(desktopDb, other, 6).strokes.map(s => s.id)).toEqual(["different-book"]);
    expect(desktop.outcomes().filter(outcome => outcome.status !== "applied")).toEqual([]);
    // 另一台设备在尚未收到删书操作时又写了一笔，同名书重新导入也不能接管它。
    const original = {
      ...other,
      pdfId: Number(
        db.prepare("SELECT id FROM pdfs WHERE remote_url=?").pluck().get(other.remoteUrl)
      ),
    };
    expect((await native<PdfInkPage>("read", undefined, original)).strokes.map(s => s.id)).toEqual([
      "different-book",
    ]);
    expect(await native("delete", undefined, original)).toBe(1);
    write(writeStroke("offline"), other);
    const unsent = { source: other, packet: writeStroke("pending") };
    stagePdfInk(desktopDb, unsent);
    await settle();
    const owners = (connection: Database.Database) =>
      connection
        .prepare(
          "SELECT s.stroke_id,p.create_time FROM pdf_ink_strokes s LEFT JOIN pdfs p ON p.id=s.pdf_id ORDER BY 1"
        )
        .all();
    const retained = desktopDb.prepare("SELECT 1 FROM pdfs WHERE id=?").get(other.pdfId);
    expect(owners(desktopDb)).toEqual(
      retained
        ? [
            { stroke_id: "different-book", create_time: other.createdAt },
            { stroke_id: "offline", create_time: other.createdAt },
          ]
        : []
    );
    expect(desktop.outcomes()).toEqual(full.outcomes());
    expect(desktop.outcomes().some(outcome => outcome.status === "conflict")).toBe(true);
    expect(owners(desktopDb)).toEqual(owners(fullDb));
    expect(owners(db)).toEqual(owners(fullDb));
    expect(
      desktopDb
        .prepare("SELECT pending FROM pdf_ink_operations WHERE operation_id='write-pending'")
        .pluck()
        .get()
    ).toBe(unsent.packet);
    desktopDb
      .prepare(
        "INSERT INTO pdfs(create_time,update_time,is_local,file_name,remote_url,content_hash,tags) VALUES(50,50,0,'worksheet.pdf',?,?,'[]')"
      )
      .run(other.remoteUrl, other.revision);
    await settle();
    for (const connection of [desktopDb, fullDb, db]) {
      const pdfId = Number(
        connection.prepare("SELECT id FROM pdfs WHERE create_time=50").pluck().get()
      );
      const replacement = { ...other, pdfId, createdAt: 50 };
      expect(readPdfInkPage(connection, replacement, 6).strokes).toEqual([]);
      expect(pendingPdfInk(connection, replacement)).toEqual([]);
    }
    await page.evaluate(() => window.mobileBusiness.close());
    full.assertOriginalReplay();
  },
  240000
);

it.runIf(process.env.TAU_MOBILE_PDF_INK === "1").for([
  { reason: "原笔版本未支持", kind: "version" },
  { reason: "原笔笔刷非法", kind: "brush" },
  { reason: "局擦半径非法", kind: "mask" },
])(
  "$reason 时，双端整帧隔离并保留后续依赖，同页独立更新仍能应用",
  { timeout: 120000 },
  async ({ reason, kind }, { onTestFinished }) => {
    const {
      fixture,
      desktop,
      desktopDb,
      db,
      page,
      native,
      first,
      open,
      relay,
      sync,
      full,
      fullDb,
    } = await openReaders(onTestFinished);
    const producer = await open("legacy", true);
    await exchange(desktop, producer);
    const applied = (connection: Database.Database) =>
      connection
        .prepare(
          "SELECT event_id FROM replica_applications WHERE status='applied' ORDER BY event_id"
        )
        .pluck()
        .all();
    const before = applied(db);
    expect(before.length).toBeGreaterThan(0);
    expect(applied(desktopDb)).toEqual(before);
    // 先关闭移动通道，确保三个待取事件同时在远端，排除实时推送先后次序的影响。
    await page.evaluate(() => window.mobileBusiness.close());
    const position = desktop.peerPosition().applied;
    const ink = JSON.parse(first.strokes[1].ink);
    if (kind === "version") ink.version = 2;
    if (kind === "brush") ink.brush.curve = null;
    producer.write(connection => {
      connection
        .prepare("UPDATE pdf_ink_strokes SET dx=88, placement='later' WHERE stroke_id='dot'")
        .run();
      connection.exec(`INSERT INTO pdf_ink_strokes(stroke_id,pdf_id,source_hash,page_num,create_time,ink,placement)
        SELECT 'blocked',pdf_id,source_hash,page_num,create_time,ink,'blocked'
        FROM pdf_ink_strokes WHERE stroke_id='line'`);
      if (kind === "mask") {
        const mask = { ...JSON.parse(cutAt(30)), radius: 0 };
        connection
          .prepare("INSERT INTO pdf_ink_erasures VALUES('bad','line',?)")
          .run(JSON.stringify(mask));
      } else {
        connection
          .prepare("UPDATE pdf_ink_strokes SET ink=? WHERE stroke_id='line'")
          .run(JSON.stringify(ink));
      }
    });
    expect((await producer.flushPublicationsRemote()).pending).toBe(false);
    producer.write(connection =>
      connection.exec("INSERT INTO pdf_ink_erasures VALUES('dependent','blocked',NULL)")
    );
    expect((await producer.flushPublicationsRemote()).pending).toBe(false);
    expect(
      producer.driver.db
        .prepare("SELECT dx FROM pdf_ink_strokes WHERE stroke_id='dot'")
        .pluck()
        .get()
    ).toBe(88);
    const input = { source: book(fullDb), packet: writeStroke("independent") };
    const honest = managedReplicaDatabase(full);
    stagePdfInk(honest, input);
    expect(commitPdfInk(honest, input)).toBe("saved");
    expect((await full.flushPublicationsRemote()).pending).toBe(false);
    const expected = readPdfInkPage(fullDb, input.source, 6);
    expect(expected.strokes.filter(s => s.id !== "independent")).toEqual(first.strokes);
    expect(expected.strokes.map(s => s.id)).toContain("independent");
    const frames = (store: ReplicaStore) =>
      store.driver.db
        .prepare("SELECT payload FROM replica_events WHERE actor=? ORDER BY sequence")
        .pluck()
        .all(store.configuration.actor) as Buffer[];
    const [bad, dependent] = frames(producer);
    const [legal] = frames(full);
    const provider = new LoopbackReplicaProvider(relay.url, relay.token);
    const delivery = [bad, legal, dependent];
    for (const frame of delivery) {
      const hash = createHash("sha256").update(frame).digest("hex");
      await provider.putImmutable(sync.eventsRoot + hash + ".bin", frame);
    }
    if (!desktop.receiveBatch) throw new Error("缺少批量接收入口");
    const statuses = await desktop.receiveBatch(delivery, 1);
    await page.reload();
    await expect(
      page.evaluate(value => window.mobileBusiness.open(value), fixture)
    ).rejects.toThrow();
    await expect(page.evaluate(() => window.mobileBusiness.flush())).rejects.toThrow();
    expect(statuses, reason).toEqual(["invalid", "known", "known"]);
    desktop.reconcile();
    expect(desktop.backlog().invalid).toBe(true);
    expect(await desktop.retryRejectedInputs("manual")).toMatchObject({
      recovered: 0,
      rejected: [{ reason: "invalid-input" }],
    });
    desktop.reconcile();
    expect(desktop.peerPosition().applied).toEqual({ ...position, legacy: "0", full: "1" });
    expect(readPdfInkPage(desktopDb, book(desktopDb), 6)).toEqual(expected);
    expect(await native<PdfInkPage>("read")).toEqual(expected);
    expect((await page.evaluate(() => window.mobileBusiness.diagnostics())).status).toMatchObject({
      phase: "error",
      backlog: { invalid: true },
    });
    for (const connection of [db, desktopDb]) {
      expect(applied(connection)).toEqual(applied(fullDb));
      expect(
        connection.prepare("SELECT status FROM replica_inbox WHERE payload=?").pluck().get(bad)
      ).toBe("invalid");
      expect(
        connection
          .prepare("SELECT status FROM replica_inbox WHERE payload=?")
          .pluck()
          .get(dependent)
      ).toBe("known");
      expect(
        connection.prepare("SELECT 1 FROM pdf_ink_erasures WHERE erasure_id='dependent'").get()
      ).toBeUndefined();
    }
    await page.evaluate(() => window.mobileBusiness.close());
  }
);

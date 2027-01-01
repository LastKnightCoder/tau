// @vitest-environment node
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaStore } from "@tau/database-replication/store";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import type { ReplicaCheckpoint } from "@tau/db-schema/replication";
import { naturalBrush } from "@tau/ink";
import {
  encodePoints,
  type PdfInkData,
  type PdfInkEdit,
  type PdfInkSource,
  type PdfInkWrite,
} from "@tau/pdf-ink/contract";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import {
  executeDatabaseCommand,
  prepareDatabaseCommand,
  runDatabaseCommand,
} from "../../main/modules/database-command";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopIncrementalPlanner } from "../../main/modules/database-replication/incremental-plan";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { initializeReplicaMainSchema } from "../../main/modules/main-schema";
import {
  commitPdfInk,
  pdfInkDeletionState,
  pdfInkExportPages,
  pendingPdfInk,
  readPdfInkPage,
  stagePdfInk,
} from "../../main/modules/tables/pdf-ink";
import PdfTable from "../../main/modules/tables/pdf";
import { packet, workbook } from "../../main/modules/tables/__tests__/pdf-ink-fixture";
import { buildIncrementalReader } from "./fixture";

vi.mock("electron");
vi.mock("../../main/modules/pdf-index-db", () => ({ default: { deleteDatabase: vi.fn() } }));
vi.mock("../../main/modules/video-note-index-queue");

const mode = process.env.TAU_PDF_INK_PRESSURE;
const pilot = mode === "pilot";
const background = process.env.TAU_PDF_INK_COMMIT_COMMAND === "planner";
const command = background || process.env.TAU_PDF_INK_COMMIT_COMMAND === "1";
const source = { ...workbook, pageCount: 100 };
const sparse = { ...source, pdfId: 2, pageCount: 10000, remoteUrl: "https://example.org/long.pdf" };
const pages = [0, 11, 22, 33, 44, 55, 66, 77, 88, 99];
const dense = 49;
const density = pilot ? (background ? 96 : 32) : 1000;
const spread = pilot ? 2 : 100;
const cuts = pilot ? 12 : 128;
const cycles = pilot ? 4 : 100;

function stroke(index: number) {
  const rows = new Float32Array(41 * 4);
  for (let i = 0; i < 41; i++) {
    rows.set([20 + i * 22, 20 + (index % 220) * 2, 0.2 + i * 0.015, 8 * i], i * 4);
  }
  const data: PdfInkData = {
    version: 1,
    tool: "pen",
    color: "#192233",
    opacity: 1,
    brush: naturalBrush(3),
    width: 960,
    height: 500,
    samples: encodePoints(rows),
  };
  return { id: randomUUID(), createdAt: 1700000000000 + index, ink: JSON.stringify(data) };
}

function erasure(strokeId: string, x?: number) {
  return {
    id: randomUUID(),
    strokeId,
    mask:
      x === undefined
        ? null
        : JSON.stringify({
            version: 1,
            radius: 2,
            points: encodePoints(new Float32Array([x, 15, x, 25])),
          }),
  };
}

function stats(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => Number(sorted[Math.ceil(q * values.length) - 1].toFixed(3));
  return { count: values.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
}

function timed<T>(body: () => T) {
  const start = performance.now();
  const result = body();
  return { result, ms: performance.now() - start };
}

function storage(db: Database.Database) {
  const table = db
    .prepare(`SELECT
    (SELECT count(*) FROM pdf_ink_strokes) AS strokes,
    (SELECT total(length(ink)) FROM pdf_ink_strokes) AS inkBytes,
    (SELECT count(*) FROM pdf_ink_erasures) AS erasures,
    (SELECT total(length(mask)) FROM pdf_ink_erasures) AS maskBytes,
    (SELECT count(*) FROM pdf_ink_operations) AS localReceipts,
    (SELECT count(*) FROM replica_publication_pending) AS unsealed,
    (SELECT count(*) FROM replica_events) AS events`)
    .get() as Record<string, number>;
  return {
    ...table,
    workerRssBytes: process.memoryUsage.rss(),
    allocatedBytes:
      Number(db.pragma("page_count", { simple: true })) *
      Number(db.pragma("page_size", { simple: true })),
  };
}

// 大手势可能暂缓后续事件发布，必须先按正式发送流程完成所有原包封存。
async function publish(store: ReplicaStore) {
  const start = performance.now();
  let rounds = 0;
  for (;;) {
    const result = await store.flushPublicationsRemote();
    rounds++;
    expect(result.failed).toEqual([]);
    if (!result.pending) return { rounds, ms: performance.now() - start };
    if (!result.sealed.length && !result.hasMore)
      throw new Error("待发件未封存: " + JSON.stringify(result.waiting));
    if (rounds > 1000) throw new Error("封存未前进");
  }
}

async function deliver(store: ReplicaStore, frames: Uint8Array[]) {
  if (!store.receiveBatch) throw new Error("缺少批量接收入口");
  const start = performance.now();
  const reverse = [...frames].reverse();
  for (let i = 0; i < reverse.length; i += 16) {
    const status = await store.receiveBatch(reverse.slice(i, i + 16), 1);
    if (status.some(value => value !== "known")) throw new Error("传输未接纳");
  }
  const ingested = performance.now();
  store.reconcile();
  return {
    received: frames.length,
    intakeMs: ingested - start,
    reconcileMs: performance.now() - ingested,
  };
}

function exportRead(db: Database.Database, book: PdfInkSource) {
  const manifest = timed(() => pdfInkExportPages(db, book));
  const started = performance.now();
  let rows = 0,
    bytes = 0;
  for (const page of manifest.result) {
    const raw = readPdfInkPage(db, book, page.pageIndex, page.digest);
    rows += raw.strokes.length + raw.erasures.length;
    bytes += Buffer.byteLength(JSON.stringify(raw));
  }
  return {
    manifestMs: manifest.ms,
    readAndEncodeMs: performance.now() - started,
    rows,
    bytes,
    manifest: manifest.result,
  };
}

async function invoke<R>(
  db: Database.Database,
  handler: (target: Database.Database, input: PdfInkWrite) => R,
  input: PdfInkWrite
) {
  const pending = prepareDatabaseCommand(db, handler);
  if (pending) await pending;
  return runDatabaseCommand(
    db,
    handler,
    () => {
      if (!db.open) throw new Error("测试连接已关闭");
    },
    () => executeDatabaseCommand(db, handler, db, input)
  );
}

async function trial(output: string) {
  const directory = mkdtempSync(join(output, "temp-"));
  const report: Record<string, unknown> = {
    entry: command ? "pdf:ink-commit" : "commitPdfInk",
    background,
    pilot,
    spread,
    density,
    cuts,
    cycles,
    samplesPerStroke: 41,
  };
  const save = (phase: string, data: unknown) => {
    report[phase] = data;
    writeFileSync(join(output, "result.json"), JSON.stringify(report, null, 2) + "\n");
  };
  const scope = { source: "library", epoch: randomUUID() };
  const opened = new Set<ReplicaStore>();
  const reader = background ? await buildIncrementalReader() : undefined;
  const controller = new AbortController();
  let planner: ReturnType<typeof desktopIncrementalPlanner> | undefined;
  async function open(actor: string, checkpoint?: ReplicaCheckpoint, resume = false) {
    const driver = new ReplicaDriver({}, join(directory, actor + ".db"));
    const plan = reader && actor === "writer" && !resume;
    if (plan) driver.db.pragma("journal_mode=WAL");
    if (!resume) {
      initializeReplicaMainSchema(driver.db, actor);
      if (!checkpoint) {
        driver.db.exec("INSERT INTO library_identity VALUES(1,'library','baseline',NULL,1)");
        for (const book of [source, sparse])
          driver.db
            .prepare(
              `INSERT INTO pdfs(id,create_time,update_time,is_local,file_path,file_name,remote_url,content_hash,page_count,tags)
           VALUES(?,20,20,0,'','paper.pdf',?,?,?,'[]')`
            )
            .run(book.pdfId, book.remoteUrl, book.revision, book.pageCount);
      }
    }
    const policies = requireMainReplicationPolicies(readReplicationCatalog(driver.db));
    if (plan) planner = desktopIncrementalPlanner(policies, controller.signal, reader.entry);
    const store = await ReplicaStore.open(
      driver,
      { ...scope, actor },
      policies,
      checkpoint,
      undefined,
      desktopReplicaCodecs,
      {
        ...desktopMainReplicaStoreOptions(policies),
        initialization: resume ? "resume" : "create",
        ...(plan
          ? {
              incrementalPlanner: planner,
              backgroundPlan: async () => {
                throw new Error("批量写入出现意外全量回放");
              },
              onReconcileNeeded: () => undefined,
            }
          : {}),
      }
    );
    opened.add(store);
    if (plan) {
      store.reconcile();
      await store.warmIncrementalPlanner();
      store.reconcile();
    }
    return { store, db: managedReplicaDatabase(store) };
  }
  try {
    const writer = await open("writer");
    const baseline = writer.store.checkpoint();
    const db = writer.db;
    const { "pdf:ink-stage": stageHandler, "pdf:ink-commit": commitHandler } =
      PdfTable.getListenEvents();
    const stage = (target: Database.Database, input: PdfInkWrite) =>
      command ? invoke(target, stageHandler, input) : stagePdfInk(target, input);
    const commit = async (target: Database.Database, input: PdfInkWrite) =>
      command ? invoke(target, commitHandler, input) : commitPdfInk(target, input);
    const operations: { kind: string; stage: number; commit: number }[] = [];
    const apply = async (kind: string, pageIndex: number, edit: PdfInkEdit, book = source) => {
      const input = { source: book, packet: packet(randomUUID(), edit, pageIndex) };
      const start = performance.now();
      await stage(db, input);
      const staged = performance.now();
      if ((await commit(db, input)) !== "saved") throw new Error("手势提交未确认");
      operations.push({ kind, stage: staged - start, commit: performance.now() - staged });
      return input;
    };
    save("empty", storage(db));
    for (const pageIndex of pages) {
      for (let index = 0; index < spread; index++)
        await apply("spread", pageIndex, { kind: "add", stroke: stroke(index) });
    }
    save("tenPages", storage(db));
    const ids: string[] = [];
    for (let index = 0; index < density; index++) {
      const item = stroke(index);
      const latest = await apply("dense", dense, { kind: "add", stroke: item });
      ids.push(item.id);
      if (index === density - 1) expect(await commit(db, latest)).toBe("saved");
    }
    const densePage = () => readPdfInkPage(db, source, dense);
    expect(densePage().strokes.map(s => s.id)).toEqual(ids);
    save("densePage", { ...storage(db), readMs: timed(densePage).ms });
    save("spreadAndDenseFirstRead", exportRead(db, source));
    const hide = erasure(ids[0]);
    await apply("whole", dense, { kind: "erase", erasures: [hide] });
    await apply("undoWhole", dense, {
      kind: "restore",
      targets: [{ id: hide.id, strokeId: hide.strokeId }],
    });
    for (const size of [1, Math.min(100, density), density].filter(
      (n, i, all) => all.indexOf(n) === i
    )) {
      const selected = densePage().strokes.slice(0, size);
      const placements = selected.map(() => randomUUID());
      const move = async (undo: boolean) => {
        await apply((undo ? "undoMove" : "move") + size, dense, {
          kind: "move",
          moves: selected.map((s, index) => ({
            strokeId: s.id,
            expected: undo ? placements[index] : s.placement,
            placement: undo ? s.placement : placements[index],
            dx: undo ? 0 : 3,
            dy: undo ? 0 : 8,
          })),
        });
      };
      await move(false);
      expect(densePage().strokes[size - 1]).toMatchObject({
        dx: 3,
        dy: 8,
        placement: placements[size - 1],
      });
      await move(true);
      expect(densePage().strokes.slice(0, size)).toEqual(selected);
    }
    save("afterMoves", storage(db));
    if (background && pilot) {
      // 后台预演已回滚，最后一笔此时被另一位编辑者整擦，不能落入过期整组候选。
      const before = densePage();
      const moves = before.strokes.map(s => ({
        strokeId: s.id,
        expected: s.placement,
        placement: randomUUID(),
        dx: 20,
        dy: 3,
      }));
      const input = { source, packet: packet(randomUUID(), { kind: "move", moves }, dense) };
      const competing = erasure(ids[ids.length - 1]);
      await stage(db, input);
      const inFlight = commit(db, input);
      await apply("concurrentErase", dense, { kind: "erase", erasures: [competing] });
      expect(await inFlight).toBe("conflict");
      expect(densePage()).toEqual({ ...before, erasures: [competing] });
      await apply("undoConcurrentErase", dense, {
        kind: "restore",
        targets: [{ id: competing.id, strokeId: competing.strokeId }],
      });
      expect(await commit(db, input)).toBe("conflict");
      expect(densePage()).toEqual(before);
      expect(pendingPdfInk(db, source)).toEqual([]);
    }
    if (background) {
      save(
        "prepared",
        writer.store.diagnostics
          .snapshot()
          .recent.filter(
            event =>
              event.phase === "capture" && event.action === "prepared" && event.role === "candidate"
          )
      );
    }
    for (let index = 0; index < cuts; index++) {
      await apply("cut", dense, { kind: "erase", erasures: [erasure(ids[0], 30 + 6 * index)] });
    }
    expect(densePage().erasures).toHaveLength(cuts);
    const cutPage = densePage();
    save("afterCuts", { ...storage(db), readMs: timed(densePage).ms });
    for (let index = 0; index < cycles; index++) {
      const again = erasure(ids[0], 840);
      await apply("repeatCut", dense, { kind: "erase", erasures: [again] });
      await apply("undoCut", dense, {
        kind: "restore",
        targets: [{ id: again.id, strokeId: again.strokeId }],
      });
    }
    expect(densePage()).toEqual(cutPage);
    save("afterUndo", { ...storage(db), readMs: timed(densePage).ms });
    for (const index of [0, 4999, 9999])
      await apply("sparse", index, { kind: "add", stroke: stroke(0) }, sparse);
    const long = exportRead(db, sparse);
    expect(long.manifest.map(p => p.pageIndex)).toEqual([0, 4999, 9999]);
    save("longDocument", long);
    const regular = exportRead(db, source);
    expect(regular.manifest.map(p => p.pageIndex)).toEqual([...pages, dense].sort((a, b) => a - b));
    expect(regular.rows).toEqual(pages.length * spread + density + cuts);
    save("exportRead", regular);
    save("prePublication", storage(db));
    save("publication", await publish(writer.store));
    save("published", storage(db));
    const frames = writer.store.frames();
    expect(frames.length).toBe(operations.length);
    const sizes = Object.fromEntries(
      [...new Set(operations.map(o => o.kind))].map(kind => {
        const rows = operations.flatMap((op, index) =>
          op.kind === kind ? [{ ...op, bytes: frames[index].byteLength }] : []
        );
        return [
          kind,
          {
            frameBytes: stats(rows.map(v => v.bytes)),
            stageMs: stats(rows.map(v => v.stage)),
            commitMs: stats(rows.map(v => v.commit)),
          },
        ];
      })
    );
    save("operations", {
      sizes,
      frames: frames.length,
      totalBytes: frames.reduce((n, f) => n + f.byteLength, 0),
    });
    await planner?.drain();
    writer.store.close();
    opened.delete(writer.store);
    const opening = performance.now();
    const reopened = await open("writer", undefined, true);
    const openMs = performance.now() - opening;
    const cold = timed(() => readPdfInkPage(reopened.db, source, dense));
    expect(cold.result).toEqual(cutPage);
    expect(pendingPdfInk(reopened.db, source)).toEqual([]);
    save("reopen", { openMs, denseReadMs: cold.ms, storage: storage(reopened.db) });
    const peer = await open("peer", baseline);
    save("reverse", await deliver(peer.store, frames));
    expect(exportRead(peer.db, source).manifest).toEqual(regular.manifest);
    expect(readPdfInkPage(peer.db, source, dense)).toEqual(cutPage);

    const branch = async (target: typeof peer, x: number) => {
      const cut = erasure(ids[0], x);
      const item = stroke(density);
      for (const edit of [
        { kind: "add", stroke: item },
        { kind: "erase", erasures: [cut] },
      ] satisfies PdfInkEdit[]) {
        const input = { source, packet: packet(randomUUID(), edit, dense) };
        await stage(target.db, input);
        expect(await commit(target.db, input)).toBe("saved");
      }
      return { item, cut };
    };
    const left = await branch(reopened, 831);
    const right = await branch(peer, 850);
    await publish(reopened.store);
    await publish(peer.store);
    // 独立分叉前两端拥有相同原帧，只交换本轮真正追加的编辑。
    const initialFrames = new Set(frames.map(frame => Buffer.from(frame).toString("base64")));
    const delta = (store: ReplicaStore) =>
      store.frames().filter(frame => !initialFrames.has(Buffer.from(frame).toString("base64")));
    const leftFrames = delta(reopened.store);
    const rightFrames = delta(peer.store);
    await deliver(peer.store, leftFrames);
    await deliver(reopened.store, rightFrames);
    await deliver(peer.store, leftFrames);
    const merged = readPdfInkPage(peer.db, source, dense);
    expect(merged.strokes.map(s => s.id)).toEqual([
      ...ids,
      ...[left.item.id, right.item.id].sort(),
    ]);
    expect(merged.erasures.map(e => e.id).sort()).toEqual(
      [...cutPage.erasures, left.cut, right.cut].map(e => e.id).sort()
    );
    expect(readPdfInkPage(reopened.db, source, dense)).toEqual(merged);
    const replay = timed(() => peer.store.assertOriginalReplay());
    save("converged", {
      ...storage(peer.db),
      fullReplayMs: replay.ms,
      denseStrokes: merged.strokes.length,
      denseCuts: merged.erasures.length,
    });

    const active = reopened.db;
    const previous = pdfInkDeletionState(active, source.pdfId);
    const final = {
      source,
      packet: packet(randomUUID(), { kind: "add", stroke: stroke(density + 1) }, dense),
    };
    await stage(active, final);
    const replace = active.prepare("UPDATE pdfs SET remote_url=? WHERE id=?");
    replace.run("https://example.org/changed.pdf", source.pdfId);
    await expect(commit(active, final)).rejects.toThrow("PDF_INK_SOURCE_CHANGED");
    replace.run(source.remoteUrl, source.pdfId);
    expect(pendingPdfInk(active, source)).toEqual([final.packet]);
    await expect(PdfTable.removePdf(active, source.pdfId)).rejects.toThrow("PDF_INK_PENDING");
    expect(await commit(active, final)).toBe("saved");
    await expect(PdfTable.removePdf(active, source.pdfId, previous)).rejects.toThrow();
    expect(readPdfInkPage(active, source, dense).strokes).toHaveLength(density + 3);
    await publish(reopened.store);
    await deliver(peer.store, delta(reopened.store));
    expect(readPdfInkPage(peer.db, source, dense).strokes).toHaveLength(density + 3);
    const before = reopened.store.frames().length;
    const started = performance.now();
    expect(
      await PdfTable.removePdf(active, source.pdfId, pdfInkDeletionState(active, source.pdfId))
    ).toBe(1);
    const deleteMs = performance.now() - started;
    const publication = await publish(reopened.store);
    const deletion = reopened.store.frames().slice(before);
    save("deleteSent", { deleteMs, publication, frames: deletion.map(f => f.byteLength) });
    for (const frame of deletion) expect(await peer.store.receive(frame)).toBe("known");
    peer.store.reconcile();
    for (const target of [active, peer.db]) {
      expect(() => readPdfInkPage(target, source, dense)).toThrow("PDF_INK_SOURCE_CHANGED");
      expect(exportRead(target, sparse).manifest).toEqual(long.manifest);
      expect(
        target.prepare("SELECT 1 FROM pdf_ink_strokes WHERE pdf_id=?").get(source.pdfId)
      ).toBeUndefined();
      expect(target.prepare("SELECT 1 FROM pdf_ink_erasures").get()).toBeUndefined();
    }
    peer.store.assertOriginalReplay();
    save("deleted", {
      local: storage(active),
      remote: storage(peer.db),
      peakWorkerKiB: process.resourceUsage().maxRSS,
    });
  } finally {
    controller.abort();
    await planner?.drain();
    if (reader) rmSync(reader.directory, { recursive: true, force: true });
    for (const store of opened) store.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

it.runIf(mode === "1" || pilot)(
  "百页逐笔编辑、稀疏长稿重开和离线增量重放不丢笔",
  async () => {
    const root = resolve("../../output/pdf-ink-tests");
    mkdirSync(root, { recursive: true });
    const prefix = background ? "planner-" : command ? "command-" : "";
    const output = mkdtempSync(join(root, prefix + (pilot ? "pilot-" : "capacity-")));
    console.info("PDF ink benchmark", output);
    await trial(output);
  },
  1200000
);

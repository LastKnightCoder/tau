// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PdfInkEdit, PdfInkSource } from "@tau/pdf-ink/contract";
import { ensureMainSchema } from "../../main-schema";
import PdfTable from "../pdf";
import {
  commitPdfInk,
  pdfInkDeletionState,
  pdfInkExportPages,
  pendingPdfInk,
  readPdfInkPage,
  stagePdfInk,
} from "../pdf-ink";
import { cutAt, packet, workbook, writeStroke } from "./pdf-ink-fixture";

vi.mock("electron");
vi.mock("../../pdf-index-db", () => ({ default: { deleteDatabase: vi.fn() } }));

let db: Database.Database;
let directory: string;
const sibling = { ...workbook, pdfId: 2 };
const write = (packet: string, source = workbook) => ({ source, packet });
function save(packet: string, source: PdfInkSource = workbook) {
  const input = write(packet, source);
  stagePdfInk(db, input);
  return commitPdfInk(db, input);
}
const page = (source = workbook) => readPdfInkPage(db, source, 6);

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "tau-pdf-ink-"));
  db = new Database(join(directory, "library.db"));
  ensureMainSchema(db);
  db.exec("INSERT INTO library_identity VALUES(1,'library','baseline',NULL,1)");
  for (const source of [workbook, sibling]) {
    db.prepare(`INSERT INTO pdfs(id, create_time, update_time, is_local, file_name, remote_url, content_hash)
                VALUES(?,?,20,0,'worksheet.pdf',?,?)`).run(
      source.pdfId,
      source.createdAt,
      source.remoteUrl,
      source.revision
    );
  }
});
afterEach(() => {
  if (db.open) db.close();
  rmSync(directory, { recursive: true, force: true });
});

it("升级中断保留旧版 PDF 标注，重试升级后能续写并从磁盘恢复未确认输入", () => {
  db.exec(`DROP TABLE pdf_ink_erasures;
    DROP TABLE pdf_ink_strokes;
    DROP TABLE pdf_ink_operations;
    UPDATE schema_meta SET value='60' WHERE key='main_schema_version';
    DELETE FROM schema_meta WHERE key='main_schema_hash';
    INSERT INTO pdf_annotations(create_time,update_time,pdf_id,page_num,annotation_payload,notes,annotation_key)
      VALUES(1,2,1,6,'{"id":"mark"}','[]','old-mark');`);
  const annotations = () => db.prepare("SELECT * FROM pdf_annotations").all();
  const old = annotations();
  expect(() =>
    ensureMainSchema(db, {
      beforeCommit() {
        throw new Error("rollback upgrade");
      },
    })
  ).toThrow("rollback upgrade");
  expect(annotations()).toEqual(old);
  expect(
    db.prepare("SELECT value FROM schema_meta WHERE key='main_schema_version'").pluck().get()
  ).toBe("60");
  ensureMainSchema(db);
  save(writeStroke("line"));
  const dot = write(writeStroke("dot", 6, true));
  stagePdfInk(db, dot);
  db.close();
  db = new Database(join(directory, "library.db"));
  ensureMainSchema(db);
  expect(pendingPdfInk(db, workbook)).toEqual([dot.packet]);
  expect(commitPdfInk(db, dot)).toBe("saved");
  expect(page().strokes.map(s => s.id)).toEqual(["dot", "line"]);
  expect(annotations()).toEqual(old);
});

it("已有位移和切口的旧笔升级后可继续旋转，导出与删书都必须重验旧版本", () => {
  save(writeStroke("line"));
  save(
    packet("shift", {
      kind: "move",
      moves: [{ strokeId: "line", expected: "line", placement: "moved", dx: 10, dy: 20 }],
    })
  );
  save(
    packet("cut", { kind: "erase", erasures: [{ id: "gap", strokeId: "line", mask: cutAt(40) }] })
  );
  const original = page();
  db.exec(`ALTER TABLE pdf_ink_strokes DROP COLUMN transform;
    UPDATE schema_meta SET value='61' WHERE key='main_schema_version';
    DELETE FROM schema_meta WHERE key='main_schema_hash';`);
  ensureMainSchema(db);
  expect(page()).toEqual(original);
  const beforeDelete = pdfInkDeletionState(db, workbook.pdfId);
  const [{ digest }] = pdfInkExportPages(db, workbook);
  const transform = JSON.stringify({
    version: 1,
    id: "turned",
    scale: 2,
    rotation: 90,
    tx: 200,
    ty: 0,
  });
  const turn = packet("turn", {
    kind: "transform",
    transforms: [{ strokeId: "line", expected: "moved", expectedTransform: null, transform }],
  });
  expect(save(turn)).toBe("saved");
  expect(commitPdfInk(db, write(turn))).toBe("saved");
  expect(page()).toEqual({ ...original, strokes: [{ ...original.strokes[0], transform }] });
  expect(pdfInkDeletionState(db, workbook.pdfId)).not.toBe(beforeDelete);
  expect(() => readPdfInkPage(db, workbook, 6, digest)).toThrow();
});

it("整组旋转和位移同时核对两个放置版本，异地改过一笔就拒绝全组", () => {
  for (const id of ["a", "b"]) save(writeStroke(id));
  const transform = JSON.stringify({
    version: 1,
    id: "turned",
    scale: 1,
    rotation: -90,
    tx: 0,
    ty: 120,
  });
  const transforms = ["a", "b"].map(strokeId => ({
    strokeId,
    expected: strokeId,
    expectedTransform: null,
    transform,
  }));
  const moves = ["a", "b"].map(strokeId => ({
    strokeId,
    expected: strokeId,
    placement: "shift",
    dx: 2,
    dy: 3,
  }));
  expect(save(packet("peer", { kind: "transform", transforms: [transforms[1]] }))).toBe("saved");
  const rotated = page();
  expect(save(packet("stale-move", { kind: "move", moves }))).toBe("conflict");
  expect(save(packet("stale-turn", { kind: "transform", transforms }))).toBe("conflict");
  expect(page()).toEqual(rotated);
  expect(
    save(packet("fresh", { kind: "move", moves: [{ ...moves[1], expectedTransform: "turned" }] }))
  ).toBe("saved");
  const shifted = page();
  expect(shifted.strokes[1]).toMatchObject({ transform, placement: "shift", dx: 2, dy: 3 });
  expect(
    save(
      packet("stale-reverse", {
        kind: "transform",
        transforms: [
          transforms[0],
          { ...transforms[1], expectedTransform: "turned", transform: null },
        ],
      })
    )
  ).toBe("conflict");
  expect(page()).toEqual(shifted);
});

it("改书名不丢笔，同内容不同书、同名换件和迟到的跨页操作不能误擦", () => {
  save(writeStroke("line"));
  db.exec("UPDATE pdfs SET title='重命名', update_time=50 WHERE id=1");
  expect(page().strokes.map(s => s.id)).toEqual(["line"]);
  expect(page(sibling).strokes).toEqual([]);
  const erase: PdfInkEdit = {
    kind: "erase",
    erasures: [{ id: "e", strokeId: "line", mask: null }],
  };
  expect(save(packet("other-page", erase, 5))).toBe("conflict");
  expect(save(packet("other-book", erase), sibling)).toBe("conflict");
  expect(page().erasures).toEqual([]);
  for (const patch of [
    { createdAt: 21 },
    { sourceId: "other" },
    { filePath: "/other.pdf" },
    { revision: "b".repeat(64) },
  ]) {
    expect(() => page({ ...workbook, ...patch })).toThrow();
    expect(() => stagePdfInk(db, write(writeStroke("new"), { ...workbook, ...patch }))).toThrow();
  }
  db.exec("UPDATE pdfs SET content_hash=NULL WHERE id=1");
  expect(() => page({ ...workbook, revision: "b".repeat(64) })).toThrow();
  expect(page().strokes.map(s => s.id)).toEqual(["line"]);
});

it("无文件摘要的书在首笔待存时换件会拒绝新写，恢复原件后可按原号继续提交", () => {
  db.exec("UPDATE pdfs SET content_hash=NULL WHERE id=1");
  const first = write(writeStroke("first"));
  stagePdfInk(db, first);
  db.close();
  db = new Database(join(directory, "library.db"));
  ensureMainSchema(db);
  const other = { ...workbook, revision: "b".repeat(64) };
  expect(() => stagePdfInk(db, write(writeStroke("other"), other))).toThrow(
    "PDF_INK_SOURCE_CHANGED"
  );
  expect(() => page(other)).toThrow("PDF_INK_SOURCE_CHANGED");
  expect(page().strokes).toEqual([]);
  expect(pendingPdfInk(db, workbook)).toEqual([first.packet]);
  expect(commitPdfInk(db, first)).toBe("saved");
  expect(commitPdfInk(db, first)).toBe("saved");
  expect(page().strokes.map(s => s.id)).toEqual(["first"]);
  expect(pendingPdfInk(db, workbook)).toEqual([]);
});

it.each(["curve", "motionScale"])(
  "笔刷 %s 显式为 null 时拒绝待存，合法输入可复用同一操作号",
  field => {
    const original = writeStroke("brush");
    const input = JSON.parse(original);
    const ink = JSON.parse(input.edit.stroke.ink);
    ink.brush[field] = null;
    input.edit.stroke.ink = JSON.stringify(ink);
    expect(() => stagePdfInk(db, write(JSON.stringify(input)))).toThrow();
    expect(pendingPdfInk(db, workbook)).toEqual([]);
    expect(save(original)).toBe("saved");
  }
);

it("原笔和切口必须是文本，不能将单元素数组隐式转成可解码的字符串并占用待存号", () => {
  const line = writeStroke("line");
  const stroke = JSON.parse(line);
  stroke.edit.stroke.ink = [stroke.edit.stroke.ink];
  const cut = packet("cut", {
    kind: "erase",
    erasures: [{ id: "local", strokeId: "line", mask: cutAt(32) }],
  });
  const erase = JSON.parse(cut);
  erase.edit.erasures[0].mask = [erase.edit.erasures[0].mask];
  for (const input of [stroke, erase]) {
    expect(() => stagePdfInk(db, write(JSON.stringify(input)))).toThrow("PDF_INK_INVALID");
  }
  expect(pendingPdfInk(db, workbook)).toEqual([]);
  expect(save(line)).toBe("saved");
  expect(save(cut)).toBe("saved");
});

it("首次提交时目标已不存在，迟到的重发不能擦掉随后到达的笔", () => {
  const cut = packet("miss", {
    kind: "erase",
    erasures: [{ id: "old", strokeId: "late", mask: null }],
  });
  expect(save(cut)).toBe("conflict");
  expect(save(writeStroke("late"))).toBe("saved");
  expect(save(cut)).toBe("conflict");
  expect(page().erasures).toEqual([]);
  expect(pendingPdfInk(db, workbook)).toEqual([]);
});

it("套索第二笔写入失败时整次回滚，重试只执行一次，过期逆操作不能覆盖同位置的新变换", () => {
  save(writeStroke("a"));
  save(writeStroke("b"));
  const moves = ["a", "b"].map(strokeId => ({
    strokeId,
    expected: strokeId,
    placement: "first",
    dx: 9,
    dy: 17,
  }));
  const group = write(packet("move", { kind: "move", moves }));
  stagePdfInk(db, group);
  const before = page();
  db.exec(`CREATE TEMP TRIGGER interrupt_move BEFORE UPDATE ON pdf_ink_strokes WHEN OLD.stroke_id='b'
           BEGIN SELECT RAISE(ABORT,'second stroke rejected'); END;`);
  expect(() => commitPdfInk(db, group)).toThrow("second stroke rejected");
  expect(page()).toEqual(before);
  expect(pendingPdfInk(db, workbook)).toEqual([group.packet]);
  db.exec("DROP TRIGGER interrupt_move");
  expect(commitPdfInk(db, group)).toBe("saved");
  expect(page().strokes.map(s => [s.dx, s.dy])).toEqual([
    [9, 17],
    [9, 17],
  ]);
  expect(pendingPdfInk(db, workbook)).toEqual([]);
  const changed = { ...moves[1], expected: "first", placement: "new" };
  save(packet("retouch", { kind: "move", moves: [changed] }));
  const inverse = packet("inverse", {
    kind: "move",
    moves: moves.map(m => ({ ...m, dx: 0, dy: 0, expected: "first", placement: "inverse" })),
  });
  const current = page();
  expect(save(inverse)).toBe("conflict");
  expect(commitPdfInk(db, group)).toBe("saved");
  expect(page()).toEqual(current);
  expect(() =>
    stagePdfInk(db, write(packet("move", { kind: "move", moves: [changed] })))
  ).toThrow();
  expect(() => commitPdfInk(db, { ...group, source: sibling })).toThrow();
  expect(pendingPdfInk(db, workbook)).toEqual([]);
});

it("仅手写的离屏页能导出，新增切口使旧读版本失效，整擦不影响另一页", () => {
  save(writeStroke("p1", 0));
  save(writeStroke("p7"));
  const [first, last] = pdfInkExportPages(db, workbook);
  expect([first.pageIndex, last.pageIndex]).toEqual([0, 6]);
  const cut = write(
    packet("cut", { kind: "erase", erasures: [{ id: "cut1", strokeId: "p7", mask: cutAt(40) }] })
  );
  stagePdfInk(db, cut);
  expect(() => pdfInkExportPages(db, workbook)).toThrow();
  commitPdfInk(db, cut);
  expect(() => readPdfInkPage(db, workbook, 6, last.digest)).toThrow();
  save(packet("hide", { kind: "erase", erasures: [{ id: "hide1", strokeId: "p7", mask: null }] }));
  expect(pdfInkExportPages(db, workbook).filter(p => p.visible)).toEqual([first]);
});

it("删除有待存笔迹的书会回滚，写完再删除只清理本书的笔、切口和本机回执", async () => {
  save(writeStroke("a"));
  save(writeStroke("b"), sibling);
  const edit = write(
    packet("cut", { kind: "erase", erasures: [{ id: "local", strokeId: "a", mask: cutAt(30) }] })
  );
  stagePdfInk(db, edit);
  await expect(PdfTable.removePdf(db, workbook.pdfId)).rejects.toThrow();
  expect(pendingPdfInk(db, workbook)).toEqual([edit.packet]);
  expect(commitPdfInk(db, edit)).toBe("saved");
  // 删除会等待关联会话完成准备。另一个阅读器可能在这期间保存完一笔。
  const deletion = PdfTable.removePdf(db, workbook.pdfId);
  expect(save(writeStroke("during-delete"))).toBe("saved");
  await expect(deletion).rejects.toThrow();
  expect(page().strokes.map(s => s.id)).toEqual(["a", "during-delete"]);
  const retry = PdfTable.removePdf(db, workbook.pdfId);
  expect(
    save(packet("during-erase", { kind: "restore", targets: [{ id: "local", strokeId: "a" }] }))
  ).toBe("saved");
  await expect(retry).rejects.toThrow();
  expect(page().erasures).toEqual([]);
  save(
    packet("redo", { kind: "erase", erasures: [{ id: "again", strokeId: "a", mask: cutAt(30) }] })
  );
  expect(page().erasures.map(item => item.id)).toEqual(["again"]);
  expect(await PdfTable.removePdf(db, workbook.pdfId)).toBe(1);
  expect(
    db.prepare("SELECT 1 FROM pdf_ink_operations WHERE pdf_id=?").get(workbook.pdfId)
  ).toBeUndefined();
  expect(db.prepare("SELECT 1 FROM pdf_ink_erasures WHERE stroke_id='a'").get()).toBeUndefined();
  expect(
    db.prepare("SELECT 1 FROM pdf_ink_strokes WHERE pdf_id=?").get(workbook.pdfId)
  ).toBeUndefined();
  expect(page(sibling).strokes.map(s => s.id)).toEqual(["b"]);
  expect(commitPdfInk(db, write(writeStroke("b"), sibling))).toBe("saved");
});

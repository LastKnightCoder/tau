// @vitest-environment node
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WhiteboardJournal, journalKey, stateHash } from "../journal";

it("日志升级到版本 2 保留已有记录，更高版本备份后新建", () => {
  const directory = mkdtempSync(join(tmpdir(), "whiteboard-journal-version-"));
  const path = join(directory, "journal.db");
  try {
    const original = new Database(path);
    original.exec(
      "CREATE TABLE marker(value TEXT); INSERT INTO marker VALUES('preserved'); PRAGMA user_version=1;"
    );
    original.close();
    const journal = new WhiteboardJournal(path);
    expect(journal.db.pragma("user_version", { simple: true })).toBe(2);
    expect(journal.db.prepare("SELECT value FROM marker").get()).toEqual({ value: "preserved" });
    journal.db.pragma("user_version=3");
    journal.close();
    const rebuilt = new WhiteboardJournal(path);
    expect(rebuilt.db.pragma("user_version", { simple: true })).toBe(2);
    expect(
      rebuilt.db.prepare("SELECT 1 FROM sqlite_master WHERE name='marker'").get()
    ).toBeUndefined();
    rebuilt.close();
    expect(
      readdirSync(join(directory, "discarded")).some(name => name.endsWith("version-3-journal.db"))
    ).toBe(true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("资料库别名还有未投影的编辑时，回收不能切换代次", () => {
  const journal = new WhiteboardJournal(":memory:");
  try {
    const state = Uint8Array.of(1),
      hash = stateHash(state);
    const original = {
      databaseName: "library",
      sourceId: "source",
      documentId: "board",
      baselineId: "base",
      epoch: 0,
      revision: 1,
      projectedRevision: 1,
      hash,
      projectedHash: hash,
      state,
    };
    const alias = { ...original, databaseName: "library.db" };
    journal.seed(original, []);
    journal.seed(alias, []);
    const change = Uint8Array.of(2);
    const durable = journal.append(alias, "draft", change, change, []);
    expect(journal.prepareReclaim(original, stateHash(change))).toBe(false);
    expect(journal.load(journalKey(alias))).toEqual(durable);
    expect(journal.load(journalKey(original))).toEqual(original);
  } finally {
    journal.close();
  }
});

it("整库替换只释放同库的个人日志，双后缀文件不能接管相邻资料库", () => {
  const journal = new WhiteboardJournal(":memory:");
  try {
    const state = Uint8Array.of(1);
    const original = {
      databaseName: "A.db",
      sourceId: "source",
      documentId: "board",
      baselineId: "base",
      epoch: 0,
      revision: 1,
      projectedRevision: 1,
      hash: stateHash(state),
      projectedHash: stateHash(state),
      state,
    };
    const alias = { ...original, databaseName: "A" };
    const separate = { ...original, databaseName: "A.db.db" };
    const room = { ...alias, baselineId: "room:shared" };
    const other = { ...original, databaseName: "B.db" };
    for (const row of [original, alias, separate, room, other]) journal.seed(row, []);
    journal.releaseLibrary("A.db.db");
    expect(journal.load(journalKey(separate))).toBeNull();
    for (const row of [original, alias, room, other])
      expect(journal.load(journalKey(row))).toEqual(row);
    journal.releaseLibrary("A.db");
    for (const row of [original, alias]) expect(journal.load(journalKey(row))).toBeNull();
    for (const row of [room, other]) expect(journal.load(journalKey(row))).toEqual(row);
  } finally {
    journal.close();
  }
});

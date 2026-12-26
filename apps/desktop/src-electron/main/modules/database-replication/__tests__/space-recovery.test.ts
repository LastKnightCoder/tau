// @vitest-environment node
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import schema from "@tau/db-schema/schema/main.sql?raw";
import Database from "better-sqlite3";
import { expect, it, onTestFinished } from "vitest";
import { optimizeSpace } from "../manual-space";
import { recoverSpace } from "../space-recovery";
import { inspectSnapshot, removeDuplicate } from "../space-snapshot";

function library() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tau-space-recovery-")));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  const file = join(root, "main.db");
  const db = new Database(file);
  try {
    db.pragma("auto_vacuum=INCREMENTAL");
    db.exec(schema);
    db.exec(`
      INSERT INTO library_identity VALUES(1,'source','baseline',NULL,1);
      INSERT INTO schema_meta VALUES('local_generation','local',1);
      INSERT INTO contents(id,create_time,update_time,content,count,ref_count)
        VALUES(1,1,1,'["first"]',0,1);
      INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision)
        VALUES(1,'article',4,'[]','body');
      INSERT INTO content_history_versions(id,document_id,sequence,version_key,checkpoint,metadata,state)
        VALUES(json_array('article','v0'),'article',0,'v0',1,'{"time":1,"kind":"baseline"}',x'ABCD');
      INSERT INTO replica_events VALUES('event','author',1,1,x'1234',0);
      INSERT INTO replica_outbox VALUES('event');
      INSERT INTO replica_inbox VALUES('inbound',x'5678',NULL,'known',NULL);
      INSERT INTO replica_capture_state SELECT 'main','{}',schema_version FROM pragma_schema_version;
      INSERT INTO schema_meta VALUES('padding',zeroblob(131072),1);
      DELETE FROM schema_meta WHERE key='padding';`);
  } finally {
    db.close();
  }
  const control = new Int32Array(new SharedArrayBuffer(4));
  const backup = (current = false) => {
    const dir = file + (current ? ".tau-space" : ".tau-space.recovery-" + randomUUID());
    mkdirSync(dir);
    writeFileSync(join(dir, "owner"), "tau-space-v1");
    const copy = join(dir, "snapshot.db");
    copyFileSync(file, copy);
    return copy;
  };
  const retained = () =>
    readdirSync(root)
      .map(name => join(root, name, "snapshot.db"))
      .filter(path => existsSync(path));
  return { file, root, backup, retained, control, recover: () => recoverSpace(file, control) };
}

function update(file: string, sql: string) {
  const db = new Database(file, { fileMustExist: true });
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

it("仅有相似库名或不合法恢复目录时不打开主库", async () => {
  const { file, root, backup, recover } = library();
  const similar = file + ".tau-space.recovery-bak";
  renameSync(dirname(backup()), similar);
  mkdirSync(join(root, "other.db.tau-space"));
  rmSync(file);
  expect(await recover()).toBe("none");
  expect(existsSync(file)).toBe(false);
  expect(existsSync(join(similar, "snapshot.db"))).toBe(true);
});

it("取消和同路径换库都让路，重启后可清理与稳定主库相同的旧恢复副本", async () => {
  const { file, backup, control, recover } = library();
  const copy = backup();
  const old = statSync(file, { bigint: true });
  const bytes = readFileSync(file);
  Atomics.store(control, 0, 1);
  expect(await recover()).toBe("deferred");
  expect(readFileSync(copy).equals(bytes)).toBe(true);
  Atomics.store(control, 0, 0);
  renameSync(file, file + ".old");
  copyFileSync(file + ".old", file);
  expect(await recoverSpace(file, control, old)).toBe("deferred");
  expect(readFileSync(copy).equals(bytes)).toBe(true);
  const inode = statSync(file, { bigint: true }).ino;
  expect(await recover()).toBe("recovered");
  expect(existsSync(dirname(copy))).toBe(false);
  expect(await recover()).toBe("none");
  expect(statSync(file, { bigint: true }).ino).toBe(inode);
  expect(readFileSync(file).equals(bytes)).toBe(true);
});

it.each([true, false])(
  "差异旧副本缩页去重后仍保留正文、历史和同步材料（有本机代次 %s）",
  async generation => {
    const { file, backup, retained, recover } = library();
    if (!generation) update(file, "DELETE FROM schema_meta WHERE key='local_generation'");
    const current = backup(true);
    backup();
    update(file, `UPDATE contents SET content='["later"]' WHERE id=1`);
    const original = readFileSync(file);
    expect(statSync(current).size).toBe(original.length);
    expect(await recover()).toBe("recovered");
    expect(readFileSync(file).equals(original)).toBe(true);
    expect(existsSync(dirname(current))).toBe(false);
    const copies = retained();
    expect(copies).toHaveLength(1);
    const [copy] = copies;
    expect(statSync(copy).size).toBeLessThan(original.length);
    const old = new Database(copy, { readonly: true, fileMustExist: true });
    try {
      expect(old.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(
        old
          .prepare(`
      SELECT content,hex(h.state) AS history,hex(e.payload) AS outgoing,
        hex(i.payload) AS incoming, c.schema_cookie=s.schema_version AS registered
      FROM contents JOIN content_documents d ON d.content_id=contents.id
      JOIN content_history_versions h ON h.document_id=d.document_id,
        replica_outbox o JOIN replica_events e ON o.event_id=e.id,
        replica_inbox i, replica_capture_state c, pragma_schema_version s
    `)
          .get()
      ).toEqual({
        content: '["first"]',
        history: "ABCD",
        outgoing: "1234",
        incoming: "5678",
        registered: 1,
      });
    } finally {
      old.close();
    }
  }
);

it("主文件字节未变但 WAL 有新编辑时保留旧版且不替主库执行检查点", async () => {
  const { file, backup, retained, recover } = library();
  const copy = backup(true);
  const db = new Database(file);
  try {
    db.exec(`PRAGMA wal_autocheckpoint=0; UPDATE contents SET content='["new"]' WHERE id=1`);
    const wal = readFileSync(file + "-wal");
    expect(wal.length).toBeGreaterThan(0);
    expect(readFileSync(file).equals(readFileSync(copy))).toBe(true);
    await recover();
    expect(readFileSync(file + "-wal").equals(wal)).toBe(true);
    expect(db.prepare("SELECT content FROM contents WHERE id=1").pluck().get()).toBe('["new"]');
    const copies = retained();
    expect(copies).toHaveLength(1);
    const old = new Database(copies[0], { readonly: true, fileMustExist: true });
    try {
      expect(old.prepare("SELECT content FROM contents WHERE id=1").pluck().get()).toBe(
        '["first"]'
      );
    } finally {
      old.close();
    }
    expect(db.prepare("UPDATE contents SET update_time=2 WHERE id=1").run().changes).toBe(1);
  } finally {
    db.close();
  }
});

it.each(["snapshot.db-wal", "snapshot.db-journal", "owner", "unknown"])(
  "存在未合入日志、所有权不明或出现额外文件时原样保留 %s",
  async name => {
    const { backup, recover } = library();
    const copy = backup();
    const pending = join(dirname(copy), name);
    writeFileSync(pending, "pending");
    const before = readFileSync(copy);
    expect(await recover()).toBe("attention");
    expect(readFileSync(pending, "utf8")).toBe("pending");
    expect(readFileSync(copy).equals(before)).toBe(true);
  }
);

it.each([
  ["代次不同", "UPDATE schema_meta SET value='other' WHERE key='local_generation'"],
  ["来源不同", "UPDATE library_identity SET source_id='other'"],
  ["基线不同", "UPDATE library_identity SET baseline_id='other'"],
  ["历史损坏", "UPDATE content_history_versions SET payload_codec='gzip-v1',state=zeroblob(120)"],
])("%s 时不移动或压缩唯一副本", async (_, sql) => {
  const { backup, recover } = library();
  const copy = backup(true);
  update(copy, sql);
  const before = readFileSync(copy);
  expect(await recover()).toBe("attention");
  expect(readFileSync(copy).equals(before)).toBe(true);
});

it("缺失所有权或中途截断的副本不能作为清理依据", async () => {
  const { backup, recover } = library();
  const copy = backup(true);
  const owner = join(dirname(copy), "owner");
  rmSync(owner);
  expect(await recover()).toBe("attention");
  expect(existsSync(copy)).toBe(true);
  writeFileSync(owner, "tau-space-v1");
  writeFileSync(copy, "truncated");
  expect(await recover()).toBe("attention");
  expect(readFileSync(copy, "utf8")).toBe("truncated");
});

it("副本硬链接、目录链接和日志链接均不能把清理重定向至其他文件", async () => {
  const { root, backup, recover } = library();
  const copy = backup(true);
  const outside = join(root, "external.db");
  renameSync(copy, outside);
  const original = readFileSync(outside);
  linkSync(outside, copy);
  expect(await recover()).toBe("attention");
  expect(existsSync(copy)).toBe(true);
  rmSync(copy);
  copyFileSync(outside, copy);
  const dir = dirname(copy);
  const target = join(root, "unrelated");
  renameSync(dir, target);
  symlinkSync(target, dir, "junction");
  expect(await recover()).toBe("attention");
  expect(lstatSync(dir).isSymbolicLink()).toBe(true);
  expect(readFileSync(copy).equals(original)).toBe(true);
  if (process.platform !== "win32") {
    rmSync(dir);
    renameSync(target, dir);
    symlinkSync(outside, copy + "-shm");
    expect(await recover()).toBe("attention");
    expect(lstatSync(copy + "-shm").isSymbolicLink()).toBe(true);
  }
  expect(readFileSync(outside).equals(original)).toBe(true);
});

it("主库被写事务独占时保留副本，释放写锁后可以重试", async () => {
  const { file, backup, recover } = library();
  update(file, "PRAGMA journal_mode=DELETE");
  const copy = backup();
  const before = readFileSync(copy);
  const writer = new Database(file, { fileMustExist: true });
  try {
    writer.exec("BEGIN EXCLUSIVE");
    expect(await recover()).toBe("deferred");
    expect(readFileSync(copy).equals(before)).toBe(true);
    writer.exec("ROLLBACK");
  } finally {
    writer.close();
  }
  expect(await recover()).toBe("recovered");
  expect(existsSync(copy)).toBe(false);
});

it("旧副本末页后的未知数据不能随 SQLite 空闲页被截断", async () => {
  const { backup, recover } = library();
  const copy = backup(true);
  appendFileSync(copy, "unknown trailing material");
  const original = readFileSync(copy);
  expect(await recover()).toBe("attention");
  expect(readFileSync(copy).equals(original)).toBe(true);
});

it("最后核验期间副本出现非空 WAL 时，主文件和日志都必须保留", () => {
  const { backup } = library();
  const copy = backup();
  const original = readFileSync(copy);
  const snapshot = inspectSnapshot(dirname(copy));
  const wal = copy + "-wal";
  expect(() => removeDuplicate(snapshot, () => writeFileSync(wal, "just committed"))).toThrow();
  expect(readFileSync(wal, "utf8")).toBe("just committed");
  expect(readFileSync(copy).equals(original)).toBe(true);
});

it("风险副本需要提示，另一个被独占的副本仍需稍后重试", async () => {
  const { backup, recover } = library();
  const copy = backup();
  const damaged = backup(true);
  rmSync(join(dirname(damaged), "owner"));
  const writer = new Database(copy, { fileMustExist: true });
  try {
    writer.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
    expect(await recover()).toBe("attention-retry");
    writer.exec("ROLLBACK");
  } finally {
    writer.close();
  }
  expect(existsSync(copy)).toBe(true);
  const before = statSync(copy).size;
  expect(await recover()).toBe("attention");
  expect(statSync(copy).size).toBeLessThan(before);
  expect(existsSync(damaged)).toBe(true);
});

it("重新手动优化拒绝外来文件，确认归属后完整存放中断副本和日志", async () => {
  const { file, backup, retained } = library();
  const copy = backup(true);
  const extra = join(dirname(copy), "personal");
  writeFileSync(copy, "partial");
  writeFileSync(copy + "-wal", "pending");
  writeFileSync(extra, "unrelated");
  const db = new Database(file, { fileMustExist: true });
  const optimize = () =>
    optimizeSpace(db, new Int32Array(new SharedArrayBuffer(4)), () => undefined);
  try {
    await expect(optimize()).rejects.toThrow();
    expect(readFileSync(extra, "utf8")).toBe("unrelated");
    rmSync(extra);
    expect((await optimize()).kind).toBe("completed");
    expect(existsSync(dirname(copy))).toBe(false);
    const copies = retained();
    expect(copies).toHaveLength(1);
    expect(readFileSync(copies[0], "utf8")).toBe("partial");
    expect(readFileSync(copies[0] + "-wal", "utf8")).toBe("pending");
  } finally {
    db.close();
  }
});

it("手动优化建好快照后同路径换件，停止时拒绝删除替换件", async () => {
  const { file, root, control } = library();
  const copy = join(file + ".tau-space", "snapshot.db");
  const replacement = join(root, "replacement.db");
  copyFileSync(file, replacement);
  update(replacement, `UPDATE contents SET content='["other"]' WHERE id=1`);
  const original = readFileSync(replacement);
  const db = new Database(file, { fileMustExist: true });
  try {
    await expect(
      optimizeSpace(db, control, event => {
        if (event.stage === "compact-content" && existsSync(replacement)) {
          renameSync(copy, join(root, "verified.db"));
          renameSync(replacement, copy);
          Atomics.store(control, 0, 1);
        }
      })
    ).rejects.toThrow();
    expect(readFileSync(copy).equals(original)).toBe(true);
    expect(db.prepare("SELECT content FROM contents WHERE id=1").pluck().get()).toBe('["first"]');
  } finally {
    db.close();
  }
});

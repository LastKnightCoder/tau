// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { ContentSaveSnapshot } from "../content-document-state";
import { LocalContentCheckpoint } from "../local-content-checkpoint";
import { localContentNative } from "./content-state-native";
import type { ContentDetailResponse } from "../../types";
import * as Y from "yjs";
import {
  base64ToBytes,
  NodeTree,
  readDocumentIdentity,
  indexCacheRecoveryPage,
  type DocumentHistoryEntry,
} from "@tau/collaboration";
import { recoverNativeCache, NativeCacheRecovery } from "../cache-recovery";
import type { CachedContentSession } from "../tauri";
import {
  nativeCachePort,
  exportCacheDraftParity,
  nativeCacheFixture,
} from "./cache-recovery.native-ports";
import { registerCacheDraftView } from "../cache-draft-views";

const io = vi.hoisted(() => ({
  port: undefined as ReturnType<typeof nativeCachePort> | undefined,
  loseAck: false,
  beforeAdopt: undefined as (() => Promise<void>) | undefined,
  beforePromote: undefined as (() => Promise<void>) | undefined,
  losePromotionAck: false,
}));
vi.mock("../tauri", () => ({
  collabCacheRecoveryIndex: async (payload: unknown) => {
    if (!io.port) throw new Error("no native cache");
    return io.port.request({ action: "index", payload });
  },
  collabCacheRecoveryRead: async (payload: Record<string, unknown>) => {
    if (!io.port) throw new Error("no native cache");
    return io.port.request({ action: "read", payload });
  },
  collabReadCache: async (id: string) => {
    if (!io.port) throw new Error("no native cache");
    return io.port.request({ action: "cache", id });
  },
  collabAdoptCache: async (write: unknown, adoption: unknown, draftRevision: unknown) => {
    if (!io.port) throw new Error("no native cache");
    const before = io.beforeAdopt;
    io.beforeAdopt = undefined;
    await before?.();
    const value = await io.port.request({
      action: "adopt",
      payload: { write, adoption, draftRevision },
    });
    if (io.loseAck) {
      io.loseAck = false;
      throw new Error("lost acknowledgement");
    }
    return value;
  },
  collabPromoteCache: async (
    metadata: unknown,
    expectedRevision: unknown,
    draftRevision: unknown
  ) => {
    if (!io.port) throw new Error("no native cache");
    const before = io.beforePromote;
    io.beforePromote = undefined;
    await before?.();
    const value = await io.port.request({
      action: "promote",
      payload: { metadata, expectedRevision, draftRevision },
    });
    if (io.losePromotionAck) {
      io.losePromotionAck = false;
      throw new Error("lost promotion acknowledgement");
    }
    return value;
  },
}));
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  io.loseAck = false;
  io.beforeAdopt = undefined;
  io.beforePromote = undefined;
  io.losePromotionAck = false;
  for (const run of cleanup.splice(0).reverse()) await run();
  io.port = undefined;
});
const sqlText = (value: unknown) => "'" + String(value).replaceAll("'", "''") + "'";
const code = (doc: Y.Doc) => {
  const tree = new NodeTree(doc);
  try {
    return tree.textField("source", "code").toString();
  } finally {
    tree.dispose();
  }
};
async function fixture(
  value = "未确认源码",
  shared = false,
  withDraft = true,
  createCurrent = true,
  archive = true
) {
  const f = await nativeCacheFixture(cleanup, value, shared, withDraft, createCurrent, archive);
  io.port = f.port;
  const recover = () =>
    recoverNativeCache({
      doc: f.doc,
      metadata: f.metadata,
      paths: new Map(),
      origin: "native-recovery",
      check: () => undefined,
    });
  return { ...f, recover };
}

function archivedHistory(port: ReturnType<typeof nativeCachePort>) {
  const request = { action: "history", document: "document" };
  return {
    list: () => port.request<DocumentHistoryEntry[]>(request),
    read: (sequence: number) =>
      port.request<{ updates: string[]; previousUpdates: string[] | null }>({
        ...request,
        sequence,
      }),
  };
}

// 从归档返回的链独立回放，混入旧缓存前缀会掩盖缺失的起点或离线增量。
function expectReplay(updates: string[] | null, expected: Uint8Array) {
  if (!updates) throw new Error("归档缺少前态");
  const replay = new Y.Doc({ gc: false });
  try {
    for (const update of updates) {
      Y.applyUpdate(replay, base64ToBytes(update));
      expect(replay.store.pendingStructs).toBeNull();
      expect(replay.store.pendingDs).toBeNull();
    }
    expect(Y.encodeStateAsUpdate(replay)).toEqual(expected);
  } finally {
    replay.destroy();
  }
}

const run = it.runIf(Boolean(process.env.TAU_NATIVE_CACHE_RECOVERY_BIN));
run("同一正文换代后用新快照接续历史，保留先前编辑", async () => {
  const f = await fixture("", false, false, false, false);
  const history = archivedHistory(f.port);
  const earlier = (await history.list()).find(entry => entry.kind === "edit");
  if (!earlier) throw new Error("缺少换代前的编辑");
  const original = Y.encodeStateAsUpdate(f.peer);
  const tree = new NodeTree(f.peer);
  try {
    tree.textField("source", "code").insert(4, "乙");
    const metadata = structuredClone(f.metadata);
    if (!metadata.source) throw new Error("缺少会话来源");
    metadata.source.generation = "next";
    metadata.id = "local:library:document:next";
    const write = (state: Uint8Array) => ({ ...f.write(state), metadata, documentId: metadata.id });
    const before = Y.encodeStateAsUpdate(f.peer);
    const revision = await f.port.request({
      action: "snapshot",
      payload: write(before),
    });
    const vector = Y.encodeStateVector(f.peer);
    tree.textField("source", "code").insert(5, "丙");
    expect(code(f.peer)).toBe("原文离线乙丙");
    await f.port.request({
      action: "append",
      payload: {
        ...write(Y.encodeStateAsUpdate(f.peer, vector)),
        expectedRevision: revision,
        history: { operationId: "next-edit" },
      },
    });
    const edit = (await history.list()).find(entry => entry.operationId === "next-edit");
    if (!edit) throw new Error("缺少换代后的编辑");
    const version = await history.read(edit.sequence);
    expectReplay(version.previousUpdates, before);
    expectReplay(version.updates, Y.encodeStateAsUpdate(f.peer));
    expectReplay((await history.read(earlier.sequence)).updates, original);
  } finally {
    tree.dispose();
  }
});

run("普通离线增量恢复后继续编辑，归档独立回放包含恢复的前态与后续输入", async () => {
  const f = await fixture("", false, false);
  const revision = await f.recover();
  expect(code(f.doc)).toBe("原文离线");
  const before = Y.encodeStateAsUpdate(f.doc);
  const vector = Y.encodeStateVector(f.doc);
  const tree = new NodeTree(f.doc);
  try {
    tree.textField("source", "code").insert(4, "丙");
    expect(code(f.doc)).toBe("原文离线丙");
    await f.port.request({
      action: "append",
      payload: {
        ...f.write(Y.encodeStateAsUpdate(f.doc, vector)),
        expectedRevision: revision,
        history: { operationId: "after-recovery" },
      },
    });
    const history = archivedHistory(f.port);
    const edit = (await history.list()).find(entry => entry.operationId === "after-recovery");
    if (!edit) throw new Error("缺少恢复后的编辑");
    const version = await history.read(edit.sequence);
    expectReplay(version.previousUpdates, before);
    expectReplay(version.updates, Y.encodeStateAsUpdate(f.doc));
  } finally {
    tree.dispose();
  }
});

run("只剩原行时按稳定正文和出生定位当前编号，改名与旧编号不影响恢复发现", async () => {
  const f = await fixture("关闭正文的源码", false, true, false);
  expect(f.read("SELECT id FROM sessions")).toEqual([]);
  await f.port.request({
    action: "mainSQL",
    sql: "PRAGMA foreign_keys=ON; BEGIN; PRAGMA defer_foreign_keys=ON;UPDATE contents SET id=19 WHERE id=7;UPDATE content_documents SET content_id=19 WHERE content_id=7;COMMIT;",
  });
  const port = new NativeCacheRecovery();
  await indexCacheRecoveryPage(port, "", 4, () => undefined);
  const payload = {
    expectedDatabaseName: "renamed",
    expectedGeneration: "generation",
    after: "",
    limit: 4,
  };
  const page = await f.port.request<{ entries: { contentId: number; cacheId: string }[] }>({
    action: "discoveryPage",
    payload,
  });
  expect(page.entries).toMatchObject([{ contentId: 19, cacheId: f.metadata.id }]);
  if (!f.metadata.source) throw new Error("source missing");
  f.metadata.source.databaseName = "renamed";
  f.metadata.source.contentId = 19;
  await f.recover();
  expect(code(f.doc)).toBe("关闭正文的源码");
  await f.port.request({
    action: "mainSQL",
    sql: "UPDATE contents SET create_time=2 WHERE id=19;",
  });
  expect(
    (await f.port.request<{ entries: unknown[] }>({ action: "discoveryPage", payload })).entries
  ).toEqual([]);
  await expect(
    f.port.request({
      action: "discoveryPage",
      payload: { ...payload, expectedGeneration: "replaced" },
    })
  ).rejects.toThrow("DATABASE_REPLACED");
});
run("来源索引COMMIT失败保全原包，提交丢确认后重试不再读取未变化原字节", async () => {
  const f = await fixture();
  const originals = f.read("SELECT * FROM recovery_record_parts ORDER BY record_id,part_index");
  await f.port.request({
    action: "sql",
    sql: "CREATE TABLE discovery_fault_parent(id TEXT PRIMARY KEY);CREATE TABLE discovery_fault_child(id TEXT REFERENCES discovery_fault_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_discovery AFTER INSERT ON cache_recovery_sources BEGIN INSERT INTO discovery_fault_child VALUES('missing');END;",
  });
  await expect(
    indexCacheRecoveryPage(new NativeCacheRecovery(), "", 4, () => undefined)
  ).rejects.toThrow("FOREIGN KEY");
  expect(f.read("SELECT * FROM cache_recovery_sources")).toEqual([]);
  expect(f.read("SELECT * FROM recovery_record_parts ORDER BY record_id,part_index")).toEqual(
    originals
  );
  await f.port.request({ action: "sql", sql: "DROP TRIGGER fail_discovery;" });
  const port = new NativeCacheRecovery(),
    index = port.index.bind(port);
  vi.spyOn(port, "index").mockImplementationOnce(async (...args) => {
    await index(...args);
    throw new Error("lost index acknowledgement");
  });
  await expect(indexCacheRecoveryPage(port, "", 4, () => undefined)).rejects.toThrow(
    "lost index acknowledgement"
  );
  const reads = vi.spyOn(f.port, "request");
  await indexCacheRecoveryPage(new NativeCacheRecovery(), "", 4, () => undefined);
  expect(
    reads.mock.calls.filter(
      ([input]) =>
        input.action === "read" && (input.payload as { action?: string })?.action === "parts"
    )
  ).toEqual([]);
  expect(f.read("SELECT * FROM recovery_record_parts ORDER BY record_id,part_index")).toEqual(
    originals
  );
});

for (const archived of [false, true])
  run(
    `${archived ? "已归档" : "活动"}旧稿在两个编辑视图都退出前不转换纯文本`,
    async () => {
      const f = await fixture("未确认源码", false, true, true, archived);
      const first = registerCacheDraftView(f.metadata),
        second = registerCacheDraftView(f.metadata);
      cleanup.push(first, second);
      await f.recover();
      expect(code(f.doc)).toBe("原文离线");
      if (archived)
        expect(
          f.read(
            "SELECT id FROM cache_recovery_adoptions WHERE id IN (SELECT adoption_id FROM cache_recovery_adoption_materials WHERE record_id IN (SELECT id FROM recovery_records WHERE table_name='input_drafts'))"
          )
        ).toEqual([]);
      else expect(f.read("SELECT id FROM cache_recovery_batches")).toEqual([]);
      first();
      await f.recover();
      expect(code(f.doc)).toBe("原文离线");
      second();
      const replacement = registerCacheDraftView(f.metadata);
      cleanup.push(replacement);
      first();
      second();
      await f.recover();
      expect(code(f.doc)).toBe("原文离线");
      replacement();
      await f.recover();
      expect(code(f.doc)).toBe("未确认源码");
      const state = Y.encodeStateAsUpdate(f.doc);
      await f.recover();
      expect(Y.encodeStateAsUpdate(f.doc)).toEqual(state);
    },
    30_000
  );

run(
  "活动原稿交接COMMIT失败回滚全部原包和标记，重试才确认原稿",
  async () => {
    const f = await fixture("未确认源码", false, true, true, false);
    await f.port.request({
      action: "sql",
      sql: "PRAGMA foreign_keys=ON;CREATE TABLE cache_recovery_fault_parent(id TEXT PRIMARY KEY);CREATE TABLE cache_recovery_fault_child(id TEXT REFERENCES cache_recovery_fault_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_promotion AFTER INSERT ON cache_recovery_drafts BEGIN INSERT INTO cache_recovery_fault_child VALUES('missing');END;",
    });
    const before = Y.encodeStateAsUpdate(f.doc);
    await expect(f.recover()).rejects.toThrow("FOREIGN KEY");
    expect(Y.encodeStateAsUpdate(f.doc)).toEqual(before);
    expect(f.read("SELECT id FROM cache_recovery_drafts")).toEqual([]);
    expect(f.read("SELECT id FROM cache_recovery_batches")).toEqual([]);
    expect(
      f.read(
        "SELECT name FROM sqlite_schema WHERE name IN ('recovery_records','recovery_record_parts')"
      )
    ).toEqual([]);
    expect(f.read("SELECT applied FROM input_drafts")).toEqual([{ applied: 0 }]);
    await f.port.request({ action: "sql", sql: "DROP TRIGGER fail_promotion" });
    await f.recover();
    expect(code(f.doc)).toBe("未确认源码");
    expect(f.read("SELECT applied FROM input_drafts")).toEqual([{ applied: 1 }]);
  },
  30_000
);

run(
  "交接已提交但丢确认时保持原队列，重试不重复归档或输入",
  async () => {
    const f = await fixture("未确认源码", false, true, true, false);
    io.losePromotionAck = true;
    await expect(f.recover()).rejects.toThrow("lost promotion acknowledgement");
    expect(f.read("SELECT applied FROM input_drafts")).toEqual([{ applied: 0 }]);
    const packets = f.read(
      "SELECT record_id,part_index,data FROM recovery_record_parts ORDER BY record_id,part_index"
    );
    await f.recover();
    expect(code(f.doc)).toBe("未确认源码");
    expect(
      f.read(
        "SELECT record_id,part_index,data FROM recovery_record_parts ORDER BY record_id,part_index"
      )
    ).toEqual(packets);
  },
  30_000
);
run("同键同基线的其他库或代次不能用更高序号覆盖本机草稿", async () => {
  const f = await fixture("当前输入", false, true, true, false);
  for (const field of ["databaseName", "generation"]) {
    await expect(
      f.port.request({
        action: "input",
        payload: {
          documentId: f.metadata.id,
          localSource: { ...f.metadata.source, [field]: "other" },
          baselineId: "baseline",
          epoch: 0,
          viewId: "view",
          nodeId: "source",
          field: "code",
          value: "迟到输入",
          revision: "revision-2",
          sequence: 2,
          baseValue: "原文离线",
        },
      })
    ).rejects.toThrow("CONTENT_SOURCE_CONFLICT");
    expect(f.read("SELECT value,sequence,applied FROM input_drafts")).toEqual([
      { value: "当前输入", sequence: 1, applied: 0 },
    ]);
  }
});
run(
  "缓存让位前的后到草稿不能被旧修订释放，重读后才完整保全",
  async () => {
    const f = await fixture("较早输入", false, true, true, false);
    const observed = await f.port.request<{ revision: string; draftRevision: string }>({
      action: "cache",
      id: f.metadata.id,
    });
    await f.port.request({
      action: "input",
      payload: {
        documentId: f.metadata.id,
        localSource: f.metadata.source,
        baselineId: "baseline",
        epoch: 0,
        viewId: "view",
        nodeId: "source",
        field: "code",
        value: "后到输入",
        revision: "revision-2",
        sequence: 2,
        baseValue: "原文离线",
      },
    });
    await expect(
      f.port.request({
        action: "discard",
        id: f.metadata.id,
        expectedRevision: observed.revision,
        draftRevision: observed.draftRevision,
      })
    ).rejects.toThrow("COLLAB_CACHE_CONFLICT");
    expect(f.read("SELECT value,sequence FROM input_drafts")).toEqual([
      { value: "后到输入", sequence: 2 },
    ]);
    expect(f.read("SELECT id FROM cache_recovery_batches")).toEqual([]);
    const current = await f.port.request<{ revision: string; draftRevision: string }>({
      action: "cache",
      id: f.metadata.id,
    });
    await f.port.request({
      action: "discard",
      id: f.metadata.id,
      expectedRevision: current.revision,
      draftRevision: current.draftRevision,
    });
    await f.recover();
    expect(code(f.doc)).toBe("后到输入");
  },
  30_000
);

for (const stage of ["promote", "adopt"] as const)
  run(
    `${stage === "promote" ? "交接" : "接纳"}期间后到的草稿由准确前缀保护并按更高序号恢复`,
    async () => {
      const f = await fixture("旧稿：原文离线", false, true, true, false);
      io[stage === "promote" ? "beforePromote" : "beforeAdopt"] = async () => {
        await f.port.request({
          action: "input",
          payload: {
            documentId: f.metadata.id,
            localSource: f.metadata.source,
            baselineId: "baseline",
            epoch: 0,
            viewId: "view",
            nodeId: "source",
            field: "code",
            value: "后到输入",
            revision: "revision-2",
            sequence: 2,
            baseValue: "原文离线",
          },
        });
      };
      await f.recover();
      expect(code(f.doc)).toBe("后到输入");

      expect(f.read("SELECT sequence,applied,value FROM input_drafts")).toEqual([
        { sequence: 2, applied: 1, value: "后到输入" },
      ]);
      expect(
        f.read(
          "SELECT metadata FROM local_content_history WHERE json_extract(metadata,'$.source')='cache-recovery'"
        )
      ).toHaveLength(1);
      await f.recover();
      expect(code(f.doc)).toBe("后到输入");
      if (stage === "adopt") {
        const vector = Y.encodeStateVector(f.doc),
          tree = new NodeTree(f.doc);
        try {
          const text = tree.textField("source", "code");
          text.delete(0, text.length);
          text.insert(0, "原文离线");
        } finally {
          tree.dispose();
        }
        await f.port.request({
          action: "append",
          payload: f.write(Y.encodeStateAsUpdate(f.doc, vector)),
        });
        const cached = await f.port.request<{ revision: string; draftRevision: string }>({
          action: "cache",
          id: f.metadata.id,
        });
        await f.port.request({
          action: "discard",
          id: f.metadata.id,
          expectedRevision: cached.revision,
          draftRevision: cached.draftRevision,
        });
        await f.port.request({
          action: "snapshot",
          payload: f.write(Y.encodeStateAsUpdate(f.doc)),
        });
        await f.recover();
        expect(code(f.doc)).toBe("原文离线");
      }
    },
    30_000
  );

run(
  "实际输入生产者保留未知旧列，指纹也核验坏文本原字节与分片尾部",
  async () => {
    const f = await fixture("初稿", false, true, true, false);
    await f.port.request({
      action: "sql",
      sql: "ALTER TABLE input_drafts ADD COLUMN future BLOB;ALTER TABLE input_drafts ADD COLUMN bad_text TEXT;UPDATE input_drafts SET future=zeroblob(16387),bad_text=CAST(x'61FF0062' AS TEXT)",
    });
    const observed = await f.port.request<{ draftRevision: string; revision: string }>({
      action: "cache",
      id: f.metadata.id,
    });
    await f.port.request({
      action: "input",
      payload: {
        documentId: f.metadata.id,
        localSource: f.metadata.source,
        baselineId: "baseline",
        epoch: 0,
        viewId: "view",
        nodeId: "source",
        field: "code",
        value: "新版草稿",
        revision: "revision-2",
        sequence: 2,
        baseValue: "原文离线",
      },
    });
    const changed = await f.port.request<{ draftRevision: string; revision: string }>({
      action: "cache",
      id: f.metadata.id,
    });
    expect(changed.revision).toBe(observed.revision);
    expect(changed.draftRevision).not.toBe(observed.draftRevision);
    await f.port.request({
      action: "sql",
      sql: "UPDATE input_drafts SET bad_text=CAST(x'61FE0062' AS TEXT),future=CAST(substr(future,1,16386)||x'01' AS BLOB)",
    });
    const future = await f.port.request<{ draftRevision: string }>({
      action: "cache",
      id: f.metadata.id,
    });
    expect(future.draftRevision).not.toBe(changed.draftRevision);
    if (process.env.TAU_CACHE_PROMOTION_PARITY)
      await exportCacheDraftParity(
        f.port,
        process.env.TAU_CACHE_PROMOTION_PARITY,
        f.metadata,
        f.metadata.id
      );
    await f.recover();
    expect(code(f.doc)).toBe("新版草稿");
    expect(
      f.read(
        "SELECT length(future) AS bytes,hex(substr(future,16387,1)) AS tail,hex(CAST(bad_text AS BLOB)) AS bad FROM input_drafts"
      )
    ).toEqual([{ bytes: 16387, tail: "01", bad: "61FE0062" }]);
  },
  30_000
);
run(
  "同份未确认源码经两个真实原生缓存独立恢复后合并不重复",
  async () => {
    const f = await fixture();
    const directory = mkdtempSync(join(tmpdir(), "tau-native-cache-fork-"));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    await f.port.request({ action: "backup", path: join(directory, "collaboration.db") });
    await f.port.request({
      action: "mainSQL",
      sql: `VACUUM INTO ${sqlText(join(directory, "main.db"))}`,
    });
    const port = nativeCachePort(directory);
    cleanup.push(() => port.close());
    await port.request({ action: "sql", sql: "PRAGMA journal_mode=DELETE" });
    const doc = new Y.Doc({ gc: false });
    cleanup.push(() => doc.destroy());
    Y.applyUpdate(doc, f.base);
    const output =
      process.env.TAU_CACHE_PARALLEL_OUTPUT &&
      join(process.env.TAU_CACHE_PARALLEL_OUTPUT, "mobile");
    if (output) {
      mkdirSync(output, { recursive: true });
      await f.port.request({ action: "backup", path: join(output, "source.db") });
      writeFileSync(
        join(output, "expected.json"),
        JSON.stringify({
          cacheId: f.metadata.id,
          node: "source",
          field: "code",
          value: "未确认源码",
        })
      );
    }
    for (const [target, writer, prefix] of [
      [f.doc, f.port, "甲"],
      [doc, port, "乙"],
    ] as const) {
      const before = Y.encodeStateVector(target);
      target.getText("title").insert(0, prefix);
      await writer.request({
        action: "append",
        payload: f.write(Y.encodeStateAsUpdate(target, before)),
      });
    }
    await f.recover();
    io.port = port;
    await recoverNativeCache({
      doc,
      metadata: structuredClone(f.metadata),
      paths: new Map(),
      origin: "native-recovery",
      check: () => undefined,
    });
    expect(code(f.doc)).toBe("未确认源码");
    expect(code(doc)).toBe("未确认源码");
    if (output) {
      await f.port.request({ action: "backup", path: join(output, "left.db") });
      await port.request({ action: "backup", path: join(output, "right.db") });
    }
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(f.doc));
    Y.applyUpdate(f.doc, Y.encodeStateAsUpdate(doc));
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(f.doc));
    expect(code(doc)).toBe("未确认源码");
    expect(code(f.doc)).toBe("未确认源码");
    expect(doc.getText("title").toString()).toContain("甲");
    expect(doc.getText("title").toString()).toContain("乙");
    expect(Y.encodeStateAsUpdate(doc)).toEqual(Y.encodeStateAsUpdate(f.doc));
  },
  30_000
);
run(
  "真实原生端口恢复原文档及源码，重复接纳不改变原包或再生成恢复历史",
  async () => {
    const f = await fixture(),
      original = f.doc;
    const packets = f.read(
      "SELECT record_id,part_index,data FROM recovery_record_parts ORDER BY record_id,part_index"
    );
    await f.recover();
    expect(f.doc).toBe(original);
    expect(code(f.doc)).toBe("未确认源码");
    expect(
      f.read(
        "SELECT record_id,part_index,data FROM recovery_record_parts ORDER BY record_id,part_index"
      )
    ).toEqual(packets);
    const rows = f.read("SELECT id,state_hash FROM cache_recovery_adoptions ORDER BY id");
    await f.recover();
    expect(f.read("SELECT id,state_hash FROM cache_recovery_adoptions ORDER BY id")).toEqual(rows);
    const history = archivedHistory(f.port);
    const restored = (await history.list()).find(entry => entry.source === "cache-recovery");
    if (!restored) throw new Error("缺少草稿恢复版本");
    const version = await history.read(restored.sequence);
    expectReplay(version.previousUpdates, f.base);
    expectReplay(version.updates, Y.encodeStateAsUpdate(f.doc));
    expect(
      f.read(
        "SELECT metadata FROM local_content_history WHERE json_extract(metadata,'$.source')='cache-recovery'"
      )
    ).toHaveLength(1);
    expect(f.read("SELECT value FROM settings WHERE key='device-private'")).toEqual([
      { value: '{"secret":"fixture secret"}' },
    ]);
  },
  30_000
);
run(
  "原生COMMIT失败保留原图与队列，移除故障后同一文档继续恢复",
  async () => {
    const f = await fixture(),
      before = Y.encodeStateAsUpdate(f.doc);
    await f.port.request({
      action: "sql",
      sql: "PRAGMA foreign_keys=ON;CREATE TABLE cache_recovery_fault_parent(id TEXT PRIMARY KEY);CREATE TABLE cache_recovery_fault_child(id TEXT REFERENCES cache_recovery_fault_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_adoption AFTER INSERT ON cache_recovery_adoption_materials BEGIN INSERT INTO cache_recovery_fault_child VALUES('missing');END;",
    });
    await expect(f.recover()).rejects.toThrow("FOREIGN KEY");
    expect(Y.encodeStateAsUpdate(f.doc)).toEqual(before);
    expect(f.read("SELECT id FROM cache_recovery_adoptions")).toEqual([]);
    await f.port.request({ action: "sql", sql: "DROP TRIGGER fail_adoption" });
    await f.recover();
    expect(code(f.doc)).toBe("未确认源码");
  },
  30_000
);
run(
  "原生提交后丢确认仍复用耐久源码身份，不改变当前Y.Doc或重复写历史",
  async () => {
    const f = await fixture(),
      before = Y.encodeStateAsUpdate(f.doc);
    io.loseAck = true;
    await expect(f.recover()).rejects.toThrow("lost acknowledgement");
    expect(Y.encodeStateAsUpdate(f.doc)).toEqual(before);
    const receipts = f.read<{ state: Uint8Array }>("SELECT state FROM cache_recovery_adoptions");
    expect(receipts).toHaveLength(1);
    await f.recover();
    expect(Buffer.from(Y.encodeStateAsUpdate(f.doc))).toEqual(Buffer.from(receipts[0].state));
    expect(code(f.doc)).toBe("未确认源码");
    expect(
      f.read(
        "SELECT metadata FROM local_content_history WHERE json_extract(metadata,'$.source')='cache-recovery'"
      )
    ).toHaveLength(1);
  },
  30_000
);
run(
  "原生缓存并发前进使旧前缀拒绝，恢复保留新输入并留下冲突原稿",
  async () => {
    const f = await fixture();
    io.beforeAdopt = async () => {
      const peer = new Y.Doc({ gc: false });
      Y.applyUpdate(peer, f.base);
      const vector = Y.encodeStateVector(peer),
        tree = new NodeTree(peer);
      try {
        tree.textField("source", "code").insert(0, "本机新输入：");
      } finally {
        tree.dispose();
      }
      await f.port.request({
        action: "append",
        payload: f.write(Y.encodeStateAsUpdate(peer, vector)),
      });
      peer.destroy();
    };
    await f.recover();
    expect(code(f.doc)).toBe("本机新输入：原文离线");
    expect(
      f.read(
        "SELECT metadata FROM local_content_history WHERE json_extract(metadata,'$.source')='cache-recovery'"
      )
    ).toEqual([]);
    expect(f.read("SELECT status FROM cache_recovery_batches")).toEqual([{ status: "pending" }]);
  },
  30_000
);
run(
  "资料库代次已替换时拒绝接纳，保全正文、恢复包与未确认输入",
  async () => {
    const f = await fixture(),
      before = Y.encodeStateAsUpdate(f.doc),
      packets = f.read(
        "SELECT record_id,part_index,data FROM recovery_record_parts ORDER BY record_id,part_index"
      );
    await f.port.request({
      action: "mainSQL",
      sql: "UPDATE schema_meta SET value='new-generation' WHERE key='local_generation'",
    });
    await expect(f.recover()).rejects.toThrow("DATABASE_REPLACED");
    expect(Y.encodeStateAsUpdate(f.doc)).toEqual(before);
    expect(f.read("SELECT id FROM cache_recovery_adoptions")).toEqual([]);
    expect(
      f.read(
        "SELECT record_id,part_index,data FROM recovery_record_parts ORDER BY record_id,part_index"
      )
    ).toEqual(packets);
    expect(readDocumentIdentity(f.doc)).toEqual(readDocumentIdentity(f.peer));
  },
  30_000
);

run(
  "普通保存先接纳恢复，未确认的主库保存回执结算前不换成后到草稿",
  async () => {
    const f = await fixture(),
      native = localContentNative(),
      context = { database: "library", generation: "generation", version: 0 };
    const initial: ContentDetailResponse = {
      contentId: 7,
      createTime: 1,
      updateTime: 1,
      count: 0,
      card: null,
      librarySourceId: "library",
      documentId: "document",
      revision: "revision",
      content: [],
      contracts: {},
    };
    await native.read(initial);
    const snapshot = ContentSaveSnapshot.capture(f.doc, initial, context),
      prepared = await snapshot.prepare();
    const head = await native.save({ ...prepared, snapshot, writeContext: context, count: 0 }),
      base = await native.read(head);
    const checkpoint = new LocalContentCheckpoint(f.doc, head, base, context, {
      assertActive: () => undefined,
      load: () => native.load(7),
      read: native.read,
      flush: async () => undefined,
      observed: async () => undefined,
      recover: async () => {
        await f.recover();
      },
    });
    cleanup.push(() => checkpoint.dispose());
    await expect(
      checkpoint.save(async payload => {
        await native.save(payload);
        throw new Error("lost main acknowledgement");
      })
    ).rejects.toThrow("lost main acknowledgement");
    expect(code(f.doc)).toBe("未确认源码");
    await f.port.request({
      action: "input",
      payload: {
        documentId: f.metadata.id,
        localSource: f.metadata.source,
        baselineId: "baseline",
        epoch: 0,
        viewId: "later-view",
        nodeId: "source",
        field: "code",
        value: "后到草稿",
        revision: "later",
        sequence: 1,
        baseValue: "未确认源码",
      },
    });
    await f.port.request({ action: "discard", id: f.metadata.id });
    await f.port.request({ action: "snapshot", payload: f.write(Y.encodeStateAsUpdate(f.doc)) });
    const acknowledged = await checkpoint.save(native.save);
    expect((acknowledged.content[0] as unknown as { code: string }).code).toBe("未确认源码");
    expect(code(f.doc)).toBe("未确认源码");
    const saved = await checkpoint.save(native.save);
    expect((saved.content[0] as unknown as { code: string }).code).toBe("后到草稿");
    expect(code(f.doc)).toBe("后到草稿");
  },
  30_000
);
run(
  "超过旧移动限制但仍属共同文档容量的大源码草稿可以按原字节接纳",
  async () => {
    const value = "多端恢复原件".repeat(70_000),
      f = await fixture(value);
    await f.recover();
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    expect(hash(code(f.doc))).toBe(hash(value));
    await f.recover();
    expect(
      f.read(
        "SELECT metadata FROM local_content_history WHERE json_extract(metadata,'$.source')='cache-recovery'"
      )
    ).toHaveLength(1);
  },
  60_000
);

run(
  "共享原件按同一房间接纳，旧拥有者与写权限不会替代当前授权",
  async () => {
    const f = await fixture("成员源码", true),
      authority = { role: f.metadata.role, ownerId: f.metadata.ownerId };
    await f.recover();
    expect(code(f.doc)).toBe("成员源码");
    expect({ role: f.metadata.role, ownerId: f.metadata.ownerId }).toEqual(authority);
    const saved = await f.port.request<{ metadata: CachedContentSession }>({
      action: "cache",
      id: f.metadata.id,
    });
    expect({ role: saved.metadata.role, ownerId: saved.metadata.ownerId }).toEqual(authority);
    expect(f.read("SELECT metadata FROM local_content_history")).toEqual([]);
  },
  30_000
);

run(
  "迟到旧视图增量所需的先行事实在原件中时合并补齐，不能丢弃增量或覆盖新输入",
  async () => {
    const f = await fixture(),
      vector = Y.encodeStateVector(f.peer),
      tree = new NodeTree(f.peer);
    try {
      tree.textField("source", "code").insert(0, "旧视图继续：");
    } finally {
      tree.dispose();
    }
    await f.port.request({
      action: "append",
      payload: f.write(Y.encodeStateAsUpdate(f.peer, vector)),
    });
    await f.recover();
    expect(code(f.doc)).toBe("旧视图继续：原文离线");
    expect(f.doc.store.pendingStructs).toBeNull();
    expect(f.doc.store.pendingDs).toBeNull();
    expect(f.read("SELECT status FROM cache_recovery_batches")).toEqual([{ status: "pending" }]);
  },
  30_000
);

run(
  "缺先行结构的活动缓存保全后，下一次普通恢复仍能沿前批事实接回迟到输入",
  async () => {
    const f = await fixture("", false, false),
      vector = Y.encodeStateVector(f.peer),
      tree = new NodeTree(f.peer);
    try {
      tree.textField("source", "code").insert(0, "保全后输入：");
    } finally {
      tree.dispose();
    }
    await f.port.request({
      action: "append",
      payload: f.write(Y.encodeStateAsUpdate(f.peer, vector)),
    });
    await f.port.request({ action: "discard", id: f.metadata.id });
    await f.port.request({ action: "snapshot", payload: f.write(f.base) });
    await f.recover();
    expect(code(f.doc)).toBe("保全后输入：原文离线");
    expect(f.doc.store.pendingStructs).toBeNull();
    expect(f.doc.store.pendingDs).toBeNull();
  },
  30_000
);

run(
  "只剩原行与可信正文时先建立原基线，初始化丢确认后仍能接回输入且保留原件",
  async () => {
    const f = await fixture("原件输入", false, true, false),
      before = Y.encodeStateAsUpdate(f.doc);
    const records = f.read("SELECT id FROM recovery_records ORDER BY id");
    io.loseAck = true;
    await expect(f.recover()).rejects.toThrow("lost acknowledgement");
    expect(Y.encodeStateAsUpdate(f.doc)).toEqual(before);
    expect(f.read("SELECT id FROM cache_recovery_adoptions")).toEqual([]);
    await f.recover();
    expect(code(f.doc)).toBe("原件输入");
    expect(f.read("SELECT id FROM recovery_records ORDER BY id")).toEqual(records);
  },
  30_000
);

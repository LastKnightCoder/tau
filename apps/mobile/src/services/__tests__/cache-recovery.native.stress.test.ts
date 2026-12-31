// @vitest-environment node
import { expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import * as Y from "yjs";
import {
  NodeTree,
  indexCacheRecoveryPage,
  base64ToBytes,
  bytesToBase64,
  readDocumentIdentity,
  readNodeDocument,
} from "@tau/collaboration";
import type { CachedContentSession } from "../tauri";
import { recoverNativeCache, NativeCacheRecovery } from "../cache-recovery";
import { nativeCachePort, nativeCacheFixture } from "./cache-recovery.native-ports";

const io = vi.hoisted(() => ({
  port: undefined as ReturnType<typeof nativeCachePort> | undefined,
  loseAck: false,
  beforeInputAdopt: undefined as (() => Promise<void>) | undefined,
  crashAfter: false,
  crashPromotionAfter: false,
}));
vi.mock("../tauri", () => ({
  collabCacheRecoveryIndex: async (payload: unknown) => {
    if (!io.port) throw new Error("missing native port");
    return io.port.request({ action: "index", payload });
  },
  collabCacheRecoveryRead: async (payload: Record<string, unknown>) => {
    if (!io.port) throw new Error("missing native port");
    return io.port.request({ action: "read", payload });
  },
  collabReadCache: async (id: string) => {
    if (!io.port) throw new Error("missing native port");
    return io.port.request({ action: "cache", id });
  },
  collabAdoptCache: async (write: unknown, adoption: unknown, draftRevision: unknown) => {
    if (!io.port) throw new Error("missing native port");
    if (
      adoption &&
      typeof adoption === "object" &&
      "recoveredInput" in adoption &&
      adoption.recoveredInput &&
      io.beforeInputAdopt
    ) {
      const before = io.beforeInputAdopt;
      io.beforeInputAdopt = undefined;
      await before();
    }
    const value = await io.port.request({
      action: "adopt",
      payload: { write, adoption, draftRevision },
      crashAfter: io.crashAfter,
    });
    if (io.loseAck) {
      io.loseAck = false;
      throw new Error("native lost acknowledgement");
    }
    return value;
  },
  collabPromoteCache: async (
    metadata: unknown,
    expectedRevision: unknown,
    draftRevision: unknown
  ) => {
    if (!io.port) throw new Error("missing native port");
    return io.port.request({
      action: "promote",
      payload: { metadata, expectedRevision, draftRevision },
      crashAfter: io.crashPromotionAfter,
    });
  },
}));
it.runIf(
  Boolean(process.env.TAU_NATIVE_CACHE_RECOVERY_BIN && process.env.TAU_WORKSPACE_RECOVERY_OUTPUT)
)(
  "桌面工作区原包经移动Rust端口分会话接纳，COMMIT失败和丢确认不串正文或重复历史",
  async () => {
    const root = process.env.TAU_WORKSPACE_RECOVERY_OUTPUT;
    if (!root) throw new Error("missing workspace fixture");
    const directory = join(root, "native"),
      expected = JSON.parse(readFileSync(join(directory, "expected.json"), "utf8")) as {
        metadata: CachedContentSession;
        contentId: number;
        value: string;
        base: string;
      }[];
    expect(expected.length).toBeGreaterThan(1);
    const port = nativeCachePort(directory);
    io.port = port;
    const read = <T>(sql: string) => {
      const db = new DatabaseSync(join(directory, "collaboration.db"), { readOnly: true });
      try {
        return db.prepare(sql).all() as T[];
      } finally {
        db.close();
      }
    };
    try {
      await port.request({
        action: "mainSQL",
        sql: "INSERT OR REPLACE INTO schema_meta VALUES('local_generation','workspace-native',1);",
      });
      await port.request({
        action: "sql",
        sql: "CREATE TABLE workspace_fault_parent(id TEXT PRIMARY KEY);CREATE TABLE workspace_fault_child(id TEXT REFERENCES workspace_fault_parent(id) DEFERRABLE INITIALLY DEFERRED);",
      });
      let cursor = "";
      for (;;) {
        const page = await indexCacheRecoveryPage(
          new NativeCacheRecovery(),
          cursor,
          1,
          () => undefined
        );
        cursor = page.after;
        if (!page.hasMore) break;
      }
      for (const item of expected) {
        const db = new DatabaseSync(join(directory, "main.db"), { readOnly: true }),
          row = db
            .prepare("SELECT state,state_hash FROM content_document_states WHERE content_id=?")
            .get(item.contentId);
        db.close();
        if (!row || !(row.state instanceof Uint8Array)) throw new Error("workspace state missing");
        expect(createHash("sha256").update(row.state).digest("hex")).toBe(row.state_hash);
        const doc = new Y.Doc({ gc: false });
        Y.applyUpdate(doc, row.state);
        const identity = readDocumentIdentity(doc),
          source = item.metadata.source;
        if (!source?.librarySourceId || !source.contentDocumentId)
          throw new Error("workspace source missing");
        const metadata: CachedContentSession = {
          ...item.metadata,
          id: `local:${source.librarySourceId}:${source.contentDocumentId}:workspace-native`,
          baselineId: identity.baselineId,
          epoch: identity.epoch,
          source: { ...source, databaseName: "workspace", generation: "workspace-native" },
        };
        const restore = () =>
          recoverNativeCache({
            doc,
            metadata,
            paths: new Map(),
            origin: "workspace-recovery",
            check: () => undefined,
          });
        const code = () => {
          const tree = new NodeTree(doc);
          try {
            return tree.textField("source", "code").toString();
          } finally {
            tree.dispose();
          }
        };
        try {
          await port.request({
            action: "snapshot",
            payload: {
              documentId: metadata.id,
              metadata,
              resources: [],
              references: [],
              state: bytesToBase64(Y.encodeStateAsUpdate(doc)),
            },
          });
          let captured = false;
          io.beforeInputAdopt = async () => {
            captured = true;
            await port.request({
              action: "backup",
              path: join(directory, `before-${item.contentId}.db`),
            });
            await port.request({
              action: "sql",
              sql: "CREATE TEMP TRIGGER fail_workspace_adoption AFTER INSERT ON cache_recovery_adoption_materials BEGIN INSERT INTO workspace_fault_child VALUES('missing');END;",
            });
          };
          await expect(restore()).rejects.toThrow("FOREIGN KEY");
          expect(captured).toBe(true);
          expect(code()).toBe(item.base);
          await port.request({
            action: "backup",
            path: join(directory, `failed-${item.contentId}.db`),
          });
          await port.request({ action: "sql", sql: "DROP TRIGGER fail_workspace_adoption;" });
          io.loseAck = true;
          await expect(restore()).rejects.toThrow("native lost acknowledgement");
          await restore();
          await restore();
          expect(code()).toBe(item.value);
        } finally {
          doc.destroy();
        }
      }
      expect(
        read(
          "SELECT sequence FROM local_content_history WHERE json_extract(metadata,'$.source')='cache-recovery'"
        )
      ).toHaveLength(expected.length);
      expect(
        read(
          "SELECT id FROM cache_recovery_batches WHERE scope_kind='workspace' AND status='pending'"
        )
      ).toHaveLength(1);
      await port.request({ action: "backup", path: join(directory, "result-cache.db") });
    } finally {
      io.beforeInputAdopt = undefined;
      io.loseAck = false;
      await port.close();
      io.port = undefined;
    }
  },
  120_000
);

it.runIf(
  Boolean(process.env.TAU_NATIVE_CACHE_RECOVERY_BIN && process.env.TAU_CACHE_DISCOVERY_OUTPUT)
)(
  "真实缓存原行经Rust端口建立来源索引，重开后不重复读取已索引的原字节",
  async () => {
    const root = process.env.TAU_CACHE_DISCOVERY_OUTPUT;
    if (!root) throw new Error("missing discovery root");
    const directory = join(root, "real", "native"),
      report = [];
    for (const name of readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)) {
      let port = nativeCachePort(join(directory, name));
      io.port = port;
      try {
        const access = new NativeCacheRecovery();
        let after = "",
          pages = 0;
        while (process.env.TAU_CACHE_DISCOVERY_COLD !== "1") {
          const page = await indexCacheRecoveryPage(access, after, 1, () => undefined);
          pages++;
          after = page.after;
          if (!page.hasMore) break;
        }
        const db = new DatabaseSync(join(directory, name, "collaboration.db"), { readOnly: true });
        const rows = db.prepare("SELECT * FROM cache_recovery_sources ORDER BY record_id").all();
        db.close();
        expect(rows.length).toBeGreaterThan(0);
        await port.close();
        port = nativeCachePort(join(directory, name));
        io.port = port;
        const reopened = new NativeCacheRecovery(),
          parts = vi.spyOn(reopened, "parts");
        await indexCacheRecoveryPage(reopened, "", 4, () => undefined);
        expect(parts).not.toHaveBeenCalled();
        report.push({ case: name, pages, sources: rows.length });
      } finally {
        await port.close();
        io.port = undefined;
      }
    }
    expect(report.length).toBeGreaterThan(0);
    writeFileSync(
      join(
        directory,
        process.env.TAU_CACHE_DISCOVERY_COLD === "1" ? "cold-report.json" : "report.json"
      ),
      JSON.stringify(report, null, 2)
    );
  },
  120_000
);

const literal = (value: unknown) => "'" + String(value).replaceAll("'", "''") + "'";
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
it.runIf(
  Boolean(process.env.TAU_NATIVE_CACHE_RECOVERY_BIN && process.env.TAU_CACHE_NATIVE_PROMOTION_CRASH)
)(
  "原生交接事务实际退出后保留原稿并沿普通恢复路径重试",
  async () => {
    const directory = process.env.TAU_CACHE_NATIVE_PROMOTION_CRASH;
    if (!directory) throw new Error("missing crash fixture");
    const mode = process.env.TAU_CACHE_NATIVE_MODE ?? "resume";
    const db = new DatabaseSync(join(directory, "input.db"), { readOnly: true });
    const { id } = db.prepare("SELECT id FROM sessions").get() as { id: string };
    db.close();
    const port = nativeCachePort(directory);
    io.port = port;
    const doc = new Y.Doc({ gc: false });
    try {
      const cached = await port.request<{
        metadata: CachedContentSession;
        state: string;
        updates: string[];
        inputDrafts: { value: string }[];
      }>({ action: "cache", id });
      expect(cached.inputDrafts.length).toBeGreaterThan(0);
      Y.applyUpdate(doc, base64ToBytes(cached.state));
      for (const update of cached.updates) Y.applyUpdate(doc, base64ToBytes(update));
      const restore = () =>
        recoverNativeCache({
          doc,
          metadata: cached.metadata,
          paths: new Map(),
          origin: "native-recovery",
          check: () => undefined,
        });
      if (mode === "crash-before" || mode === "crash-after") {
        if (mode === "crash-before")
          await port.request({ action: "crashBefore", phase: "promotion" });
        else io.crashPromotionAfter = true;
        await expect(restore()).rejects.toThrow("native cache stopped");
        expect((await port.closed).code).toBe(mode === "crash-before" ? 89 : 88);
        return;
      }
      await restore();
      expect(readNodeDocument(doc).content[0].code).toBe(cached.inputDrafts[0].value);
      const state = Y.encodeStateAsUpdate(doc);
      await restore();
      expect(Y.encodeStateAsUpdate(doc)).toEqual(state);
      await port.request({ action: "backup", path: join(directory, "reopened.db") });
    } finally {
      doc.destroy();
      await port.close();
      io.port = undefined;
      io.crashPromotionAfter = false;
    }
  },
  60_000
);
it.runIf(
  Boolean(process.env.TAU_NATIVE_CACHE_RECOVERY_BIN && process.env.TAU_CACHE_NATIVE_CAPACITY)
)(
  "合法输入容量边界保全原稿，超过整篇容量时不改正文，缩短后的新序号仍可恢复",
  async () => {
    const cleanup: (() => void | Promise<void>)[] = [];
    const limit = 8 * 1024 * 1024;
    try {
      const f = await nativeCacheFixture(cleanup, "x".repeat(limit), false, true, true, false);
      io.port = f.port;
      const restore = () =>
        recoverNativeCache({
          doc: f.doc,
          metadata: f.metadata,
          paths: new Map(),
          origin: "native-recovery",
          check: () => undefined,
        });
      const output = process.env.TAU_CACHE_NATIVE_CAPACITY;
      if (output) {
        mkdirSync(output, { recursive: true });
        await f.port.request({ action: "backup", path: join(output, "input.db") });
      }
      const input = {
        documentId: f.metadata.id,
        localSource: f.metadata.source,
        baselineId: "baseline",
        epoch: 0,
        viewId: "view",
        nodeId: "source",
        field: "code",
        revision: "capacity",
        baseValue: "原文离线",
      };
      await expect(
        f.port.request({
          action: "input",
          payload: { ...input, sequence: 2, value: "x".repeat(limit + 1) },
        })
      ).rejects.toThrow("输入草稿超过容量");
      expect(
        f.read("SELECT length(CAST(value AS BLOB)) AS bytes,sequence,applied FROM input_drafts")
      ).toEqual([{ bytes: limit, sequence: 1, applied: 0 }]);
      await restore();
      expect(readNodeDocument(f.doc).content[0].code).toBe("原文离线");
      expect(
        f.read("SELECT length(CAST(value AS BLOB)) AS bytes,sequence,applied FROM input_drafts")
      ).toEqual([{ bytes: limit, sequence: 1, applied: 0 }]);
      await f.port.request({
        action: "input",
        payload: { ...input, sequence: 2, value: "精简后继续恢复" },
      });
      await restore();
      expect(readNodeDocument(f.doc).content[0].code).toBe("精简后继续恢复");
      expect(f.read("SELECT sequence,applied FROM input_drafts")).toEqual([
        { sequence: 2, applied: 1 },
      ]);
      const restored = Y.encodeStateAsUpdate(f.doc);
      await restore();
      expect(Y.encodeStateAsUpdate(f.doc)).toEqual(restored);
      if (output)
        await f.port.request({ action: "backup", path: join(output, "collaboration.db") });
    } finally {
      for (const dispose of cleanup.reverse()) await dispose();
      io.port = undefined;
    }
  },
  120_000
);
it.runIf(
  Boolean(process.env.TAU_NATIVE_CACHE_RECOVERY_BIN && process.env.TAU_CACHE_PROMOTION_PARITY)
)(
  "桌面已交接的相同旧草稿在原生重开后不再生成原包",
  async () => {
    const root = process.env.TAU_CACHE_PROMOTION_PARITY;
    if (!root) throw new Error("missing parity root");
    const { id } = JSON.parse(readFileSync(join(root, "expected.json"), "utf8")) as { id: string };
    const directory = join(root, "desktop"),
      port = nativeCachePort(directory);
    const records = () => {
      const db = new DatabaseSync(join(directory, "collaboration.db"), { readOnly: true });
      try {
        return db
          .prepare(
            "SELECT record_id,part_index,data FROM recovery_record_parts ORDER BY record_id,part_index"
          )
          .all();
      } finally {
        db.close();
      }
    };
    try {
      const before = records();
      expect(before.length).toBeGreaterThan(0);
      const cached = await port.request<{
        metadata: CachedContentSession;
        revision: string;
        draftRevision: string;
      }>({ action: "cache", id });
      expect(
        await port.request({
          action: "promote",
          payload: {
            metadata: cached.metadata,
            expectedRevision: cached.revision,
            draftRevision: cached.draftRevision,
          },
        })
      ).toBeNull();
      expect(records()).toEqual(before);
    } finally {
      await port.close();
    }
  },
  30_000
);
it.runIf(
  Boolean(process.env.TAU_NATIVE_CACHE_RECOVERY_BIN && process.env.TAU_CACHE_NATIVE_FIXTURE)
)(
  "真实缓存原行通过移动原生字节回执端口在COMMIT失败丢确认崩溃后重新接纳",
  async () => {
    const root = process.env.TAU_CACHE_NATIVE_FIXTURE;
    if (!root) throw new Error("missing fixture");
    const mode = process.env.TAU_CACHE_NATIVE_MODE ?? "run";
    let sessions = 0;
    for (const label of ["local", "shared"])
      for (const scenario of ["desktop", "mobile", "crash-desktop", "crash-mobile"]) {
        if (process.env.TAU_CACHE_NATIVE_LABEL && process.env.TAU_CACHE_NATIVE_LABEL !== label)
          continue;
        if (
          process.env.TAU_CACHE_NATIVE_SCENARIO &&
          process.env.TAU_CACHE_NATIVE_SCENARIO !== scenario
        )
          continue;
        const directory = join(root, label, scenario),
          source = new DatabaseSync(join(directory, "input.db"), { readOnly: true }),
          port = nativeCachePort(directory);
        io.port = port;
        try {
          await port.request({
            action: "mainSQL",
            sql:
              readFileSync(resolve("../../packages/db-schema/schema/main.sql"), "utf8") +
              "\nINSERT OR REPLACE INTO schema_meta VALUES('local_generation','native-recovery',1);",
          });
          if (process.env.TAU_CACHE_NATIVE_JOURNAL)
            await port.request({
              action: "sql",
              sql: `PRAGMA journal_mode=${process.env.TAU_CACHE_NATIVE_JOURNAL === "DELETE" ? "DELETE" : "WAL"}`,
            });
          const entries = source
            .prepare("SELECT id,metadata,state,state_hash FROM sessions ORDER BY id")
            .all() as unknown as {
            id: string;
            metadata: string;
            state: Uint8Array;
            state_hash: string;
          }[];
          expect(entries.length).toBeGreaterThan(0);
          for (const entry of entries) {
            expect(hash(entry.state)).toBe(entry.state_hash);
            if (process.env.TAU_CACHE_NATIVE_ARCHIVE_INPUT === "1") {
              const legacy = await port.request<{ revision: string; draftRevision: string } | null>(
                { action: "cache", id: entry.id }
              );
              if (legacy)
                await port.request({
                  action: "discard",
                  id: entry.id,
                  expectedRevision: legacy.revision,
                  draftRevision: legacy.draftRevision,
                });
            }
            const original = JSON.parse(entry.metadata) as CachedContentSession;
            if (!original.source?.librarySourceId || !original.source.contentDocumentId)
              throw new Error("real source identity missing");
            const doc = new Y.Doc({ gc: false });
            Y.applyUpdate(doc, entry.state);
            const identity = readDocumentIdentity(doc);
            const metadata: CachedContentSession = {
              ...original,
              id: `local:${original.source.librarySourceId}:${original.source.contentDocumentId}:native-recovery`,
              status: "active",
              role: "owner",
              frozen: false,
              leaving: false,
              baselineId: identity.baselineId,
              epoch: identity.epoch,
              source: {
                ...original.source,
                databaseName: "isolated",
                generation: "native-recovery",
              },
            };
            const cached = await port.request<{
              state: string;
              updates: string[];
              revision: string;
            } | null>({ action: "cache", id: metadata.id });
            if (cached) {
              Y.applyUpdate(doc, base64ToBytes(cached.state));
              for (const update of cached.updates) Y.applyUpdate(doc, base64ToBytes(update));
            } else
              await port.request({
                action: "snapshot",
                payload: {
                  documentId: metadata.id,
                  metadata,
                  state: bytesToBase64(entry.state),
                  resources: [],
                  references: [],
                },
              });
            if (!metadata.source) throw new Error("current source missing");
            const sourceId = metadata.source.librarySourceId,
              documentId = metadata.source.contentDocumentId,
              contentId = metadata.source.contentId,
              birth = metadata.source.contentCreatedAt;
            await port.request({
              action: "mainSQL",
              sql: `DELETE FROM content_documents;DELETE FROM contents;DELETE FROM library_identity;
            INSERT INTO library_identity VALUES(1,${literal(sourceId)},'isolated-base',NULL,1);
            INSERT INTO contents(id,create_time,update_time,content)VALUES(${contentId},${birth},${birth},'[]');
            INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision)VALUES(${contentId},${literal(documentId)},2,'[]','isolated');`,
            });
            const before = Y.encodeStateAsUpdate(doc);
            const restore = () =>
              recoverNativeCache({
                doc,
                metadata,
                paths: new Map(Object.entries(metadata.resourcePaths ?? {})),
                origin: "native-recovery",
                check: () => undefined,
              });
            try {
              if (mode === "crash-before" || mode === "crash-after") {
                if (mode === "crash-before") await port.request({ action: "crashBefore" });
                else io.crashAfter = true;
                await expect(restore()).rejects.toThrow("native cache stopped");
                expect((await port.closed).code).toBe(mode === "crash-before" ? 89 : 88);
                return;
              }
              if (mode === "run") {
                await port.request({
                  action: "sql",
                  sql: "PRAGMA foreign_keys=ON;CREATE TABLE IF NOT EXISTS cache_recovery_fault_parent(id TEXT PRIMARY KEY);CREATE TABLE IF NOT EXISTS cache_recovery_fault_child(id TEXT REFERENCES cache_recovery_fault_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_native_adoption AFTER INSERT ON cache_recovery_adoption_materials BEGIN INSERT INTO cache_recovery_fault_child VALUES('missing');END;",
                });
                await port.request({
                  action: "backup",
                  path: join(directory, `before-${sessions}.db`),
                });
                await expect(restore()).rejects.toThrow("FOREIGN KEY");
                expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
                await port.request({
                  action: "backup",
                  path: join(directory, `failed-${sessions}.db`),
                });
                await port.request({ action: "sql", sql: "DROP TRIGGER fail_native_adoption" });
                io.loseAck = true;
                await expect(restore()).rejects.toThrow("native lost acknowledgement");
                expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
              }
              await restore();
              const first = hash(Y.encodeStateAsUpdate(doc));
              await restore();
              expect(hash(Y.encodeStateAsUpdate(doc))).toBe(first);
              const loaded = await port.request<{ state: string; updates: string[] }>({
                  action: "cache",
                  id: metadata.id,
                }),
                check = new Y.Doc({ gc: false });
              try {
                Y.applyUpdate(check, base64ToBytes(loaded.state));
                for (const update of loaded.updates) Y.applyUpdate(check, base64ToBytes(update));
                expect(hash(Y.encodeStateAsUpdate(check))).toBe(first);
              } finally {
                check.destroy();
              }
              sessions++;
            } finally {
              doc.destroy();
            }
          }
        } finally {
          source.close();
          await port.close();
          io.port = undefined;
          io.crashAfter = false;
        }
      }
    expect(sessions).toBeGreaterThan(0);
    writeFileSync(join(root, `native-${mode}-report.json`), JSON.stringify({ sessions, mode }));
  },
  180_000
);

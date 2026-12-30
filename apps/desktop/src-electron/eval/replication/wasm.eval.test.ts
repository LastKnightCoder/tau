// @vitest-environment node
import { applyVerifiedChanges, readVerifiedChanges } from "@tau/database-replication/changeset";
import {
  REPLICA_STREAM_CHUNK_BYTES,
  type ReplicaChangesetRead,
  type ReplicaDriver as SharedReplicaDriver,
} from "@tau/database-replication/driver";
import { standaloneImage } from "@tau/database-replication/physical";
import { replicaResourceFactSql } from "@tau/database-replication/resource-facts";
import { decodeStoredRow, encodeStoredRow } from "@tau/database-replication/row-encoding";
import { ReplicaRows, replicaRowsPageSql } from "@tau/database-replication/rows";
import { ReplicaStore } from "@tau/database-replication/store";
import {
  decodeStoredKey,
  decodeStoredNativeValues,
  encodeStoredKey,
} from "@tau/database-replication/stored-values";
import { observeMobileReplicaFileSnapshot } from "../../../../mobile/src/services/replica-file-snapshot";
import { installNativeVfs } from "../../../../mobile/src/services/replica-worker/native-vfs";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import type { LogicalRow } from "@tau/db-schema/replication";
import {
  canonicalJson,
  referenceKey,
  REPLICA_METADATA,
  sqlValue,
} from "@tau/db-schema/replication";
import REPLICA_SQL from "@tau/db-schema/schema/main-replica.sql?raw";
import diaryWordCountSql from "@tau/db-schema/src/diary/word-count.sql?raw";
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  createReadStream,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { beforeAll, expect, it } from "vitest";
import { createReplicaChangesetFile } from "../../main/modules/database-replication/changeset-file";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { nativeResourcePort, prepareNativeResourceExecutable } from "./native-resource-port";

let baselineQueryExecutable: string | undefined;
beforeAll(() => {
  if (!process.env.TAU_NATIVE_BASELINE_QUERY_DB) return;
  baselineQueryExecutable = prepareNativeResourceExecutable(
    resolve("../../output/replica-business", `baseline-query-build-${randomUUID()}.log`)
  );
}, 120000);

// 真机升级后的首屏未满足部分索引条件，六十万行扫描触发原生指令预算。
it.runIf(!!process.env.TAU_NATIVE_BASELINE_QUERY_DB)(
  "真实整数布局基线与资源资格查询在原生只读预算内保全原顺序与值",
  async () => {
    const input = resolve(process.env.TAU_NATIVE_BASELINE_QUERY_DB ?? ""),
      within = relative(resolve("../../output/replica-business"), input);
    if (!within || within.startsWith("..") || isAbsolute(within))
      throw new Error("only frozen isolated baseline input is allowed");
    const root = resolve("../../output/replica-business/native-baseline-query", randomUUID());
    mkdirSync(root, { recursive: true });
    const original = new Database(input, { readonly: true, fileMustExist: true }),
      file = join(root, "main.db");
    let peer: ReturnType<typeof nativeResourcePort> | undefined;
    try {
      original.pragma("query_only=ON");
      expect(original.prepare("SELECT count(*) FROM replica_rows").pluck().get()).toBeGreaterThan(
        600000
      );
      const configuration = JSON.parse(
        original.prepare("SELECT configuration FROM replica_capture_state").pluck().get() as string
      );
      const cookie = Number(original.pragma("schema_version", { simple: true }));
      await original.backup(file);
      const copy = new Database(file);
      try {
        // backup重建结构计数；仅恢复同份快照的计数，不改原捕获登记。
        copy.unsafeMode(true);
        copy.pragma(`schema_version=${cookie}`);
        copy.unsafeMode(false);
        expect(Number(copy.pragma("schema_version", { simple: true }))).toBe(cookie);
      } finally {
        copy.close();
      }
      peer = nativeResourcePort(root, join(root, "native.log"), {
        test: "database::capture::tests::native_capture_ports",
        environment: { TAU_NATIVE_CAPTURE_DB: file },
        marker: "TAU_NATIVE_CAPTURE_REPLY:",
        executable: baselineQueryExecutable,
      });
      const scope = { database: "library", configuration },
        report: { rows: number; first: string; last: string; durationMs: number }[] = [];
      let after: string | undefined;
      for (let page = 0; page < 2; page++) {
        const started = performance.now();
        const { rows } = await peer.request<{
          rows: Record<string, ReturnType<typeof sqlValue>>[];
        }>({
          action: "endpoint",
          payload: {
            scope,
            request: {
              command: "query",
              sql: replicaRowsPageSql("baseline", 500, after),
            },
          },
        });
        const durationMs = performance.now() - started;
        expect(rows.length).toBeGreaterThan(0);
        const cursors = rows.map(row => {
          expect(row.cursor.kind).toBe("text");
          return (row.cursor as { kind: "text"; value: string }).value;
        });
        const first = original
          .prepare(
            "SELECT min(baseline_order) FROM replica_rows WHERE baseline IS NOT NULL AND baseline_order>?"
          )
          .pluck()
          .get(after === undefined ? -1 : BigInt(after));
        expect(cursors[0]).toBe(String(first));
        expect(
          original
            .prepare(
              "SELECT count(*) FROM replica_rows WHERE baseline IS NOT NULL AND baseline_order BETWEEN ? AND ?"
            )
            .pluck()
            .get(BigInt(cursors[0]), BigInt(cursors.at(-1)!))
        ).toBe(rows.length);
        for (let index = 0; index < rows.length; index++) {
          const expected = original
            .prepare(
              "SELECT i.row_key AS encoded,i.table_name,r.baseline AS payload,CAST(r.baseline_order AS TEXT)AS cursor FROM replica_rows r JOIN replica_identity i ON i.id=r.id WHERE r.baseline_order=?"
            )
            .get(BigInt(cursors[index])) as Record<
            string,
            null | string | number | bigint | Buffer
          >;
          expect(rows[index]).toEqual(
            Object.fromEntries(
              Object.entries(expected).map(([name, value]) => [name, sqlValue(value)])
            )
          );
        }
        report.push({ rows: rows.length, first: cursors[0], last: cursors.at(-1)!, durationMs });
        after = cursors.at(-1);
      }
      // 真机基线之后的总数查询曾只用表名前缀，嵌套扫描令原预算中止并重开运行时。
      const resourceSql = `SELECT count(*) AS total FROM resource_blobs WHERE ${replicaResourceFactSql(original, "resource_blobs.id")} AND id NOT IN(SELECT resource_id FROM resource_sync_blacklist WHERE resource_id IS NOT NULL)`;
      const expected = original.prepare(resourceSql).safeIntegers().get() as Record<string, bigint>;
      expect(expected.total).toBeGreaterThan(0n);
      const started = performance.now();
      const resources = await peer.request<{
        rows: Record<string, ReturnType<typeof sqlValue>>[];
      }>({
        action: "endpoint",
        payload: { scope, request: { command: "query", sql: resourceSql } },
      });
      const resourceQueryMs = performance.now() - started;
      expect(resources.rows).toEqual([
        Object.fromEntries(
          Object.entries(expected).map(([name, value]) => [name, sqlValue(value)])
        ),
      ]);
      writeFileSync(
        join(root, "summary.json"),
        JSON.stringify(
          {
            passed: true,
            input,
            pages: report,
            resourceQuery: { count: String(expected.total), durationMs: resourceQueryMs },
            nativeQueryBudgetChanged: false,
          },
          null,
          2
        ) + "\n"
      );
      console.info("[native-baseline-query]", root);
    } finally {
      original.close();
      await peer?.close();
    }
  },
  30000
);

function changesetReader(parts: readonly Uint8Array[]): ReplicaChangesetRead {
  let part = 0,
    offset = 0,
    turn = 0;
  return capacity => {
    let current = parts[part];
    while (current && offset === current.length) {
      part++;
      offset = 0;
      current = parts[part];
    }
    if (!current) return new Uint8Array();
    const size = Math.min(capacity, 1 + ((turn++ * 4093) % 65521), current.length - offset);
    const bytes = current.subarray(offset, offset + size);
    offset += size;
    return bytes;
  };
}

it("私有行和身份紧凑编码保留旧逻辑版本与SQL类型，损坏字节或字典不能被接纳", async () => {
  const originalKey = [
    { kind: "integer" as const, value: "-9223372036854775808" },
    { kind: "real" as const, value: 1 },
    { kind: "text" as const, value: "中文\0😀" },
    { kind: "blob" as const, value: "00ff" },
    { kind: "null" as const },
  ];
  expect(decodeStoredKey(encodeStoredKey(originalKey))).toEqual(originalKey);
  for (const bytes of [encodeStoredKey(originalKey), Buffer.from(canonicalJson(originalKey))]) {
    expect(decodeStoredNativeValues(bytes).map(sqlValue)).toEqual(originalKey);
    expect(() => decodeStoredNativeValues(bytes.subarray(0, -1))).toThrow();
  }
  expect(decodeStoredKey(canonicalJson(originalKey))).toEqual(originalKey);
  expect(decodeStoredKey(Buffer.from(canonicalJson(originalKey)))).toEqual(originalKey);
  expect(encodeStoredKey([{ kind: "integer", value: "1" }])).not.toEqual(
    encodeStoredKey([{ kind: "real", value: 1 }])
  );
  expect(() => decodeStoredKey(encodeStoredKey(originalKey).subarray(0, -1))).toThrow();
  const labels = ["English title", "\ufeff中文😀", "", "尾"].map(sqlValue);
  const packed = encodeStoredKey(labels);
  const view = new Uint8Array(100000).fill(0xff).subarray(7, 7 + packed.length);
  view.set(packed);
  expect(decodeStoredKey(view)).toEqual(labels);
  expect(decodeStoredNativeValues(view).map(sqlValue)).toEqual(labels);
  // 只损坏末字的续字节，保持字段长度和其余记录有效。
  view[view.length - 1] = 0xff;
  expect(() => decodeStoredKey(view)).toThrow();
  expect(() => decodeStoredNativeValues(view)).toThrow();
  const blob = Buffer.alloc(20000);
  let state = 7;
  for (let index = 0; index < blob.length; index++) {
    state = (state * 1664525 + 1013904223) >>> 0;
    blob[index] = state >>> 24;
  }
  const initial = { clock: "0", actor: "seed", sequence: "0" };
  const row: LogicalRow = {
    ref: { table: "facts", key: "original", birth: "keyed" },
    deleted: true,
    lifecycle: { clock: "3", actor: "b", sequence: "2" },
    lifecycleEvent: "delete",
    fields: {
      values: {
        value: {
          kind: "values",
          values: [...originalKey, { kind: "blob", value: blob.toString("hex") }],
          references: [],
        },
        stamp: initial,
        event: "checkpoint",
        sources: ["first", "second"],
      },
      owner: {
        value: { kind: "reference", target: { table: "owners", key: "stable", birth: "keyed" } },
        stamp: initial,
        event: "checkpoint",
      },
    },
  };
  const dictionary = Buffer.from("checkpoint"),
    payload = encodeStoredRow(row, dictionary);
  const record = {
    row_key: referenceKey(row.ref),
    table_name: row.ref.table,
    global_key: row.ref.key,
    birth: row.ref.birth,
    payload,
  };
  expect(decodeStoredRow(record, () => dictionary)).toEqual(row);
  expect(decodeStoredRow({ ...record, payload: encodeStoredRow(row) }, () => undefined)).toEqual(
    row
  );
  expect(() =>
    decodeStoredRow({ ...record, payload: Buffer.from(canonicalJson(row)) }, () => undefined)
  ).toThrow();
  expect(() => decodeStoredRow({ ...record, global_key: "other" }, () => dictionary)).toThrow();
  const dictionaryRow = { ...row, fields: { owner: row.fields.owner } };
  const dictionaryRecord = { ...record, payload: encodeStoredRow(dictionaryRow, dictionary) };
  expect(decodeStoredRow(dictionaryRecord, () => dictionary)).toEqual(dictionaryRow);
  const headerEnd = dictionaryRecord.payload.indexOf(124, 4) + 1;
  let compressedOffset = headerEnd;
  while (dictionaryRecord.payload[compressedOffset++] & 128) {
    /* 跳过原展开长度 */
  }
  const shortExpansion = Buffer.concat([
    dictionaryRecord.payload.subarray(0, headerEnd),
    Buffer.from([1]),
    dictionaryRecord.payload.subarray(compressedOffset),
  ]);
  expect(() =>
    decodeStoredRow({ ...dictionaryRecord, payload: shortExpansion }, () => dictionary)
  ).toThrow();
  expect(() => decodeStoredRow(dictionaryRecord, () => Buffer.from("other checkpoint"))).toThrow();
  const damaged = Buffer.from(payload);
  damaged[damaged.length - 1] ^= 1;
  expect(() => decodeStoredRow({ ...record, payload: damaged }, () => dictionary)).toThrow();
  const oversized = Buffer.from(payload);
  oversized.write("9999999999", 4, "ascii");
  expect(() => decodeStoredRow({ ...record, payload: oversized }, () => dictionary)).toThrow();
  const logicalEnd = payload.indexOf(124, 4);
  const wrongLogicalLength = Buffer.concat([
    payload.subarray(0, 4),
    Buffer.from(String(Number(payload.subarray(4, logicalEnd).toString("ascii")) + 1) + "|"),
    payload.subarray(logicalEnd + 1),
  ]);
  expect(() =>
    decodeStoredRow({ ...record, payload: wrongLogicalLength }, () => dictionary)
  ).toThrow();
  const runtime = await WasmReplicaRuntime.create();
  const utf16 = ["UTF-16le", "UTF-16be"].map(encoding => {
    const driver = new ReplicaDriver({});
    driver.db.pragma(`encoding='${encoding}'`);
    return driver;
  });
  for (const driver of [new ReplicaDriver({}), ...utf16, runtime.open()]) {
    try {
      const { initializeReplicaMetadata } =
        await import("@tau/database-replication/metadata-maintenance");
      const { ReplicaIdentities, writeReplicaReferenceBasis } =
        await import("@tau/database-replication/reference-storage");
      driver.db.transaction(() => {
        initializeReplicaMetadata(driver.db);
        writeReplicaReferenceBasis(driver.db, {
          sharedBirth: row.ref.birth,
          tables: [row.ref.table],
        });
      })();
      const identities = new ReplicaIdentities(driver.db);
      const expected: LogicalRow[] = [];
      for (let index = 0; index < 5; index++) {
        const large: LogicalRow = {
          ...row,
          ref: { ...row.ref, key: JSON.stringify(["键'\0😀", index]) },
          fields: {
            text: {
              stamp: initial,
              event: "checkpoint",
              value: {
                kind: "values",
                values: [{ kind: "text", value: "文".repeat(400000) }, ...labels],
              },
            },
          },
        };
        expected.push(large);
        driver.db.transaction(() => {
          const id = identities.address(large.ref, true);
          driver.db
            .prepare("UPDATE replica_rows SET baseline=?,baseline_order=? WHERE id=?")
            .run(encodeStoredRow(large, dictionary), index, id);
        })();
      }
      const actual: unknown[] = [];
      let after: string | undefined,
        pages = 0;
      for (;;) {
        const page = driver.db.prepare(replicaRowsPageSql("baseline", 500, after)).all() as {
          encoded: Uint8Array;
          table_name: string;
          payload: Buffer;
          cursor: string;
        }[];
        if (!page.length) break;
        const restored = page.map(value => {
          const ref = identities.reference(value.encoded, value.table_name);
          return decodeStoredRow(
            { ...value, row_key: referenceKey(ref), global_key: ref.key, birth: ref.birth },
            () => dictionary
          );
        });
        // 压缩后的分页继续按展开前的逻辑字节预算，不能把小载荷变成大内存页。
        expect(
          restored.reduce<number>(
            (total, value) => total + Buffer.byteLength(canonicalJson(value)) + 1,
            0
          )
        ).toBeLessThanOrEqual(4 * 1024 * 1024 - 1);
        actual.push(...restored);
        after = page.at(-1)?.cursor;
        pages++;
      }
      expect(pages).toBeGreaterThan(1);
      expect(actual).toEqual(expected);
    } finally {
      driver.close();
    }
  }
});

it.runIf(!!process.env.TAU_REPLICA_STREAM_LIBRARY)(
  "真实完整规划库通过原生变化流导出、检查和事务接纳，来源原件保持只读",
  async () => {
    const input = process.env.TAU_REPLICA_STREAM_LIBRARY;
    if (!input) throw new Error("缺少授权全库规划见证");
    const witness = JSON.parse(readFileSync(input, "utf8")) as {
      root: string;
      baselineRows: number;
      sourceUnchanged: boolean;
      planningDatabaseBytes: number[];
    };
    const sourceFile = join(resolve(witness.root), "planning-0.db");
    const within = relative(resolve("../../output/replica-business"), sourceFile);
    if (!within || within === ".." || within.startsWith("../") || isAbsolute(within))
      throw new Error("来源不在授权隔离验收目录");
    if (
      !witness.sourceUnchanged ||
      witness.baselineRows < 600000 ||
      statSync(sourceFile).size !== witness.planningDatabaseBytes[0]
    )
      throw new Error("完整规划材料见证不符，来源保留");
    const sha = async (path: string) => {
      const hash = createHash("sha256");
      for await (const bytes of createReadStream(path)) hash.update(bytes);
      return hash.digest("hex");
    };
    const sourceHash = await sha(sourceFile);
    const root = resolve("../../output/replica-business/native-stream", randomUUID());
    mkdirSync(root, { recursive: true });
    const source = new ReplicaDriver(
      {},
      new Database(sourceFile, { readonly: true, fileMustExist: true })
    );
    const targetFile = join(root, "target.db"),
      target = new ReplicaDriver({}, targetFile);
    target.db.exec(REPLICA_SQL);
    const changesetFile = join(root, "baseline.changeset");
    const fd = openSync(changesetFile, "wx+", 0o600);
    const report: Record<string, unknown> = {
      passed: false,
      root,
      sourceFile,
      targetFile,
      rawStreamPortsOnly: true,
      fullBootstrapPassed: false,
      resourceOriginalsTransferred: false,
    };
    const started = performance.now();
    try {
      const configuration = JSON.parse(
        source.db.prepare("SELECT configuration FROM replica_capture_state").pluck().get() as string
      ) as { tables: string[] };
      const tables = [
        ...new Set([...configuration.tables, ...REPLICA_METADATA, "schema_meta"]),
      ].sort();
      report.tables = tables;
      report.baselineRows = Number(
        source.db.prepare("SELECT count(*) FROM replica_rows").pluck().get()
      );
      expect(report.baselineRows).toBe(witness.baselineRows);
      let changesetBytes = 0,
        chunks = 0,
        largestChunk = 0;
      const hash = createHash("sha256");
      source.writeDifference(standaloneImage(target.db.serialize()), tables, bytes => {
        for (let offset = 0; offset < bytes.length;) {
          const written = writeSync(fd, bytes, offset, bytes.length - offset);
          if (!written) throw new Error("全库变化流暂存中断");
          offset += written;
        }
        changesetBytes += bytes.length;
        chunks++;
        largestChunk = Math.max(largestChunk, bytes.length);
        hash.update(bytes);
      });
      const expected = hash.digest("hex");
      report.exportMs = performance.now() - started;
      report.changesetBytes = changesetBytes;
      report.chunks = chunks;
      report.largestChunk = largestChunk;
      expect(changesetBytes).toBe(statSync(changesetFile).size);
      const reader = () => {
        let offset = 0;
        const digest = createHash("sha256");
        return {
          read(capacity: number) {
            if (offset === changesetBytes) return new Uint8Array();
            const bytes = Buffer.alloc(Math.min(capacity, changesetBytes - offset));
            const received = readSync(fd, bytes, 0, bytes.length, offset);
            if (!received) throw new Error("全库变化流提前截断");
            offset += received;
            const value = bytes.subarray(0, received);
            digest.update(value);
            return value;
          },
          verify() {
            expect(offset).toBe(changesetBytes);
            expect(digest.digest("hex")).toBe(expected);
          },
        };
      };
      let count = 0;
      const inspection = reader(),
        inspecting = performance.now();
      const allowed = new Set(tables);
      source.visitChanges(inspection.read, row => {
        if (!allowed.has(row.table)) throw new Error("全库变化流越出核验范围");
        count++;
      });
      inspection.verify();
      report.inspectedRows = count;
      report.inspectMs = performance.now() - inspecting;
      const application = reader(),
        applying = performance.now();
      target.db.transaction(() => {
        target.db.pragma("defer_foreign_keys=ON");
        target.applyChanges(application.read);
        application.verify();
        expect(target.db.pragma("foreign_key_check")).toEqual([]);
      })();
      report.applyMs = performance.now() - applying;
      expect(Number(target.db.prepare("SELECT count(*) FROM replica_rows").pluck().get())).toBe(
        witness.baselineRows
      );
      report.passed = true;
    } catch (error) {
      report.failure = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      closeSync(fd);
      source.close();
      target.close();
      report.sourceUnchanged = (await sha(sourceFile)) === sourceHash;
      report.elapsedMs = performance.now() - started;
      report.peakRssKiB = process.resourceUsage().maxRSS;
      writeFileSync(join(root, "verification.json"), JSON.stringify(report, null, 2));
      expect(report.sourceUnchanged).toBe(true);
    }
  },
  900000
);

it("Node与WASM的变化流跨字节边界保留原SQL类型，读取和COMMIT失败回滚后可重新回放", async () => {
  const originalBytes = Uint8Array.from({ length: 131 }, (_, index) => index),
    reusable = new Uint8Array(31);
  readVerifiedChanges(
    {
      byteLength: originalBytes.length,
      sha256: createHash("sha256").update(originalBytes).digest("hex"),
      read(offset, capacity) {
        const part = originalBytes.subarray(offset, offset + Math.min(capacity, reusable.length));
        reusable.set(part);
        return reusable.subarray(0, part.length);
      },
    },
    read => {
      while (read(reusable.length).length) reusable.fill(0);
    }
  );
  const runtime = await WasmReplicaRuntime.create();
  const directory = resolve("../../output/replica-business/stream-verification", randomUUID());
  mkdirSync(directory, { recursive: true });
  const schema =
    "CREATE TABLE facts(id INTEGER PRIMARY KEY,label TEXT,bytes BLOB,wide INTEGER,real_value REAL);INSERT INTO facts VALUES(1,'before',x'00',1,1.25),(2,'removed',NULL,NULL,NULL);CREATE TABLE parent(id INTEGER PRIMARY KEY);CREATE TABLE deferred(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)";
  const raw = (driver: SharedReplicaDriver) =>
    driver.db
      .prepare(
        "SELECT id,typeof(label),hex(CAST(label AS BLOB)),hex(bytes),wide,typeof(real_value),real_value FROM facts ORDER BY id"
      )
      .raw()
      .all();
  const payload = Buffer.alloc(REPLICA_STREAM_CHUNK_BYTES + 13);
  for (let index = 0; index < payload.length; index++) payload[index] = (index * 31) % 256;
  for (const sourceIsWasm of [false, true]) {
    const source = sourceIsWasm ? runtime.open() : new ReplicaDriver({});
    const target = sourceIsWasm ? new ReplicaDriver({}) : runtime.open();
    try {
      for (const driver of [source, target]) driver.db.exec(schema);
      const before = raw(target),
        image = target.db.serialize();
      source.start(["facts"]);
      source.startDelta(["facts"]);
      source.db.transaction(() => {
        source.db.exec(
          "UPDATE facts SET label=CAST(x'F08080' AS TEXT) WHERE id=1;DELETE FROM facts WHERE id=2"
        );
        source.db
          .prepare("INSERT INTO facts VALUES(3,?,?,?,?)")
          .run("中文\0😀", payload, 9223372036854775806n, -1.5);
      })();
      const ordinary: Uint8Array[] = [],
        delta: Uint8Array[] = [];
      const outputFailure = new Error("fixture output interrupted");
      expect(() =>
        source.writeChanges(() => {
          throw outputFailure;
        })
      ).toThrow(outputFailure);
      source.writeChanges(bytes => ordinary.push(bytes));
      source.writeDelta(bytes => delta.push(bytes));
      source.stop();
      source.stopDelta();
      const difference: Uint8Array[] = [];
      expect(() =>
        source.writeDifference(image, ["facts"], () => {
          throw outputFailure;
        })
      ).toThrow(outputFailure);
      source.writeDifference(image, ["facts"], bytes => difference.push(bytes));
      for (const parts of [ordinary, delta, difference]) {
        const changes: string[] = [];
        target.visitChanges(changesetReader(parts), row => {
          // 验证器需要在逐行检查时读取本机稳定绑定，迭代器不得占住业务连接。
          target.db.prepare("SELECT count(*) FROM facts").get();
          changes.push(row.operation);
          if (row.operation === "update")
            expect(Buffer.from(row.textBytes.newValues[1] ?? []).toString("hex")).toBe("f08080");
        });
        expect(changes.sort()).toEqual(["delete", "insert", "update"]);
      }
      const visitFailure = new Error("fixture visitor interrupted");
      expect(() =>
        target.visitChanges(changesetReader(delta), () => {
          throw visitFailure;
        })
      ).toThrow(visitFailure);
      const read = changesetReader(delta),
        inputFailure = new Error("fixture input interrupted");
      let readBytes = 0;
      expect(() =>
        target.db.transaction(() =>
          target.applyChanges(capacity => {
            const bytes = read(capacity);
            readBytes += bytes.length;
            if (readBytes > payload.length / 2) throw inputFailure;
            return bytes;
          })
        )()
      ).toThrow(inputFailure);
      expect(raw(target)).toEqual(before);
      expect(() =>
        target.db.transaction(() => {
          target.applyChanges(changesetReader(delta));
          target.db.exec("INSERT INTO deferred VALUES(999)");
        })()
      ).toThrow();
      expect(raw(target)).toEqual(before);
      expect(target.db.pragma("foreign_key_check")).toEqual([]);
      expect(() =>
        target.db.transaction(() => target.applyChanges(capacity => new Uint8Array(capacity + 1)))()
      ).toThrow();
      expect(raw(target)).toEqual(before);
      const spool = createReplicaChangesetFile(directory);
      try {
        for (const bytes of difference) spool.write(bytes);
        const sourceChanges = spool.seal();
        const apply = (changes = sourceChanges) =>
          applyVerifiedChanges(
            target,
            changes,
            ["facts", "parent"],
            () => createReplicaChangesetFile(directory),
            () => undefined
          );
        // 原生变化流接入正式bootstrap后仍须阻止触发器的意外写入与遍历间的材料损坏。
        target.db.exec(
          "CREATE TRIGGER rogue AFTER INSERT ON facts BEGIN INSERT INTO parent VALUES(NEW.id);END"
        );
        expect(() => target.db.transaction(() => apply())()).toThrow("未计划的事实副作用");
        expect(raw(target)).toEqual(before);
        expect(target.db.prepare("SELECT * FROM parent").all()).toEqual([]);
        target.db.exec("DROP TRIGGER rogue");
        let passes = 0;
        const damaged = {
          ...sourceChanges,
          read(offset: number, capacity: number) {
            if (offset === 0) passes++;
            const bytes = Uint8Array.from(sourceChanges.read(offset, capacity));
            if (passes === 2 && offset + bytes.length === sourceChanges.byteLength)
              bytes[bytes.length - 1] ^= 1;
            return bytes;
          },
        };
        expect(() => target.db.transaction(() => apply(damaged))()).toThrow();
        expect(passes).toBe(2);
        expect(raw(target)).toEqual(before);
        expect(() =>
          target.db.transaction(() => {
            apply();
            target.db.exec("INSERT INTO deferred VALUES(999)");
          })()
        ).toThrow();
        expect(raw(target)).toEqual(before);
        expect(
          target.db
            .prepare("SELECT name FROM temp.sqlite_schema WHERE name GLOB 'replica_effects_*'")
            .all()
        ).toEqual([]);
        target.db.transaction(() => apply())();
      } finally {
        spool.close();
      }
      expect(raw(target)).toEqual([
        [1n, "text", "F08080", "00", 1n, "real", 1.25],
        [
          3n,
          "text",
          "E4B8ADE6968700F09F9880",
          payload.toString("hex").toUpperCase(),
          9223372036854775806n,
          "real",
          -1.5,
        ],
      ]);
    } finally {
      source.close();
      target.close();
    }
  }
});

it("WASM命名参数执行实际日记字数投影时仅重算目标，空范围与SQL类型保持和Node一致", async () => {
  const runtime = await WasmReplicaRuntime.create();
  const drivers = [new ReplicaDriver({}), runtime.open()];
  try {
    for (const driver of drivers) {
      driver.db.exec(
        "CREATE TABLE diary_entries(id INTEGER PRIMARY KEY,word_count INTEGER);CREATE TABLE diary_segments(diary_id INTEGER,content_id INTEGER);CREATE TABLE content_snapshots(id INTEGER PRIMARY KEY,count INTEGER);INSERT INTO diary_entries VALUES(1,0),(2,0);INSERT INTO diary_segments VALUES(1,10),(1,11),(2,12);INSERT INTO content_snapshots VALUES(10,3),(11,7),(12,5)"
      );
      expect(() => driver.db.prepare(diaryWordCountSql).run({})).toThrow();
      expect(
        driver.db.prepare("SELECT word_count FROM diary_entries ORDER BY id").pluck().all()
      ).toEqual([0n, 0n]);
      // 真实全库含日记时，投影的命名参数曾被WASM当作一个无效SQL值而拒绝升级。
      driver.db.prepare(diaryWordCountSql).run({ id: 1 });
      expect(
        driver.db.prepare("SELECT word_count FROM diary_entries ORDER BY id").pluck().all()
      ).toEqual([10n, 0n]);
      driver.db.prepare(diaryWordCountSql).run({ id: null });
      expect(
        driver.db.prepare("SELECT word_count FROM diary_entries ORDER BY id").pluck().all()
      ).toEqual([10n, 5n]);
    }
    const query = "SELECT typeof(@real) real_type,@real real_value,$wide wide,:bytes bytes";
    const input = { real: 17, wide: 9007199254740993n, bytes: new Uint8Array([0, 255, 1]) };
    expect(drivers[1].db.prepare(query).get(input)).toEqual(
      drivers[0].db.prepare(query).get(input)
    );
  } finally {
    for (const driver of drivers) driver.close();
  }
});

it("WASM重复和重入读取保持独立游标，提前结束后不残留参数或读锁", async () => {
  const runtime = await WasmReplicaRuntime.create(),
    driver = runtime.open(),
    db = driver.db;
  try {
    db.exec(
      "CREATE TABLE facts(id INTEGER PRIMARY KEY,label TEXT);INSERT INTO facts VALUES(1,'甲'),(2,'乙')"
    );
    const select = db.prepare("SELECT id,label FROM facts WHERE id>=? ORDER BY id"),
      outer = select.iterate(1n);
    try {
      expect(outer.next().value).toEqual({ id: 1n, label: "甲" });
      expect(select.get(2n)).toEqual({ id: 2n, label: "乙" });
      expect(outer.next().value).toEqual({ id: 2n, label: "乙" });
    } finally {
      outer.return?.();
    }
    const values = db.prepare("SELECT ?,?").raw();
    const body = "\ufeff" + "正文🌱".repeat(5000) + "\0结尾";
    const title = "abc".repeat(4000) + "\0副标题";
    // 字符数能放入临时区而 UTF-8 字节超出时，也须保留整列和下一列的值。
    const long = "汉字".repeat(100000) + "\0末尾😀";
    expect(values.get(body, title)).toEqual([body, title]);
    expect(values.get(long, body)).toEqual([long, body]);
    expect(values.get("旧参数", 7n)).toEqual(["旧参数", 7n]);
    expect(values.get("新参数")).toEqual(["新参数", null]);
    expect(() => values.get({ invalid: true })).toThrow("命名参数缺失");
    expect(values.get(null, Buffer.from([0, 255]))).toEqual([null, Buffer.from([0, 255])]);
    db.exec(
      "DROP TABLE facts;CREATE TABLE facts(id INTEGER PRIMARY KEY,label TEXT,extra BLOB);INSERT INTO facts VALUES(3,'新结构',x'00ff')"
    );
    expect(select.get(3n)).toEqual({ id: 3n, label: "新结构" });
    const all = db.prepare("SELECT * FROM facts");
    expect(all.get()).toEqual({ id: 3n, label: "新结构", extra: Buffer.from([0, 255]) });
    db.exec("ALTER TABLE facts ADD COLUMN added TEXT DEFAULT '新增'");
    expect(all.get()).toEqual({
      id: 3n,
      label: "新结构",
      extra: Buffer.from([0, 255]),
      added: "新增",
    });
  } finally {
    driver.close();
  }
});

it("WASM语句失败与延迟约束COMMIT回滚后保持原行，并允许同一写入安全重试", async () => {
  const runtime = await WasmReplicaRuntime.create(),
    driver = runtime.open(),
    db = driver.db;
  try {
    db.exec(
      "CREATE TABLE parents(id INTEGER PRIMARY KEY);CREATE TABLE facts(id INTEGER PRIMARY KEY,parent INTEGER REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED);INSERT INTO parents VALUES(1)"
    );
    const insert = db.prepare("INSERT INTO facts VALUES(?,?)");
    insert.run(1n, 1n);
    expect(() => insert.run(1n, 1n)).toThrow();
    expect(() => db.transaction(() => insert.run(2n, 2n))()).toThrow();
    expect(db.prepare("SELECT * FROM facts ORDER BY id").all()).toEqual([{ id: 1n, parent: 1n }]);
    db.exec("INSERT INTO parents VALUES(2)");
    db.transaction(() => insert.run(2n, 2n))();
    expect(db.prepare("SELECT * FROM facts ORDER BY id").all()).toEqual([
      { id: 1n, parent: 1n },
      { id: 2n, parent: 2n },
    ]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally {
    driver.close();
  }
});

it.each(["receipts", "RECEIPTS"])(
  "WASM 核验拒绝触发器对 %s 的未声明写入，回滚后可按完整效果重试",
  async receiptTable => {
    const runtime = await WasmReplicaRuntime.create();
    const driver = runtime.open();
    const db = driver.db;
    try {
      const otherTables = Array.from({ length: 128 }, (_, i) => `other_${i}`);
      db.exec(otherTables.map(name => `CREATE TABLE ${name}(id INTEGER PRIMARY KEY);`).join(""));
      db.exec(`CREATE TABLE notes(id INTEGER PRIMARY KEY);
      CREATE TABLE receipts(id INTEGER PRIMARY KEY);
      CREATE TABLE local_cache(id INTEGER PRIMARY KEY);
      CREATE TRIGGER record_note AFTER INSERT ON notes BEGIN
        INSERT INTO receipts VALUES(NEW.id);
        INSERT INTO local_cache VALUES(NEW.id);
      END`);
      const note = {
        table: "notes",
        operation: "insert",
        indirect: false,
        primaryKey: [true],
        oldValues: [undefined],
        newValues: [1n],
      } as const;
      const write = () => db.exec("INSERT INTO notes VALUES(1)");
      const tables = ["notes", ...otherTables, receiptTable];
      expect(() => db.transaction(() => driver.runVerified([note], tables, write))()).toThrow();
      for (const table of ["notes", "receipts", "local_cache"])
        expect(db.prepare(`SELECT id FROM ${table}`).all()).toEqual([]);

      const receipt = { ...note, table: receiptTable, indirect: true };
      db.transaction(() => driver.runVerified([note, receipt], tables, write))();
      for (const table of ["notes", "receipts", "local_cache"])
        expect(db.prepare(`SELECT id FROM ${table}`).pluck().all()).toEqual([1n]);
    } finally {
      driver.close();
    }
  }
);

it("真实WASM的事务、类型、原始捕获和原生端口往返保留同一SQL观察", async () => {
  const runtime = await WasmReplicaRuntime.create(),
    wasm = runtime.open(),
    node = new ReplicaDriver({});
  const schema =
    "CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL,bytes BLOB,wide INTEGER,real_value REAL,nullable TEXT);CREATE TABLE refs(id INTEGER PRIMARY KEY,owner INTEGER REFERENCES facts(id));";
  try {
    for (const driver of [node, wasm]) driver.db.exec(schema);
    wasm.start(["facts", "refs"]);
    wasm.db.transaction(() => {
      // SQL列中的前导U+FEFF是用户内容，不能当作字节流标头丢弃。
      wasm.db
        .prepare("INSERT INTO facts(label,bytes,wide,real_value)VALUES(?,?,?,?)")
        .run("\ufeff正文\0😀", Buffer.from([0, 255, 1]), 9007199254740993n, 1.25);
      wasm.db.prepare("INSERT INTO refs VALUES(1,1)").run();
      try {
        wasm.db.transaction(() => {
          wasm.db.prepare("UPDATE facts SET label='rolled back'").run();
          throw new Error("savepoint rollback");
        })();
      } catch {
        /* the outer accepted input remains */
      }
    })();
    const bytes = wasm.take();
    wasm.stop();
    expect(wasm.inspect(bytes)).toEqual(node.inspect(bytes));
    node.db.transaction(() => node.applyVerified(bytes, ["facts", "refs"]))();
    for (const table of ["facts", "refs"])
      expect(wasm.db.prepare(`SELECT * FROM ${table}`).all()).toEqual(
        node.db.prepare(`SELECT * FROM ${table}`).all()
      );
    for (const driver of [wasm, node]) {
      driver.db.exec("CREATE TABLE affinity_probe(value)");
      driver.db.prepare("INSERT INTO affinity_probe VALUES(?)").run(17);
    }
    expect(wasm.db.prepare("SELECT typeof(value) kind,value FROM affinity_probe").get()).toEqual(
      node.db.prepare("SELECT typeof(value) kind,value FROM affinity_probe").get()
    );
    const reopened = runtime.open(node.db.serialize());
    try {
      expect(reopened.db.prepare("SELECT * FROM facts").all()).toEqual(
        node.db.prepare("SELECT * FROM facts").all()
      );
    } finally {
      reopened.close();
    }
    const before = node.db.serialize();
    node.start(["facts"]);
    node.db.prepare("UPDATE facts SET label=?,nullable=? WHERE id=1").run("原生新增", "nullable");
    const delta = node.take();
    node.stop();
    wasm.db.transaction(() => wasm.applyVerified(delta, ["facts"]))();
    expect(wasm.db.prepare("SELECT * FROM facts").all()).toEqual(
      node.db.prepare("SELECT * FROM facts").all()
    );
    const difference = wasm.diff(before, ["facts"]);
    expect(node.inspect(difference)).toEqual(node.inspect(delta));
    const raw = runtime.open(),
      captured = new ReplicaDriver({});
    try {
      const contract =
        "CREATE TABLE fact(id INTEGER PRIMARY KEY);CREATE TABLE receipt(id INTEGER PRIMARY KEY,retired INTEGER);CREATE TRIGGER source_effect AFTER DELETE ON fact BEGIN UPDATE receipt SET retired=1 WHERE id=OLD.id;END;INSERT INTO fact VALUES(1);INSERT INTO receipt VALUES(1,0)";
      raw.db.exec(contract);
      captured.db.exec(contract);
      captured.start(["fact", "receipt"]);
      captured.db.prepare("DELETE FROM fact").run();
      const batch = captured.take();
      captured.stop();
      raw.db.transaction(() => raw.applyCaptured(batch))();
      expect(raw.db.prepare("SELECT retired FROM receipt").pluck().get()).toBe(1n);
      expect(() => raw.db.transaction(() => raw.applyCaptured(batch))()).toThrow();
      raw.db.exec(
        "INSERT INTO fact VALUES(2);INSERT INTO receipt VALUES(2,0);DELETE FROM fact WHERE id=2"
      );
      expect(raw.db.prepare("SELECT retired FROM receipt WHERE id=2").pluck().get()).toBe(1n);
    } finally {
      raw.close();
      captured.close();
    }
    const utf16 = new ReplicaDriver({});
    try {
      utf16.db.pragma("encoding='UTF-16le'");
      utf16.db.exec(
        "CREATE TABLE retained(id INTEGER PRIMARY KEY,label TEXT);INSERT INTO retained VALUES(1,'旧正文')"
      );
      expect(() => runtime.open(utf16.db.serialize())).toThrow("UTF-8");
      expect(utf16.db.prepare("SELECT label FROM retained").pluck().get()).toBe("旧正文");
    } finally {
      utf16.close();
    }
  } finally {
    node.close();
    wasm.close();
  }
});

it("WASM旧映像接收自身后续原包时推进本机序号，其他actor的高序号不占用本机编号", async () => {
  const runtime = await WasmReplicaRuntime.create(),
    driver = runtime.open();
  driver.db.exec(
    "CREATE TABLE facts(id TEXT PRIMARY KEY NOT NULL,value INTEGER NOT NULL);INSERT INTO facts VALUES('one',0)"
  );
  const configuration = { source: "restored-wasm", epoch: "epoch", actor: "original" },
    original = await ReplicaStore.open(driver, configuration);
  const image = driver.db.serialize(),
    otherDriver = runtime.open();
  otherDriver.db.exec("CREATE TABLE facts(id TEXT PRIMARY KEY NOT NULL,value INTEGER NOT NULL)");
  const other = await ReplicaStore.open(
    otherDriver,
    { ...configuration, actor: "other" },
    {},
    original.checkpoint()
  );
  let restored: ReplicaStore | undefined;
  try {
    original.write(db => db.exec("UPDATE facts SET value=1"));
    other.write(db => db.exec("UPDATE facts SET value=2"));
    other.write(db => db.exec("UPDATE facts SET value=3"));
    restored = await ReplicaStore.open(runtime.open(image), configuration);
    const own = original.frames(),
      foreign = other.frames();
    for (const frame of [...foreign, ...own, ...own].reverse()) await restored.receive(frame);
    restored.reconcile();
    expect(
      restored.driver.db.prepare("SELECT next_sequence FROM replica_state").pluck().get()
    ).toBe(1n);
    restored.write(db => db.exec("UPDATE facts SET value=4"));
    expect(
      restored.driver.db
        .prepare("SELECT sequence FROM replica_events WHERE actor=? ORDER BY sequence")
        .pluck()
        .all(configuration.actor)
    ).toEqual([1n, 2n]);
    expect(
      restored.driver.db
        .prepare("SELECT count(*) FROM replica_events WHERE equivocated<>0")
        .pluck()
        .get()
    ).toBe(0n);
    for (const frame of own) {
      const id = original.driver.db
        .prepare("SELECT id FROM replica_events WHERE payload=?")
        .pluck()
        .get(Buffer.from(frame));
      expect(
        restored.driver.db.prepare("SELECT payload FROM replica_events WHERE id=?").pluck().get(id)
      ).toEqual(Buffer.from(frame));
    }
  } finally {
    restored?.close();
    original.close();
    other.close();
  }
});

it("WASM与Node共用复制引擎交换并发字段、乱序引用与删除并在映像重开后收敛", async () => {
  const runtime = await WasmReplicaRuntime.create(),
    driver = runtime.open();
  const schema =
    "CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL,note TEXT NOT NULL);CREATE TABLE refs(id INTEGER PRIMARY KEY AUTOINCREMENT,owner INTEGER NOT NULL REFERENCES facts(id));CREATE TABLE details(owner INTEGER PRIMARY KEY REFERENCES facts(id) ON DELETE CASCADE,note TEXT NOT NULL,flag INTEGER NOT NULL DEFAULT 0);";
  driver.db.exec(schema);
  driver.db.exec(
    "INSERT INTO facts(label,note)VALUES('original','original');INSERT INTO details VALUES(1,'original',0)"
  );
  const left = await ReplicaStore.open(driver, { source: "wasm", epoch: "epoch", actor: "left" });
  const nodeDriver = new ReplicaDriver({});
  nodeDriver.db.exec(schema);
  const right = await ReplicaStore.open(
    nodeDriver,
    { source: "wasm", epoch: "epoch", actor: "right" },
    {},
    left.checkpoint()
  );
  try {
    left.write(db =>
      db.exec("UPDATE facts SET label='left edit';UPDATE details SET note='left detail'")
    );
    right.write(db => db.exec("UPDATE facts SET note='right edit';UPDATE details SET flag=1"));
    left.write(db => {
      db.prepare("INSERT INTO facts(label,note)VALUES('created','created')").run();
      const id = db.prepare("SELECT id FROM facts WHERE label='created'").pluck().get();
      db.prepare("INSERT INTO refs(owner)VALUES(?)").run(id);
      db.prepare("INSERT INTO details(owner,note)VALUES(?,'created detail')").run(id);
    });
    for (const frame of [...left.frames()].reverse()) await right.receive(frame);
    right.reconcile();
    for (const frame of [...right.frames()].reverse()) {
      await left.receive(frame);
      await left.receive(frame);
    }
    left.reconcile();
    expect(canonicalJson(left.logicalRows())).toBe(canonicalJson(right.logicalRows()));
    expect(
      left.driver.db.prepare("SELECT label,note FROM facts WHERE note='right edit'").get()
    ).toEqual({ label: "left edit", note: "right edit" });
    expect(
      left.driver.db
        .prepare(
          "SELECT d.note,d.flag FROM details d JOIN facts f ON f.id=d.owner WHERE f.note='right edit'"
        )
        .get()
    ).toEqual({ note: "left detail", flag: 1n });
    right.write(db =>
      db.exec(
        "UPDATE details SET note='stale detail' WHERE owner IN(SELECT id FROM facts WHERE label='created');UPDATE facts SET note='late deleted input' WHERE label='created'"
      )
    );
    left.write(db => {
      db.prepare(
        "DELETE FROM refs WHERE owner IN(SELECT id FROM facts WHERE label='created')"
      ).run();
      db.prepare("DELETE FROM facts WHERE label='created'").run();
    });
    for (const frame of [...left.frames()].reverse()) await right.receive(frame);
    right.reconcile();
    for (const frame of [...right.frames()].reverse()) await left.receive(frame);
    left.reconcile();
    expect(canonicalJson(left.logicalRows())).toBe(canonicalJson(right.logicalRows()));
    expect(
      left.driver.db.prepare("SELECT count(*) FROM facts WHERE label='created'").pluck().get()
    ).toBe(0n);
    for (const store of [left, right]) {
      const scanned = [...new ReplicaRows(store.driver.db, store.profile).scanCurrentPages(2)]
        .flat()
        .sort((a, b) => referenceKey(a.ref).localeCompare(referenceKey(b.ref)));
      expect(scanned).toEqual(
        [...store.logicalRows()].sort((a, b) =>
          referenceKey(a.ref).localeCompare(referenceKey(b.ref))
        )
      );
    }
    const image = left.driver.db.serialize();
    const reopened = await ReplicaStore.open(runtime.open(image), {
      source: "wasm",
      epoch: "epoch",
      actor: "left",
    });
    try {
      expect(canonicalJson(reopened.logicalRows())).toBe(canonicalJson(right.logicalRows()));
      expect(
        reopened.driver.db
          .prepare("SELECT d.note FROM details d JOIN facts f ON f.id=d.owner ORDER BY f.id")
          .pluck()
          .all()
      ).toEqual(["left detail"]);
    } finally {
      reopened.close();
    }
  } finally {
    left.close();
    right.close();
  }
});

it("手机归档逐片让行，保留原生副本的旧值，取消和损坏时释放文件", async () => {
  const db = new Database(":memory:");
  db.exec(
    "CREATE TABLE sample(value TEXT, payload BLOB); INSERT INTO sample VALUES('before',zeroblob(600000))"
  );
  const image = db.serialize();
  const id = randomUUID();
  const scope = {
    database: "archive.db",
    configuration: {
      sourceId: "source",
      generation: "generation",
      actor: "mobile",
      epoch: "epoch",
      profileHash: "a".repeat(64),
      tables: ["sample"],
    },
  };
  const files = new Map<string, Uint8Array>();
  const runtime = await WasmReplicaRuntime.create({
    install: sqlite =>
      installNativeVfs(sqlite, (request, data) => {
        if (request.op === "create") {
          const key = randomUUID();
          files.set(key, new Uint8Array(image.length));
          return Buffer.from(key);
        }
        if (request.op === "dispose") files.delete(request.id);
        else if (request.op !== "flush") {
          if (request.op !== "read" && request.op !== "write")
            throw new Error("归档不应借用其他任务的文件或收件回执");
          const file = files.get(request.id);
          if (!file) throw new Error("规划文件已关闭");
          if (request.op === "read")
            return file.slice(request.offset, request.offset + request.length);
          if (!data) throw new Error("缺少写入分片");
          file.set(data, request.offset);
        }
        return new Uint8Array();
      }),
  });
  try {
    for (const failure of ["cancel", "corrupt", "none"]) {
      let released = false;
      let started = false;
      let yielded = false;
      const invoke = async <T>(command: string, args: { payload: unknown }) => {
        const input = args.payload as {
          purpose?: string;
          id?: string;
          length: number;
          offset: number;
          consume?: boolean;
        };
        if (command === "replica_snapshot_open" && input.purpose === "archive")
          return {
            status: "snapshot",
            id,
            stamp: "before",
            bytes: image.length,
            sha256: createHash("sha256").update(image).digest("hex"),
          } as T;
        if (input.id !== id || released) throw new Error("快照身份错误");
        if (command === "replica_snapshot_release") {
          released = true;
          return undefined as T;
        }
        if (command !== "replica_snapshot_read" || input.consume) throw new Error("禁止消费原件");
        const { offset, length } = input;
        const bytes = Buffer.from(image.subarray(offset, offset + length));
        if (offset && failure === "corrupt") bytes[0] ^= 1;
        started = true;
        return { offset, bytes: bytes.toString("base64") } as T;
      };
      const opening = observeMobileReplicaFileSnapshot(
        scope,
        "archive",
        runtime,
        () => undefined,
        invoke,
        undefined,
        async () => {
          if (!started) return;
          yielded = true;
          if (failure === "cancel") throw new DOMException("cancelled", "AbortError");
          db.exec("UPDATE sample SET value='later'");
        }
      );
      if (failure === "cancel") await expect(opening).rejects.toMatchObject({ name: "AbortError" });
      else if (failure === "corrupt")
        await expect(opening).rejects.toThrow("REPLICA_SNAPSHOT_INVALID");
      else {
        const result = await opening;
        if (result.status !== "snapshot") throw new Error("归档缺少独立副本");
        try {
          expect(result.retention).toBeUndefined();
          expect(result.driver.db.prepare("SELECT value FROM sample").pluck().get()).toBe("before");
          expect(db.prepare("SELECT value FROM sample").pluck().get()).toBe("later");
        } finally {
          result.driver.close();
        }
      }
      expect(yielded).toBe(true);
      expect(released).toBe(true);
      expect(files.size).toBe(0);
    }
  } finally {
    await runtime.closePlanningFiles();
    db.close();
  }
});

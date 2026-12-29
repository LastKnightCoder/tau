// @vitest-environment node
import { HttpReplicaProvider } from "@tau/database-replication/http-provider";
import {
  deflateReplicaFields,
  encodeCapturedPacket,
  inflateReplicaFields,
  readReplicaFieldPage,
  readReplicaFieldRoot,
  replicaFieldRoots,
  type ReplicaFieldKind,
} from "@tau/database-replication/large-field";
import {
  replicaFieldObjectName,
  verifyReplicaFieldClosure,
} from "@tau/database-replication/large-field-transport";
import { ReplicaStore } from "@tau/database-replication/store";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { canonicalJson, type ReplicaEvent } from "@tau/db-schema/replication";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";

const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const mb = 1024 * 1024;

async function replicaValuesScript() {
  const bundle = await build({
    entryPoints: [
      fileURLToPath(
        new URL("../../../../../packages/db-schema/src/replication/value.ts", import.meta.url)
      ),
    ],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "replicaValues",
    target: "es2022",
  });
  const [script] = bundle.outputFiles;
  if (!script) throw new Error("未生成复制字段编解码脚本");
  return script.text;
}

it("旧 WebView 连续编码长短二进制子视图时只写入视图内字节，并能按规范小写往返", async () => {
  const { sqlValue, readSqlValue, nativeValue, Bytes } = runInNewContext(
    `Uint8Array.prototype.toHex = Uint8Array.fromHex = undefined;
${await replicaValuesScript()}
({ ...replicaValues, Bytes: Uint8Array })`,
    { TextDecoder, Buffer: undefined }
  ) as Pick<
    typeof import("@tau/db-schema/replication"),
    "sqlValue" | "readSqlValue" | "nativeValue"
  > & {
    Bytes: Uint8ArrayConstructor;
  };
  const bytes = Bytes.from({ length: 197033 }, (_, i) => i ^ (i >>> 8) ^ (i >>> 16));
  for (const view of [
    bytes.subarray(3, -9),
    bytes.subarray(17, 22),
    bytes.subarray(4, 4),
    bytes.subarray(1051, -71),
  ]) {
    const original = Buffer.from(view);
    const encoded = sqlValue(view);
    expect(encoded).toEqual({ kind: "blob", value: original.toString("hex") });
    const decoded = nativeValue(readSqlValue(encoded));
    if (!(decoded instanceof Bytes)) throw new Error("二进制字段未还原为字节");
    expect(original.equals(decoded)).toBe(true);
  }
  const upper = { kind: "blob" as const, value: Buffer.from(bytes).toString("hex") + "AF" };
  expect(() => readSqlValue(upper)).toThrow();
  expect(() => nativeValue(upper)).toThrow();
});

it.runIf(process.platform === "darwin" && process.env.TAU_REPLICA_JSC_STRESS === "1")(
  "JavaScriptCore 接收分片还原的大二进制字段，不把合法十六进制误判为损坏",
  async () => {
    // 真机曾将 2.6 MB 正文对应的合法 BLOB 拒为损坏；JXA 复现相同引擎的正则栈限制。
    const result = spawnSync("osascript", ["-l", "JavaScript"], {
      input: `var TextDecoder = class { decode() { throw new Error("unexpected text decoding"); } };
${await replicaValuesScript()}
var encoded = "00a57fff".repeat(650000);
var bytes = replicaValues.nativeValue(replicaValues.readSqlValue({kind:"blob",value:encoded}));
var expected = [0,165,127,255];
for (var index=0;index<bytes.length;index++) {
  if (bytes[index] !== expected[index % expected.length]) throw new Error("binary byte mismatch");
}
var rejected = false;
try { replicaValues.readSqlValue({kind:"blob",value:encoded.slice(0,-1)+"g"}); }
catch (_) { rejected = true; }
JSON.stringify({bytes:bytes.length,invalidRejected:rejected});`,
      encoding: "utf8",
      timeout: 60000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({ bytes: 2600000, invalidRejected: true });
  }
);

it("跨片的代理对、引号和控制字符与既有事件规范编码逐字节一致", () => {
  const text = ("x".repeat(65535) + '😀"\\\n汉字').repeat(17);
  const event: ReplicaEvent = {
    protocol: 1,
    source: "source",
    epoch: "epoch",
    profile: "profile",
    actor: "author",
    sequence: "1",
    clock: "1",
    id: "author#1",
    dependencies: [],
    mutations: [
      {
        kind: "create",
        row: { table: "project", key: "title", birth: "author#1" },
        fields: { title: { kind: "values", values: [{ kind: "text", value: text }] } },
      },
    ],
  };
  const fields = new Map<string, Uint8Array>();
  const wire = encodeCapturedPacket(event, (kind, hash, bytes) => fields.set(kind + hash, bytes));
  expect(replicaFieldRoots(wire)).toHaveLength(1);
  const decoded = inflateReplicaFields(wire, (kind, hash) => fields.get(kind + hash));
  expect(sha(decoded)).toBe(sha(canonicalJson(event)));
});

it("独立规范向量能重建超大文本，缺页、乱序与超额引用均不能产生字段", () => {
  const value = { kind: "values", values: [{ kind: "text", value: "x".repeat(16 * mb + 1) }] };
  const original = Buffer.from(canonicalJson({ mutations: [{ fields: { payload: value } }] }));
  const objects = new Map<string, Uint8Array>();
  const get = (kind: ReplicaFieldKind, hash: string) => objects.get(kind + hash);
  const wire = deflateReplicaFields(original, (kind, hash, bytes) =>
    objects.set(kind + hash, bytes)
  );
  const [hash] = replicaFieldRoots(wire);
  expect(hash).toBe("aa6b069e6803f525f441099ea9c27a6eb7c119941eb20f2bf37c3c03c641473c");
  const root = readReplicaFieldRoot(get("roots", hash!)!, hash!);
  expect(root.length).toBe(16777272);
  const page = root.pages[0]!;
  expect(root.sha256).toBe("546c5888acce7821951d8308dc12902fe33a985037c95b009bf0cd534bb0b5cf");
  expect(page.hash).toBe("d7b53895b6f5a054b44b5daba2fccec88c02ee0830d5ce15d789741b0062056d");
  const parts = readReplicaFieldPage(get("pages", page.hash)!, page.hash);
  expect(parts.at(-1)?.size).toBe(56);
  expect(sha(inflateReplicaFields(wire, get))).toBe(sha(original));
  expect(() =>
    inflateReplicaFields(wire, (kind, hash) => (kind === "pages" ? undefined : get(kind, hash)))
  ).toThrow("REPLICA_FIELD_PENDING");
  expect(() =>
    inflateReplicaFields(wire, (kind, hash) =>
      kind === "chunks" ? new Uint8Array(1) : get(kind, hash)
    )
  ).toThrow("REPLICA_FIELD_INVALID");
  const duplicate = Buffer.from(
    canonicalJson({
      mutations: Array.from({ length: 16 }, () => ({ fields: { p: { $tauField: hash } } })),
    })
  );
  const reads = new Set<string>();
  expect(() =>
    inflateReplicaFields(duplicate, (kind, hash) => {
      reads.add(kind);
      return get(kind, hash);
    })
  ).toThrow("REPLICA_FIELD_INVALID");
  expect([...reads]).toEqual(["roots"]);
}, 60000);

it("归档分片的云端证明缺失时只回读该片，本机副本不能掩盖云端损坏或删除", async () => {
  const local = new Map<string, Uint8Array>();
  const root = "test/";
  const wire = deflateReplicaFields(
    Buffer.from(
      canonicalJson({
        mutations: [
          {
            fields: {
              title: { kind: "values", values: [{ kind: "text", value: "x".repeat(mb + 1) }] },
            },
          },
        ],
      })
    ),
    (kind, hash, bytes) => local.set(replicaFieldObjectName(root, kind, hash), bytes)
  );
  const [hash] = replicaFieldRoots(wire);
  const missing = [...local.keys()].find(name => name.includes("/chunks/"));
  if (!hash || !missing) throw new Error("测试缺少大字段分片");
  const remote = new Map(local);
  const reads = new Set<string>();
  const verify = () =>
    verifyReplicaFieldClosure(
      {
        async get(name) {
          reads.add(name);
          return remote.get(name);
        },
        async proveObjects(batch) {
          return batch.map(({ name, nonce }) => {
            const bytes = remote.get(name);
            if (!bytes || name === missing) return null;
            return createHash("sha256")
              .update(`tau-object-v1\n${nonce}\n${name}\n`)
              .update(bytes)
              .digest("hex");
          });
        },
      },
      root,
      hash,
      1,
      { readFieldObject: (kind, digest) => local.get(replicaFieldObjectName(root, kind, digest)) }
    );
  await verify();
  expect([...reads]).toEqual([missing]);
  remote.set(missing, new Uint8Array([1]));
  await expect(verify()).rejects.toThrow("REPLICA_FIELD_INVALID");
  remote.delete(missing);
  await expect(verify()).rejects.toThrow("REPLICA_FIELD_WAITING");
});

it.each(["node", "wasm"] as const)(
  "%s 通过普通自动同步按原事务安装超过 16 MiB 的字段，缺片期间不推进接纳水位",
  async platform => {
    const runtime = await WasmReplicaRuntime.create();
    const source = platform === "node" ? new ReplicaDriver() : runtime.open();
    const target = platform === "node" ? runtime.open() : new ReplicaDriver();
    for (const db of [source.db, target.db])
      db.exec("CREATE TABLE texts(id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)");
    const options = { protocolEpoch: 1, compatibleReadEpochs: [] };
    const identity = { source: "large-texts", epoch: "branch" };
    const a = await ReplicaStore.open(
      source,
      { ...identity, actor: "a" },
      { texts: {} },
      undefined,
      undefined,
      {},
      options
    );
    const b = await ReplicaStore.open(
      target,
      { ...identity, actor: "b" },
      { texts: {} },
      a.checkpoint(),
      undefined,
      {},
      options
    );
    const values = new Map<string, Uint8Array>();
    let missing: string | undefined;
    const provider = {
      get: async (name: string) => (name === missing ? undefined : values.get(name)),
      async putImmutable(name: string, bytes: Uint8Array) {
        const saved = values.get(name);
        if (saved && sha(saved) !== sha(bytes)) throw new Error("immutable mismatch");
        values.set(name, bytes.slice());
      },
      async list(prefix: string, after?: string) {
        return {
          names: [...values.keys()]
            .filter(k => k.startsWith(prefix) && (!after || k > after))
            .sort(),
        };
      },
    };
    const as = new AutomaticReplicaSync(a, provider, 52, 60000);
    const bs = new AutomaticReplicaSync(b, provider, 52, 60000);
    try {
      const original = "\uFEFF" + "x".repeat(16 * mb - 2) + "\u{1F642}\u0000";
      a.write(db => db.prepare("INSERT INTO texts(body) VALUES(?)").run(original));
      const frames = a.frames();
      expect(frames.length).toBe(1);
      expect(replicaFieldRoots(frames[0]!)).toHaveLength(1);
      await as.start();
      await as.flush();
      as.stop();
      missing = [...values.keys()].find(k => k.includes("/fields/chunks/"));
      expect(missing).toBeTypeOf("string");
      await bs.start();
      await bs.flush();
      expect(target.db.prepare("SELECT count(*) FROM texts").pluck().get()).toBe(0n);
      expect(BigInt(b.peerPosition().applied.a ?? "0")).toBe(0n);
      missing = undefined;
      await bs.flush();
      const actual = target.db
        .prepare("SELECT CAST(body AS BLOB) FROM texts")
        .pluck()
        .get() as Uint8Array;
      expect(sha(actual)).toBe(sha(original));
      expect(b.peerPosition().applied.a).toBe("1");
      expect(b.frames().map(sha)).toEqual(frames.map(sha));
    } finally {
      as.stop();
      bs.stop();
      a.close();
      b.close();
    }
  },
  180000
);

it("同代旧设备修改已知字段后，升级仍能从未知字段原件还原超过 16 MiB 的规范 BLOB", async () => {
  const right = (await WasmReplicaRuntime.create()).open();
  const left = new ReplicaDriver();
  const sql = "CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL)";
  left.db.exec(sql + ";INSERT INTO facts(title) VALUES('initial')");
  right.db.exec(sql);
  const cfg = { source: "future-field", epoch: "branch", actor: "new" };
  const options = { protocolEpoch: 1, compatibleReadEpochs: [] };
  let a = await ReplicaStore.open(left, cfg, { facts: {} }, undefined, undefined, {}, options);
  const original = a.profile;
  let b = await ReplicaStore.open(
    right,
    { ...cfg, actor: "old" },
    { facts: {} },
    a.checkpoint(),
    undefined,
    {},
    options
  );
  const add = "ALTER TABLE facts ADD COLUMN future BLOB";
  try {
    a.close({ keepDatabase: true });
    left.db.exec(add);
    a = await ReplicaStore.open(
      left,
      cfg,
      { facts: {} },
      undefined,
      undefined,
      {},
      { ...options, previousProfiles: [original], initialization: "resume" }
    );
    b.acceptSchema({
      protocolEpoch: 1,
      schemaRevision: 2,
      profileHash: a.profile.hash,
      material: await a.schemaMaterial(),
    });
    const value = Buffer.alloc(8 * mb + 17, 128);
    value[0] = 0;
    value[value.length - 1] = 255;
    a.write(db => db.prepare("UPDATE facts SET future=?").run(value));
    const [wire] = a.frames();
    expect(replicaFieldRoots(wire!)).toHaveLength(1);
    for (const row of left.db
      .prepare("SELECT kind,lower(hex(hash)) AS hash,bytes FROM replica_field_objects")
      .iterate() as Iterable<{ kind: ReplicaFieldKind; hash: string; bytes: Uint8Array }>)
      b.writeFieldObject(row.kind, row.hash, row.bytes);
    expect(await b.receive(wire!, 1)).toBe("known");
    b.reconcile();
    const opaque = right.db
      .prepare("SELECT payload FROM replica_unknown_state")
      .pluck()
      .all() as Uint8Array[];
    expect(opaque.map(raw => JSON.parse(new TextDecoder().decode(raw)))).toEqual([
      JSON.parse(new TextDecoder().decode(wire)).mutations[0].fields.future,
    ]);
    b.write(db => db.exec("UPDATE facts SET title='offline'"));
    b.close({ keepDatabase: true });
    right.db.exec(add);
    b = await ReplicaStore.open(
      right,
      { ...cfg, actor: "old" },
      { facts: {} },
      undefined,
      undefined,
      {},
      { ...options, previousProfiles: [original], initialization: "resume" }
    );
    const actual = right.db.prepare("SELECT title,future FROM facts").get() as {
      title: string;
      future: Uint8Array;
    };
    expect(actual.title).toBe("offline");
    expect(sha(actual.future)).toBe(sha(value));
    expect(right.db.prepare("SELECT count(*) FROM replica_unknown_state").pluck().get()).toBe(0n);
    expect(b.frames().map(sha)).toContain(sha(wire!));
  } finally {
    a.close();
    b.close();
  }
}, 180000);

it.each(["node", "wasm"] as const)(
  "%s HTTP 字节故障与延迟外键回滚不丢大字段、伪标记或原队列，冷恢复零 PUT",
  async platform => {
    const directory = mkdtempSync(join(tmpdir(), "tau-large-field-http-"));
    const runtime = await WasmReplicaRuntime.create();
    const sourceFile = join(directory, "source.db");
    let source = platform === "node" ? new ReplicaDriver({}, sourceFile) : runtime.open();
    const target = platform === "node" ? runtime.open() : new ReplicaDriver();
    const sql = `CREATE TABLE parents(id INTEGER PRIMARY KEY AUTOINCREMENT);
      CREATE TABLE texts(id INTEGER PRIMARY KEY AUTOINCREMENT,
        parent_id INTEGER REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED,
        body TEXT NOT NULL, private TEXT NOT NULL, bits BLOB NOT NULL,
        low INTEGER NOT NULL, high INTEGER NOT NULL, measure REAL NOT NULL);
      CREATE TABLE guard_parent(id INTEGER PRIMARY KEY);
      CREATE TABLE guard_child(id INTEGER REFERENCES guard_parent(id) DEFERRABLE INITIALLY DEFERRED);`;
    for (const driver of [source, target]) {
      driver.db.pragma("foreign_keys=ON");
      driver.db.exec(sql);
    }
    source.db.exec("INSERT INTO parents DEFAULT VALUES");
    const options = { protocolEpoch: 1, compatibleReadEpochs: [] };
    const identity = { source: "large-http", epoch: "branch", actor: "a" };
    const policies = {
      parents: {},
      texts: {},
      guard_parent: { scope: "local" as const },
      guard_child: { scope: "local" as const },
    };
    let a = await ReplicaStore.open(source, identity, policies, undefined, undefined, {}, options);
    const b = await ReplicaStore.open(
      target,
      { ...identity, actor: "b" },
      policies,
      a.checkpoint(),
      undefined,
      {},
      options
    );
    const cloud = new Map<string, Uint8Array>();
    const puts: string[] = [];
    let lost = true;
    let fault: "missing" | "corrupt" | "truncated" | "503" | undefined;
    let faultName: string | undefined;
    const server = createServer(async (request, response) => {
      const url = new URL(request.url!, "http://127.0.0.1");
      if (url.pathname === "/changes") {
        const names = [...cloud.keys()].filter(k =>
          k.startsWith(url.searchParams.get("prefix") ?? "")
        );
        const offset = Number(url.searchParams.get("cursor") ?? 0);
        const end = Math.min(names.length, offset + 256);
        response.end(
          JSON.stringify({
            names: names.slice(offset, end),
            cursor: String(end),
            hasMore: end < names.length,
          })
        );
        return;
      }
      if (url.pathname === "/objects") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const after = url.searchParams.get("after") ?? "";
        const names = [...cloud.keys()].filter(k => k.startsWith(prefix) && k > after).sort();
        response.end(
          JSON.stringify({
            names: names.slice(0, 256),
            ...(names.length > 256 ? { next: names[255] } : {}),
          })
        );
        return;
      }
      const name = decodeURIComponent(url.pathname.slice("/objects/".length));
      if (request.method === "PUT") {
        const parts: Buffer[] = [];
        for await (const part of request) parts.push(Buffer.from(part));
        const bytes = Buffer.concat(parts);
        const previous = cloud.get(name);
        if (previous && sha(previous) !== sha(bytes)) {
          response.writeHead(409);
          response.end();
          return;
        }
        puts.push(name);
        cloud.set(name, bytes);
        if (lost && name.includes("/fields/chunks/")) {
          lost = false;
          response.destroy();
          return;
        }
        response.end();
        return;
      }
      let bytes = cloud.get(name);
      if (name === faultName) {
        if (fault === "503") {
          response.writeHead(503);
          response.end();
          return;
        }
        if (fault === "missing") bytes = undefined;
        if (bytes && fault === "corrupt") {
          bytes = Uint8Array.from(bytes);
          bytes[bytes.length >> 1]! ^= 1;
        }
        if (bytes && fault === "truncated") bytes = bytes.subarray(0, bytes.length - 1);
      }
      response.writeHead(bytes ? 200 : 404);
      response.end(bytes);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("HTTP fixture unavailable");
    const provider = new HttpReplicaProvider(`http://127.0.0.1:${address.port}`, "test-only");
    let as = new AutomaticReplicaSync(a, provider, 52, 60000);
    const bs = new AutomaticReplicaSync(b, provider, 52, 60000);
    try {
      // The first four-byte character straddles a 1 MiB field boundary.
      const prefixBytes = Buffer.byteLength(
        '{"kind":"values","values":[{"kind":"text","value":"\uFEFF'
      );
      const body = "\uFEFF" + "x".repeat(mb - prefixBytes - 1) + "🙂" + "z".repeat(mb) + "\0";
      const privateValue = JSON.stringify({
        nested: { $tauField: "a".repeat(64) },
        invalid: { $tauField: "private-invalid" },
        body: '{"$tauField":"' + "b".repeat(64) + '"}',
      });
      const bits = Buffer.alloc(mb + 7);
      for (let i = 0; i < bits.length; i++) bits[i] = i % 256;
      const framesBefore = a.frames().map(sha);
      expect(() =>
        a.write(db => {
          db.prepare(
            "INSERT INTO texts(parent_id,body,private,bits,low,high,measure) VALUES(1,?,?,?,?,?,?)"
          ).run(body, privateValue, bits, -9223372036854775808n, 9223372036854775807n, 0.125);
          db.exec("INSERT INTO guard_child VALUES(42)");
        })
      ).toThrow("FOREIGN KEY");
      expect(a.frames().map(sha)).toEqual(framesBefore);
      expect(source.db.prepare("SELECT count(*) FROM replica_field_objects").pluck().get()).toBe(
        0n
      );
      a.write(db =>
        db
          .prepare(
            "INSERT INTO texts(parent_id,body,private,bits,low,high,measure) VALUES(1,?,?,?,?,?,?)"
          )
          .run(body, privateValue, bits, -9223372036854775808n, 9223372036854775807n, 0.125)
      );
      const frames = a.frames().map(sha);
      await expect(as.start()).rejects.toThrow("fetch failed");
      expect(lost).toBe(false);
      await as.flush();
      await as.stop();
      const chunks = [...cloud.entries()].filter(([name]) => name.includes("/fields/chunks/"));
      expect(chunks.length).toBeGreaterThan(2);
      faultName = chunks.reduce((a, b) => (a[1].length < b[1].length ? a : b))[0];
      fault = "missing";
      await bs.start();
      for (const next of ["missing", "corrupt", "truncated", "503"] as const) {
        fault = next;
        if (next === "missing") await bs.flush();
        else
          await expect(bs.flush()).rejects.toThrow(
            next === "503" ? "REPLICA_HTTP_503" : "REPLICA_FIELD_INVALID"
          );
        expect(target.db.prepare("SELECT count(*) FROM texts").pluck().get()).toBe(0n);
        expect(BigInt(b.peerPosition().applied.a ?? "0")).toBe(0n);
        expect(a.frames().map(sha)).toEqual(frames);
      }
      fault = undefined;
      target.db.exec(`CREATE TEMP TRIGGER fail_field_commit AFTER INSERT ON main.texts
        BEGIN INSERT INTO guard_child VALUES(42); END`);
      await expect(bs.flush()).rejects.toThrow("同步原生回放失败: 19");
      expect(target.db.prepare("SELECT count(*) FROM texts").pluck().get()).toBe(0n);
      expect(BigInt(b.peerPosition().applied.a ?? "0")).toBe(0n);
      target.db.exec("DROP TRIGGER fail_field_commit");
      await bs.flush();
      const actual = target.db
        .prepare("SELECT CAST(body AS BLOB) body,private,bits,low,high,measure FROM texts")
        .get() as {
        body: Uint8Array;
        private: string;
        bits: Uint8Array;
        low: bigint;
        high: bigint;
        measure: number;
      };
      expect(sha(actual.body)).toBe(sha(Buffer.from(body)));
      expect(actual.private).toBe(privateValue);
      expect(sha(actual.bits)).toBe(sha(bits));
      expect([actual.low, actual.high, actual.measure]).toEqual([
        -9223372036854775808n,
        9223372036854775807n,
        0.125,
      ]);
      expect(b.peerPosition().applied.a).toBe("1");
      await bs.stop();
      const image = platform === "wasm" ? source.db.serialize() : undefined;
      a.close();
      source = image ? runtime.open(image) : new ReplicaDriver({}, sourceFile);
      a = await ReplicaStore.open(
        source,
        identity,
        policies,
        undefined,
        undefined,
        {},
        { ...options, initialization: "resume" }
      );
      const before = puts.length;
      as = new AutomaticReplicaSync(a, provider, 52, 60000);
      await as.start();
      await as.flush();
      expect(puts.slice(before)).toEqual([]);
      expect(a.frames().map(sha)).toEqual(frames);
    } finally {
      await as.stop();
      await bs.stop();
      a.close();
      b.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(directory, { recursive: true, force: true });
    }
  },
  180000
);

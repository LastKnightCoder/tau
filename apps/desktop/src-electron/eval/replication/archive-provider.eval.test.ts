// @vitest-environment node
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { canonicalJson } from "@tau/db-schema/replication";
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import {
  buildReplicaArchive,
  openReplicaArchive,
} from "@tau/database-replication/archive-baseline";
import {
  readReplicaArchive,
  runReplicaArchive,
  type ReplicaArchiveScope,
  type ReplicaArchiveState,
} from "@tau/database-replication/archive-coordinator";
import { inspectArchiveProgress } from "@tau/database-replication/archive-progress";
import { resumeReplicaArchive } from "@tau/database-replication/archive-resume";
import {
  AutomaticReplicaSync,
  bytesHash,
  libraryObjectRoot,
  schemaHistoryObjectName,
} from "@tau/database-replication/transport";
import { ReplicaProviderSession } from "@tau/database-replication/provider-session";
import {
  readArchiveDirectory,
  writeArchiveDirectory,
} from "@tau/database-replication/archive-pages";
import { encodeReplicaSchemaHistory } from "@tau/database-replication/schema-history";
import { ReplicaStore } from "@tau/database-replication/store";
import type { PluginReplicaProvider } from "@tau/database-replication/plugin-provider";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { importReplicaRollup } from "@tau/database-replication/rollup-import";
import { readReplicaJoinSource } from "@tau/database-replication/rollup-join";
import { startArchiveProvider, verifyIncompleteArchive } from "./archive-provider-fixture";
import { exchange, namespace, peer, policies, schema } from "./fixture";

vi.mock("electron", () => ({ app: { getVersion: () => "0.78.4" } }));
const options = { protocolEpoch: 1, compatibleReadEpochs: [] };
const check = () => undefined;
const transfer = async (
  store: ReplicaStore,
  provider: PluginReplicaProvider | ReplicaProviderSession,
  revision = 1
) => {
  const previous = store.previousProfiles[0];
  const session = new AutomaticReplicaSync(
    store,
    provider,
    revision,
    60000,
    undefined,
    previous ? { schemaRevision: 1, profile: previous.hash } : undefined
  );
  try {
    await session.start();
    await session.flush();
  } finally {
    await session.stop();
  }
};
async function publish(
  scope: ReplicaArchiveScope,
  store: ReplicaStore,
  provider: PluginReplicaProvider | ReplicaProviderSession,
  checkInvalid = false
) {
  const result = await runReplicaArchive({
    scope,
    provider,
    actor: store.configuration.actor,
    check,
    now: () => Date.now() + 31 * 86400000,
    inspect: async state => ({
      candidate: (await inspectArchiveProgress(store)).candidate,
      members: state.members,
      bytes: 0,
    }),
    build: async task => {
      const id = await buildReplicaArchive({
        store,
        provider,
        task,
        policies,
        options: { ...options, previousProfiles: store.previousProfiles },
        schemaRevision: scope.schemaRevision,
        check,
      });
      if (!id) throw new Error("未能构建正式基线");
      if (checkInvalid) await verifyIncompleteArchive(provider, scope, task, id);
      return id;
    },
  });
  const state = await readReplicaArchive(provider, scope);
  if (!state) throw new Error("缺少归档回执");
  expect(state.parent).toBe(result);
  return state;
}

function archiveObjects() {
  const objects = new Map<string, Uint8Array>();
  const provider = {
    get: async (name: string) => objects.get(name),
    async putImmutable(name: string, bytes: Uint8Array) {
      objects.set(name, bytes.slice());
    },
  };
  return { objects, provider };
}

it("文件清单漏掉归档正文页时，即使远端仍有原件也不能绕过清单恢复", async ({ onTestFinished }) => {
  const writer = await peer(undefined, ":memory:", "desktop", { storeOptions: options });
  onTestFinished(() => writer.close());
  const checkpoint = writer.checkpoint().id;
  const { objects, provider } = archiveObjects();
  writer.write(db => db.exec("INSERT INTO notes(title,body) VALUES('saved','retained')"));
  writer.confirmPeer(
    bytesHash(writer.preparePeerWatermark({ now: 1, schemaRevision: 1, publishedSequence: "1" }))
  );
  const task = {
    ...namespace,
    checkpoint,
    protocolEpoch: 1,
    schemaRevision: 1,
    profile: writer.profile.hash,
    target: bytesHash(Buffer.from("target")),
    parent: checkpoint,
    revision: 1,
    members: ["desktop"],
    owner: "desktop",
    round: randomUUID(),
    covered: {},
    candidate: { desktop: "1" },
    objects: true as const,
  };
  const id = await buildReplicaArchive({
    store: writer,
    provider,
    task,
    policies,
    options,
    schemaRevision: 1,
    check,
  });
  const prefix = libraryObjectRoot(namespace.source, namespace.epoch) + "archive-v1/";
  const read = (path: string) => {
    const bytes = objects.get(prefix + path);
    if (!bytes) throw new Error("缺少测试归档材料");
    return JSON.parse(Buffer.from(bytes).toString());
  };
  const manifest = read("roots/" + id + ".bin");
  const payload = read("pages/" + manifest.payload + ".bin");
  const current = await readArchiveDirectory(
    provider,
    prefix,
    "parts",
    payload.pages.sections.current
  ).next();
  if (current.done) throw new Error("未找到正文页");
  const omitted = "pages/" + JSON.parse(current.value).hash + ".bin";
  const files = [];
  for await (const name of readArchiveDirectory(provider, prefix, "files", manifest.files))
    files.push(name);
  expect(files).toContain(omitted);
  const directory = await writeArchiveDirectory(
    provider,
    prefix,
    "files",
    files.filter(name => name !== omitted)
  );
  const raw = Buffer.from(canonicalJson({ ...manifest, files: directory }));
  const root = bytesHash(raw);
  await provider.putImmutable(prefix + "roots/" + root + ".bin", raw);
  const restore = async () => {
    const archive = await openReplicaArchive(provider, task, root);
    for await (const page of archive.pages("current")) expect(page.length).toBeGreaterThan(0);
  };
  await expect(restore()).rejects.toThrow("REPLICA_ARCHIVE_INVALID");
  expect(objects.has(prefix + omitted)).toBe(true);
});

async function publishPair(
  provider: ReturnType<typeof archiveObjects>["provider"],
  writer: ReplicaStore,
  phone: ReplicaStore,
  rules: typeof policies,
  prior?: ReplicaArchiveState
): Promise<ReplicaArchiveState> {
  const schemaRevision = prior ? 2 : 1;
  const checkpoint = writer.publicationCheckpointHeader();
  await exchange(writer, phone);
  for (const store of [writer, phone]) {
    const bytes = store.preparePeerWatermark({
      schemaRevision,
      now: schemaRevision,
      publishedSequence: store.localSequence(),
    });
    store.confirmPeer(bytesHash(bytes));
    (store === writer ? phone : writer).receivePeer(bytes);
  }
  const task = {
    ...namespace,
    protocolEpoch: 1,
    checkpoint: checkpoint.id,
    profile: writer.profile.hash,
    schemaRevision,
    target: bytesHash(Buffer.from("target")),
    parent: prior?.parent ?? checkpoint.id,
    members: ["desktop", "phone"],
    revision: schemaRevision,
    covered: prior?.covered ?? {},
    owner: "desktop",
    round: randomUUID(),
    candidate: { desktop: writer.localSequence(), phone: phone.localSequence() },
    objects: true as const,
  };
  const root = await buildReplicaArchive({
    store: writer,
    provider,
    task,
    policies: rules,
    schemaRevision,
    options: { ...options, previousProfiles: writer.previousProfiles },
    check,
  });
  if (!root) throw new Error("未能从共同进度发布新基线");
  return {
    ...task,
    parent: root,
    since: 1,
    covered: task.candidate,
    committed: { root, task },
  };
}

it.each(["接续前", "接续后"])(
  "旧根已释放的自然键在升级后%s重建，新规则下删除的计数仍保留",
  async when => {
    const original: typeof policies = {
      ...policies,
      ratings: { identity: "natural" },
      stats: { identity: "natural", codecs: { highest: "max-integer@1" } },
    };
    const rules: typeof policies = {
      ...policies,
      ratings: { identity: "natural", codecs: { extra: "max-integer@1" } },
      stats: {
        identity: "natural",
        codecs: { highest: "max-integer@1", visits: "counter-zero@1" },
      },
    };
    const setup = {
      policies: original,
      codecs: standardReplicaCodecs,
      storeOptions: options,
      initialize: (db: import("better-sqlite3").Database) =>
        db.exec(`CREATE TABLE ratings(id TEXT NOT NULL PRIMARY KEY,body TEXT NOT NULL);
          CREATE TABLE stats(id TEXT NOT NULL PRIMARY KEY, highest INTEGER NOT NULL)`),
    };
    let writer = await peer(undefined, ":memory:", "desktop", setup);
    let phone = await peer(writer.checkpoint(), ":memory:", "phone", {
      ...setup,
      driver: (await WasmReplicaRuntime.create()).open(),
    });
    const { provider } = archiveObjects();
    const upgrade = async (store: ReplicaStore) => {
      const { driver, configuration, profile } = store;
      store.close({ keepDatabase: true });
      driver.db.exec(`ALTER TABLE ratings ADD COLUMN extra INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE stats ADD COLUMN visits INTEGER NOT NULL DEFAULT 0`);
      return ReplicaStore.open(
        driver,
        configuration,
        rules,
        undefined,
        undefined,
        standardReplicaCodecs,
        {
          ...options,
          initialization: "resume",
          previousProfiles: [profile],
        }
      );
    };
    try {
      writer.write(db =>
        db.exec(
          "INSERT INTO ratings VALUES('one','before'),('two','other'); INSERT INTO stats VALUES('old',7)"
        )
      );
      writer.write(db => db.exec("DELETE FROM ratings WHERE id='one'; DELETE FROM stats"));
      const retained = writer.logicalRows().find(row => row.ref.table === "stats");
      if (!retained?.deleted) throw new Error("缺少删除见证");
      const a = await publishPair(provider, writer, phone, original);
      expect(await resumeReplicaArchive({ store: writer, state: a, provider, check })).toBe(true);
      expect(writer.logicalRows().filter(row => row.deleted)).toEqual([retained]);
      writer = await upgrade(writer);
      phone = await upgrade(phone);
      const recreate = () =>
        phone.write(db => db.exec("INSERT INTO ratings VALUES('one','after',4)"));
      if (when === "接续前") recreate();
      expect(await resumeReplicaArchive({ store: phone, state: a, provider, check })).toBe(true);
      phone.assertOriginalReplay();
      if (when === "接续后") recreate();
      await exchange(phone, writer);
      writer.write(db => db.exec("UPDATE ratings SET extra=9 WHERE id='two'"));
      writer.write(db => db.exec("DELETE FROM ratings WHERE id='two'"));
      const b = await publishPair(provider, writer, phone, rules, a);
      for (const store of [writer, phone]) {
        expect(await resumeReplicaArchive({ store, state: b, provider, check })).toBe(true);
        store.assertOriginalReplay();
        expect(
          store.driver.db.prepare("SELECT id,body,extra FROM ratings").safeIntegers().all()
        ).toEqual([{ id: "one", body: "after", extra: 4n }]);
        const deleted = store.logicalRows().filter(row => row.deleted);
        expect(deleted.map(row => row.ref.table).sort()).toEqual(["ratings", "stats"]);
        expect(deleted.find(row => row.ref.table === "stats")).toMatchObject({
          ref: retained.ref,
          lifecycleEvent: retained.lifecycleEvent,
          fields: { highest: retained.fields.highest },
        });
        expect(deleted.find(row => row.ref.table === "ratings")?.fields.extra.value).toEqual({
          kind: "values",
          values: [{ kind: "integer", value: "9" }],
        });
      }
      expect(new Set(phone.logicalRows())).toEqual(new Set(writer.logicalRows()));
    } finally {
      writer.driver.close();
      phone.driver.close();
    }
  }
);

it.each(
  ["desktop", "phone"].flatMap(installed =>
    ["普通字段", "累计计数"].map(kind => ({ installed, kind }))
  )
)(
  "仅 $installed 安装旧根，另一端跨代接续时未改行的新增字段版本完全相同（$kind）",
  async ({ installed, kind }) => {
    const count = kind === "累计计数";
    const rules = count
      ? { ...policies, notes: { ...policies.notes, codecs: { visits: "counter-zero@1" } } }
      : policies;
    let writer = await peer(undefined, ":memory:", "desktop", { storeOptions: options });
    const checkpoint = writer.checkpoint();
    let phone = await peer(checkpoint, ":memory:", "phone", {
      driver: (await WasmReplicaRuntime.create()).open(),
      storeOptions: options,
    });
    const { provider } = archiveObjects();
    const upgrade = async (store: ReplicaStore) => {
      const { driver, configuration, profile } = store;
      store.close({ keepDatabase: true });
      driver.db.exec("ALTER TABLE notes ADD COLUMN extra TEXT NOT NULL DEFAULT 'seed'");
      if (count) driver.db.exec("ALTER TABLE notes ADD COLUMN visits INTEGER NOT NULL DEFAULT 0");
      return ReplicaStore.open(
        driver,
        configuration,
        rules,
        undefined,
        undefined,
        standardReplicaCodecs,
        {
          ...options,
          initialization: "resume",
          previousProfiles: [profile],
        }
      );
    };
    try {
      writer.write(db =>
        db.exec("INSERT INTO notes(title,body) VALUES('edit','one'),('keep','two')")
      );
      const a = await publishPair(provider, writer, phone, policies);
      expect(
        await resumeReplicaArchive({
          store: installed === "desktop" ? writer : phone,
          state: a,
          provider,
          check,
        })
      ).toBe(true);
      writer = await upgrade(writer);
      phone = await upgrade(phone);
      writer.write(db => db.exec("UPDATE notes SET extra='changed' WHERE title='edit'"));
      const b = await publishPair(provider, writer, phone, rules, a);
      for (const store of [writer, phone]) {
        expect(await resumeReplicaArchive({ store, state: b, provider, check })).toBe(true);
        store.assertOriginalReplay();
        expect(
          store.driver.db.prepare("SELECT title,extra FROM notes ORDER BY title").all()
        ).toEqual([
          { title: "edit", extra: "changed" },
          { title: "keep", extra: "seed" },
        ]);
      }
      expect(new Set(phone.logicalRows())).toEqual(new Set(writer.logicalRows()));
      if (count) {
        writer.write(db => db.exec("UPDATE notes SET visits=visits+1 WHERE title='keep'"));
        phone.write(db => db.exec("UPDATE notes SET visits=visits+2 WHERE title='keep'"));
        await exchange(writer, phone);
        await exchange(phone, writer);
        for (const store of [phone, writer]) {
          store.assertOriginalReplay();
          expect(
            store.driver.db
              .prepare("SELECT visits FROM notes WHERE title='keep'")
              .safeIntegers()
              .pluck()
              .get()
          ).toBe(3n);
        }
        expect(new Set(phone.logicalRows())).toEqual(new Set(writer.logicalRows()));
      }
    } finally {
      phone.driver.close();
      writer.driver.close();
    }
  }
);

it.each(["desktop", "wasm"])(
  "%s 已归档后拒绝改变原子组，增材升级和重开保留旧根、离线原包与后续序号",
  async platform => {
    const writer = await peer(undefined, ":memory:", "desktop", {
      storeOptions: options,
      driver: platform === "wasm" ? (await WasmReplicaRuntime.create()).open() : undefined,
    });
    const { driver, configuration, profile } = writer;
    const checkpoint = writer.checkpoint().id;
    const { provider } = archiveObjects();
    const open = (source: typeof driver, rules = policies) =>
      ReplicaStore.open(
        source,
        configuration,
        rules,
        undefined,
        undefined,
        {},
        {
          ...options,
          initialization: "resume",
          previousProfiles: [profile],
        }
      );
    let full: typeof driver | undefined;
    try {
      writer.write(db => db.exec("INSERT INTO notes(title,body) VALUES('note','old')"));
      const report = writer.preparePeerWatermark({
        now: 1,
        schemaRevision: 1,
        publishedSequence: "1",
      });
      writer.confirmPeer(bytesHash(report));
      const task = {
        ...namespace,
        checkpoint,
        protocolEpoch: 1,
        schemaRevision: 1,
        profile: profile.hash,
        target: bytesHash(Buffer.from("target")),
        parent: checkpoint,
        revision: 1,
        members: ["desktop"],
        owner: "desktop",
        round: randomUUID(),
        covered: {},
        candidate: { desktop: "1" },
      };
      const root = await buildReplicaArchive({
        store: writer,
        provider,
        task,
        policies,
        options,
        schemaRevision: 1,
        check,
      });
      if (!root) throw new Error("缺少已核验的基线");
      const state = {
        ...task,
        since: 1,
        parent: root,
        covered: task.candidate,
        committed: { root, task },
      };
      writer.write(db => db.exec("UPDATE notes SET body='offline'"));
      full = driver.fork(driver.db.serialize());
      await resumeReplicaArchive({ store: writer, state, provider, check });
      const boundary = writer.archiveStart();
      expect(boundary).toMatchObject({ root, covered: { desktop: "1" } });
      const pending = writer.frames();
      expect(pending.map(frame => writer.readStoredFrame(frame).event.id)).toEqual(["desktop#2"]);
      writer.close({ keepDatabase: true });
      const stateRow = () => driver.db.prepare("SELECT * FROM replica_state").get();
      const before = stateRow();
      await expect(open(driver, {})).rejects.toThrow("REPLICA_PROFILE_MIGRATION_REQUIRED");
      expect(stateRow()).toEqual(before);

      for (const source of [full, driver]) {
        source.db.exec("ALTER TABLE notes ADD COLUMN extra TEXT NOT NULL DEFAULT 'new'");
        const migrated = await open(source);
        migrated.assertOriginalReplay();
        expect(source.db.prepare("SELECT body,extra FROM notes").get()).toEqual({
          body: "offline",
          extra: "new",
        });
        if (source === driver) {
          expect(migrated.archiveStart()).toEqual(boundary);
          expect(migrated.frames()).toEqual(pending);
        }
        migrated.write(db => db.exec("UPDATE notes SET extra='updated'"));
        migrated.close({ keepDatabase: true });
      }
      const reference = await open(full);
      const resumed = await open(driver);
      resumed.assertOriginalReplay();
      reference.assertOriginalReplay();
      expect(resumed.replayDiagnostics.events).toBe(2);
      expect(reference.replayDiagnostics.events).toBe(3);
      expect(resumed.archiveStart()).toEqual(boundary);
      expect(resumed.logicalRows()).toEqual(reference.logicalRows());
      expect(resumed.peerPosition()).toEqual(reference.peerPosition());
      expect(
        driver.db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").pluck().all()
      ).toEqual(["desktop#2", "desktop#3"]);
    } finally {
      full?.close();
      driver.close();
    }
  }
);

it.runIf(process.env.TAU_ARCHIVE_PROVIDER === "1")(
  "真实插件与服务按目录开放归档，校验原件后回收，旧设备和空库仍能接续",
  async ({ onTestFinished }) => {
    const writer = await peer(undefined, ":memory:", "desktop", { storeOptions: options });
    const runtime = await WasmReplicaRuntime.create();
    const slow = await peer(writer.checkpoint(), ":memory:", "phone", {
      storeOptions: options,
      driver: runtime.open(),
    });
    onTestFinished(() => {
      writer.close();
      slow.close();
    });
    const scope = {
      ...namespace,
      schemaRevision: 1,
      protocolEpoch: 1,
      profile: writer.profile.hash,
      checkpoint: writer.checkpoint().id,
    };
    const root = libraryObjectRoot(scope.source, scope.epoch);
    const f = await startArchiveProvider(scope, onTestFinished);
    const ordinary = await f.connect("ordinary");
    expect(ordinary.archive).toBeUndefined();
    const example = root + "ordinary.bin";
    const bytes = Buffer.from("plain");
    await ordinary.putImmutable(example, bytes);
    expect(await ordinary.get(example)).toEqual(new Uint8Array(bytes));
    let owner = await f.connect("desktop");
    let phone = await f.connect("phone");
    const read = async (provider = owner) => {
      const result = await readReplicaArchive(provider, scope);
      if (!result) throw new Error("当前服务没有协商受控归档");
      return result;
    };
    const initial = await read();
    expect(await read(phone)).toEqual(initial);
    const insert = (store: ReplicaStore, title: string, body: string) =>
      store.write(db => db.prepare("INSERT INTO notes(title,body)VALUES(?,?)").run(title, body));
    insert(writer, "old", "a".repeat(1048577));
    writer.write(db => db.exec("UPDATE notes SET body='at cut'"));
    await transfer(writer, owner);
    await transfer(slow, phone);
    await transfer(writer, owner);
    insert(writer, "late", "b".repeat(1048577));
    await transfer(writer, owner);
    const events = writer
      .frames()
      .map(frame => root + "data/epoch-1/events/" + bytesHash(frame) + ".bin");
    expect(slow.peerPosition().applied.desktop).toBe("2");
    expect(events).toHaveLength(3);
    const first = await publish(scope, writer, owner, true);
    expect(first.covered.desktop).toBe("2");
    const collect = (state: ReplicaArchiveState) =>
      owner.archive?.({
        command: "collect",
        scope,
        target: state.target,
        root: state.parent,
        revision: state.revision,
      });
    await expect(collect(first)).rejects.toThrow("REPLICA_DELETE_FORBIDDEN");
    expect((await read()).reclaimed).toBe(false);
    await f.start();
    owner = await f.connect("desktop");
    phone = await f.connect("phone");
    expect(await read()).toEqual(first);
    const archive = root + "archive-v1/";
    const metadata = await owner.get(archive + "roots/" + first.parent + ".bin");
    if (!metadata) throw new Error("缺少正式根");
    const manifest = JSON.parse(Buffer.from(metadata).toString());
    const payload =
      manifest.version === 1
        ? metadata
        : await owner.get(archive + "pages/" + manifest.payload + ".bin");
    if (!payload) throw new Error("归档载荷缺失");
    const directory = JSON.parse(Buffer.from(payload).toString()).pages.fields;
    const field = await readArchiveDirectory(owner, archive, "fields", directory).next();
    if (field.done) throw new Error("后段大字段未入归档");
    const primary =
      manifest.version === 1
        ? ["directories/*.bin", "pages/*.bin"]
        : ["directories/" + manifest.files.hash + ".bin", "pages/" + manifest.payload + ".bin"];
    for (const name of [...primary, "pages/" + field.value + ".bin"]) {
      const [path] = f.files(archive + name);
      const original = readFileSync(path);
      try {
        if (primary.includes(name)) writeFileSync(path, Buffer.alloc(original.length));
        else rmSync(path);
        await expect(collect(first)).rejects.toThrow();
        expect((await read()).reclaimed).toBe(false);
        for (const name of events) expect(await owner.get(name)).toBeInstanceOf(Uint8Array);
      } finally {
        writeFileSync(path, original);
      }
    }
    await collect(first);
    expect((await read()).reclaimed).toBe(true);
    await expect(collect(first)).resolves.toMatchObject({ deleted: 0, bytes: 0 });
    for (const name of events.slice(0, 2)) expect(await owner.get(name)).toBeUndefined();
    expect(await owner.get(events[2])).toBeInstanceOf(Uint8Array);
    expect(
      await resumeReplicaArchive({ store: writer, provider: owner, state: first, check })
    ).toBe(true);
    insert(slow, "offline", "preserve");
    await transfer(slow, phone);
    await transfer(writer, owner);
    await transfer(slow, phone);
    expect(slow.logicalRows()).toEqual(writer.logicalRows());
    expect(await resumeReplicaArchive({ store: slow, provider: phone, state: first, check })).toBe(
      true
    );
    const second = await publish(scope, slow, phone);
    expect(second.covered).toMatchObject({ desktop: "3", phone: "1" });
    await expect(collect(first)).rejects.toThrow();
    await collect(second);
    expect(await owner.get(root + "archive-v1/roots/" + first.parent + ".bin")).toBeUndefined();
    const fresh = await f.connect("new");
    const join = async (state: ReplicaArchiveState) =>
      readReplicaJoinSource(
        fresh,
        {
          sourceId: scope.source,
          epoch: scope.epoch,
          schemaRevision: 1,
          profileHash: scope.profile,
          actor: "new",
          archive: { target: state.target, root: state.parent, checkpoint: scope.checkpoint },
        },
        writer.profile,
        1
      );
    await expect(join(first)).rejects.toThrow();
    expect((await read()).members).toEqual(["desktop", "phone"]);
    const source = await join(second);
    if (!("rollup" in source)) throw new Error("未从正式根恢复");
    const driver = runtime.open();
    driver.db.exec(schema);
    const joined = await importReplicaRollup({
      driver,
      policies,
      configuration: { ...namespace, actor: "new" },
      options,
      ...source,
    });
    onTestFinished(() => joined.close());
    joined.assertOriginalReplay();
    expect(joined.logicalRows()).toEqual(writer.logicalRows());
    insert(joined, "new", "after join");
    await transfer(joined, fresh);
    await transfer(writer, owner);
    expect(joined.logicalRows()).toEqual(writer.logicalRows());
  },
  90000
);

it.runIf(process.env.TAU_ARCHIVE_PROVIDER === "1").for(["相同规则", "升级规则"])(
  "旧插件与新服务、新插件与旧服务继续普通收发，%s原目录显式切换后等待每个客户端确认",
  { timeout: 90000 },
  async (mode, { onTestFinished }) => {
    let writer = await peer(undefined, ":memory:", "desktop", { storeOptions: options });
    let slow = await peer(writer.checkpoint(), ":memory:", "phone", {
      storeOptions: options,
      driver: (await WasmReplicaRuntime.create()).open(),
    });
    onTestFinished(() => {
      writer.close();
      slow.close();
    });
    const scope = {
      ...namespace,
      schemaRevision: 1,
      protocolEpoch: 1,
      profile: writer.profile.hash,
      checkpoint: writer.checkpoint().id,
    };
    const f = await startArchiveProvider(scope, onTestFinished, true);
    const next = await f.connect("desktop");
    expect(next.archive).toBeUndefined();
    writer.write(db => db.exec("INSERT INTO notes(title,body) VALUES('saved','old')"));
    await transfer(writer, next);
    await transfer(slow, await f.connect("phone", true));
    await transfer(writer, next);
    expect(slow.logicalRows()).toEqual(writer.logicalRows());
    const extra = "ALTER TABLE notes ADD COLUMN extra TEXT";
    const index = "CREATE INDEX by_body ON notes(body)";
    const initial = writer.profile;
    let schemaHistory: string | undefined;
    if (mode === "升级规则") {
      // 桌面跳过了手机写入 extra 的中间版，主配对历史中没有该规则。
      const upgrade = async (store: ReplicaStore, sql: string) => {
        const { driver, configuration } = store;
        store.close({ keepDatabase: true });
        driver.db.exec(sql);
        return ReplicaStore.open(
          driver,
          configuration,
          policies,
          undefined,
          undefined,
          {},
          { ...options, previousProfiles: [...store.previousProfiles, store.profile] }
        );
      };
      slow = await upgrade(slow, extra);
      slow.write(db => db.exec("UPDATE notes SET extra='from v2'"));
      await transfer(slow, await f.connect("phone", true), 2);
      const middle = { schemaRevision: 2, profile: slow.profile.hash };
      slow = await upgrade(slow, index);
      writer = await upgrade(writer, extra + ";" + index);
      writer.write(db => db.exec("UPDATE notes SET body='before migration'"));
      await transfer(writer, next, 3);
      const history = await encodeReplicaSchemaHistory({
        ...namespace,
        steps: [
          { schemaRevision: 1, profile: initial },
          { schemaRevision: 3, profile: writer.profile },
        ],
      });
      schemaHistory = history.hash;
      await next.putImmutable(
        schemaHistoryObjectName(scope.source, scope.epoch, history.hash),
        history.bytes
      );
      scope.schemaRevision = 3;
      scope.profile = writer.profile.hash;
      const path = { dataScope: { schemaRevision: 1, profile: initial.hash }, schemaHistory };
      await f.start("invalid", path);
      await f.start("import", { ...path, additionalProfiles: [middle] });
    } else await f.start("import");
    const old = await f.connect("ordinary", true);
    expect(old.archive).toBeUndefined();
    const root = libraryObjectRoot(scope.source, scope.epoch);
    const name = root + "ordinary.bin";
    await old.putImmutable(name, new Uint8Array([1]));
    expect(await (await f.connect("ordinary")).get(name)).toEqual(new Uint8Array([1]));
    const previous = await f.connect("desktop", true);
    await expect(previous.putImmutable(name, new Uint8Array([1]))).rejects.toThrow("403");
    const desktop = new ReplicaProviderSession(() => f.connect("desktop"));
    const phone = new ReplicaProviderSession(() => f.connect("phone"));
    onTestFinished(async () => {
      await desktop.close();
      await phone.close();
    });
    await desktop.ensureConnected();
    expect((await readReplicaArchive(desktop, scope))?.blocked).toBe(true);
    await transfer(writer, desktop, scope.schemaRevision);
    expect((await readReplicaArchive(desktop, scope))?.blocked).toBe(true);
    writer.write(db => db.exec("UPDATE notes SET body='during upgrade'"));
    await transfer(writer, desktop, scope.schemaRevision);
    await transfer(slow, phone, scope.schemaRevision);
    const ready = await readReplicaArchive(desktop, scope);
    if (!ready || ready.blocked) throw new Error("已升级的设备没有解除归档等待");
    expect(slow.logicalRows()).toEqual(writer.logicalRows());
    slow.write(db => db.exec("UPDATE notes SET body='returned'"));
    await transfer(slow, phone, scope.schemaRevision);
    await transfer(writer, desktop, scope.schemaRevision);
    await transfer(slow, phone, scope.schemaRevision);
    expect(writer.driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe("returned");
    expect(await readReplicaArchive(desktop, scope)).toMatchObject({
      members: ["desktop", "phone"],
      covered: {},
    });
    const expected =
      mode === "升级规则" ? { desktop: "3", phone: "2" } : { desktop: "2", phone: "1" };
    for (const store of [writer, slow])
      expect((await inspectArchiveProgress(store)).candidate).toMatchObject(expected);
    const { revision, covered, target, parent, members } = ready;
    const task = (owner: string) => ({
      ...scope,
      revision,
      covered,
      target,
      parent,
      members,
      candidate: expected,
      owner,
      round: randomUUID(),
    });
    const left = task("desktop"),
      right = task("phone");
    await Promise.all([
      desktop.archive?.({ command: "claim", scope, task: left }),
      phone.archive?.({ command: "claim", scope, task: right }),
    ]);
    const lease = (await readReplicaArchive(desktop, scope))?.task;
    expect([left, right]).toContainEqual(lease);
    expect((await readReplicaArchive(phone, scope))?.task).toEqual(lease);
    const current =
      lease?.owner === "desktop"
        ? await publish(scope, writer, desktop)
        : await publish(scope, slow, phone);
    expect(current.covered).toEqual(expected);
    const collect = () =>
      desktop.archive?.({
        command: "collect",
        scope,
        target: current.target,
        root: current.parent,
        revision: current.revision,
      });

    if (schemaHistory) {
      const [witness] = f.files(root + "schema/epoch-1/2/*.json");
      const raw = readFileSync(witness);
      try {
        rmSync(witness);
        await expect(collect()).rejects.toThrow();
        expect((await readReplicaArchive(desktop, scope))?.reclaimed).toBe(false);
      } finally {
        writeFileSync(witness, raw);
      }
    }
    await collect();
    expect((await readReplicaArchive(desktop, scope))?.reclaimed).toBe(true);
    if (schemaHistory) {
      const fresh = await f.connect("new");
      const source = await readReplicaJoinSource(
        fresh,
        {
          sourceId: scope.source,
          epoch: scope.epoch,
          profileHash: scope.profile,
          schemaRevision: 3,
          dataScope: { schemaRevision: 1, profile: initial.hash },
          schemaHistory,
          actor: "new",
          archive: { target: current.target, root: current.parent, checkpoint: scope.checkpoint },
        },
        writer.profile,
        3
      );
      if (!("rollup" in source)) throw new Error("未从新基线恢复");
      const driver = (await WasmReplicaRuntime.create()).open();
      driver.db.exec(schema + extra + ";" + index);
      const joined = await importReplicaRollup({
        driver,
        configuration: { ...namespace, actor: "new" },
        policies,
        options: { ...options, previousProfiles: [initial] },
        ...source,
      });
      onTestFinished(() => joined.close());
      joined.assertOriginalReplay();
      expect(driver.db.prepare("SELECT body, extra FROM notes").get()).toEqual({
        body: "returned",
        extra: "from v2",
      });
    }
  }
);

it.runIf(process.env.TAU_ARCHIVE_PROVIDER === "1")(
  "移除前已在服务落地但没有新水位的修改，须补齐该原包才能提交同一轮",
  async ({ onTestFinished }) => {
    const writer = await peer(undefined, ":memory:", "desktop", { storeOptions: options });
    const mobile = await peer(writer.checkpoint(), ":memory:", "phone", { storeOptions: options });
    onTestFinished(() => {
      writer.close();
      mobile.close();
    });
    const scope = {
      ...namespace,
      schemaRevision: 1,
      protocolEpoch: 1,
      profile: writer.profile.hash,
      checkpoint: writer.checkpoint().id,
    };
    const f = await startArchiveProvider(scope, onTestFinished);
    await f.start();
    const owner = await f.connect("desktop"),
      phone = await f.connect("phone");
    writer.write(db => db.exec("INSERT INTO notes(title,body) VALUES('one','initial')"));
    await transfer(writer, owner);
    await transfer(mobile, phone);
    await transfer(writer, owner);
    mobile.write(db => db.exec("UPDATE notes SET body='uploaded before disconnect'"));
    const late = mobile
      .frames()
      .find(frame => JSON.parse(Buffer.from(frame).toString()).id === "phone#1");
    if (!late) throw new Error("未生成离线原件");
    const root = libraryObjectRoot(scope.source, scope.epoch);
    const object = root + "data/epoch-1/events/" + bytesHash(late) + ".bin";
    await phone.putImmutable(object, late);
    // 手机在发布水位之前断线，桌面只移除手机，暂未接收这次修改。
    const record = writer.retirePeer("phone");
    await owner.putImmutable(
      root + "peers/" + bytesHash(Buffer.from("phone")) + "/" + bytesHash(record) + ".json",
      record
    );
    writer.confirmPeer(bytesHash(record));
    const state = await readReplicaArchive(owner, scope);
    if (!state || !owner.archive) throw new Error("受控空间不可用");
    expect(state.members).toEqual(["desktop"]);
    const { revision, covered, target, parent, members } = state;
    const task = {
      ...scope,
      revision,
      covered,
      target,
      parent,
      members,
      candidate: { desktop: "1" },
      owner: "desktop",
      round: randomUUID(),
    };
    await owner.archive({ command: "claim", scope, task });
    const id = await buildReplicaArchive({
      store: writer,
      provider: owner,
      task,
      policies,
      options,
      schemaRevision: 1,
      check,
    });
    if (!id) throw new Error("未构建旧候选");
    const path = root + "archive-v1/roots/";
    const raw = await owner.get(path + id + ".bin");
    if (!raw) throw new Error("旧候选丢失");
    // 仅提升声明的覆盖序号仍然缺少该帧的原件见证。
    const incomplete = JSON.parse(Buffer.from(raw).toString());
    (incomplete.version === 1 ? incomplete.header.covered : incomplete.covered).phone = "1";
    const modified = Buffer.from(canonicalJson(incomplete));
    await owner.putImmutable(path + bytesHash(modified) + ".bin", modified);
    for (const digest of [id, bytesHash(modified)]) {
      await expect(owner.archive({ command: "commit", scope, task, root: digest })).rejects.toThrow(
        "409"
      );
      const pending = await readReplicaArchive(owner, scope);
      expect(pending?.task).toEqual(task);
      expect(pending?.committed).toBeUndefined();
      expect(await owner.get(object)).toEqual(new Uint8Array(late));
    }
    await transfer(writer, owner);
    expect(writer.peerPosition().applied.phone).toBe("1");
    const saved = await publish(scope, writer, owner);
    expect(saved.committed?.task.round).toBe(task.round);
    await owner.archive({
      command: "collect",
      scope,
      target: saved.target,
      root: saved.parent,
      revision: saved.revision,
    });
    expect((await readReplicaArchive(owner, scope))?.reclaimed).toBe(true);
    // 同轮任务的切点未变，这条迟到输入在尾段仍可独立下载。
    expect(await owner.get(object)).toEqual(new Uint8Array(late));
    expect(writer.driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe(
      "uploaded before disconnect"
    );
  },
  90000
);

// @vitest-environment node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LibraryCreation } from "../creation";
import { libraryDatabaseFiles } from "../database-files";
import { LibraryRegistry } from "../registry";
import { prepareDesktopReplicaLibrary } from "../replica-creation";
import { initializeReplicaMainSchema } from "../../../modules/main-schema";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaRegistrations } from "@tau/database-replication/registration";
import { compileReplicationProfile, type TablePolicy } from "@tau/db-schema/replication";
import { libraryIdentityReplicationPolicy } from "@tau/db-schema/schema/main/11_content_contracts.replication";
import schemaRevision from "@tau/db-schema/schema/main-version.json";
import { dataEntries } from "../../__tests__/filesystem-entries";

let root: string;
let profile: string;
let parent: string;
let registry: LibraryRegistry;
let creation: LibraryCreation;

const openRegistry = () =>
  new LibraryRegistry({
    profileDirectory: () => profile,
    appDirectory: () => path.join(root, "legacy"),
  });
const openCreation = (value = registry) =>
  new LibraryCreation({
    registry: value,
    transactionsDirectory: () => path.join(profile, "library-transactions"),
    database: libraryDatabaseFiles,
  });
const request = () => ({ id: randomUUID(), name: "工作资料", parent });
const digest = async (filename: string) =>
  createHash("sha256")
    .update(await fs.readFile(filename))
    .digest("hex");

function saveFixture(filename: string) {
  const db = new Database(filename, { fileMustExist: true });
  try {
    db.prepare(
      "INSERT INTO contents(create_time,update_time,content,count,ref_count) VALUES (1,1,?,2,1)"
    ).run(JSON.stringify([{ type: "paragraph", children: [{ text: "不能丢失" }] }]));
    db.pragma("wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
}

function readFixture(filename: string) {
  const db = new Database(filename, { readonly: true, fileMustExist: true });
  try {
    return {
      content: db.prepare("SELECT content FROM contents").pluck().all(),
      integrity: db.pragma("quick_check", { simple: true }),
      source: db.prepare("SELECT source_id FROM library_identity WHERE id=1").pluck().get(),
    };
  } finally {
    db.close();
  }
}

beforeEach(async () => {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "tau-library-create-中文 空格-"))
  );
  profile = path.join(root, "profile");
  parent = path.join(root, "选择的位置");
  registry = openRegistry();
  creation = openCreation();
});

afterEach(async () => {
  vi.restoreAllMocks();
  expect(path.dirname(path.resolve(root))).toBe(await fs.realpath(os.tmpdir()));
  expect(path.basename(root)).toMatch(/^tau-library-create-/);
  await fs.rm(root, { recursive: true, force: true });
});

async function pairingFixture(revision = schemaRevision) {
  await fs.mkdir(profile, { recursive: true });
  const database = new Database(":memory:");
  const records = new Map<string, string>();
  let loseAcknowledgement = false;
  const registrations = new ReplicaRegistrations({
    async read(key) {
      return records.get(key);
    },
    async compare(key, expected, value) {
      if (records.get(key) !== expected) return false;
      records.set(key, value);
      if (loseAcknowledgement && JSON.parse(value).format === "tau-replica-registration") {
        loseAcknowledgement = false;
        throw new Error("candidate registration acknowledgement lost");
      }
      return true;
    },
  });
  try {
    initializeReplicaMainSchema(database, "profile-observation");
    const catalog = readReplicationCatalog(database);
    const policies: Record<string, TablePolicy> = Object.fromEntries(
      catalog.map(table => [table.name, { scope: "local" }])
    );
    policies.library_identity = libraryIdentityReplicationPolicy;
    policies.home_panel_layout = {};
    const compiled = await compileReplicationProfile(catalog, policies, async bytes =>
      createHash("sha256").update(bytes).digest("hex")
    );
    const input = {
      profileDirectory: profile,
      id: randomUUID(),
      name: "配对的新资料",
      enrollment: {
        initialization: "join" as const,
        providerId: "local-provider",
        pairing: JSON.stringify({
          format: "tau-replica-pairing",
          version: 1,
          sourceId: "remote-library",
          epoch: "paired",
          profileHash: compiled.hash,
          schemaRevision: revision,
        }),
      },
      registrations,
      check: () => undefined,
    };
    return {
      input,
      policies,
      records,
      loseAcknowledgement: () => {
        loseAcknowledgement = true;
      },
    };
  } finally {
    database.close();
  }
}

describe("配对候选与普通建库隔离", () => {
  it("配对码要求更高版本时不创建旧结构候选，也不占用本机登记", async () => {
    const { input, records } = await pairingFixture(schemaRevision + 1);
    await expect(prepareDesktopReplicaLibrary(input)).rejects.toThrow("REPLICA_PROFILE_CHANGED");
    expect(records.size).toBe(0);
    await expect(
      fs.lstat(path.join(profile, "replica-candidates", input.id))
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("旧配对码缺少规则历史时只拒绝不同结构，同一结构仍可加入", async () => {
    const { input, policies, records } = await pairingFixture(schemaRevision - 1);
    await expect(prepareDesktopReplicaLibrary(input)).rejects.toThrow(
      "REPLICA_SCHEMA_HISTORY_MISSING"
    );
    expect(records.size).toBe(0);
    const prepared = await prepareDesktopReplicaLibrary({ ...input, policies: () => policies });
    expect(await input.registrations.readGeneration(input.id)).toEqual(prepared.registration);
  });

  it("完整准入仍拒绝未接管资料，候选保留而普通资料库目录不被登记", async () => {
    const { input, records } = await pairingFixture();
    await expect(prepareDesktopReplicaLibrary(input)).rejects.toThrow("REPLICA_PROFILE_CHANGED");
    expect(records.size).toBe(0);
    expect(registry.snapshot().libraries).toEqual([]);
    const candidate = path.join(profile, "replica-candidates", input.id, "data.db");
    const db = new Database(candidate, { fileMustExist: true });
    try {
      expect(db.prepare("SELECT * FROM library_identity").all()).toEqual([]);
      expect(db.prepare("SELECT * FROM workspace_preferences").all()).toEqual([]);
      expect(db.prepare("SELECT * FROM excerpt_provider").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("登记丢确认后的重试复用原代次和身份，改变配对意图或出现旧队列时保全同一原文件", async () => {
    const { input, policies, records, loseAcknowledgement } = await pairingFixture();
    const options = { ...input, policies: () => policies };
    loseAcknowledgement();
    await expect(prepareDesktopReplicaLibrary(options)).rejects.toThrow("acknowledgement lost");
    const committed = [...records];
    const originalFilename = path.join(profile, "replica-candidates", input.id, "data.db");
    const originalInode = (await fs.stat(originalFilename)).ino;
    const first = await prepareDesktopReplicaLibrary(options);
    expect([...records]).toEqual(committed);
    expect((await fs.stat(originalFilename)).ino).toBe(originalInode);
    const filename = path.join(first.directory, "data.db");
    const inode = (await fs.stat(filename)).ino;
    const retried = await prepareDesktopReplicaLibrary(options);
    expect(retried.registration.actor).toBe(first.registration.actor);
    expect(retried.registration.intentId).toBe(first.registration.intentId);
    expect(retried.candidate).toEqual(first.candidate);
    expect((await fs.stat(filename)).ino).toBe(inode);
    const metadata = [...records];
    await expect(
      prepareDesktopReplicaLibrary({
        ...options,
        enrollment: { ...input.enrollment, providerId: "changed" },
      })
    ).rejects.toThrow("REPLICA_CANDIDATE_CHANGED");
    const db = new Database(filename, { fileMustExist: true });
    try {
      db.exec(
        "INSERT INTO replica_inbox(encoding_id,payload,status)VALUES('original',x'00FF0100','received');PRAGMA wal_checkpoint(TRUNCATE)"
      );
    } finally {
      db.close();
    }
    const before = await digest(filename);
    await expect(prepareDesktopReplicaLibrary(options)).rejects.toThrow("MIGRATION_REQUIRED");
    expect((await fs.stat(filename)).ino).toBe(inode);
    expect(await digest(filename)).toBe(before);
    expect([...records]).toEqual(metadata);
    expect(registry.snapshot().libraries).toEqual([]);
    const retained = filename + ".retained";
    await fs.rename(filename, retained);
    await expect(prepareDesktopReplicaLibrary(options)).rejects.toThrow(
      "REPLICA_CANDIDATE_MISSING"
    );
    await expect(fs.lstat(filename)).rejects.toMatchObject({ code: "ENOENT" });
    await fs.writeFile(filename, Buffer.alloc(0));
    await expect(prepareDesktopReplicaLibrary(options)).rejects.toThrow(
      "REPLICA_CANDIDATE_DAMAGED"
    );
    expect((await fs.stat(filename)).size).toBe(0);
    expect(await digest(retained)).toBe(before);
  });
});

describe("实际建库与登记的跨文件提交", () => {
  it("选择位置后建出可重开的完整主库，重复请求保留原来的业务数据", async () => {
    const input = request();
    const created = await creation.create(input);
    const filename = path.join(created.location.root, created.location.name);
    expect(created.location.root).toBe(path.join(parent, "工作资料"));
    const initial = readFixture(filename);
    expect(initial.integrity).toBe("ok");
    expect(initial.source).toBe(created.location.sourceId);
    saveFixture(filename);
    const before = await digest(filename);
    const retried = await openCreation(openRegistry()).create(input);
    expect(retried.location.id).toBe(created.location.id);
    expect(await digest(filename)).toBe(before);
    expect(readFixture(filename).content).toEqual([
      JSON.stringify([{ type: "paragraph", children: [{ text: "不能丢失" }] }]),
    ]);
  });

  it("登记写盘失败后接管已发布候选，不重新初始化或覆盖期间保存的数据", async () => {
    const input = request();
    const rename = fs.rename.bind(fs);
    const failure = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(to).endsWith("library-locations.json"))
        throw Object.assign(new Error("登记盘写入失败"), { code: "ENOSPC" });
      return rename(from, to);
    });
    await expect(creation.create(input)).rejects.toMatchObject({ code: "ENOSPC" });
    expect(registry.snapshot().libraries).toEqual([]);
    const filename = path.join(parent, "工作资料", "工作资料.db");
    saveFixture(filename);
    const before = readFixture(filename);
    const hash = await digest(filename);
    failure.mockRestore();
    const result = await openCreation(openRegistry()).create(input);
    expect(result.location.sourceId).toBe(before.source);
    expect(await digest(filename)).toBe(hash);
    expect(readFixture(filename)).toEqual(before);
    expect(openRegistry().databasePath(result.location.name)).toBe(filename);
  });

  it("候选已改名而发布日志尚未提交时，重启按真实候选身份恢复登记", async () => {
    const input = request();
    const rename = fs.rename.bind(fs);
    const failure = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(to).endsWith(".create.json")) {
        const journal = JSON.parse(await fs.readFile(from, "utf8"));
        if (journal.state === "published")
          throw Object.assign(new Error("发布日志尚未写完"), { code: "EIO" });
      }
      return rename(from, to);
    });
    await expect(creation.create(input)).rejects.toMatchObject({ code: "EIO" });
    failure.mockRestore();
    const filename = path.join(parent, "工作资料", "工作资料.db");
    const before = await digest(filename);
    const result = await openCreation(openRegistry()).create(input);
    expect(await digest(filename)).toBe(before);
    expect(result.location.sourceId).toBe(readFixture(filename).source);
  });

  it("部分初始化失败不会登记半成品，重试可建库且保留失败候选证据", async () => {
    const input = request();
    const failing = new LibraryCreation({
      registry,
      transactionsDirectory: () => path.join(profile, "library-transactions"),
      database: {
        ...libraryDatabaseFiles,
        async create(filename) {
          await fs.writeFile(filename, "初始化未完成的原始字节");
          throw Object.assign(new Error("存储暂不可写"), { code: "EACCES" });
        },
      },
    });
    await expect(failing.create(input)).rejects.toMatchObject({ code: "EACCES" });
    expect(registry.snapshot().libraries).toEqual([]);
    const result = await openCreation(openRegistry()).create(input);
    expect(readFixture(path.join(result.location.root, result.location.name)).integrity).toBe("ok");
    expect(result.retainedCandidates).toHaveLength(1);
    expect(await fs.readFile(path.join(result.retainedCandidates[0], "工作资料.db"), "utf8")).toBe(
      "初始化未完成的原始字节"
    );
  });

  it("用户删掉库文件夹后可在原位置同名重建并替换旧登记，文件还在的库不能被替换", async () => {
    const { location: deleted } = await creation.create(request());
    const { location: kept } = await creation.create({ ...request(), name: "读书" });
    await fs.rm(deleted.root, { recursive: true });
    const replacing = {
      ...request(),
      replaces: { name: deleted.name, locationId: deleted.locationId },
    };
    const { location: rebuilt } = await creation.create(replacing);
    expect(rebuilt.root).toBe(deleted.root);
    expect(rebuilt.id).not.toBe(deleted.id);
    expect((await openCreation(openRegistry()).create(replacing)).location.id).toBe(rebuilt.id);
    expect(
      openRegistry()
        .snapshot()
        .libraries.map(item => [item.name, item.id])
    ).toEqual([
      [kept.name, kept.id],
      [rebuilt.name, rebuilt.id],
    ]);

    await expect(
      creation.create({
        ...request(),
        name: "读书",
        replaces: { name: kept.name, locationId: kept.locationId },
      })
    ).rejects.toMatchObject({ code: "conflict" });
    expect(registry.snapshot().libraries.map(item => item.id)).toEqual([kept.id, rebuilt.id]);
  });

  it("安装目录及其联接下不能建库，同名前缀的相邻目录仍可用", async () => {
    const install = path.join(root, "Tau");
    const linked = path.join(root, "安装目录联接");
    await fs.mkdir(install);
    await fs.symlink(install, linked, process.platform === "win32" ? "junction" : "dir");
    const packaged = new LibraryRegistry({
      profileDirectory: () => profile,
      appDirectory: () => path.join(root, "legacy"),
      installDirectory: () => install,
    });
    const create = openCreation(packaged);
    for (const input of [
      { ...request(), parent: root, name: "Tau" },
      { ...request(), parent: install },
      { ...request(), parent: path.join(linked, "尚未创建的目录") },
    ]) {
      await expect(create.create(input)).rejects.toMatchObject({ code: "install-directory" });
    }
    expect(await dataEntries(install)).toEqual([]);
    expect(packaged.snapshot().libraries).toEqual([]);
    const safe = await create.create({ ...request(), parent: path.join(root, "Tau Data") });
    expect(readFixture(packaged.databasePath(safe.location.name)).integrity).toBe("ok");
  });

  it("已有用户文件的同名目录在初始化前被拒绝，不覆盖也不遗留候选", async () => {
    const target = path.join(parent, "工作资料");
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, "已有资料.txt"), "原资料");
    await expect(creation.create(request())).rejects.toMatchObject({ code: "conflict" });
    expect(await dataEntries(parent)).toEqual(["工作资料"]);
    expect(await fs.readFile(path.join(target, "已有资料.txt"), "utf8")).toBe("原资料");
    expect(registry.snapshot().libraries).toEqual([]);
  });

  it("允许接管用户选择的空目录壳，但不能接管目录联接", async () => {
    const empty = path.join(parent, "工作资料");
    await fs.mkdir(empty, { recursive: true });
    const result = await creation.create(request());
    expect(readFixture(path.join(empty, result.location.name)).integrity).toBe("ok");
    const external = path.join(root, "外部位置");
    await fs.mkdir(external);
    await fs.symlink(
      external,
      path.join(parent, "联接"),
      process.platform === "win32" ? "junction" : "dir"
    );
    await expect(creation.create({ id: randomUUID(), name: "联接", parent })).rejects.toMatchObject(
      { code: "conflict" }
    );
    expect(await fs.readdir(external)).toEqual([]);
  });

  it("发布失败后被另一份候选替换时拒绝接管，重试不覆盖该目录", async () => {
    const input = request();
    const rename = fs.rename.bind(fs);
    const failure = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(to).endsWith("library-locations.json")) throw new Error("登记暂不可用");
      return rename(from, to);
    });
    await expect(creation.create(input)).rejects.toThrow("登记暂不可用");
    failure.mockRestore();
    const directory = path.join(parent, "工作资料");
    const markerFile = path.join(directory, "library.json");
    const marker = JSON.parse(await fs.readFile(markerFile, "utf8"));
    marker.id = randomUUID();
    await fs.writeFile(markerFile, JSON.stringify(marker));
    const before = await digest(path.join(directory, "工作资料.db"));
    await expect(openCreation(openRegistry()).create(input)).rejects.toMatchObject({
      code: "identity-mismatch",
    });
    expect(await digest(path.join(directory, "工作资料.db"))).toBe(before);
    expect(openRegistry().snapshot().libraries).toEqual([]);
  });

  it("同一建库意图并发请求只初始化一次，同名不同意图不能抢占", async () => {
    const input = request();
    let started!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => {
      started = resolve;
    });
    const unblock = new Promise<void>(resolve => {
      release = resolve;
    });
    const gated = new LibraryCreation({
      registry,
      transactionsDirectory: () => path.join(profile, "library-transactions"),
      database: {
        ...libraryDatabaseFiles,
        async create(filename) {
          started();
          await unblock;
          return libraryDatabaseFiles.create(filename);
        },
      },
    });
    const first = gated.create(input);
    await entered;
    const second = gated.create(input);
    await expect(gated.create({ ...input, id: randomUUID() })).rejects.toMatchObject({
      code: "busy",
    });
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.location).toEqual(b.location);
    expect(
      (await fs.readdir(parent)).filter(name => name.startsWith(".tau-library-create-"))
    ).toEqual([]);
    expect(openRegistry().databasePath(a.location.name)).toBe(
      path.join(parent, "工作资料", "工作资料.db")
    );
  });
});

import { measureReplicaWork } from "@tau/database-replication/diagnostics";
import { chromium } from "@playwright/test";
import { createInitialNodeDocument, documentHistorySchema } from "@tau/collaboration";
import { createTestDocument } from "@tau/collaboration/src/testing/node-document";
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";
import { prepareLegacySchema } from "@tau/database-replication/main/legacy-schema";
import { prepareLegacyCalendarRecords } from "@tau/database-replication/main/prepare-calendar-records";
import {
  commitPluginStorageValues,
  readPluginStorageValues,
} from "@tau/database-replication/main/plugin-storage-values";
import { mainReplicaRootContributor } from "@tau/database-replication/main/retention-roots";
import { ReplicaStore } from "@tau/database-replication/store";
import { bytesHash } from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import {
  canonicalJson,
  resourceValueReference,
  type TablePolicy,
} from "@tau/db-schema/replication";
import cacheSchema from "@tau/db-schema/schema/collaboration.sql?raw";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { rootPayload, STORAGE_PROTOCOL } from "@tau/db-schema/sync-protocol";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createServer } from "vite";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";

const definitions = (() => {
  const db = new Database(":memory:");
  db.exec(schema);
  try {
    return [
      "resource_blobs",
      "resource_local_files",
      "contents",
      "content_documents",
      "content_document_states",
      "content_document_intents",
      "document_history_entries",
      "content_history_versions",
      "local_recovery_records",
      "local_recovery_record_parts",
      "plugin_records",
      "recovery_records",
      "recovery_record_parts",
      "resource_sync_blacklist",
      "calendar_event",
      "todo_recurrence",
    ]
      .map(name => {
        const sql = db
          .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?")
          .pluck()
          .get(name);
        if (typeof sql !== "string") throw new Error("存储夹具缺少正式定义");
        return sql;
      })
      .join(";\n");
  } finally {
    db.close();
  }
})();

function material(byte: number) {
  const value = {
    format: STORAGE_PROTOCOL.format,
    version: STORAGE_PROTOCOL.version,
    name: "resource",
    size: 1,
    chunks: [{ size: 1, sha256: bytesHash(Uint8Array.of(byte)) }],
    rootHash: "",
  };
  value.rootHash = bytesHash(rootPayload(value));
  return value;
}
async function fixture(platform: "node" | "wasm", prepareLegacy?: (db: Database.Database) => void) {
  const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined;
  const driver = runtime ? runtime.open() : new ReplicaDriver();
  driver.db.exec(definitions);
  prepareLegacy?.(driver.db);
  const blobs = {
    cached: material(1),
    body: material(2),
    pinned: material(3),
    hot: material(4),
    private: material(5),
  };
  for (const name of ["cached", "body", "pinned", "hot"] as const)
    driver.db
      .prepare("INSERT INTO resource_blobs VALUES(?,?)")
      .run(blobs[name].rootHash, canonicalJson(blobs[name]));
  driver.db
    .prepare("INSERT INTO resource_local_files VALUES(?,?)")
    .run(blobs.cached.rootHash, "private-materialized-cache");
  driver.db.exec(
    "INSERT INTO contents(id,create_time,update_time)VALUES(1,1,1);INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision)VALUES(1,'private-document',4,'[]','private-revision')"
  );
  const paragraph = await prepareContentContract("roots.paragraph", {
    type: "paragraph",
    dataVersion: 1,
    kind: "block",
    isVoid: false,
  });
  const doc = await createInitialNodeDocument(
    { sourceId: "private-materials", documentId: "private-document", revision: "private-revision" },
    {
      title: "",
      bannerBg: `tau-resource:${blobs.body.rootHash}`,
      bannerPosition: "center",
      content: [
        {
          type: "paragraph",
          collabId: "p",
          tauContract: paragraph.id,
          children: [{ text: "私有正文" }],
        },
      ],
    },
    { [paragraph.id]: paragraph.contract },
    { allowLocalResources: true }
  );
  const state = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  driver.db
    .prepare("INSERT INTO content_document_states VALUES(1,'private-revision',?,?)")
    .run(bytesHash(state), state);
  const declared = auditMainReplicationCatalog(readReplicationCatalog(driver.db)).policies;
  const policies: Record<string, TablePolicy> = Object.fromEntries(
    Object.entries(declared).map(([table, policy]) => [table, { ...policy, scope: "local" }])
  );
  policies.resource_blobs = declared.resource_blobs!;
  let hotComplete = false,
    resourcesComplete = true;
  const contributor = mainReplicaRootContributor(["content"], {
    resources: () => ({ complete: resourcesComplete, ids: [blobs.pinned.rootHash] }),
    content: {
      read: () => ({
        complete: hotComplete,
        roots: [resourceValueReference(`tau-resource:${blobs.hot.rootHash}`).target],
      }),
    },
  });
  const configuration = { source: "private-materials", epoch: "epoch", actor: platform };
  const store = await ReplicaStore.open(
    driver,
    configuration,
    policies,
    undefined,
    undefined,
    standardReplicaCodecs,
    { protocolEpoch: 1, compatibleReadEpochs: [], localRoots: contributor }
  );
  return {
    declarations: declared,
    policies,
    driver,
    store,
    blobs,
    setHot: (value: boolean) => {
      hotComplete = value;
    },
    setResources: (value: boolean) => {
      resourcesComplete = value;
    },
    read: () => store.retentionRoots("resource_blobs"),
  };
}
const ids = (roots: ReturnType<ReplicaStore["retentionRoots"]>) =>
  roots.roots.map(ref => JSON.parse(ref.key)[0][1].values[0].value).sort();

it("已裁剪的旧前驱不影响独立退役快照，仍依赖空原件的增量不能放行", async () => {
  const db = new Database(":memory:");
  try {
    db.exec(definitions);
    db.exec(`ALTER TABLE content_history_versions RENAME TO current_history;
      CREATE TABLE content_history_versions(document_id TEXT,sequence INTEGER,version_key TEXT,
        previous_key TEXT,target_key TEXT,checkpoint INTEGER,metadata TEXT,payload BLOB,
        payload_codec TEXT,retired INTEGER,PRIMARY KEY(document_id,sequence));
      INSERT INTO content_history_versions VALUES('doc',18,'retired','base',NULL,0,'{"kind":"edit"}',NULL,'raw',1)`);
    const archive = new RecoveryRowStore(db, "source", new Set(["content_history_versions"]));
    const save = (sequence: bigint) =>
      archive.capture(
        { table: "content_history_versions", key: ["doc", sequence] },
        "legacy-history-payload",
        JSON.stringify(["doc", String(sequence)])
      );
    const read = () =>
      mainReplicaRootContributor([], {}).recoveryResources?.(db, "recovery_records", "source");
    save(18n);
    expect(read()).toEqual([]);
    const image = material(6);
    db.prepare("INSERT INTO resource_blobs VALUES(?,?)").run(image.rootHash, canonicalJson(image));
    const doc = await createTestDocument(
      {
        title: "",
        bannerBg: "",
        bannerPosition: "center",
        content: [{ type: "paragraph", collabId: "p", children: [{ text: "" }] }],
      },
      { documentId: "doc", baselineId: "base", epoch: 0 }
    );
    try {
      doc.getMap("meta").set("bannerBg", "tau-resource:" + image.rootHash);
      const insert = db.prepare(
        `INSERT INTO content_history_versions VALUES('doc',?,?,?,NULL,?,'{"kind":"edit"}',?,'raw',?)`
      );
      insert.run(20, "snapshot", "retired", 1, Y.encodeStateAsUpdate(doc), 1);
      const vector = Y.encodeStateVector(doc);
      doc.getMap("meta").set("bannerBg", "");
      insert.run(21, "later", "snapshot", 0, Y.encodeStateAsUpdate(doc, vector), 0);
      save(20n);
      save(21n);
      expect(read()).toEqual([resourceValueReference("tau-resource:" + image.rootHash).target]);
    } finally {
      doc.destroy();
    }
    db.exec(
      `INSERT INTO content_history_versions VALUES('doc',19,'edit','retired',NULL,0,'{"kind":"edit"}',x'0000','raw',0)`
    );
    save(19n);
    expect(read).toThrow("缺少前一版本");
  } finally {
    db.close();
  }
});

it("旧表格仅对普通文本忽略接口路径，同值附件和未识别字段仍须核实", () => {
  const db = new Database(":memory:");
  try {
    db.exec(schema);
    const archive = new RecoveryRowStore(db, "source", new Set(["data_tables"]));
    const save = (id: bigint, row: unknown) => {
      db.prepare(
        "INSERT INTO data_tables(id,create_time,update_time,columns,rows) VALUES(?,1,1,?,?)"
      ).run(
        id,
        JSON.stringify([
          { id: "note", type: "text" },
          { id: "file", type: "attachment" },
        ]),
        JSON.stringify([row])
      );
      archive.capture({ table: "data_tables", key: [id] }, "legacy-table-resources", "table:" + id);
    };
    const read = () =>
      mainReplicaRootContributor([], {}).recoveryResources?.(db, "recovery_records", "source");
    save(1n, { note: "/api/v1/tasks" });
    expect(read()).toEqual([]);
    for (const row of [
      { file: [{ filePath: "/api/v1/tasks" }] },
      { extra: { note: "/api/v1/tasks" } },
    ]) {
      db.exec("SAVEPOINT probe");
      save(2n, row);
      expect(read).toThrow("REPLICA_ROOTS_INVALID");
      db.exec("ROLLBACK TO probe; RELEASE probe");
    }
  } finally {
    db.close();
  }
});

it("旧文章保全的本机预览封面不能当作公网外链放行", () => {
  const db = new Database(":memory:");
  try {
    db.exec(schema);
    const archive = new RecoveryRowStore(db, "source", new Set(["articles"]));
    const save = (id: bigint, url: string) => {
      db.prepare(
        "INSERT INTO articles(id,title,create_time,update_time,banner_bg) VALUES(?,'article',1,1,?)"
      ).run(id, url);
      archive.capture({ table: "articles", key: [id] }, "legacy-media-source", "article:" + id);
    };
    const read = () =>
      mainReplicaRootContributor([], {}).recoveryResources?.(db, "recovery_records", "source");
    save(1n, "https://cdn.example.org/cover.png");
    expect(read()).toEqual([]);
    save(2n, "http://localhost:24678/libraries/other/resources/cover.png");
    expect(read).toThrow("REPLICA_ROOTS_INVALID");
  } finally {
    db.close();
  }
});

it("旧待办日程和已退役的分类、链接与播客列可核实，陌生旧列中的裸附件身份不可放行", () => {
  const driver = new ReplicaDriver();
  const db = driver.db;
  try {
    db.exec(schema);
    db.exec(`INSERT INTO todo_group(id,title,create_time,update_time)VALUES(1,'group',1,1);
      INSERT INTO todo_item(id,group_id,title,type,create_time,update_time)VALUES(1,1,'task','deadline',1,1);
      INSERT INTO calendar(id,title,color,system_key,create_time,update_time)VALUES(1,'cache','red','todo:deadline',1,1);
      INSERT INTO calendar_event(id,calendar_id,title,start_date,create_time,update_time)VALUES(10,1,'/api/v1/tasks',1,1,1);
      UPDATE calendar_event_origins SET kind='legacy';
      INSERT INTO todo_calendar_mapping(todo_item_id,calendar_event_id,sync_type,create_time)VALUES(1,10,'deadline',1);
      ALTER TABLE cards ADD COLUMN links TEXT;
      ALTER TABLE cards ADD COLUMN category TEXT DEFAULT 'permanent';
      ALTER TABLE cards ADD COLUMN podcast_id INTEGER;
      INSERT INTO cards(id,create_time,update_time,links,podcast_id)VALUES(1,1,1,'[]',3)`);
    expect(prepareLegacyCalendarRecords(db, { source: "source" }).unresolved).toEqual([]);
    const migrate = () =>
      prepareLegacySchema(driver, {
        source: "source",
        schema,
        tables: ["cards"],
        check: () => undefined,
      });
    const read = () =>
      mainReplicaRootContributor([], {}).recoveryResources?.(db, "recovery_records", "source");
    expect(migrate()).toEqual({ cards: 1 });
    expect(read()).toEqual([]);
    const image = material(66);
    db.prepare("INSERT INTO resource_blobs VALUES(?,?)").run(image.rootHash, canonicalJson(image));
    db.exec("ALTER TABLE cards ADD COLUMN old_image_id TEXT REFERENCES resource_blobs(id)");
    db.prepare("UPDATE cards SET old_image_id=?").run(image.rootHash);
    expect(migrate()).toEqual({ cards: 1 });
    expect(read).toThrow("REPLICA_ROOTS_INVALID");
  } finally {
    driver.close();
  }
});

it("插件迁移按声明核实附件，普通接口路径不挡回收，本机旧值仍保护托管资源", () => {
  const db = new Database(":memory:");
  try {
    db.exec(schema);
    const image = material(43);
    const url = "tau-resource:" + image.rootHash;
    db.prepare("INSERT INTO resource_blobs VALUES(?,?)").run(image.rootHash, canonicalJson(image));
    const add = db.prepare(
      "INSERT INTO plugin_records(id,plugin_id,collection,data,storage_contract,create_time,update_time)VALUES(?,'example','files',?,?,1,1)"
    );
    const scope = { type: "record", name: "files" } as const;
    const migrate = () => {
      const [original] = readPluginStorageValues(db, "source", "example", scope, 2);
      if (!original) throw new Error("缺少待迁移的插件记录");
      commitPluginStorageValues(db, "source", "example", scope, { version: 2 }, [
        { original, migrated: { value: {} } },
      ]);
    };
    const read = () =>
      mainReplicaRootContributor([], {}).recoveryResources?.(
        db,
        "local_recovery_records",
        "source"
      );
    add.run(
      "note",
      JSON.stringify({ note: "/api/v1/tasks" }),
      JSON.stringify({ version: 1, resources: [] })
    );
    migrate();
    expect(read()).toEqual([]);
    add.run(
      "mention",
      JSON.stringify({ note: "示例 " + url }),
      JSON.stringify({ version: 1, resources: [] })
    );
    migrate();
    expect(read()).toEqual([resourceValueReference(url).target]);
    add.run("local", JSON.stringify({ file: url }), null);
    new RecoveryRowStore(db, "source", new Set(["plugin_records"]), "local").capture(
      { table: "plugin_records", key: ["local"] },
      "local-storage-undeclared",
      "plugin_records"
    );
    migrate();
    expect(read()).toEqual([resourceValueReference(url).target]);
    add.run(
      "unresolved",
      JSON.stringify({ type: "webview", url: "https://example.org", file: "/api/v1/tasks" }),
      JSON.stringify({ version: 1, resources: [{ path: "file", kind: "image" }] })
    );
    migrate();
    expect(read).toThrow("REPLICA_ROOTS_INVALID");
  } finally {
    db.close();
  }
});

it("移动端按媒体来源保全的题面和剪藏逐项验收，图片裸身份与正文来源必须匹配", () => {
  const db = new Database(":memory:");
  try {
    db.exec(schema);
    const body = material(12),
      image = material(13);
    for (const blob of [body, image])
      db.prepare("INSERT INTO resource_blobs VALUES(?,?)").run(blob.rootHash, canonicalJson(blob));
    db.exec(`INSERT INTO vibe_learning_project(id,title,create_time,update_time)VALUES(1,'project',1,1);
      INSERT INTO vl_quiz_set(id,project_id,name,create_time,update_time) VALUES(1,1,'quiz',1,1);
      INSERT INTO vl_quiz_item(id,quiz_set_id,type,prompt,data,create_time,update_time)VALUES(1,1,'qa','plain text','{}',1,1)`);
    const archive = new RecoveryRowStore(
      db,
      "source",
      new Set(["vl_quiz_item", "vibe_learning_resources"])
    );
    archive.capture({ table: "vl_quiz_item", key: [1n] }, "legacy-media-source", "vl_quiz_item:1");
    const read = () =>
      mainReplicaRootContributor([], {}).recoveryResources?.(db, "recovery_records", "source");
    expect(read()).toEqual([]);
    const source = "tau-resource:" + body.rootHash;
    const save = (identity: string) => {
      const metadata = {
        source: identity,
        pending: false,
        images: [
          {
            url: "~/.editor/resources/12345678-abcd-abcd-abcd-123456789abc.png",
            id: image.rootHash,
          },
        ],
      };
      db.prepare(`INSERT INTO vibe_learning_resources(id,project_id,name,resource_type,source_type,original_path,markdown_images,create_time,update_time)
        VALUES(1,1,'clip','md','remote',?,?,1,1)`).run(source, JSON.stringify(metadata));
      archive.capture(
        { table: "vibe_learning_resources", key: [1n] },
        "legacy-media-source",
        "vibe_learning_resources:1"
      );
      db.exec("DELETE FROM vibe_learning_resources");
    };
    save(source);
    expect(read()).toEqual(
      [source, "tau-resource:" + image.rootHash].map(url => resourceValueReference(url).target)
    );
    save("tau-resource:" + image.rootHash);
    expect(read).toThrow("REPLICA_ROOTS_INVALID");
  } finally {
    db.close();
  }
});

for (const platform of ["node", "wasm"] as const) {
  it.runIf(process.env.TAU_REPLAY_PRESSURE === "1")(
    `${platform}千篇正文第二轮盘点不重放未改状态，最后一篇损坏仍阻止删除`,
    async () => {
      const f = await fixture(platform);
      const db = f.driver.db;
      try {
        f.setHot(true);
        const original = db
          .prepare("SELECT state FROM content_document_states")
          .pluck()
          .get() as Uint8Array;
        const content = db.prepare(
          "INSERT INTO contents(id,create_time,update_time) VALUES(?,1,1)"
        );
        const metadata = db.prepare(
          "INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision) VALUES(?,?,4,'[]','private-revision')"
        );
        const insert = db.prepare(
          "INSERT INTO content_document_states VALUES(?,'private-revision',?,?)"
        );
        db.transaction(() => {
          for (let id = 2; id <= 1000; id++) {
            const doc = new Y.Doc({ gc: false });
            Y.applyUpdate(doc, new Uint8Array(original));
            const name = "private-document-" + id;
            doc.getMap("meta").set("documentId", name);
            const state = Y.encodeStateAsUpdate(doc);
            doc.destroy();
            content.run(id);
            metadata.run(id, name);
            insert.run(id, bytesHash(state), state);
          }
        })();
        const cold = measureReplicaWork(db);
        const roots = f.read();
        expect(roots.complete).toBe(true);
        expect(ids(roots)).toContain(f.blobs.body.rootHash);
        expect(cold().resourceStateReplays).toBeGreaterThan(0);
        const hot = measureReplicaWork(db);
        expect(f.read()).toEqual(roots);
        expect(hot().resourceStateReplays).toBe(0);
        db.exec("UPDATE content_document_states SET state=X'01' WHERE content_id=1000");
        expect(f.read().complete).toBe(false);
      } finally {
        f.store.close();
      }
    },
    30000
  );

  it(`${platform}本机缓存、私有正文与热缓存及打开的资源共同持有，未采用的本机原件无需伪造同步行`, async () => {
    const f = await fixture(platform);
    try {
      expect(f.read()).toMatchObject({
        complete: false,
        blockers: expect.arrayContaining(["local-roots-unconfirmed"]),
      });
      f.setHot(true);
      expect(f.read().complete).toBe(true);
      expect(ids(f.read())).toEqual(
        Object.entries(f.blobs)
          .filter(([name]) => name !== "private")
          .map(([, value]) => value.rootHash)
          .sort()
      );
      // 旧私有材料没有复制身份，检查不能为了持有而补造一条同步事实。
      f.driver.db
        .prepare("INSERT INTO resource_blobs VALUES(?,?)")
        .run(f.blobs.private.rootHash, canonicalJson(f.blobs.private));
      const privateRef = resourceValueReference(`tau-resource:${f.blobs.private.rootHash}`).target;
      expect(f.store.logicalRow(privateRef)).toBeUndefined();
      const before = f.driver.db.serialize(),
        result = f.read();
      expect(result.complete).toBe(true);
      expect(ids(result)).toEqual(
        Object.values(f.blobs)
          .map(value => value.rootHash)
          .sort()
      );
      expect(Buffer.compare(f.driver.db.serialize(), before)).toBe(0);
      const directory = resolve("../../output/replica-business/main-retention-roots", randomUUID());
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, `${platform}.sqlite`), before);
      writeFileSync(join(directory, "roots.json"), canonicalJson(result));
      writeFileSync(
        join(directory, "witness.json"),
        canonicalJson({
          pinned: f.blobs.pinned.rootHash,
          hot: f.blobs.hot.rootHash,
          private: f.blobs.private.rootHash,
        })
      );
      console.info("[main-retention-roots]", directory);
      f.setResources(false);
      expect(f.read().complete).toBe(false);
    } finally {
      f.store.close();
    }
  });
  // 旧库迁移曾让一条无关的恢复记录否决整个资料库的附件回收。
  it(`${platform}恢复行只保留实际引用，原件损坏后撤销完整性证明`, async () => {
    const f = await fixture(platform);
    try {
      f.setHot(true);
      const db = f.driver.db;
      db.exec("DELETE FROM resource_local_files");
      const archive = new RecoveryRowStore(
        db,
        "private-materials",
        new Set(["plugin_records"]),
        "local"
      );
      const save = (key: string, data: string) => {
        db.prepare(
          "INSERT INTO plugin_records(id,plugin_id,collection,data,create_time,update_time) VALUES(?,'example','files',?,1,1)"
        ).run(key, data);
        const row = archive.capture(
          { table: "plugin_records", key: [key] },
          "plugin-storage-version",
          "example:record:files"
        );
        db.prepare("DELETE FROM plugin_records WHERE id=?").run(key);
        return row.id;
      };
      const free = f.blobs.cached.rootHash;
      save(
        "external",
        JSON.stringify({ file: "https://cdn.example.org/audio.mp3", label: "/meeting" })
      );
      const clean = f.read();
      expect(clean.complete).toBe(true);
      expect(ids(clean)).not.toContain(free);
      const address = "tau-resource:" + free;
      const forget = (id: string) => {
        db.prepare("DELETE FROM local_recovery_record_parts WHERE record_id=?").run(id);
        db.prepare("DELETE FROM local_recovery_records WHERE id=?").run(id);
      };
      for (const data of [
        { [address]: { label: "item" } },
        {
          nested: JSON.stringify({ url: address }).replace("tau-resource:", "tau-resource\\u003a"),
        },
      ]) {
        const key = save("legacy", JSON.stringify(data));
        expect(ids(f.read())).toContain(free);
        forget(key);
      }
      for (const path of [
        "/Volumes/Cloud/library/resources/name.mp3",
        "/sdcard/app/resources/file.mp3",
        "http://localhost:24678/libraries/other/resources/local.mp3",
        "ltoh:///~/.editor/resources/local.mp3",
        "~\\.editor\\resources\\local.mp3",
      ]) {
        const key = save("unresolved", JSON.stringify({ file: path }));
        expect(f.read().complete).toBe(false);
        forget(key);
      }
      const held = save("nested", JSON.stringify({ tracks: [{ preview: address }] }));
      const before = db.serialize();
      const result = f.read();
      expect(result.complete).toBe(true);
      expect(ids(result)).toEqual([...ids(clean), free].sort());
      expect(Buffer.compare(db.serialize(), before)).toBe(0);
      db.prepare(
        "UPDATE local_recovery_record_parts SET data=zeroblob(length(data)) WHERE record_id=?"
      ).run(held);
      expect(f.read()).toMatchObject({
        complete: false,
        blockers: expect.arrayContaining(["opaque-material"]),
      });
    } finally {
      f.store.close();
    }
  });

  it(`${platform}旧排除规则不借用今天同名文件的身份，日程标题和周期记录不挡回收`, async () => {
    const f = await fixture(platform, db => {
      const archive = new RecoveryRowStore(
        db,
        "private-materials",
        new Set(["resource_sync_blacklist", "todo_recurrence", "calendar_event"])
      );
      db.exec(`INSERT INTO resource_sync_blacklist(id,file_name,create_time,update_time)VALUES(1,'track.mp3',1,1);
        INSERT INTO calendar_event(id,create_time,update_time,calendar_id,title,start_date)VALUES(1,1,1,1,'[TODO] Meeting',1);
        INSERT INTO todo_recurrence(id,todo_item_id,type,start_date,create_time,update_time)VALUES(1,1,'daily',1,1,1)`);
      archive.capture(
        { table: "calendar_event", key: [1n] },
        "pomodoro-calendar-provenance",
        "calendar"
      );
      archive.capture(
        { table: "todo_recurrence", key: [1n] },
        "recurrence-initial-normalization",
        "todo:1"
      );
      archive.capture(
        { table: "resource_sync_blacklist", key: [1n] },
        "legacy-media-source",
        "resource_sync_blacklist:1"
      );
    });
    try {
      f.setHot(true);
      const db = f.driver.db;
      db.exec("DELETE FROM resource_local_files");
      db.prepare("UPDATE resource_sync_blacklist SET resource_id=? WHERE id=1").run(
        f.blobs.cached.rootHash
      );
      const rebound = f.read();
      expect(rebound.complete).toBe(true);
      expect(ids(rebound)).not.toContain(f.blobs.cached.rootHash);
      db.exec("DELETE FROM resource_sync_blacklist");
      expect(f.read().complete).toBe(true);
    } finally {
      f.store.close();
    }
  });
  it(`${platform}私有旧恢复包或损坏的正文原件不能被完整见证掩盖，检查保留原值`, async () => {
    const f = await fixture(platform);
    try {
      f.setHot(true);
      f.driver.db.exec(
        "INSERT INTO local_recovery_records VALUES('original','source','private','retained','private-table',1,1);INSERT INTO local_recovery_record_parts VALUES('original',0,x'FF')"
      );
      const before = f.driver.db.serialize();
      expect(f.read()).toMatchObject({
        complete: false,
        blockers: expect.arrayContaining(["opaque-material"]),
      });
      expect(Buffer.compare(f.driver.db.serialize(), before)).toBe(0);
      f.driver.db.exec("UPDATE content_document_states SET state_hash='mismatch'");
      const mismatched = f.driver.db.serialize();
      expect(f.read()).toMatchObject({
        complete: false,
        blockers: expect.arrayContaining(["inspection-failed"]),
      });
      expect(Buffer.compare(f.driver.db.serialize(), mismatched)).toBe(0);
      f.driver.db.exec("UPDATE content_document_states SET state=x'FF'");
      const damaged = f.driver.db.serialize();
      expect(f.read()).toMatchObject({
        complete: false,
        blockers: expect.arrayContaining(["inspection-failed"]),
      });
      expect(Buffer.compare(f.driver.db.serialize(), damaged)).toBe(0);
    } finally {
      f.store.close();
    }
  });
}

it.runIf(process.env.TAU_REPLICA_RETENTION_ROOTS === "1")(
  "实际Worker文件规划读取移动缓存根，热输入与原生写入撤销见证且损坏分片保全原件",
  async () => {
    const f = await fixture("wasm"),
      cache = new Database(":memory:");
    cache.exec(cacheSchema);
    cache.exec(documentHistorySchema);
    cache.exec(
      "CREATE TABLE local_content_history(document_id TEXT,sequence INTEGER,baseline_id TEXT,checkpoint INTEGER,state BLOB,operation_id TEXT,metadata TEXT)"
    );
    const doc = new Y.Doc({ gc: false });
    Y.applyUpdate(
      doc,
      f.driver.db.prepare("SELECT state FROM content_document_states").pluck().get() as Uint8Array
    );
    doc.getMap("meta").set("bannerBg", `tau-resource:${f.blobs.hot.rootHash}`);
    const state = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    cache
      .prepare("INSERT INTO sessions VALUES(?,?,?,?)")
      .run(
        "private-document",
        JSON.stringify({ id: "private-document", mode: "local" }),
        state,
        bytesHash(state)
      );
    const image = cache.serialize(),
      original = f.driver.db.serialize();
    const server = await createServer({
      configFile: false,
      root: resolve("../mobile"),
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
    });
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address === "string") throw new Error("validation server absent");
      browser = await chromium.launch({
        headless: true,
        channel: process.env.TAU_BROWSER_CHANNEL ?? "chrome",
      });
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${address.port}/validation/replication/retention.html`);
      const result = await page.evaluate(
        input =>
          new Promise<Record<string, unknown>>((resolve, reject) => {
            const worker = new Worker("/validation/replication/retention.worker.ts", {
              type: "module",
            });
            worker.onmessage = ({ data }) => {
              worker.terminate();
              if (data.ok) resolve(data.value);
              else reject(new Error(data.error));
            };
            worker.onerror = event => {
              worker.terminate();
              reject(new Error(event.message));
            };
            worker.postMessage(input);
          }),
        {
          main: Array.from(original),
          cache: Array.from(image),
          policies: f.policies,
          declarations: f.declarations,
          profile: f.store.profile.hash,
        }
      );
      expect(result).toMatchObject({
        complete: true,
        validBefore: true,
        liveChanged: false,
        nativeChanged: false,
        released: 2,
        corruptRejected: true,
        mainUnchanged: true,
        filesAfterClose: 0,
      });
      expect(result.rootIds).toContain(f.blobs.hot.rootHash);
      expect(errors).toEqual([]);
      expect(Buffer.compare(cache.serialize(), image)).toBe(0);
      expect(Buffer.compare(f.driver.db.serialize(), original)).toBe(0);
      const output = resolve("../../output/replica-business/mobile-cache-roots", randomUUID());
      mkdirSync(output, { recursive: true });
      writeFileSync(join(output, "main.sqlite"), original);
      writeFileSync(join(output, "cache.sqlite"), image);
      writeFileSync(join(output, "roots.json"), JSON.stringify(result));
      console.info("[mobile-cache-roots]", output);
    } finally {
      await browser?.close();
      await server.close();
      cache.close();
      f.store.close();
    }
  },
  60000
);

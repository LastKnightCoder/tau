// @vitest-environment node
import { expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import {
  encodeReplicaPeerRecord,
  replicaMetadataPolicies,
  sqlValue,
  type ReplicaEvent,
} from "@tau/db-schema/replication";
import { replicaLocalPendingSql, readReplicaLocalPending } from "@tau/database-replication/backlog";
import { databaseProfile, readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  pendingChunkedManifests,
  CHUNKED_SCOPE_PREFIX,
} from "@tau/database-replication/chunked-blobs";
import {
  CodecRowAdmissions,
  codecAdmissionChanges,
} from "@tau/database-replication/codec-admissions";
import { ReplicaFrameReader } from "@tau/database-replication/frame-pages";
import { actorClockConflict } from "@tau/database-replication/inputs";
import { readReplicaAppliedHorizon } from "@tau/database-replication/applied-horizon";
import { ReplicaEventWindow } from "@tau/database-replication/event-window";
import { contentReplicaProjection } from "@tau/database-replication/main/content-projection";
import { ReplicaProjections } from "@tau/database-replication/projections";
import { createHash } from "node:crypto";
import { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import { ReplicaStore } from "@tau/database-replication/store";
import { taskRecurrenceProjection } from "@tau/database-replication/main/task-recurrence-projection";
import { historyReplicaProjection } from "@tau/database-replication/main/history-projection";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import { validateImplicitReferences } from "@tau/database-replication/physical";
import { readPluginStorageReadiness } from "@tau/database-replication/main/plugin-storage-values";
import { ReplicaPeers } from "@tau/database-replication/peers";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { initializeReplicaMainSchema } from "../../main/modules/main-schema";

import schema from "@tau/db-schema/schema/main.sql?raw";
import {
  flashcardPolicies,
  flashcardProjection,
  prepareFlashcardQuestion,
} from "./flashcard-fixture";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import FlashcardTable from "../../main/modules/tables/flashcard";

vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");

const config = { source: "work", epoch: "epoch", actor: "a" };

function peersForMeasurement(profile: string, sequence: number) {
  return encodeReplicaPeerRecord({
    ...config,
    format: "tau-replica-peer",
    version: 1,
    kind: "watermark",
    name: "Tau",
    profile,
    protocolEpoch: 1,
    schemaRevision: 1,
    issuer: config.actor,
    sequence: String(sequence),
    updatedAt: 1,
    checkpoint: "baseline",
    applied: { a: String(sequence) },
    settled: true,
  });
}

function seed(size: number) {
  const db = new Database(":memory:");
  try {
    initializeReplicaMainSchema(db, "work");
    db.exec(`
      CREATE TEMP TABLE ticks(i INTEGER PRIMARY KEY);
      INSERT INTO ticks WITH RECURSIVE numbers(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM numbers WHERE i<${size}) SELECT * FROM numbers;
      INSERT INTO plugin_entities(plugin_id,kind,key,content_id,create_time,update_time,storage_contract)
        SELECT 'declared','entry',i,i,1,1,'{}' FROM ticks;
      INSERT INTO plugin_records(id,plugin_id,collection,create_time,update_time,storage_contract)
        SELECT i,'declared','main',1,1,'{}' FROM ticks;
      INSERT INTO plugin_operations(plugin_id,entity,action,entity_id,payload,create_time)
        SELECT 'declared','plugin-entity','delete',i,'{"row":{"storage_contract":"{}"}}',1 FROM ticks;
      INSERT INTO plugin_operations(plugin_id,entity,action,entity_id,payload,create_time)
        VALUES('old','plugin-entity','delete','broken','{',1);
      INSERT INTO data_tables(id,create_time,update_time,columns,rows,ref_count) SELECT i,1,1,'[]','[]',1 FROM ticks;
      INSERT INTO database_item(id,title,create_time,update_time,data_table_id) SELECT i,'table-'||i,1,1,i FROM ticks;
      INSERT INTO todo_group(id,title,create_time,update_time) VALUES(101,'group',1,1);
      INSERT INTO todo_item(id,group_id,title,type,create_time,update_time) VALUES(101,101,'task','recurring',1,1);
      INSERT INTO todo_item(id,group_id,parent_id,title,create_time,update_time,document_task_origin)
        SELECT 1000+i,101,CASE WHEN i=1 THEN 101 END,'task-'||i,1,1,'source-'||i FROM ticks;
      INSERT INTO todo_recurrence_history(series_id,todo_item_id,todo_created_at,effective_date,rule_json,create_time)
        VALUES('daily',101,1,'2024-01-01','{"type":"daily","interval":1,"startDate":"2024-01-01","endDate":null,"maxOccurrences":null}',1);
      INSERT INTO todo_recurrence_history(series_id,todo_item_id,todo_created_at,effective_date,rule_json,create_time)
        SELECT 'earlier-'||i,101,1,date('2010-01-01','+'||i||' days'),NULL,1 FROM ticks;
      INSERT INTO todo_recurrence_history(series_id,todo_item_id,todo_created_at,effective_date,rule_json,create_time)
        SELECT 'tomorrow',101,1,'2026-01-02',json_set(rule_json,'$.interval',2),1 FROM todo_recurrence_history WHERE series_id='daily';
      INSERT INTO todo_occurrence_override SELECT 101,1,'daily',date('2024-01-01','+'||i||' days'),json_object('completedAt',i),i FROM ticks;
      INSERT INTO chat_session(id,scope,session_file,create_time,update_time) SELECT 'chat-'||i,'global',i||'.jsonl',1,1 FROM ticks;
      INSERT INTO contents(id,create_time,update_time,content,count,ref_count) SELECT i,1,1,'[]',0,1 FROM ticks;
      INSERT INTO collaboration_bindings(content_id,content_created_at,server_url,document_id)
        SELECT i,1,'https://example.test','shared-'||i FROM ticks;
      INSERT INTO diary_entries(id,type,date,content_id,create_time,update_time) SELECT i,'daily',date('2020-01-01','+'||i||' days'),i,1,1 FROM ticks;
      INSERT INTO diary_segments(id,diary_id,content_id,create_time,update_time) SELECT i,i,i,1,1 FROM ticks;
      INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision) VALUES(1,'d',4,'[]','');
      INSERT INTO library_identity VALUES(1,'work','baseline',NULL,1);
      INSERT INTO white_board_contents(id,create_time,update_time) SELECT i,1,1 FROM ticks;
      INSERT INTO white_boards(id,create_time,update_time,white_board_content_ids) SELECT i,1,1,json_array(i) FROM ticks;
      INSERT INTO entity_identities SELECT 'data-table','entity-'||i,i,1,NULL FROM ticks;
      INSERT INTO entity_identities SELECT 'data-table','retired-'||i,i,1,2 FROM ticks;
      INSERT INTO content_entity_relations SELECT 'd','node-'||i,'entityRef','work','data-table','entity-'||i FROM ticks WHERE i>1;
      UPDATE data_tables SET ref_count=2 WHERE id>1;
      INSERT INTO content_history_versions(id,document_id,sequence,version_key,previous_id,checkpoint,metadata,state)
        SELECT json_array('d',CAST(i AS TEXT)),'d',i,CAST(i AS TEXT),CASE WHEN i>1 THEN json_array('d',CAST(i-1 AS TEXT)) END,1,'{"kind":"baseline"}',x'01' FROM ticks;
      INSERT INTO replica_state VALUES('main','work','epoch','profile','a',${size},${size},0,x'01',x'01');
      INSERT INTO replica_peer_records(digest,payload,status,actor_id,issuer_id,sequence,kind,published)
        SELECT printf('%064x',i),CAST(json_object('settled',1,'applied',json_object('a',CAST(i AS TEXT))) AS BLOB),'known','a','a',i,'watermark',1 FROM ticks;
      INSERT INTO replica_events(id,actor,sequence,lamport,payload) SELECT 'a#'||i,'a',i,i,x'01' FROM ticks;
      INSERT INTO replica_applications SELECT 'a#'||i,'applied','' FROM ticks;
      INSERT INTO replica_publication_pending(event_id) SELECT 'a#'||i FROM ticks;
      INSERT INTO replica_publication_links SELECT 'a#'||i,'scope','content:'||i FROM ticks;
    `);
    return db.serialize();
  } finally {
    db.close();
  }
}

// 只在隔离的 WASM 连接上启用，计入执行引擎内部遍历，零结果也有读成本。
function meter(runtime: WasmReplicaRuntime, db: Database.Database) {
  const pointer: unknown = Reflect.get(db, "handle")?.pointer;
  if (typeof pointer !== "number" || !Number.isSafeInteger(pointer) || !pointer)
    throw new Error("缺少 WASM 评测连接");
  const capi = runtime.sqlite.capi;
  return (run: () => void) => {
    let steps = 0;
    capi.sqlite3_progress_handler(
      pointer,
      1,
      () => {
        steps++;
        return 0;
      },
      0
    );
    try {
      run();
      return steps;
    } finally {
      capi.sqlite3_progress_handler(pointer, 0, 0, 0);
    }
  };
}

it("正文意图创建和归档只访问所属正文，缺少所属地址时保留完整刷新", async () => {
  // 手机保存一行曾在创建、删除意图时各重建一次整库投影。
  const runtime = await WasmReplicaRuntime.create();
  const driver = runtime.open(seed(3));
  const db = driver.db;
  try {
    const { policies } = auditMainReplicationCatalog(readReplicationCatalog(db));
    const profile = await databaseProfile(db, { ...policies, ...replicaMetadataPolicies });
    const visited = new Set<number>();
    const projections = new ReplicaProjections(
      driver,
      profile,
      policies,
      (database, schema) =>
        contentReplicaProjection(
          database,
          schema,
          { count: () => 0 },
          {
            isLocal(table, key) {
              if (table === "contents") visited.add(Number(key[0]));
              return false;
            },
          }
        ),
      desktopReplicaCodecs
    );
    const submit = (sql: string) => {
      visited.clear();
      projections.complete();
      driver.start(["content_document_intents"]);
      db.exec(sql);
      const bytes = driver.take();
      driver.stop();
      projections.queueCaptured(driver.inspect(bytes), bytes.length);
      db.transaction(() => projections.apply([]))();
      return [...visited].sort();
    };
    expect(
      submit(
        "INSERT INTO content_document_intents(intent_id,content_id,base_hash,kind,payload) VALUES('draft',1,'','initial','{}')"
      )
    ).toEqual([1]);
    expect(
      submit("UPDATE content_document_intents SET payload='[1]' WHERE intent_id='draft'")
    ).toEqual([1, 2, 3]);
    expect(submit("DELETE FROM content_document_intents WHERE intent_id='draft'")).toEqual([1]);
  } finally {
    driver.close();
  }
});

it("无关日记、发布范围与应用历史增长时，固定窗口和单行操作不重扫旧记录", async () => {
  const runtime = await WasmReplicaRuntime.create();
  const samples = [];
  for (const size of [16, 128, 512]) {
    const driver = runtime.open(seed(size));
    const db = driver.db;
    try {
      const { policies } = auditMainReplicationCatalog(readReplicationCatalog(db));
      const profile = await databaseProfile(db, { ...policies, ...replicaMetadataPolicies });
      const version = {};
      const projection = contentReplicaProjection(
        db,
        profile,
        { count: () => 0 },
        {
          input: () => ({ version }),
          isLocal: () => false,
        }
      );
      const birthCodec = desktopReplicaCodecs["entity-birth@1"];
      const admissions = new CodecRowAdmissions(db, profile, {
        ...desktopReplicaCodecs,
        "entity-birth@1": birthCodec.forProfile?.(profile, desktopReplicaCodecs) ?? birthCodec,
      });
      const peers = new ReplicaPeers(driver, { ...config, actor: "observer" });
      const window = new ReplicaEventWindow().empty(BigInt(size - 8));
      const event = (index: number): ReplicaEvent => ({
        ...config,
        protocol: 1,
        profile: profile.hash,
        id: "a#" + index,
        clock: String(index),
        sequence: String(index),
        dependencies: [],
        mutations: [],
      });
      for (let i = size - 7; i <= size; i++) window.append(event(i), new Map(), db);
      driver.start(["home_panel_layout"]);
      db.exec("INSERT INTO home_panel_layout VALUES('measurement',1,0,1)");
      const changes = driver.inspect(driver.take());
      driver.stop();
      expect(changes.map(change => change.table)).toEqual(["home_panel_layout"]);
      const measure = meter(runtime, db);
      const bindings = new CodecRowAdmissions(db, profile, {
        "content-birth@1": desktopReplicaCodecs["content-birth@1"],
      });
      bindings.prepare()();
      const variants = measure(() => {
        const owners = admissions.ownerKeys("entity_identities", new Set(["data_tables"]), {
          column: "local_id",
          value: sqlValue(1n),
        });
        expect(owners?.map(key => key[1]).sort()).toEqual(["entity-1", "retired-1"]);
      });
      const receipt = bindings.coverage(bindings.snapshot());
      const current = [{ table: "contents", key: [sqlValue(1n)] }];
      bindings.restoreVerifiedImage(receipt);
      const referenced = measure(() => bindings.prepare(current)());
      expect(referenced).toBeGreaterThan(0);
      bindings.restoreVerifiedImage(receipt);
      db.exec("UPDATE contents SET create_time=2 WHERE id=1");
      expect(() => bindings.prepare(current)).toThrow(/出生证明/);
      db.exec("UPDATE contents SET create_time=1 WHERE id=1");
      bindings.restoreVerifiedImage();
      driver.start(["contents"]);
      db.exec(
        "INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(100000,1,1,'[]',0,0)"
      );
      const inserted = codecAdmissionChanges(profile, driver.inspect(driver.take()));
      driver.stop();
      expect(inserted.map(row => row.table)).toEqual(["contents"]);
      const birth = measure(() => bindings.prepare(inserted)());
      const reader = new ReplicaFrameReader();
      let frameSteps = 0;
      const query = async (sql: string) => {
        let rows: Record<string, unknown>[] = [];
        frameSteps += measure(() => {
          rows = db.prepare(sql).all() as Record<string, unknown>[];
        });
        return rows;
      };
      const pendingPage = await reader.read(query, undefined, driver.stamp());
      expect(pendingPage.frames).toEqual([]);
      expect(frameSteps).toBeGreaterThan(0);
      frameSteps = 0;
      const empty = await reader.read(query, pendingPage.cursor, driver.stamp());
      expect(empty.frames).toEqual([]);
      expect(frameSteps).toBe(0);
      db.exec("UPDATE replica_applications SET status='waiting' WHERE event_id='a#2'");
      const blocked = measure(() => {
        expect(readReplicaAppliedHorizon(db, { a: "1" }, new Set(["a"]))).toEqual({
          applied: { a: "1" },
          complete: false,
        });
      });
      db.exec(`UPDATE replica_events SET equivocated=1 WHERE sequence=${size}`);
      expect(readReplicaAppliedHorizon(db, { a: "1" }, new Set(["a"]))).toEqual({
        applied: { a: "0" },
        complete: false,
      });
      db.exec(
        "UPDATE replica_events SET equivocated=0 WHERE equivocated=1; UPDATE replica_applications SET status='applied' WHERE event_id='a#2'"
      );
      const inverted = actorClockConflict(db, true);
      const middle = BigInt(size / 2);
      const clocks = measure(() => {
        expect(inverted("a", middle, middle)).toBe(false);
        expect(inverted("a", middle, middle - 1n)).toBe(true);
        expect(inverted("a", middle, middle + 1n)).toBe(true);
      });
      db.exec(`UPDATE replica_events SET lamport=${size} WHERE actor='a' AND sequence=1`);
      expect(actorClockConflict(db, false)("a", middle, middle)).toBe(true);
      db.exec("UPDATE replica_events SET lamport=1 WHERE actor='a' AND sequence=1");
      const taskKey = new Map([["todo_item", [[sqlValue(1001n)]]]]);
      const validateTask = () =>
        validateImplicitReferences(db, profile, {
          tables: new Set(taskKey.keys()),
          rows: taskKey,
          direct: taskKey,
        });
      const hierarchy = measure(validateTask);
      // 变化键以外的旧槽位也参加唯一性判定。
      db.exec("UPDATE todo_item SET document_task_origin='source-2' WHERE id=1001");
      expect(validateTask).toThrow(/槽位重复/);
      db.exec("UPDATE todo_item SET document_task_origin='source-1' WHERE id=1001");
      const chat = mainReplicaStoreOptions({ chat_session: policies.chat_session }, {}).projector?.(
        db,
        profile
      );
      if (!chat) throw new Error("会话投影未装配");
      const history = historyReplicaProjection(db, profile);
      let day = "2026-01-01";
      const recurrence = taskRecurrenceProjection(db, profile, () => day);
      recurrence.apply(undefined);
      const interval = db
        .prepare("SELECT interval FROM todo_recurrence WHERE todo_item_id=101")
        .pluck();
      const refresh = recurrence.refreshDay;
      if (!refresh) throw new Error("缺少跨日投影");
      expect(interval.get()).toBe(1n);
      day = "2026-01-02";
      const rollover = measure(() => refresh("2026-01-01"));
      expect(interval.get()).toBe(2n);
      day = "2026-01-01";
      refresh("2026-01-02");
      expect(interval.get()).toBe(1n);
      driver.start(["todo_occurrence_override"]);
      db.exec(
        "DELETE FROM todo_occurrence_override WHERE todo_item_id=101 AND occurrence_date='2024-01-02'"
      );
      const unchecked = driver.inspect(driver.take());
      driver.stop();
      const occurrence = measure(() => recurrence.apply(unchecked));
      expect(db.prepare("SELECT COUNT(*) FROM todo_recurrence_completion").pluck().get()).toBe(
        BigInt(size - 1)
      );
      driver.start(["content_history_versions", "chat_session"]);
      db.exec(`
        INSERT INTO chat_session(id,scope,session_file,create_time,update_time) VALUES('new','global','',1,1);
        INSERT INTO content_history_versions(id,document_id,sequence,version_key,checkpoint,metadata,state)
          VALUES(json_array('d','new'),'d',-1,'new',1,'{"kind":"baseline"}',x'01');
      `);
      const incoming = driver.inspect(driver.take());
      driver.stop();
      const session = measure(() => chat.apply(incoming, "materialization"));
      const numbering = measure(() => history.apply(incoming, "materialization"));
      expect(db.prepare("SELECT session_file FROM chat_session WHERE id='new'").pluck().get()).toBe(
        "new.jsonl"
      );
      expect(
        db
          .prepare("SELECT sequence FROM content_history_versions WHERE version_key='new'")
          .pluck()
          .get()
      ).toBe(BigInt(size + 1));
      driver.start(["database_item"]);
      db.exec("UPDATE database_item SET data_table_id=2 WHERE id=1");
      const moved = driver.inspect(driver.take());
      driver.stop();
      const entities = measure(() =>
        projection.apply(moved, "materialization", new Set(["database_item"]))
      );
      expect(
        db.prepare("SELECT ref_count FROM data_tables WHERE id IN (1,2) ORDER BY id").pluck().all()
      ).toEqual([0n, 3n]);
      const rename = (name: string) => {
        driver.start(["white_board_contents"]);
        db.prepare("UPDATE white_board_contents SET name=? WHERE id=1").run(name);
        const changed = driver.inspect(driver.take());
        driver.stop();
        return changed;
      };
      projection.apply(rename("first"), "capture");
      expect(
        db.prepare("SELECT ref_count FROM white_board_contents WHERE id=1").pluck().get()
      ).toBe(1n);
      const renamed = rename("second");
      const directory = measure(() => projection.apply(renamed, "capture"));
      driver.start(["white_boards"]);
      db.exec("UPDATE white_boards SET white_board_content_ids='[]' WHERE id=1");
      const detached = driver.inspect(driver.take());
      driver.stop();
      projection.apply(detached, "capture");
      expect(
        db.prepare("SELECT ref_count FROM white_board_contents WHERE id=1").pluck().get()
      ).toBe(0n);
      const admit = (start: number, roots = 1) => {
        admissions.restoreVerifiedImage();
        const changes = Array.from({ length: roots }, (_, i) => ({
          table: "content_history_versions",
          key: [sqlValue(JSON.stringify(["d", String(start + i)]))],
        }));
        return measure(() => admissions.prepare(changes)());
      };
      const scope = db.prepare("INSERT INTO replica_publication_links VALUES(?,'scope',?)");
      scope.run("a#1", CHUNKED_SCOPE_PREFIX + "正文");
      scope.run("a#2", CHUNKED_SCOPE_PREFIX + "正文");
      scope.run("a#3", "chunked-blob;boundary");
      scope.run("a#4", "chunked-blob9boundary");
      const scopes = measure(() => expect([...pendingChunkedManifests(db)]).toEqual(["正文"]));
      const pending = db.prepare(replicaLocalPendingSql);
      expect(readReplicaLocalPending(pending.get())).toBe(true);
      db.exec("DELETE FROM replica_publication_pending");
      const confirmed = measure(() => expect(readReplicaLocalPending(pending.get())).toBe(false));
      db.exec(
        "UPDATE replica_peer_records SET published=0 WHERE sequence=(SELECT next_sequence FROM replica_state)"
      );
      const unconfirmed = measure(() => expect(readReplicaLocalPending(pending.get())).toBe(true));
      // 历史水位保留在原表。最新包须能被正式解码和验证，热读不能重新按历史分组。
      const latest = peersForMeasurement(profile.hash, size);
      const digest = createHash("sha256").update(latest).digest("hex");
      db.prepare(
        "UPDATE replica_peer_records SET digest=?,payload=?,published=1 WHERE sequence=?"
      ).run(digest, Buffer.from(latest), size);
      expect(peers.view().devices.find(d => d.actor === "a")?.state).toBe("active");
      const peerHistory = measure(() =>
        expect(peers.view().devices.find(d => d.actor === "a")?.watermark?.sequence).toBe(
          String(size)
        )
      );
      const next = peersForMeasurement(profile.hash, size + 1);
      const advance = measure(() => {
        expect(peers.receive(next)).toBe("known");
        expect(peers.view().devices.find(d => d.actor === "a")?.watermark?.sequence).toBe(
          String(size + 1)
        );
      });
      db.exec("DELETE FROM replica_peer_records");
      samples.push({
        clocks,
        blocked,
        birth,
        referenced,
        variants,
        directory,
        hierarchy,
        readiness: measure(() =>
          expect(readPluginStorageReadiness(db).undeclared).toEqual([
            { pluginId: "old", entities: 0, records: 0, operations: 1, total: 1 },
          ])
        ),
        entities,
        session,
        occurrence,
        rollover,
        numbering,
        peerHistory,
        advance,
        size,
        control: measure(() =>
          expect(db.prepare("SELECT sum(sequence) FROM replica_events").pluck().get()).toBe(
            BigInt((size * (size + 1)) / 2)
          )
        ),
        projection: measure(() => expect(projection.apply(changes, "capture")).toEqual([])),
        scopes,
        confirmed,
        unconfirmed,
        window: measure(() => {
          const selection = window.select(db, [
            {
              ...event(size + 1),
              actor: "late",
              id: "late#1",
              sequence: "1",
              clock: String(size - 1),
            },
          ]);
          // 同钟事务与后继一起重算，更早的已核验前缀不参与。
          expect(selection?.beforeClock).toBe(BigInt(size - 2));
          expect(selection?.events.map(item => item.id).sort()).toEqual(
            ["a#" + (size - 1), "a#" + size, "late#1"].sort()
          );
        }),
        actors: measure(() =>
          expect(peers.view().devices.map(d => d.actor)).toEqual(["a", "observer"])
        ),
        leaf: admit(size),
        chain: admit(1),
        overlapping: admit(1, size),
      });
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      driver.close();
    }
  }
  console.info("复制查询工作量", samples);
  const first = samples[0],
    last = samples.at(-1);
  if (!first || !last || first.size === last.size) throw new Error("缺少规模对照");
  expect(last.control).toBeGreaterThan(first.control * 8);
  for (const key of [
    "projection",
    "scopes",
    "window",
    "clocks",
    "blocked",
    "birth",
    "referenced",
    "variants",
    "directory",
    "actors",
    "leaf",
    "confirmed",
    "unconfirmed",
    "entities",
    "session",
    "numbering",
    "occurrence",
    "rollover",
    "hierarchy",
    "readiness",
    "peerHistory",
    "advance",
  ] as const) {
    expect(Math.max(...samples.map(s => s[key])), key).toBeLessThanOrEqual(first[key] * 2 + 64);
  }
  for (const sample of samples) expect(sample.overlapping).toBeLessThan(sample.chain * 2);
  expect(last.chain).toBeGreaterThan(last.leaf);
  expect(last.chain).toBeLessThanOrEqual(first.chain * (last.size / first.size) * 2);
});

it("评分从真实写入到提交只处理当前闪卡，无关卡和历史评分增多不扩大工作量", async () => {
  const runtime = await WasmReplicaRuntime.create();
  const material = await prepareFlashcardQuestion("isolated");
  const samples = [];
  for (const count of [16, 128, 512]) {
    const driver = runtime.open();
    const db = driver.db;
    db.exec(schema);
    db.defaultSafeIntegers(false);
    const deck = FlashcardTable.createDeck(db, { name: "measure" });
    const create = () =>
      FlashcardTable.createFlashcard(db, {
        deckId: deck.id,
        type: "qa",
        ...material,
        data: { answer: "a" },
      });
    const card = create();
    db.transaction(() => {
      for (let i = 0; i < count; i++)
        FlashcardTable.submitReview(db, { cardId: create().id, deckId: deck.id, rating: "normal" });
    })();
    db.defaultSafeIntegers(true);
    const store = await ReplicaStore.open(
      driver,
      config,
      flashcardPolicies(db),
      undefined,
      undefined,
      desktopReplicaCodecs,
      {
        projector: flashcardProjection,
        diagnostics: new ReplicaDiagnostics(config, () => undefined),
      }
    );
    try {
      store.reconcile();
      const managed = managedReplicaDatabase(store);
      const measure = meter(runtime, db);
      const steps = measure(() => {
        FlashcardTable.submitReview(managed, { cardId: card.id, deckId: deck.id, rating: "easy" });
      });
      expect(db.prepare("SELECT count(*) FROM flashcard_reviews").pluck().get()).toBe(
        BigInt(count + 1)
      );
      expect(
        db.prepare("SELECT review_count FROM flashcards WHERE id=?").pluck().get(card.id)
      ).toBe(1n);
      samples.push({ count, steps });
    } finally {
      store.close();
    }
  }
  console.info("单卡复习", samples);
  expect(samples[0].steps).toBeGreaterThan(0);
  for (const sample of samples) expect(sample.steps).toBeLessThanOrEqual(samples[0].steps * 2);
}, 60000);

it("已证连续水位只续接已提交事件，外部改动旧回执后重新核对前缀", async () => {
  const runtime = await WasmReplicaRuntime.create();
  const driver = runtime.open();
  driver.db.exec(
    "CREATE TABLE facts(id TEXT PRIMARY KEY NOT NULL,value INTEGER NOT NULL); INSERT INTO facts VALUES('one',0)"
  );
  const store = await ReplicaStore.open(
    driver,
    config,
    {},
    undefined,
    undefined,
    {},
    {
      diagnostics: new ReplicaDiagnostics(config, () => undefined),
      publicationPolicy: () => ({ scopes: () => [], ready: () => true }),
    }
  );
  try {
    const measure = meter(runtime, driver.db);
    const sample = (n: number) =>
      measure(() => {
        expect(store.peerPosition()).toMatchObject({ applied: { a: String(n) }, settled: true });
      });
    const advance = () => store.write(db => db.exec("UPDATE facts SET value=value+1"));
    for (let i = 0; i < 16; i++) advance();
    expect(sample(16)).toBeGreaterThan(0);
    advance();
    const first = sample(17);
    for (let i = 17; i < 128; i++) advance();
    const last = sample(128);
    const receiving = runtime.open();
    receiving.db.exec("CREATE TABLE facts(id TEXT PRIMARY KEY NOT NULL,value INTEGER NOT NULL)");
    const remote = await ReplicaStore.open(
      receiving,
      { ...config, actor: "receiver" },
      {},
      store.checkpoint(),
      undefined,
      {},
      { diagnostics: new ReplicaDiagnostics(config, () => undefined) }
    );
    try {
      const frames = store.frames();
      const receive = async (from: number, through: number) => {
        for (const frame of frames.slice(from, through)) await remote.receive(frame);
        remote.reconcile();
      };
      const sampleRemote = (n: number) =>
        meter(
          runtime,
          receiving.db
        )(() => {
          expect(remote.peerPosition()).toMatchObject({ applied: { a: String(n) }, settled: true });
        });
      await receive(0, 16);
      expect(sampleRemote(16)).toBeGreaterThan(0);
      const incoming = frames[16];
      if (!incoming) throw new Error("缺少远端事件");
      await remote.receive(incoming);
      expect(remote.peerPosition()).toMatchObject({ applied: { a: "16" }, settled: false });
      remote.reconcile();
      const initial = sampleRemote(17);
      await receive(17, 127);
      sampleRemote(127);
      await receive(127, 128);
      const final = sampleRemote(128);
      console.info("连续收件水位", { initial, final });
      expect(final).toBeLessThanOrEqual(initial * 2 + 64);
      // 旧前缀上的外部回执变化必须使尾段证据失效。
      receiving.db.exec("DELETE FROM replica_applications WHERE event_id='a#8'");
      expect(remote.peerPosition()).toMatchObject({ applied: { a: "7" }, settled: false });
    } finally {
      remote.close();
    }
    console.info("连续事件水位", { first, last });
    expect(last).toBeLessThanOrEqual(first * 2 + 64);
    expect(() =>
      store.write(
        db => db.exec("UPDATE facts SET value=0"),
        () => {
          throw new Error("rollback");
        }
      )
    ).toThrow("rollback");
    expect(store.peerPosition()).toMatchObject({
      localSequence: "128",
      applied: { a: "128" },
      settled: true,
    });
    store.write(db =>
      db.exec(
        "UPDATE facts SET value=value+1; DELETE FROM replica_applications WHERE event_id='a#8'"
      )
    );
    expect(store.peerPosition()).toMatchObject({ applied: { a: "7" }, settled: false });
    driver.db.exec("DELETE FROM replica_applications WHERE event_id='a#4'");
    expect(store.peerPosition()).toMatchObject({ applied: { a: "3" }, settled: false });
  } finally {
    store.close();
  }
});

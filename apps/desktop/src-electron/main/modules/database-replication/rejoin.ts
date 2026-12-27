import { rejoinDocuments } from "./rejoin-documents";
import type Database from "better-sqlite3";
import { readReplicaPeerRow, type PeerRow } from "@tau/database-replication/peers";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReplicaActorReplacement } from "@tau/database-replication/actor-replacement";
import {
  quoteIdentifier as quote,
  readReplicationCatalog,
} from "@tau/database-replication/catalog";
import { rebindMainReplicaProfileActor } from "@tau/database-replication/main/profile-material";
import type {
  ReplicaArchivePin,
  ReplicaRegistration,
} from "@tau/database-replication/registration";
import { ARCHIVE_ROW_STORAGE_FORMAT } from "@tau/database-replication/rows";
import { importReplicaRollup } from "@tau/database-replication/rollup-import";
import {
  assertReplicaJoinSchema,
  readReplicaJoinSource,
} from "@tau/database-replication/rollup-join";
import { ReplicaStore } from "@tau/database-replication/store";
import { pullReplicaRejoin, type ReplicaObjectProvider } from "@tau/database-replication/transport";
import { canonicalJson, replicaVectorCovers, type TablePolicy } from "@tau/db-schema/replication";
import { rejoinSessionStamp, finishRejoinSessions } from "./rejoin-sessions";
import { suspendReplacedDatabase } from "./managed";
import { ReplicaDriver } from "./driver";
import type { DesktopReplicaRegistration } from "./host";
import { desktopMainReplicaStoreOptions } from "./main-storage";
import { mainReplicaStorageTypes } from "@tau/db-schema/main-replication";

export type RejoinDownload = (
  saved: ReplicaRegistration,
  intent: ReplicaActorReplacement,
  beforeInstall: () => Promise<void>
) => Promise<void>;

export function installedRejoin(db: Database.Database, intent: ReplicaActorReplacement) {
  return !!db
    .prepare(`SELECT 1 FROM replica_state s JOIN schema_meta m ON m.key='replica:rejoin'
    WHERE s.id='main' AND s.source_id=? AND s.epoch=? AND s.actor_id=? AND m.value=?`)
    .get(intent.sourceId, intent.epoch, intent.actor, intent.id);
}

export function verifyRejoinPeers(db: Database.Database, archive?: ReplicaArchivePin) {
  const waiting = () => new Error("REPLICA_ACTOR_REPLACEMENT_WAITING: 云端设备声明不完整");
  const missing = db
    .prepare(`SELECT p.* FROM main.replica_peer_records p
    WHERE p.status='known' AND p.published=1 AND NOT EXISTS(
      SELECT 1 FROM rejoining.replica_peer_records r WHERE r.digest=p.digest AND r.status='known' AND r.published=1)`)
    .safeIntegers();
  // 只有配对码指定、候选已完整接纳的正式归档才可替代历史水位。
  const scope =
    archive &&
    (db
      .prepare(`SELECT s.source_id AS source, s.epoch FROM main.replica_state s
    JOIN rejoining.replica_state r ON r.id=s.id AND r.source_id=s.source_id AND r.epoch=s.epoch
    WHERE s.id='main' AND r.materialized=? AND json_extract(CAST(s.checkpoint AS TEXT),'$.id')=?
    AND json_extract(CAST(r.checkpoint AS TEXT),'$.id')=?
    AND json_extract(CAST(r.checkpoint AS TEXT),'$.archive.target')=?
    AND json_extract(CAST(r.checkpoint AS TEXT),'$.archive.root')=?`)
      .get(
        ARCHIVE_ROW_STORAGE_FORMAT,
        archive.checkpoint,
        archive.checkpoint,
        archive.target,
        archive.root
      ) as { source: string; epoch: string } | undefined);
  const fork = db.prepare(`SELECT 1 FROM (
    SELECT sequence,digest FROM main.replica_peer_records WHERE issuer_id=? AND status='known'
    UNION SELECT sequence,digest FROM rejoining.replica_peer_records WHERE issuer_id=? AND status='known'
  ) GROUP BY sequence HAVING COUNT(*)>1 LIMIT 1`);
  const latest = db
    .prepare(`SELECT * FROM rejoining.replica_peer_records
    WHERE issuer_id=? AND status='known' AND published=1 AND kind='watermark'
    AND json_extract(CAST(payload AS TEXT),'$.settled')=1
    ORDER BY sequence DESC LIMIT 1`)
    .safeIntegers();
  function watermark(row: PeerRow) {
    if (!scope) throw waiting();
    const { record } = readReplicaPeerRow(row, scope);
    if (record.kind !== "watermark" || record.checkpoint !== archive?.checkpoint) throw waiting();
    return record;
  }
  const successors = new Map<string, ReturnType<typeof watermark>>();
  for (const row of missing.iterate() as Iterable<PeerRow>) {
    const old = watermark(row);
    let next = successors.get(old.issuer);
    if (!next) {
      const candidate = latest.get(old.issuer) as PeerRow | undefined;
      if (!candidate || fork.get(old.issuer, old.issuer)) throw waiting();
      next = watermark(candidate);
      successors.set(old.issuer, next);
    }
    if (
      !next.settled ||
      BigInt(next.sequence) <= row.sequence ||
      next.protocolEpoch !== old.protocolEpoch ||
      !replicaVectorCovers(next.applied, old.applied)
    )
      throw waiting();
  }
}

function install(
  source: ReplicaStore,
  file: string,
  sessions: string,
  documents: Awaited<ReturnType<typeof rejoinDocuments>>,
  stamp: string,
  saved: ReplicaRegistration,
  archive: ReplicaArchivePin | undefined,
  intent: ReplicaActorReplacement,
  check: () => void
) {
  const { db } = source.driver;
  if (db.inTransaction) throw new Error("REPLICA_TRANSACTION_ACTIVE");
  const foreign = db.pragma("foreign_keys", { simple: true });
  db.prepare("ATTACH DATABASE ? AS rejoining").run(file);
  try {
    db.pragma("foreign_keys=OFF");
    db.transaction(() => {
      check();
      if (source.driver.stamp() !== stamp || rejoinSessionStamp(db) !== sessions)
        throw new Error("REPLICA_PLAN_STALE: 原资料库已有新修改，请重新确认");
      verifyRejoinPeers(db, archive);
      const schema = db
        .prepare("SELECT name,sql FROM main.sqlite_schema WHERE type='trigger' ORDER BY rowid")
        .all() as { name: string; sql: string }[];
      const tables = db
        .prepare(
          "SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'"
        )
        .pluck()
        .all() as string[];
      const capture = db
        .prepare("SELECT configuration FROM main.replica_capture_state WHERE id='main'")
        .pluck()
        .get() as string | undefined;
      // 完整候选已执行过业务触发器。安装整库时不能再生成一次事件、草稿或派生任务。
      for (const { name } of schema) db.exec("DROP TRIGGER main." + quote(name));
      for (const name of tables) {
        if (
          ["schema_meta", "migration_meta", "weread_config", "replica_capture_state"].includes(name)
        )
          continue;
        const table = quote(name);
        db.exec(
          `DELETE FROM main.${table}; INSERT INTO main.${table} SELECT * FROM rejoining.${table}`
        );
      }
      db.exec(`DELETE FROM main.sqlite_sequence WHERE name NOT IN ('data_change_log','plugin_event_log');
        INSERT INTO main.sqlite_sequence SELECT * FROM rejoining.sqlite_sequence WHERE name NOT IN ('data_change_log','plugin_event_log');
        DELETE FROM main.data_change_log;
        DELETE FROM main.plugin_event_log;
        UPDATE main.sqlite_sequence SET seq=seq+1 WHERE name IN ('data_change_log','plugin_event_log');
        INSERT OR REPLACE INTO main.data_change_state(id,protocol_version,pruned_through)
          VALUES('main',1,COALESCE((SELECT seq FROM main.sqlite_sequence WHERE name='data_change_log'),0));
        INSERT OR REPLACE INTO main.plugin_event_state(id,pruned_through,reset_seq)
          SELECT 'main',seq,seq FROM (SELECT COALESCE((SELECT seq FROM main.sqlite_sequence WHERE name='plugin_event_log'),0) AS seq);
        INSERT OR REPLACE INTO main.document_task_projection_state(id,version) VALUES('main',1);`);
      for (const { sql } of schema) db.exec(sql);
      rebindMainReplicaProfileActor(db, saved, intent.actor);
      if (capture) {
        const config = JSON.parse(capture);
        if (
          config.actor !== saved.actor ||
          config.generation !== saved.generation ||
          config.sourceId !== saved.sourceId ||
          config.epoch !== saved.epoch ||
          config.profileHash !== source.profile.hash
        )
          throw new Error("REPLICA_CAPTURE_CONFLICT");
        db.prepare(
          "UPDATE main.replica_capture_state SET configuration=?,schema_cookie=(SELECT schema_version FROM pragma_schema_version) WHERE id='main'"
        ).run(canonicalJson({ ...config, actor: intent.actor }));
      }
      db.prepare(
        "INSERT OR REPLACE INTO main.schema_meta(key,value,updated_at) VALUES('replica:rejoin',?,?)"
      ).run(intent.id, Date.now());
      documents?.stage();
      if (sessions)
        db.prepare(
          "INSERT INTO main.schema_meta(key,value,updated_at) VALUES('replica:rejoin-sessions',?,?)"
        ).run(sessions, Date.now());
      if (!installedRejoin(db, intent) || db.prepare("PRAGMA main.foreign_key_check").get())
        throw new Error("REPLICA_ACTOR_REPLACEMENT_INVALID: FOREIGN KEY 或身份核对失败");
      check();
    }).immediate();
    suspendReplacedDatabase(db);
    documents?.commit();
    finishRejoinSessions(db);
  } finally {
    db.pragma(foreign ? "foreign_keys=ON" : "foreign_keys=OFF");
    db.exec("DETACH DATABASE rejoining");
  }
}

export async function downloadDesktopRejoin(
  source: ReplicaStore,
  registration: DesktopReplicaRegistration,
  provider: ReplicaObjectProvider,
  policies: Readonly<Record<string, TablePolicy>>,
  saved: ReplicaRegistration,
  intent: ReplicaActorReplacement,
  stamp: string,
  beforeInstall: () => Promise<void>,
  check: () => void
) {
  const sessions = rejoinSessionStamp(source.driver.db);
  const documents = await rejoinDocuments(source.driver.db);
  const directory = await mkdtemp(join(tmpdir(), "tau-rejoin-"));
  const file = join(directory, "candidate.db");
  try {
    check();
    const original = source.checkpointSource().header;
    const configuration = { ...source.configuration, actor: intent.actor };
    const schemaRevision = registration.schemaRevision;
    const origin = registration.joinOrigin ?? saved;
    const epoch = source.protocolEpoch;
    const compatible = source.compatibleReadEpochs;
    const checkpoint = await readReplicaJoinSource(
      provider,
      { ...origin, actor: intent.actor },
      source.profile,
      schemaRevision,
      epoch,
      undefined,
      compatible
    );
    const target = provider.targetIdentity;
    const verify = () => {
      check();
      if (provider.isCurrent?.() === false || provider.targetIdentity !== target)
        throw new Error("REPLICA_PROVIDER_CHANGED");
    };
    verify();
    const driver = new ReplicaDriver({}, file);
    let candidate: ReplicaStore | undefined;
    let guard: () => Promise<void>;
    try {
      const catalog = readReplicationCatalog(source.driver.db);
      for (const table of catalog) driver.db.exec(table.sql);
      for (const view of source.driver.db
        .prepare("SELECT sql FROM sqlite_schema WHERE type='view' AND sql IS NOT NULL")
        .pluck()
        .all() as string[])
        driver.db.exec(view);
      for (const table of catalog) {
        for (const index of table.indexes) driver.db.exec(index.sql);
        for (const trigger of table.triggers) driver.db.exec(trigger.sql);
      }
      const options = {
        ...(mainReplicaStorageTypes(policies).length
          ? desktopMainReplicaStoreOptions(policies)
          : {}),
        initialization: "create" as const,
        protocolEpoch: epoch,
        compatibleReadEpochs: compatible,
        previousProfiles: source.previousProfiles,
        schemaHistory: () => source.schemaHistory(),
        diagnosticRole: "candidate" as const,
      };
      candidate =
        "rollup" in checkpoint
          ? await importReplicaRollup({
              driver,
              configuration,
              policies,
              rollup: checkpoint.rollup,
              schemaRevision,
              profileHistory: checkpoint.profileHistory,
              codecs: source.codecs,
              options,
            })
          : await ReplicaStore.open(
              driver,
              configuration,
              policies,
              checkpoint,
              undefined,
              source.codecs,
              options
            );
      if (
        candidate.checkpointSource().header.id !== original.id ||
        candidate.profile.hash !== source.profile.hash
      )
        throw new Error("REPLICA_PAIRING_MISMATCH");
      verify();
      guard = await pullReplicaRejoin(
        candidate,
        provider,
        schemaRevision,
        registration.dataScope,
        verify,
        {
          actor: intent.previousActor,
          digest: intent.retirement,
        }
      );
      candidate.assertOriginalReplay();
      await assertReplicaJoinSchema(
        provider,
        origin,
        source.profile.hash,
        schemaRevision,
        epoch,
        compatible
      );
    } finally {
      if (candidate) candidate.close();
      else driver.close();
    }
    await documents?.prepare();
    await guard();
    await beforeInstall();
    verify();
    install(source, file, sessions, documents, stamp, saved, origin.archive, intent, verify);
  } finally {
    documents?.release();
    await rm(directory, { recursive: true, force: true });
  }
}

import type { WhiteboardAppendCandidate } from "./append-candidate";
import { statSync } from "node:fs";
import Database from "better-sqlite3";
import { mergeBoardAliases } from "./resource-references";
import { createWhiteboardWriteCodec, type ResourceAlias } from "@tau/collaboration/replication";
import { validateContentContractsSync } from "@tau/db-schema/content-contracts-node";
import {
  ReplicaStore,
  type ReplicaWriteSnapshot,
  type ReplicaLocalCommit,
} from "@tau/database-replication/store";
import type { JournalDocument } from "@tau/database-replication/main/whiteboard-types";
import { WhiteboardDocumentRepository } from "@tau/database-replication/main/whiteboard-repository";
import type { PreparedProjection } from "@tau/database-replication/main/whiteboard-snapshot";
import { desktopReplicaCodecs } from "../database-replication/codecs";
import { desktopMainReplicaStoreOptions } from "../database-replication/main-storage";
import { replicaDatabaseConnection } from "../database-replication/managed";
import {
  consumeDomainEvents,
  openPlanningSnapshot,
  ReplicaDriver,
} from "../database-replication/driver";
import { forwardWriterEvents, installWriterEvents } from "../database-replication/isolated-install";
import type { InstallationTarget } from "../database-replication/activation-worker";

export type BoardWriteInput = { document: JournalDocument } & (
  | { prime: true }
  | { projection: PreparedProjection; now: number; resources?: Record<string, ResourceAlias> }
);
export type BoardWrite = BoardWriteInput & {
  target: InstallationTarget;
  snapshot: ReplicaWriteSnapshot;
};
export type BoardWriteStep =
  | { phase: "before" }
  | { phase: "events"; rows: string[] }
  | { phase: "committed"; commit: ReplicaLocalCommit };

// 每个白板线程独占一份只读规则。文件、规则或数据库结构变化时不沿用上一次的读取器。
interface LocalSource {
  key: string;
  schema: unknown;
  reader: ReplicaStore;
  db: Database.Database;
  writer?: ReplicaDriver;
}
let source: LocalSource | undefined;
function releaseSource() {
  if (!source) return;
  source.writer?.close();
  source.reader.close();
  source = undefined;
}
function writeConnection(local: LocalSource, target: InstallationTarget) {
  if (local.writer) return local.writer;
  const db = new Database(target.file, { fileMustExist: true });
  try {
    const driver = new ReplicaDriver({}, db);
    installWriterEvents(db, target, "app");
    local.writer = driver;
    return driver;
  } catch (error) {
    db.close();
    throw error;
  }
}
async function openSource({ target, snapshot }: BoardWrite): Promise<LocalSource> {
  const { configuration, profileHash, policies, previousProfiles } = snapshot;
  const key = JSON.stringify([
    target.file,
    String(target.device),
    String(target.inode),
    target.eventSchema,
    configuration,
    profileHash,
    previousProfiles.map(item => item.hash),
  ]);
  if (source) {
    if (
      source.key === key &&
      source.schema === source.db.pragma("schema_version", { simple: true })
    )
      return source;
    releaseSource();
  }
  const db = new Database(target.file, { fileMustExist: true, readonly: true });
  try {
    const driver = new ReplicaDriver({}, db);
    const schema = db.pragma("schema_version", { simple: true });
    const reader = await ReplicaStore.open(
      driver,
      configuration,
      policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      {
        ...desktopMainReplicaStoreOptions(policies),
        initialization: "resume",
        diagnosticRole: "candidate",
        previousProfiles,
      }
    );
    if (
      reader.profile.hash !== profileHash ||
      db.pragma("schema_version", { simple: true }) !== schema
    )
      throw new Error("REPLICA_PROFILE_CHANGED");
    source = { db, key, reader, schema };
    return source;
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function writeBoardReplica(
  job: BoardWrite,
  confirm: (step: BoardWriteStep) => Promise<void>,
  candidate: WhiteboardAppendCandidate
) {
  const { target, snapshot, document } = job;
  const { policies, previousProfiles, revision } = snapshot;
  const checkFile = () => {
    const stat = statSync(target.file, { bigint: true });
    if (stat.dev !== target.device || stat.ino !== target.inode)
      throw new Error("REPLICA_PLAN_STALE");
  };
  checkFile();
  const local = await openSource(job);
  const { reader, db, schema } = local;
  if ("prime" in job) {
    candidate.prime(document.state, document.hash);
    writeConnection(local, target);
    return false;
  }
  const { projection, now } = job;
  const stopPreview = new Error("白板需要宿主处理引用或新页面");
  const project = (db: Database.Database) => {
    const repo = new WhiteboardDocumentRepository(
      replicaDatabaseConnection(db),
      document.databaseName
    );
    // 在计划副本和实际写入事务里保持相同的别名合并顺序。
    if (job.resources) mergeBoardAliases(repo.db, document.documentId, job.resources);
    repo.project(document, undefined, projection, undefined, { now, stopPreview });
  };
  const fast = job.resources ? undefined : candidate.verifiedEdit(document, projection);
  const verifier = createWhiteboardWriteCodec(validateContentContractsSync, fast?.edit);
  const codecs = { ...desktopReplicaCodecs, "whiteboard-document@2": verifier.codec };
  try {
    const options = (local?: Parameters<typeof desktopMainReplicaStoreOptions>[2]) => ({
      ...desktopMainReplicaStoreOptions(policies, undefined, local),
      initialization: "resume" as const,
      diagnosticRole: "candidate" as const,
      previousProfiles,
    });
    // 已核对前后状态且持有关系不变的正文或几何更新可在正式事务内捕获实际 SQL。
    let batch: Parameters<ReplicaStore["installLocalBatch"]>[3];
    if (fast) batch = { revision, inline: true, admissionReads: snapshot.admissionReads };
    else {
      const copy = openPlanningSnapshot(db);
      let input: Buffer;
      try {
        const preview = new ReplicaDriver({}, copy);
        copy.exec(
          "PRAGMA journal_mode=MEMORY; PRAGMA cache_spill=OFF; PRAGMA temp_store=MEMORY; BEGIN"
        );
        preview.mode = 0;
        preview.start(reader.profile.tables.map(table => table.name));
        try {
          project(copy);
          input = preview.take();
        } catch (error) {
          if (error === stopPreview) return false;
          throw error;
        } finally {
          preview.stop();
          copy.exec("ROLLBACK");
        }
        if (!input.length) return false;
        copy.exec("BEGIN");
        const plan = reader.planBatch(preview, revision, input, options(), codecs);
        copy.exec("ROLLBACK");
        if (!plan) throw new Error("REPLICA_PLAN_STALE");
        if (!plan.delta || plan.retainedBindings?.length) return false;
        batch = { ...plan, input };
      } finally {
        copy.close();
      }
    }

    // 预演已对新状态做完整校验。投影器还会独立核对实际落库字节，不改变资源登记或增量准入。
    const bytes = Buffer.from(
      document.state.buffer,
      document.state.byteOffset,
      document.state.byteLength
    );
    const verified = fast
      ? { state: document.state, model: fast.model }
      : verifier.projection(state => bytes.equals(state));
    const install = options(verified && { id: document.documentId, ...verified });
    const driver = writeConnection(local, target);
    const writer = driver.db;
    try {
      const version = writer.pragma("data_version", { simple: true });
      const check = () => {
        checkFile();
        if (
          writer.pragma("data_version", { simple: true }) !== version ||
          writer.pragma("schema_version", { simple: true }) !== schema
        )
          throw new Error("REPLICA_PLAN_STALE");
      };
      await confirm({ phase: "before" });
      const committed = reader.installLocalBatch(driver, install, codecs, batch, project, check);
      await confirm({ phase: "committed", commit: committed });
      await forwardWriterEvents(writer, target, rows => confirm({ phase: "events", rows }));
      check();
      return true;
    } finally {
      if (target.eventSchema) consumeDomainEvents(writer);
    }
  } catch (error) {
    releaseSource();
    if (error === stopPreview) throw new Error("REPLICA_PLAN_STALE");
    throw error;
  } finally {
    verifier.dispose();
  }
}

import { verifyUnreferencedDocumentState } from "@tau/collaboration/replication";
import { resolveReplicationCatalog } from "@tau/database-replication/catalog";
import type { ReplicaProgressListener } from "@tau/database-replication/progress";
import type { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import {
  decodeMainReplicaProfileMaterial,
  parseMainReplicaProfilePath,
  type StoredReplicaProfileMaterial,
} from "@tau/database-replication/main/profile-material";
import { bytesHash } from "@tau/database-replication/transport";
import { Buffer } from "@tau/database-replication/bytes";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import {
  canonicalJson,
  checkedCodecReferences,
  classifyReplicaSchemaChange,
  compileReplicationProfile,
  decodeCodecSqlReferences,
  referenceKey,
  replicaMetadataPolicies,
  replicationTable,
  valueReferences,
  withCodecValueReferences,
  type FieldValue,
  type ReplicationProfile,
  type SqlValue,
} from "@tau/db-schema/replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { mobileReplicaCodecs } from "../replica-codecs";
import type { ReplicaInvoke } from "../replica-capture";
import type { WorkerReplicaCalls } from "./protocol";

type Job =
  | { document: string }
  | {
      merge?: FieldValue;
      codec: string;
      table: string;
      key: string;
      field: FieldValue;
      values: SqlValue[];
      targets: SqlValue[][];
      context: Record<string, SqlValue>;
    };
type Reply =
  | { status: "installed" | "unsupported" }
  | { status: "started"; total: number; completed: number }
  | { status: "checking"; ticket: string; total: number; completed: number; jobs: Job[] };

const fromBase64 = (Uint8Array as { fromBase64?: (text: string) => Uint8Array }).fromBase64;

function validate(job: Job, profile: ReplicationProfile) {
  if ("document" in job) {
    // 原生已经逐字比对原事件、物化行和解压正文，这里仍用正式文档编解码器核对身份与引用。
    return verifyUnreferencedDocumentState(
      fromBase64 ? fromBase64(job.document) : Buffer.from(job.document, "base64")
    );
  }
  const codec = mobileReplicaCodecs[job.codec];
  if (!codec || codec.rowValidation) return false;
  if (job.merge) {
    const merged = codec.merge(job.merge, job.field);
    if (
      merged.kind !== "values" ||
      job.field.kind !== "values" ||
      canonicalJson(merged.values) !== canonicalJson(job.field.values)
    )
      return false;
  }
  const field = replicationTable(profile, job.table).fields.find(f => f.id === job.key);
  if (!field || field.codec !== job.codec || field.jsonReferences) return false;
  const decoded = field.codecReferences ? codec.toSqlWithReferences?.(job.field) : undefined;
  const references = valueReferences(job.field);
  if (field.codecReferences) {
    const checked = decoded
      ? checkedCodecReferences(field, decoded.references)
      : valueReferences(withCodecValueReferences(field, job.field, mobileReplicaCodecs));
    if (canonicalJson(checked) !== canonicalJson(references)) return false;
  } else if (references.length) return false;
  let sql = decoded?.values ?? codec.toSql(job.field);
  if (codec.sqlReferences) {
    const targets = new Map(
      references.map(({ target }, i) => [referenceKey(target), job.targets[i]?.[0]])
    );
    sql = decodeCodecSqlReferences(field, codec, sql, ref => {
      const id = targets.get(referenceKey(ref));
      if (!id) throw new Error("REPLICA_REPLAY_REFERENCE_MISSING");
      return id;
    });
  }
  if (codec.projectSql) sql = codec.projectSql(sql);
  const actual = codec.normalizeSql?.(job.values, job.context) ?? job.values;
  return canonicalJson(actual) === canonicalJson(sql);
}

export async function replayOnDisk(
  input: WorkerReplicaCalls["upgrade"]["input"],
  transport: ReplicaInvoke,
  diagnostics: ReplicaDiagnostics,
  foreground: () => Promise<void>,
  progress?: ReplicaProgressListener
) {
  const { scope, anchor, catalog } = input;
  if (
    !catalog ||
    anchor.profileHash !== scope.configuration.profileHash ||
    anchor.schemaRevision + 1 !== SCHEMA_REVISION
  )
    return false;
  const tables = resolveReplicationCatalog(catalog);
  const profile = await compileReplicationProfile(
    tables,
    { ...requireMainReplicationPolicies(tables), ...replicaMetadataPolicies },
    async bytes => bytesHash(bytes)
  );
  if (profile.hash === anchor.profileHash) return false;
  const material = await transport<Record<string, StoredReplicaProfileMaterial>>(
    "replica_upgrade",
    { payload: { command: "materials", scope, profiles: [anchor.profileHash] } }
  );
  const original = await decodeMainReplicaProfileMaterial(
    anchor.profileHash,
    material[anchor.profileHash]
  );
  if (classifyReplicaSchemaChange(original.profile, profile).kind !== "additive") return false;
  await foreground();
  const opened = await transport<{ id: string; status: string }>("replica_snapshot_open", {
    payload: { scope, purpose: "upgrade" },
  });
  if (opened?.status !== "snapshot" || typeof opened.id !== "string")
    throw new Error("REPLICA_SNAPSHOT_INVALID");
  const id = opened.id;
  const zone = new Date().getTimezoneOffset();
  const context = () =>
    [
      import.meta.url.split("/").pop(),
      new Date().toDateString(),
      Intl.DateTimeFormat().resolvedOptions().timeZone,
      new Date().getTimezoneOffset(),
    ].join("/");
  const build = context();
  const step = async (step: unknown) => {
    await foreground();
    if (context() !== build) throw new Error("REPLICA_UPGRADE_STALE");
    for (;;) {
      const reply = await transport<Reply | { status: "busy" }>("replica_upgrade", {
        payload: { scope, id, command: "replay", step },
      });
      if (reply.status !== "busy") return reply;
      await new Promise<void>(resolve => setTimeout(resolve, 120));
      await foreground();
      if (context() !== build) throw new Error("REPLICA_UPGRADE_STALE");
    }
  };
  try {
    const start = performance.now();
    let reply = await step({
      start: { profile, path: parseMainReplicaProfilePath(undefined, anchor), zone, build },
    });
    if (reply.status === "unsupported") return false;
    if (reply.status !== "started") throw new Error("REPLICA_REPLY_INVALID");
    const { total, completed } = reply;
    diagnostics.emit("plan", "start", {
      step: "replay",
      role: "candidate",
      mode: "full",
      reason: "publication-replay",
    });
    if (completed > 0)
      diagnostics.emit("plan", "summary", {
        role: "candidate",
        reason: "replay-resumed",
        count: completed,
      });
    let done = completed;
    let verified: string | undefined;
    for (;;) {
      progress?.({ stage: "applying", completed: done, total });
      reply = await step({ verified });
      if (reply.status === "installed") {
        diagnostics.emit("plan", "prepared", {
          role: "candidate",
          mode: "full",
          applied: total,
          count: total,
          reason: "publication-replay",
          durationMs: performance.now() - start,
        });
        progress?.({ stage: "applying", completed: total, total });
        return true;
      }
      if (reply.status === "unsupported") return false;
      if (
        reply.status !== "checking" ||
        reply.total !== total ||
        reply.completed < done ||
        reply.completed >= total ||
        !reply.ticket
      )
        throw new Error("REPLICA_REPLY_INVALID");
      for (const job of reply.jobs) {
        if (!validate(job, profile)) return false;
      }
      verified = reply.ticket;
      done = reply.completed;
    }
  } finally {
    await transport("replica_snapshot_release", { payload: { scope, id } });
  }
}

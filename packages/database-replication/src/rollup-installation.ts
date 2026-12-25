import {
  canonicalJson,
  replicaVectorCovers,
  wrapReplicaPublicationFrame,
} from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import { readReplicaAppliedHorizon } from "./applied-horizon";
import { readPacket } from "./packet-storage";
import { Buffer, decodeUtf8, encodeUtf8 } from "./bytes";
import { createHash } from "./crypto";
import {
  readReplicaFieldPage,
  readReplicaFieldRoot,
  replicaFieldChunkBytes,
  replicaFieldStorage,
} from "./large-field";
import { bytesHash } from "./objects";
import type { ReplicaPeerView } from "./peers";
import { replicaReadProtocolEpochs } from "./protocol-epochs";
import { REPLICA_ROLLUP_METADATA } from "./rollup-state";
import {
  decodeReplicaRollupManifest,
  encodeReplicaRollupPage,
  type ReplicaRollupManifest,
  type ReplicaRollupPart,
} from "./rollup-transfer";
import { decodeReplicaProfileMaterial } from "./schema-history";

export interface RollupFrameRequest {
  readonly part: ReplicaRollupPart;
  readonly hashes: Uint8Array;
}

// 设备收件顺序可能不同。按索引读出带原发布封套的字节，整页与清单一致才可复用。
export function rebuildRollupPage(
  db: Database.Database,
  input: RollupFrameRequest
): Uint8Array | undefined {
  const { part, hashes } = input;
  if (
    part.kind !== "frames" ||
    part.items < 1 ||
    part.items > 1000 ||
    hashes.length !== part.items * 32 ||
    part.rawBytes > 4 * 1024 * 1024 + 4096
  )
    return;
  const read = db.prepare(
    `SELECT i.payload,p.manifest FROM replica_inbox i
       LEFT JOIN replica_publication_members m ON m.event_id=i.event_id
       LEFT JOIN replica_publications p ON p.id=m.publication_id
       WHERE i.encoding_id=? AND i.status IN ('known','received') AND i.event_id IS NOT NULL
       AND NOT EXISTS(SELECT 1 FROM replica_publication_pending q WHERE q.event_id=i.event_id)`
  );
  const frames: Uint8Array[] = [];
  let size = 0;
  for (let offset = 0; offset < hashes.length; offset += 32) {
    const hash = Buffer.from(hashes.subarray(offset, offset + 32)).toString("hex");
    const row = read.get(hash) as { payload: Uint8Array; manifest: string | null } | undefined;
    if (!row) return;
    const payload = readPacket(db, row.payload);
    const frame = row.manifest ? wrapReplicaPublicationFrame(payload, row.manifest) : payload;
    size += frame.length;
    if (size > part.rawBytes || bytesHash(frame) !== hash) return;
    frames.push(frame);
  }
  const { bytes, raw } = encodeReplicaRollupPage(frames);
  if (raw.length === part.rawBytes && bytes.length === part.bytes && bytesHash(bytes) === part.hash)
    return bytes;
}

export interface ReplicaRollupWitness {
  readonly id: string;
  readonly manifest: string;
}
// 区分已应用事件与完整接纳，旧维护端只认原清单摘要，遇到新确认会保留原件。
export const rollupCoverageId = (id: string) =>
  bytesHash(encodeUtf8("tau-rollup-coverage-v1\n" + id));
export interface RollupReceiptOptions {
  requireFrameIndex: boolean;
  coverageTarget?: string;
}
export interface RollupAdoption {
  witness: ReplicaRollupWitness;
  schemaRevision: number;
  coverageTarget?: string;
}
export interface ReplicaRollupEndpoint {
  rollupReceipt(
    options?: RollupReceiptOptions
  ): ReplicaRollupWitness | undefined | Promise<ReplicaRollupWitness | undefined>;
  adoptRollup(input: RollupAdoption): void | Promise<void>;
  indexRollupPart(input: {
    witness: ReplicaRollupWitness;
    part: ReplicaRollupPart;
    bytes: Uint8Array;
  }): void | Promise<void>;
  archivedEncodings(input: {
    id: string;
    hashes: readonly string[];
  }): readonly string[] | Promise<readonly string[]>;
}

/** 接纳回执只证明已应用原包；删除执行器仍须独立核验完整可恢复材料。 */
export function replicaRollupBarrier(
  witness: ReplicaRollupWitness,
  manifest: ReplicaRollupManifest,
  peers: ReplicaPeerView,
  purpose: "verify" | "prune" = "prune"
): boolean {
  if (
    witness.manifest !== canonicalJson(manifest) ||
    bytesHash(encodeUtf8(witness.manifest)) !== witness.id
  )
    return false;
  if (!peers.verified || !peers.devices.some(device => device.current && device.state === "active"))
    return false;
  if (
    Object.keys(manifest.covered).some(
      actor => !peers.devices.some(device => device.actor === actor)
    )
  )
    return false;
  const coverage = rollupCoverageId(witness.id);
  return peers.devices.every(device => {
    if (device.state === "retired") return true;
    const watermark = device.watermark;
    return (
      device.state === "active" &&
      !!watermark &&
      watermark.protocolEpoch === manifest.protocolEpoch &&
      watermark.schemaRevision >= manifest.schemaRevision &&
      watermark.profile === manifest.current.profile &&
      watermark.checkpoint === manifest.original.id &&
      watermark.settled &&
      (watermark.rollup === witness.id ||
        ((!device.current || purpose === "verify") && watermark.rollup === coverage)) &&
      replicaVectorCovers(watermark.applied, manifest.covered)
    );
  });
}
export const REPLICA_ROLLUP_INSTALL_METADATA: readonly string[] = [
  ...REPLICA_ROLLUP_METADATA,
  "replica_rollup_state",
  "replica_field_objects",
];
function invalid(): never {
  throw new Error("REPLICA_ROLLUP_INVALID: 滚动接纳与实际安装不符");
}
export function readReplicaRollupSchemas(
  db: Database.Database,
  protocolEpoch: number,
  compatibleReadEpochs: readonly number[] = []
) {
  const epochs = replicaReadProtocolEpochs(protocolEpoch, compatibleReadEpochs);
  const rows = db
    .prepare(
      "SELECT profile_hash,protocol_epoch,schema_revision,material FROM replica_schema_versions"
    )
    .all() as {
    profile_hash: string;
    protocol_epoch: bigint;
    schema_revision: bigint;
    material: Uint8Array;
  }[];
  return rows.map(row => {
    if (!epochs.some(epoch => BigInt(epoch) === row.protocol_epoch) || row.schema_revision < 1n)
      invalid();
    return decodeReplicaProfileMaterial(row.material, row.profile_hash);
  });
}
export function readReplicaRollupWitness(
  witness: ReplicaRollupWitness,
  scope: {
    source: string;
    epoch: string;
    profile: string;
    protocolEpoch?: number;
    compatibleReadEpochs?: readonly number[];
  }
): ReplicaRollupManifest {
  if (scope.protocolEpoch === undefined) throw new Error("REPLICA_PROTOCOL_EPOCH_REQUIRED");
  const manifest = decodeReplicaRollupManifest(encodeUtf8(witness.manifest), {
    ...scope,
    id: witness.id,
    protocolEpoch: scope.protocolEpoch,
    compatibleReadEpochs: scope.compatibleReadEpochs ?? [],
  });
  if (manifest.current.profile !== scope.profile)
    throw new Error("REPLICA_ROLLUP_INVALID: 滚动当前规则与候选不符");
  return manifest;
}

function verifyInstalledFields(db: Database.Database, manifest: ReplicaRollupManifest) {
  if (
    !db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name='replica_field_objects' AND type='table'")
      .get()
  ) {
    if (manifest.fieldRoots?.length) invalid();
    return;
  }
  const rows = Number(db.prepare("SELECT count(*) FROM replica_field_objects").pluck().get());
  const seen = new Set<string>(),
    storage = replicaFieldStorage(db);
  const get = (kind: "roots" | "pages" | "chunks", hash: string) => {
    const bytes = storage.get(kind, hash);
    if (!bytes) return invalid();
    seen.add(kind + hash);
    return bytes;
  };
  for (const hash of manifest.fieldRoots ?? []) {
    const root = readReplicaFieldRoot(get("roots", hash), hash),
      whole = createHash("sha256");
    let length = 0;
    for (const page of root.pages) {
      const chunks = readReplicaFieldPage(get("pages", page.hash), page.hash);
      if (chunks.length !== page.count) invalid();
      for (const chunk of chunks) {
        const bytes = get("chunks", chunk.hash);
        if (
          bytes.length !== chunk.size ||
          chunk.size !== Math.min(replicaFieldChunkBytes, root.length - length)
        )
          invalid();
        whole.update(bytes);
        length += chunk.size;
      }
    }
    if (length !== root.length || whole.digest("hex") !== root.sha256) invalid();
  }
  if (rows !== seen.size) invalid();
}

/** 最终CAS再次核对滚动见证与实际安装；只有完整无待发状态可成为新加入基线。 */
export function assertReplicaRollupInstallation(
  db: Database.Database,
  witness: ReplicaRollupWitness,
  manifest: ReplicaRollupManifest,
  compatibleReadEpochs: readonly number[] = []
): void {
  readReplicaRollupSchemas(
    db,
    manifest.protocolEpoch,
    compatibleReadEpochs.filter(e => e < manifest.protocolEpoch)
  );
  verifyInstalledFields(db, manifest);
  const saved = db
    .prepare("SELECT manifest_hash,manifest FROM replica_rollup_state WHERE id='main'")
    .get() as { manifest_hash: string; manifest: Uint8Array } | undefined;
  const state = db
    .prepare("SELECT checkpoint,lamport,next_sequence,actor_id FROM replica_state WHERE id='main'")
    .get() as
    | { checkpoint: Uint8Array; lamport: bigint; next_sequence: bigint; actor_id: string }
    | undefined;
  if (
    !saved ||
    saved.manifest_hash !== witness.id ||
    decodeUtf8(saved.manifest) !== witness.manifest ||
    !state ||
    canonicalJson(JSON.parse(decodeUtf8(state.checkpoint)) as unknown) !==
      canonicalJson(manifest.original) ||
    state.lamport.toString() !== manifest.clock
  )
    invalid();
  const count = (condition = "WHERE COALESCE(materialized,baseline) IS NOT NULL") =>
    Number(db.prepare(`SELECT count(*) FROM replica_rows ${condition}`).pluck().get());
  if (
    count() !== manifest.currentRowCount ||
    count("WHERE baseline IS NOT NULL") !== manifest.baselineRowCount
  )
    invalid();
  const sequence = db
    .prepare("SELECT COALESCE(MAX(sequence),0) FROM replica_events WHERE actor=?")
    .pluck()
    .get(state.actor_id);
  if (sequence !== state.next_sequence) invalid();
  for (const table of [
    "replica_outbox",
    "replica_capture_batches",
    "replica_publication_pending",
    "replica_publication_links",
    "replica_publication_disputes",
    "replica_unknown_state",
  ])
    if (db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) invalid();
  if (
    db
      .prepare(
        "SELECT 1 FROM replica_inbox i WHERE status<>'known' OR detail IS NOT NULL OR event_id IS NULL OR NOT EXISTS(SELECT 1 FROM replica_events e WHERE e.id=i.event_id) LIMIT 1"
      )
      .get()
  )
    invalid();
  const horizon = readReplicaAppliedHorizon(db);
  if (
    !horizon.complete ||
    !replicaVectorCovers(horizon.applied, manifest.covered) ||
    !replicaVectorCovers(manifest.covered, horizon.applied)
  )
    invalid();
}

import {
  canonicalJson,
  readObject,
  readReplicaCheckpointIdentity,
} from "@tau/db-schema/replication";
import { Buffer, decodeUtf8, encodeUtf8, isReplicaBytes } from "./bytes";
import type { ReplicaFieldObjects } from "./large-field-transport";
import { receiveReplicaFieldClosure } from "./large-field-transport";
import { intakeBytes, intakeLimit } from "./receive-window";
import { bytesHash, libraryObjectRoot } from "./objects";
import { downloadProgress, type ReplicaProgressListener } from "./progress";
import type { ReplicaRollupEndpoint, ReplicaRollupWitness } from "./rollup-installation";
import {
  encodeReplicaRollupPage,
  frameIndexName,
  frameIndexUnavailable,
  frameIndexLimit,
  type ReplicaRollupPart,
  type ConfirmRollupPart,
  readReplicaRollupPage,
  replicaRollupObjectRoot,
  type VerifiedReplicaRollup,
} from "./rollup-transfer";
import { decodeStoredNativeValues } from "./stored-values";
import type {
  ReplicaEndpoint,
  ReplicaMaintenanceContext,
  ReplicaObjectProvider,
} from "./transport";
import type { ReplicaSchemaAnnouncement } from "./unknown-state";

function schema(bytes: Uint8Array): ReplicaSchemaAnnouncement | undefined {
  const pair = decodeStoredNativeValues(bytes),
    [name, payload] = pair;
  if (pair.length !== 2 || typeof name !== "string" || !isReplicaBytes(payload))
    throw new Error("REPLICA_ROLLUP_INVALID: 协议原件结构不符");
  if (name !== "replica_schema_versions") return undefined;
  const values = decodeStoredNativeValues(payload),
    [profile, epoch, revision, material] = values;
  if (
    values.length !== 4 ||
    typeof profile !== "string" ||
    typeof epoch !== "bigint" ||
    typeof revision !== "bigint" ||
    !isReplicaBytes(material)
  )
    throw new Error("REPLICA_ROLLUP_INVALID: 规则原件结构不符");
  return {
    profileHash: profile,
    protocolEpoch: Number(epoch),
    schemaRevision: Number(revision),
    material,
  };
}

// 只向前扫描一次。缺整页时保留已匹配的后续页，不用本地顺序推断事件身份。
function localFrameReader(
  endpoint: ReplicaEndpoint,
  parts: readonly ReplicaRollupPart[],
  check?: () => void
) {
  const hashes = new Set(parts.map(part => part.hash));
  let ahead: { hash: string; bytes: Uint8Array } | undefined;
  let cursor: string | undefined,
    exhausted = false,
    mismatch = false;
  let frames: readonly Uint8Array[] = [],
    offset = 0;
  const seen = new Set<string>();
  return async (part: ReplicaRollupPart) => {
    if (ahead) {
      if (ahead.hash !== part.hash) return;
      const { bytes } = ahead;
      ahead = undefined;
      return bytes;
    }
    if (mismatch) return;
    const page: Uint8Array[] = [];
    let size = 0;
    mismatch = true;
    while (page.length < part.items) {
      if (offset === frames.length) {
        if (exhausted) return;
        check?.();
        const next = await endpoint.framesPage(cursor);
        if (next.restarted || !next.frames.length || next.cursor === cursor) return;
        cursor = next.cursor;
        exhausted = !next.hasMore;
        frames = next.frames;
        offset = 0;
      }
      const frame = frames[offset++],
        hash = bytesHash(frame);
      if (seen.has(hash)) continue;
      if (seen.size >= 65536) return;
      seen.add(hash);
      size += frame.byteLength;
      if (size > Math.max(part.rawBytes, 4 * 1024 * 1024)) return;
      page.push(frame);
    }
    const { bytes } = encodeReplicaRollupPage(page);
    const hash = bytesHash(bytes);
    if (!hashes.has(hash)) return;
    mismatch = false;
    if (hash === part.hash) return bytes;
    ahead = { hash, bytes };
  };
}

interface RestoredRollup {
  readonly id: string;
  readonly provider: Pick<ReplicaObjectProvider, "get">;
  current(): boolean;
  beginAdoption?(): ConfirmRollupPart | undefined;
  reused(pages: number, bytes: number): void;
}

export async function receiveReplicaRollup(
  endpoint: ReplicaEndpoint & ReplicaRollupEndpoint,
  rollup: VerifiedReplicaRollup,
  schemaRevision: number,
  check?: () => void,
  exclusive?: ReplicaMaintenanceContext["exclusive"],
  restored?: RestoredRollup
) {
  // 远端确认期间不持有主库收发互斥锁。真正接纳时再次检查快照仍适用。
  let takeRestored: (() => Pick<ReplicaObjectProvider, "get"> | undefined) | undefined;
  if (!rollup.confirmRemote) throw new Error("REPLICA_ROLLUP_INVALID: 缺少远端核验");
  const reuse = restored && restored.id === rollup.id && restored.current() ? restored : undefined;
  const confirm = reuse?.beginAdoption?.();
  let bytes = 0;
  const remote = rollup.confirmRemote(
    check ?? (() => undefined),
    !!reuse,
    confirm &&
      (async (name, part) => {
        if (!(await confirm(name, part))) return false;
        bytes += part.bytes;
        return true;
      })
  );
  let step = await remote.next();
  while (!step.done) step = await remote.next();
  const pages = step.value;
  if (reuse)
    takeRestored = () => {
      if (!reuse.current()) return;
      reuse.reused(pages, bytes);
      return reuse.provider;
    };
  const scan = receivePages(endpoint, rollup, schemaRevision, check, undefined, takeRestored);
  for (;;) {
    const step = exclusive ? await exclusive(() => scan.next()) : await scan.next();
    if (step.done) return step.value;
  }
}

export type RollupStep = void | "events" | "intake" | "verify";

interface IncrementalReceive {
  coverageTarget?: string;
  reportCoverage?(stats: {
    reason: string;
    frames: number;
    reused: number;
    reusedBytes: number;
    pageBytes: number;
    indexBytes: number;
    missing: number;
  }): void;
  provider: ReplicaObjectProvider;
  progress: ReplicaProgressListener;
  confirm?: (name: string, bytes: Uint8Array) => Promise<boolean>;
}

/** 既有设备只补齐原包；当前SQL、原基线、本机执行身份和未确认队列继续原地保留。 */
export function receiveReplicaRollupPages(
  endpoint: ReplicaEndpoint & ReplicaRollupEndpoint,
  rollup: VerifiedReplicaRollup,
  schemaRevision: number,
  check?: () => void,
  incremental?: IncrementalReceive,
  reconcile?: () => Promise<void>
) {
  return receivePages(
    endpoint,
    rollup,
    schemaRevision,
    check,
    incremental,
    undefined,
    true,
    reconcile
  );
}

async function* receivePages(
  endpoint: ReplicaEndpoint & ReplicaRollupEndpoint,
  rollup: VerifiedReplicaRollup,
  schemaRevision: number,
  check?: () => void,
  incremental?: IncrementalReceive,
  takeRestored?: () => Pick<ReplicaObjectProvider, "get"> | undefined,
  confirmRemote = false,
  reconcile?: () => Promise<void>
): AsyncGenerator<RollupStep, { witness: ReplicaRollupWitness; adopted: boolean }> {
  const { manifest } = rollup;
  const witness = { id: rollup.id, manifest: canonicalJson(manifest) };
  const historical = endpoint.compatibleReadEpochs?.includes(manifest.protocolEpoch);
  if (
    manifest.source !== endpoint.configuration.source ||
    manifest.epoch !== endpoint.configuration.epoch ||
    (manifest.protocolEpoch !== endpoint.protocolEpoch && !historical) ||
    manifest.schemaRevision > schemaRevision
  )
    throw new Error("REPLICA_ROLLUP_INVALID: 滚动接纳范围不符");
  const baseline = await (endpoint.publicationCheckpointSource?.() ?? endpoint.checkpointSource());
  if (
    canonicalJson(manifest.original) !==
    canonicalJson({
      ...readReplicaCheckpointIdentity(encodeUtf8(canonicalJson(baseline.header))),
      rows: [],
    })
  )
    throw new Error("REPLICA_ROLLUP_INVALID: 原基线不符");
  const parts = manifest.parts.filter(part => part.kind === "frames");
  const total = parts.length;
  let completed = 0;
  const report = downloadProgress(parts, progress =>
    incremental?.progress({ ...progress, stage: "verifying-rollup" })
  );
  const sameProfile = !historical && manifest.current.profile === endpoint.profile.hash;
  const fast = sameProfile && incremental;
  if (incremental) yield fast && endpoint.receiveBatch ? "intake" : "events";
  report();
  // 已接纳但缺索引时只核对原包页。分叉补齐与维护核验仍须读取完整材料。
  const receipt =
    incremental && manifest.protocolEpoch === endpoint.protocolEpoch
      ? await endpoint.rollupReceipt()
      : undefined;
  if (receipt?.id === witness.id && receipt.manifest === witness.manifest) {
    const local = localFrameReader(endpoint, parts, check);
    for await (const { part, bytes } of rollup.parts("frames", { check, local })) {
      check?.();
      await endpoint.indexRollupPart({ witness, part, bytes });
      report(part);
      if (++completed < total) yield;
    }
    check?.();
    return { witness, adopted: true };
  }
  if (!endpoint.acceptSchema) throw new Error("REPLICA_PROTOCOL_EPOCH_INVALID");
  const objects =
    endpoint.readFieldObject && endpoint.writeFieldObject
      ? (endpoint as ReplicaEndpoint & ReplicaFieldObjects)
      : undefined;
  const local = sameProfile ? takeRestored?.() : undefined;
  const fieldProvider = fast ? fast.provider : local;
  if (fieldProvider) {
    for (const hash of manifest.fieldRoots ?? []) {
      check?.();
      if (!objects) throw new Error("REPLICA_FIELD_SCOPE_INVALID");
      await receiveReplicaFieldClosure(
        fieldProvider,
        libraryObjectRoot(manifest.source, manifest.epoch),
        objects,
        hash,
        manifest.protocolEpoch
      );
      yield;
    }
  } else if (rollup.fields) {
    if (!objects) throw new Error("REPLICA_FIELD_SCOPE_INVALID");
    for (const kind of ["current", "origins"] as const)
      for await (const { part, bytes } of rollup.parts(kind, { check })) {
        for (const item of readReplicaRollupPage(bytes, part)) {
          check?.();
          await rollup.fields(item, kind, objects);
        }
        yield;
      }
  }
  const acceptSchema = endpoint.acceptSchema.bind(endpoint);
  async function* readSchemas() {
    for await (const { part, bytes } of rollup.parts("metadata", { check })) {
      check?.();
      for (const item of readReplicaRollupPage(bytes, part)) {
        await rollup.fields?.(item, "metadata", objects);
        const announcement = schema(item);
        if (announcement) await acceptSchema(announcement);
      }
      yield;
    }
  }
  // 同一份快照导出的规则登记已在隔离库逐项核验，原包仍须在主库补齐并建立索引。
  let schemasRead = !fast && !local;
  if (schemasRead) yield* readSchemas();
  const coverageTarget = fast && fast.coverageTarget;
  const indexLength = parts.reduce((sum, part) => sum + part.items * 32, 0);
  let index: Uint8Array | undefined;
  let indexFallback = "frame-index-skipped";
  if (
    fast &&
    coverageTarget &&
    endpoint.rebuildRollupPage &&
    indexLength > 0 &&
    indexLength <= frameIndexLimit &&
    witness.manifest.length <= 128 * 1024
  ) {
    try {
      index = await fast.provider.get(frameIndexName(manifest, rollup.id));
      indexFallback = index ? "frame-index-invalid" : "frame-index-missing";
    } catch (error) {
      frameIndexUnavailable(error);
      indexFallback = "frame-index-unavailable";
    }
  }
  check?.();
  const indexed = index && index.length === indexLength ? index : undefined;
  let verifiedIndex = indexed !== undefined,
    checkedOffset = 0;
  const reusedParts = new Set<string>();
  let offset = 0,
    missing = 0,
    reused = 0,
    reusedBytes = 0;
  const confirm = fast && fast.confirm;
  const candidate = confirm ? localFrameReader(endpoint, parts, check) : undefined;
  const options = {
    check,
    local: indexed
      ? async (part: ReplicaRollupPart) => {
          const hashes = indexed.slice(offset, offset + 32 * part.items);
          offset += hashes.length;
          const bytes = await endpoint.rebuildRollupPage?.({ part, hashes });
          if (bytes) {
            reusedParts.add(part.hash);
            reused += part.items;
            reusedBytes += bytes.length;
          }
          return bytes;
        }
      : confirm && candidate
        ? async (part: ReplicaRollupPart) => {
            const bytes = await candidate(part);
            const name = replicaRollupObjectRoot(manifest) + "parts/" + part.hash + ".bin";
            if (bytes && (await confirm(name, bytes))) return bytes;
          }
        : undefined,
  };
  for await (const { part, bytes } of rollup.parts("frames", options)) {
    const page = readReplicaRollupPage(bytes, part);
    const encodings = page.map(bytesHash);
    if (indexed && verifiedIndex) {
      for (const hash of encodings) {
        if (
          Buffer.from(indexed.subarray(checkedOffset, checkedOffset + 32)).toString("hex") !== hash
        ) {
          verifiedIndex = false;
          break;
        }
        checkedOffset += 32;
      }
    }
    const known = new Set(await endpoint.knownEncodings(encodings));
    missing += page.length - known.size;
    check?.();
    const pending: Uint8Array[] = [];
    let size = 0,
      epoch = manifest.protocolEpoch;
    const flush = async () => {
      if (!pending.length) return;
      check?.();
      const first = pending[0];
      if (!first) throw new Error("REPLICA_ROLLUP_INVALID");
      const results =
        pending.length > 1 && endpoint.receiveBatch
          ? await endpoint.receiveBatch(pending, epoch)
          : [await endpoint.receive(first, epoch)];
      check?.();
      if (results.length !== pending.length || results.some(result => result !== "known"))
        throw new Error("REPLICA_ROLLUP_INVALID: 原包未被接纳，原材料保留");
      pending.length = 0;
      size = 0;
    };
    for (const [position, frame] of page.entries()) {
      check?.();
      await rollup.fields?.(frame, "frames", objects);
      if (known.has(encodings[position])) continue;
      if (!schemasRead) {
        const input = readObject(JSON.parse(decodeUtf8(frame)));
        const body = input.kind === "publication" ? readObject(input.event) : input;
        if (body.profile !== endpoint.profile.hash) {
          await flush();
          yield* readSchemas();
          schemasRead = true;
        }
      }
      const nextEpoch = (await rollup.frameProtocolEpoch?.(frame)) ?? manifest.protocolEpoch;
      if (epoch !== nextEpoch || size + frame.length > intakeBytes) await flush();
      epoch = nextEpoch;
      pending.push(frame);
      size += frame.length;
      if (!fast || !endpoint.receiveBatch || pending.length >= intakeLimit || size >= intakeBytes)
        await flush();
    }
    await flush();
    check?.();
    await endpoint.indexRollupPart({ witness, part, bytes });
    completed++;
    report(part);
    if (completed < total) yield;
  }
  if (fast && endpoint.receiveBatch) yield "verify";
  if (fast && coverageTarget)
    fast.reportCoverage?.({
      reason: verifiedIndex ? "frame-index-verified" : indexFallback,
      frames: indexLength / 32,
      reused: verifiedIndex ? reused : 0,
      reusedBytes: verifiedIndex ? reusedBytes : 0,
      pageBytes: manifest.parts.reduce((sum, part) => sum + part.bytes, 0),
      indexBytes: index?.length ?? 0,
      missing,
    });
  if (confirmRemote && sameProfile && !verifiedIndex) {
    // 后续才发现索引不符时，先补查所有仅在本机核验的原包页。完整回执不能依赖本机副本。
    if (reusedParts.size) {
      const remote = rollup.parts("frames", { check, only: reusedParts })[Symbol.asyncIterator]();
      while (!(await remote.next()).done) yield;
    }
    if (!rollup.confirmRemote) throw new Error("REPLICA_ROLLUP_INVALID: 缺少远端核验");
    yield* rollup.confirmRemote(
      check ?? (() => undefined),
      !!fast,
      // 旧规则原件已从同一清单和当前提供方完整读取，仍需核对其他分区和全部大字段。
      fast && schemasRead ? async (_name, part) => part.kind === "metadata" : undefined,
      fast ? objects : undefined
    );
  }
  check?.();
  incremental?.progress({ stage: "applying" });
  if (reconcile) await reconcile();
  else if (endpoint.reconcileRemote) await endpoint.reconcileRemote({ retryFailed: true });
  else await endpoint.reconcile();
  check?.();
  if (!historical && manifest.current.profile === endpoint.profile.hash) {
    try {
      await endpoint.preparePeerHorizon?.();
      check?.();
      await endpoint.adoptRollup({
        witness,
        schemaRevision,
        ...(verifiedIndex && coverageTarget ? { coverageTarget } : {}),
      });
      return { witness, adopted: true };
    } catch (error) {
      if (
        !(error instanceof Error) ||
        (!error.message.startsWith("REPLICA_ROLLUP_WAITING") &&
          !error.message.startsWith("REPLICA_PLAN_STALE"))
      )
        throw error;
    }
  }
  return { witness, adopted: false };
}

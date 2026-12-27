import { downloadProgress, type ReplicaProgressListener } from "./progress";
import type { ReplicaCheckpointSource, ReplicationProfile } from "@tau/db-schema/replication";
import {
  canonicalJson,
  decodeReplicaCheckpoint,
  readLogicalRows,
  readObject,
  readReplicaCheckpointIdentity,
} from "@tau/db-schema/replication";
import { Buffer, decodeUtf8, encodeUtf8 } from "./bytes";
import { createHash } from "./crypto";
import { decodeStoredPayload, encodeStoredPayload } from "./stored-payload";
import { deflateReplicaFields, replicaFieldChunkBytes, replicaFieldRoots } from "./large-field";
import {
  publishReplicaCheckpointRow,
  receiveReplicaCheckpointRow,
  ReplicaFieldWaiting,
  verifyReplicaFieldClosure,
} from "./large-field-transport";
import { libraryObjectRoot, replicaObjectExists, schemaHistoryObjectName } from "./objects";
import { replicaReadProtocolEpochs } from "./protocol-epochs";
import type { ReplicaRegistration } from "./registration";
import { decodeReplicaSchemaHistory, type ReplicaSchemaStep } from "./schema-history";
import type { ReplicaObjectProvider } from "./transport";

export type ReplicaJoinOrigin = Pick<
  ReplicaRegistration,
  | "sourceId"
  | "epoch"
  | "profileHash"
  | "schemaRevision"
  | "dataScope"
  | "schemaHistory"
  | "archive"
>;

export function replicaCheckpointPrefix(
  libraryRoot: string,
  scope: { schemaRevision: number; profile: string },
  protocolEpoch = 1
) {
  return `${libraryRoot}data/epoch-${protocolEpoch}/checkpoints/${scope.schemaRevision}/${scope.profile}/`;
}

export async function readReplicaJoinHistory(
  provider: Pick<ReplicaObjectProvider, "get">,
  origin: ReplicaJoinOrigin,
  current: ReplicationProfile,
  schemaRevision: number
) {
  const scope = origin.dataScope ?? {
    schemaRevision: origin.schemaRevision,
    profile: origin.profileHash,
  };
  let profileHistory: readonly ReplicaSchemaStep[];
  if (origin.schemaHistory) {
    const bytes = await provider.get(
      schemaHistoryObjectName(origin.sourceId, origin.epoch, origin.schemaHistory)
    );
    if (!bytes) throw new Error("REPLICA_SCHEMA_HISTORY_MISSING: 配对规则见证尚未到齐，原候选保留");
    profileHistory = decodeReplicaSchemaHistory(bytes, origin.schemaHistory, {
      source: origin.sourceId,
      epoch: origin.epoch,
      origin: scope,
      target: { schemaRevision: origin.schemaRevision, profile: origin.profileHash },
    }).steps;
    const last = profileHistory.at(-1);
    if (!last || last.schemaRevision > schemaRevision)
      throw new Error("REPLICA_PROFILE_CHANGED: 配对结构比当前软件更新");
    if (last.profile.hash !== current.hash) {
      if (last.schemaRevision >= schemaRevision)
        throw new Error("REPLICA_PROFILE_CHANGED: 当前结构与配对不符");
      profileHistory = [...profileHistory, { schemaRevision, profile: current }];
    }
  } else {
    if (
      scope.profile !== current.hash ||
      origin.profileHash !== current.hash ||
      origin.schemaRevision > schemaRevision
    )
      throw new Error("REPLICA_SCHEMA_HISTORY_MISSING: 旧配对缺少原规则见证，原请求与候选保留");
    profileHistory = [{ schemaRevision: scope.schemaRevision, profile: current }];
  }
  const first = profileHistory[0];
  if (!first || first.profile.hash !== scope.profile)
    throw new Error("REPLICA_SCHEMA_HISTORY_INVALID: 原基线规则不符");
  return { first, scope, profileHistory };
}

export async function readReplicaJoinCheckpoint(
  provider: Pick<ReplicaObjectProvider, "get">,
  origin: ReplicaJoinOrigin,
  current: ReplicationProfile,
  schemaRevision: number,
  protocolEpoch = 1,
  compatibleReadEpochs: readonly number[] = [],
  onProgress?: ReplicaProgressListener
): Promise<ReplicaCheckpointSource> {
  const { first, scope, profileHistory } = await readReplicaJoinHistory(
    provider,
    origin,
    current,
    schemaRevision
  );
  const libraryRoot = libraryObjectRoot(origin.sourceId, origin.epoch);
  const epochs = [...replicaReadProtocolEpochs(protocolEpoch, compatibleReadEpochs)].reverse();
  let prefix: string | undefined;
  for (const epoch of epochs) {
    const candidate = replicaCheckpointPrefix(libraryRoot, scope, epoch);
    if (await provider.get(`${candidate}checkpoint.json`)) {
      prefix = candidate;
      break;
    }
  }
  if (!prefix) throw new Error("检查点清单缺失，原材料保留");
  const checkpoint = await readReplicaCheckpoint(
    provider,
    prefix,
    first.profile,
    libraryRoot,
    onProgress
  );
  if (checkpoint.header.source !== origin.sourceId || checkpoint.header.epoch !== origin.epoch)
    throw new Error("REPLICA_SCHEMA_HISTORY_INVALID: 原基线不属于配对资料库");
  return { ...checkpoint, profileHistory };
}

const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_PART_BYTES = 16 * 1024 * 1024;
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const encode = (value: unknown) => encodeUtf8(canonicalJson(value));
type Part = { hash: string; rows: number; bytes: number; rawBytes: number };

export interface ReplicaCheckpointPublicationReceipt {
  readonly version: 1;
  readonly prefixHash: string;
  readonly headerHash: string;
  readonly rowCount: number;
  readonly manifestHash: string;
}
export function readReplicaCheckpointPublicationReceipt(
  value: unknown
): ReplicaCheckpointPublicationReceipt | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  if (
    record.version !== 1 ||
    ![record.prefixHash, record.headerHash, record.manifestHash].every(
      hash => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash)
    ) ||
    typeof record.rowCount !== "number" ||
    !Number.isSafeInteger(record.rowCount) ||
    record.rowCount < 0
  )
    return;
  return {
    version: 1,
    prefixHash: record.prefixHash as string,
    headerHash: record.headerHash as string,
    rowCount: record.rowCount,
    manifestHash: record.manifestHash as string,
  };
}
export function replicaCheckpointReceiptMatchesSource(
  receipt: ReplicaCheckpointPublicationReceipt,
  source: Pick<ReplicaCheckpointSource, "header" | "rowCount">
): boolean {
  return receipt.headerHash === hash(encode(source.header)) && receipt.rowCount === source.rowCount;
}

export async function reuseReplicaCheckpointPublication(
  provider: ReplicaObjectProvider,
  prefix: string,
  source: Pick<ReplicaCheckpointSource, "header" | "rowCount">,
  input: ReplicaCheckpointPublicationReceipt,
  check: () => void = () => undefined,
  fieldLibraryRoot?: string,
  listParts?: (prefix: string) => Promise<readonly string[]>,
  onAnchor?: () => Promise<void>
): Promise<boolean> {
  if (source.header.rows.length || !Number.isSafeInteger(source.rowCount) || source.rowCount < 0)
    throw new Error("检查点发布头无效");
  const receipt = readReplicaCheckpointPublicationReceipt(input);
  if (
    !receipt ||
    receipt.prefixHash !== hash(encodeUtf8(prefix)) ||
    !replicaCheckpointReceiptMatchesSource(receipt, source)
  )
    return false;
  check();
  const bytes = await provider.get(`${prefix}checkpoint.json`);
  check();
  if (!bytes) return false;
  const manifest = readManifest(bytes);
  if (
    hash(bytes) !== receipt.manifestHash ||
    canonicalJson(manifest.header) !== canonicalJson(source.header) ||
    manifest.rowCount !== source.rowCount
  )
    throw new Error("不可变检查点发布回执与原清单冲突，原材料保留");
  // 只有本机回执与远端清单完全相符，才允许已有库提前接收独立增量。
  await onAnchor?.();
  check();
  const partRoot = `${prefix}checkpoint-parts/`;
  const listing = manifest.parts.length
    ? await (listParts ? listParts(partRoot) : provider.listAll?.(partRoot))
    : [];
  check();
  if (listing) {
    const names = new Set(listing.filter(name => name.startsWith(partRoot)));
    if (manifest.parts.some(part => !names.has(`${partRoot}${part.hash}.bin`))) return false;
  } else {
    for (let offset = 0; offset < manifest.parts.length; offset += 4) {
      check();
      const present = await Promise.all(
        manifest.parts
          .slice(offset, offset + 4)
          .map(part => replicaObjectExists(provider, `${partRoot}${part.hash}.bin`))
      );
      check();
      if (present.some(value => !value)) return false;
    }
  }
  if (manifest.fieldRoots.length && !fieldLibraryRoot)
    throw new Error("REPLICA_FIELD_SCOPE_INVALID");
  for (let offset = 0; offset < manifest.fieldRoots.length; offset += 4) {
    await onAnchor?.();
    check();
    const results = await Promise.allSettled(
      manifest.fieldRoots
        .slice(offset, offset + 4)
        .map(root =>
          verifyReplicaFieldClosure(
            provider,
            fieldLibraryRoot!,
            root,
            checkpointProtocolEpoch(prefix)
          )
        )
    );
    check();
    for (const result of results)
      if (result.status === "rejected" && !(result.reason instanceof ReplicaFieldWaiting))
        throw result.reason;
    if (results.some(result => result.status === "rejected")) return false;
  }
  const confirmed = await provider.get(`${prefix}checkpoint.json`);
  check();
  if (!confirmed) return false;
  if (confirmed.length !== bytes.length || hash(confirmed) !== receipt.manifestHash)
    throw new Error("不可变检查点发布回执与原清单冲突，原材料保留");
  return true;
}

export async function readReplicaCheckpointHeader(
  provider: Pick<ReplicaObjectProvider, "get">,
  prefix: string
) {
  const bytes = await provider.get(`${prefix}checkpoint.json`);
  if (!bytes) throw new Error("检查点清单缺失，原材料保留");
  const manifest = readManifest(bytes),
    header = { ...readReplicaCheckpointIdentity(encode(manifest.header)), rows: [] };
  if (canonicalJson(header) !== canonicalJson(manifest.header)) throw new Error("检查点清单头无效");
  return { header, rowCount: manifest.rowCount, parts: manifest.parts };
}

export async function readReplicaCheckpointPartNames(
  provider: Pick<ReplicaObjectProvider, "get">,
  prefix: string,
  header: ReplicaCheckpointSource["header"],
  rowCount: number
): Promise<readonly string[]> {
  const bytes = await provider.get(`${prefix}checkpoint.json`);
  if (!bytes) throw new Error("检查点身份锚点缺失，原材料保留");
  const manifest = readManifest(bytes);
  if (canonicalJson(manifest.header) !== canonicalJson(header) || manifest.rowCount !== rowCount)
    throw new Error("REPLICA_ROLLUP_INVALID: 原基线分片范围不符");
  return manifest.parts.map(part => `${prefix}checkpoint-parts/${part.hash}.bin`);
}

function readManifest(bytes: Uint8Array) {
  if (bytes.length > MAX_MANIFEST_BYTES) throw new Error("检查点清单超出接纳预算");
  const value = readObject(JSON.parse(decodeUtf8(bytes)));
  if (value.format !== "checkpoint-pages-zlib-v1") throw new Error("检查点格式不兼容，请升级软件");
  if (
    typeof value.rowCount !== "number" ||
    !Number.isSafeInteger(value.rowCount) ||
    value.rowCount < 0 ||
    !Array.isArray(value.parts)
  )
    throw new Error("检查点清单头无效");
  const parts: Part[] = value.parts.map(input => {
    const part = readObject(input);
    if (
      typeof part.hash !== "string" ||
      !/^[a-f0-9]{64}$/.test(part.hash) ||
      typeof part.rows !== "number" ||
      !Number.isSafeInteger(part.rows) ||
      part.rows < 1 ||
      part.rows > 1000 ||
      typeof part.bytes !== "number" ||
      !Number.isSafeInteger(part.bytes) ||
      part.bytes < 1 ||
      typeof part.rawBytes !== "number" ||
      !Number.isSafeInteger(part.rawBytes) ||
      part.bytes > part.rawBytes ||
      part.rawBytes > MAX_PART_BYTES
    )
      throw new Error("检查点分页描述无效");
    return { hash: part.hash, rows: part.rows, bytes: part.bytes, rawBytes: part.rawBytes };
  });
  if (
    new Set(parts.map(part => part.hash)).size !== parts.length ||
    parts.reduce((count, part) => count + part.rows, 0) !== value.rowCount
  )
    throw new Error("检查点分页重复或行数不一致");
  const fieldRoots = value.fieldRoots === undefined ? [] : value.fieldRoots;
  if (
    !Array.isArray(fieldRoots) ||
    fieldRoots.some(
      (r, i) =>
        typeof r !== "string" || !/^[a-f0-9]{64}$/.test(r) || (i > 0 && r <= fieldRoots[i - 1])
    )
  )
    throw new Error("REPLICA_FIELD_INVALID");
  return {
    header: value.header,
    rowCount: value.rowCount,
    parts,
    fieldRoots: fieldRoots as string[],
  };
}

export interface CheckpointPartInput {
  readonly fragments: readonly Uint8Array[];
  readonly length: number;
}

export interface EncodedCheckpointPart {
  readonly bytes: Uint8Array;
  readonly digest: string;
}

export type CheckpointPartEncoder = (
  input: CheckpointPartInput,
  signal: AbortSignal
) => Promise<EncodedCheckpointPart>;

// 同一原基线在不同主机上续传时必须产生逐字节相同的不可变分片。
export function encodeCheckpointPart({
  fragments,
  length,
}: CheckpointPartInput): EncodedCheckpointPart {
  const raw = Buffer.concat([Buffer.from("["), ...fragments, Buffer.from("]")], length);
  const compressed = encodeStoredPayload(raw, length);
  const bytes = compressed.length < length ? compressed : raw;
  return { bytes, digest: hash(bytes) };
}

export async function publishReplicaCheckpoint(
  provider: ReplicaObjectProvider,
  prefix: string,
  source: ReplicaCheckpointSource,
  fieldLibraryRoot?: string,
  onProgress?: ReplicaProgressListener,
  background?: { encode: CheckpointPartEncoder; signal: AbortSignal }
): Promise<ReplicaCheckpointPublicationReceipt> {
  if (source.header.rows.length || !Number.isSafeInteger(source.rowCount) || source.rowCount < 0)
    throw new Error("检查点发布头无效");
  const existingBytes = await provider.get(`${prefix}checkpoint.json`);
  const existing = existingBytes && readManifest(existingBytes);
  if (
    existing &&
    (existing.rowCount !== source.rowCount ||
      canonicalJson(existing.header) !== canonicalJson(source.header))
  )
    throw new Error("不可变检查点清单与原基线冲突，原材料保留");
  const parts: Part[] = [];
  const fieldRoots = new Set<string>();
  let count = 0,
    fragments: Uint8Array[] = [],
    length = 2,
    partRows = 0,
    groupRows = 0;
  const knownBytes = existing?.parts.reduce((sum, part) => sum + part.bytes, 0);
  let bytesCompleted = 0,
    rowsCompleted = 0;
  const report = () =>
    onProgress?.({
      stage: "uploading-checkpoint",
      completed: parts.length,
      bytesCompleted,
      rowsCompleted,
      rowsTotal: source.rowCount,
      total: existing?.parts.length,
      bytesTotal: knownBytes,
      ...(rowsCompleted === source.rowCount
        ? { total: parts.length, bytesTotal: bytesCompleted }
        : {}),
    });
  report();
  const flush = async () => {
    if (!partRows) return;
    background?.signal.throwIfAborted();
    const input = { fragments, length };
    const { bytes, digest } =
      background && length >= 256 * 1024
        ? await background.encode(input, background.signal)
        : encodeCheckpointPart(input);
    background?.signal.throwIfAborted();
    const part = { hash: digest, rows: partRows, bytes: bytes.length, rawBytes: length };
    if (
      existing &&
      (!existing.parts[parts.length] ||
        canonicalJson(existing.parts[parts.length]) !== canonicalJson(part))
    )
      throw new Error("不可变检查点分页与原基线冲突，原材料保留");
    const name = `${prefix}checkpoint-parts/${digest}.bin`;
    if (!(await replicaObjectExists(provider, name))) {
      background?.signal.throwIfAborted();
      await provider.putImmutable(name, bytes);
    }
    background?.signal.throwIfAborted();
    parts.push(part);
    bytesCompleted += part.bytes;
    rowsCompleted += part.rows;
    report();
    fragments = [];
    length = 2;
    partRows = 0;
  };
  for await (const rows of source.pages) {
    background?.signal.throwIfAborted();
    if (!rows.length || rows.length > 1000) throw new Error("检查点发布分页无效");
    count += rows.length;
    if (count > source.rowCount) throw new Error("检查点发布行数超出声明");
    for (const row of rows) {
      const raw = encode(row);
      const bytes =
        fieldLibraryRoot && raw.length > replicaFieldChunkBytes
          ? await publishReplicaCheckpointRow(
              provider,
              fieldLibraryRoot,
              raw,
              checkpointProtocolEpoch(prefix)
            )
          : raw;
      if (bytes !== raw) for (const root of replicaFieldRoots(bytes)) fieldRoots.add(root);
      if (bytes.length + 2 > MAX_PART_BYTES) throw new Error("单条检查点记录超出接纳预算");
      if (partRows && length + 1 + bytes.length > MAX_PART_BYTES) await flush();
      if (partRows) {
        fragments.push(Buffer.from(","));
        length++;
      }
      fragments.push(bytes);
      length += bytes.length;
      partRows++;
      // 保持既有行边界，内部SQL分页变化不能改变同一检查点的不可变清单。
      if (++groupRows === 500) {
        await flush();
        groupRows = 0;
      }
    }
  }
  if (count !== source.rowCount) throw new Error("检查点发布分页不完整");
  await flush();
  background?.signal.throwIfAborted();
  const manifest = encode({
    format: "checkpoint-pages-zlib-v1",
    ...(fieldRoots.size ? { fieldRoots: [...fieldRoots].sort() } : {}),
    header: source.header,
    rowCount: source.rowCount,
    parts,
  });
  if (manifest.length > MAX_MANIFEST_BYTES) throw new Error("检查点清单超出接纳预算");
  if (existingBytes) {
    const confirmed = await provider.get(`${prefix}checkpoint.json`);
    if (
      !Buffer.from(existingBytes).equals(Buffer.from(manifest)) ||
      (confirmed && !Buffer.from(confirmed).equals(Buffer.from(manifest)))
    )
      throw new Error("不可变检查点清单内容冲突，原材料保留");
    background?.signal.throwIfAborted();
    if (!confirmed) await provider.putImmutable(`${prefix}checkpoint.json`, manifest);
  } else await provider.putImmutable(`${prefix}checkpoint.json`, manifest);
  const confirmed = await provider.get(`${prefix}checkpoint.json`);
  if (!confirmed || !Buffer.from(confirmed).equals(Buffer.from(manifest)))
    throw new Error("检查点发布清单尚未确认，原材料保留");
  return {
    version: 1,
    prefixHash: hash(encodeUtf8(prefix)),
    headerHash: hash(encode(source.header)),
    rowCount: source.rowCount,
    manifestHash: hash(manifest),
  };
}

// 只信任本进程已遍历到末尾的下载流，外部清单不能自带发布回执。
const downloaded = new WeakMap<
  ReplicaCheckpointSource["pages"],
  ReplicaCheckpointPublicationReceipt
>();

export function takeDownloadedCheckpointReceipt(source: ReplicaCheckpointSource) {
  const receipt = downloaded.get(source.pages);
  downloaded.delete(source.pages);
  return receipt && replicaCheckpointReceiptMatchesSource(receipt, source) ? receipt : undefined;
}

export async function readReplicaCheckpoint(
  provider: Pick<ReplicaObjectProvider, "get">,
  prefix: string,
  profile: ReplicationProfile,
  fieldLibraryRoot?: string,
  onProgress?: ReplicaProgressListener
): Promise<ReplicaCheckpointSource> {
  const bytes = await provider.get(`${prefix}checkpoint.json`);
  if (!bytes) throw new Error("检查点清单缺失或超出预算");
  const value = readManifest(bytes);
  const header = decodeReplicaCheckpoint(encode(value.header), profile);
  if (header.rows.length) throw new Error("检查点清单头无效");
  const parts = value.parts;
  if (value.fieldRoots.length && !fieldLibraryRoot) throw new Error("REPLICA_FIELD_SCOPE_INVALID");
  const manifestHash = hash(bytes);
  const headerHash = hash(encode(value.header));
  async function* readPages() {
    const report = downloadProgress(parts, onProgress);
    report();
    const declared = new Set(value.fieldRoots),
      seen = new Set<string>();
    for (const part of parts) {
      const bytes = await provider.get(`${prefix}checkpoint-parts/${part.hash}.bin`);
      if (!bytes || bytes.length !== part.bytes || hash(bytes) !== part.hash)
        throw new Error("检查点分页校验失败，已接纳数据保持可恢复");
      const raw =
        part.bytes === part.rawBytes
          ? { bytes, logicalByteLength: bytes.length }
          : decodeStoredPayload(bytes, () => undefined, part.rawBytes);
      if (!raw || raw.bytes.length !== part.rawBytes || raw.logicalByteLength !== part.rawBytes)
        throw new Error("检查点分页展开长度不符，已接纳数据保持可恢复");
      const input: unknown = JSON.parse(decodeUtf8(raw.bytes));
      if (!Array.isArray(input) || input.length !== part.rows)
        throw new Error("检查点分页行数不匹配");
      report(part);
      if (!fieldLibraryRoot) {
        yield readLogicalRows(input, profile);
        continue;
      }
      let pending: unknown[] = [];
      for (const row of input) {
        const raw = encode(row);
        if (
          raw.length > replicaFieldChunkBytes &&
          deflateReplicaFields(raw, () => undefined) !== raw
        )
          throw new Error("REPLICA_FIELD_INVALID: 新基线不能内联大字段");
        const roots = replicaFieldRoots(raw);
        for (const root of roots) {
          if (!declared.has(root)) throw new Error("REPLICA_FIELD_INVALID");
          seen.add(root);
        }
        if (!roots.length) {
          pending.push(row);
          continue;
        }
        if (pending.length) {
          yield readLogicalRows(pending, profile);
          pending = [];
        }
        const restored = await receiveReplicaCheckpointRow(
          provider,
          fieldLibraryRoot,
          raw,
          checkpointProtocolEpoch(prefix)
        );
        yield readLogicalRows([JSON.parse(decodeUtf8(restored))], profile);
      }
      if (pending.length) yield readLogicalRows(pending, profile);
    }
    if (seen.size !== declared.size) throw new Error("REPLICA_FIELD_INVALID");
    downloaded.set(pages, {
      version: 1,
      prefixHash: hash(encodeUtf8(prefix)),
      headerHash,
      rowCount: value.rowCount,
      manifestHash,
    });
  }
  const pages = readPages();
  return { header, rowCount: value.rowCount, pages };
}

function checkpointProtocolEpoch(prefix: string): number {
  return Number(/\/data\/epoch-([1-9][0-9]*)\//.exec(prefix)?.[1] ?? 1);
}

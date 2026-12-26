import { downloadProgress, type ReplicaProgressListener } from "./progress";
import {
  assertCounter,
  canonicalJson,
  readObject,
  readReplicaAppliedVector,
  readReplicaCheckpointIdentity,
  readText,
  type ReplicaCheckpoint,
} from "@tau/db-schema/replication";
import * as encoding from "lib0/encoding";
import { Buffer, decodeUtf8, encodeUtf8, isReplicaBytes } from "./bytes";
import {
  publishReplicaFieldClosure,
  receiveReplicaFieldClosure,
  replicaFieldObjectName,
  replicaTransferFieldRoots,
  verifyReplicaFieldClosure,
  type ReplicaFieldObjects,
} from "./large-field-transport";
import { bytesHash, libraryObjectRoot, ReplicaProviderSessionChanged } from "./objects";
import { replicaHttpFailure } from "./schedule";
import { rollupIndexLimit, type PlannedRollupPage, type PageSource } from "./rollup-pages";
import { decodeStoredPayload, encodeStoredPayload } from "./stored-payload";
import { decodeStoredNativeValues, StoredValueReader } from "./stored-values";
import type { ReplicaObjectProvider } from "./transport";
export type { ReplicaFieldObjects } from "./large-field-transport";
const MANIFEST_BYTES = 4 * 1024 * 1024;
const TRANSFER_PAGES = 4;
const TRANSFER_BYTES = 8 * 1024 * 1024;
const PAGE_BYTES = 65 * 1024 * 1024;
const WIRE_PAGE_BYTES = 128 * 1024 * 1024;
export const REPLICA_ROLLUP_SECTIONS = [
  "anchor",
  "profiles",
  "current",
  "origins",
  "metadata",
  "frames",
] as const;
const kinds = REPLICA_ROLLUP_SECTIONS;
export type ReplicaRollupSection = (typeof kinds)[number];
export interface ReplicaRollupPart {
  readonly kind: ReplicaRollupSection;
  readonly hash: string;
  readonly items: number;
  readonly rawBytes: number;
  readonly bytes: number;
}
export interface ReplicaRollupHeader {
  readonly format: "tau-replica-rollup";
  readonly version: 1;
  readonly protocolEpoch: number;
  readonly source: string;
  readonly epoch: string;
  readonly schemaRevision: number;
  readonly original: ReplicaCheckpoint;
  readonly current: ReplicaCheckpoint;
  readonly baselineRowCount: number;
  readonly currentRowCount: number;
  readonly profiles: readonly string[];
  readonly covered: Readonly<Record<string, string>>;
  readonly clock: string;
}
export interface ReplicaRollupManifest extends ReplicaRollupHeader {
  readonly fieldRoots?: readonly string[];
  readonly parts: readonly ReplicaRollupPart[];
}
export interface ReplicaRollupSource<Page = readonly Uint8Array[]> {
  readonly fieldObjects?: Pick<ReplicaFieldObjects, "readFieldObject">;
  useFixedPages?(): void;
  close?(): void | Promise<void>;
  readonly header: ReplicaRollupHeader;
  pages(kind: ReplicaRollupSection): AsyncIterable<Page>;
  check(): void;
}
export type ConfirmRollupPart = (name: string, part: ReplicaRollupPart) => Promise<boolean>;

export interface VerifiedReplicaRollup {
  /** 接纳时独立确认未读取的分区和全部大字段，已在本轮完整恢复的页无需重复解压。 */
  confirmRemote?(
    check: () => void,
    includeState: boolean,
    confirm?: ConfirmRollupPart,
    local?: Pick<ReplicaFieldObjects, "readFieldObject">
  ): AsyncGenerator<void, number>;
  fields?(item: Uint8Array, kind: ReplicaRollupSection, local?: ReplicaFieldObjects): Promise<void>;
  frameProtocolEpoch?(frame: Uint8Array): Promise<number>;
  readonly id: string;
  readonly manifest: ReplicaRollupManifest;
  parts(
    kind: ReplicaRollupSection,
    options?: {
      only?: ReadonlySet<string>;
      local?: (part: ReplicaRollupPart) => Promise<Uint8Array | undefined>;
      check?: () => void;
    }
  ): AsyncIterable<{
    readonly part: ReplicaRollupPart;
    readonly bytes: Uint8Array;
  }>;
  pages(kind: ReplicaRollupSection): AsyncIterable<readonly Uint8Array[]>;
}
const invalid = (): never => {
  throw new Error("REPLICA_ROLLUP_INVALID: 滚动材料不完整或已损坏，原输入保留");
};
const digest = (value: unknown): string => {
  const text = readText(value);
  if (!/^[a-f0-9]{64}$/.test(text)) return invalid();
  return text;
};
function count(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max)
    return invalid();
  return value;
}
function checkpoint(value: unknown): ReplicaCheckpoint {
  const input = readObject(value),
    bytes = encodeUtf8(canonicalJson(input));
  const header = { ...readReplicaCheckpointIdentity(bytes), rows: [] };
  if (
    !Array.isArray(input.rows) ||
    input.rows.length ||
    canonicalJson(header) !== canonicalJson(input)
  )
    return invalid();
  return header;
}
export function decodeReplicaRollupManifest(
  bytes: Uint8Array,
  expected: {
    id: string;
    source: string;
    epoch: string;
    protocolEpoch: number;
    compatibleReadEpochs?: readonly number[];
  }
): ReplicaRollupManifest {
  if (bytes.byteLength > MANIFEST_BYTES || bytesHash(bytes) !== expected.id) return invalid();
  const text = decodeUtf8(bytes),
    input = readObject(JSON.parse(text));
  if (
    input.format !== "tau-replica-rollup" ||
    input.version !== 1 ||
    input.source !== expected.source ||
    input.epoch !== expected.epoch ||
    (input.protocolEpoch !== expected.protocolEpoch &&
      !expected.compatibleReadEpochs?.includes(Number(input.protocolEpoch))) ||
    count(input.protocolEpoch) < 1 ||
    count(input.schemaRevision) < 1 ||
    !Array.isArray(input.profiles) ||
    !Array.isArray(input.parts)
  )
    return invalid();
  const original = checkpoint(input.original),
    current = checkpoint(input.current);
  const profiles = input.profiles.map(digest);
  if (
    profiles.length < 1 ||
    new Set(profiles).size !== profiles.length ||
    !profiles.includes(original.profile) ||
    profiles.at(-1) !== current.profile ||
    original.id !== current.id ||
    [original, current].some(
      header => header.source !== expected.source || header.epoch !== expected.epoch
    )
  )
    return invalid();
  assertCounter(input.clock, true);
  const parts: ReplicaRollupPart[] = input.parts.map(value => {
    const part = readObject(value);
    if (!kinds.includes(part.kind as ReplicaRollupSection)) return invalid();
    const result: ReplicaRollupPart = {
      kind: part.kind as ReplicaRollupSection,
      hash: digest(part.hash),
      items: count(part.items, 1000),
      rawBytes: count(part.rawBytes, PAGE_BYTES),
      bytes: count(part.bytes, WIRE_PAGE_BYTES),
    };
    if (
      !result.items ||
      !result.rawBytes ||
      !result.bytes ||
      canonicalJson(result) !== canonicalJson(part)
    )
      return invalid();
    return result;
  });
  if (new Set(parts.map(part => `${part.kind}:${part.hash}`)).size !== parts.length)
    return invalid();
  const declared = input.fieldRoots;
  if (
    declared !== undefined &&
    (!Array.isArray(declared) ||
      !declared.length ||
      declared.some((h, i) => digest(h) !== h || (i > 0 && h <= declared[i - 1])))
  )
    return invalid();
  const manifest: ReplicaRollupManifest = {
    format: "tau-replica-rollup",
    version: 1,
    protocolEpoch: count(input.protocolEpoch),
    source: expected.source,
    epoch: expected.epoch,
    schemaRevision: Number(input.schemaRevision),
    original,
    current,
    baselineRowCount: count(input.baselineRowCount),
    currentRowCount: count(input.currentRowCount),
    profiles,
    covered: readReplicaAppliedVector(input.covered),
    clock: input.clock as string,
    ...(declared ? { fieldRoots: declared as string[] } : {}),
    parts,
  };
  if (
    parts.filter(part => part.kind === "anchor").reduce((sum, part) => sum + part.items, 0) !== 1 ||
    parts.filter(part => part.kind === "current").reduce((sum, part) => sum + part.items, 0) !==
      manifest.currentRowCount ||
    parts.filter(part => part.kind === "profiles").reduce((sum, part) => sum + part.items, 0) !==
      profiles.length ||
    canonicalJson(manifest) !== text
  )
    return invalid();
  return manifest;
}
const root = (header: Pick<ReplicaRollupHeader, "source" | "epoch" | "protocolEpoch">) =>
  `${libraryObjectRoot(header.source, header.epoch)}data/epoch-${header.protocolEpoch}/rollups/`;
export const replicaRollupObjectRoot = root;

// 索引按清单中原包页的顺序平铺摘要。只能用它找候选，最终仍以清单的整页摘要为准。
export const frameIndexLimit = 4 * 1024 * 1024;
export const frameIndexName = (header: ReplicaRollupHeader, id: string) =>
  `${root(header)}frame-index/${digest(id)}.bin`;
// 索引是可再生的提示。取消、会话变更和服务端退避仍由外层同步轮次处理。
export function frameIndexUnavailable(error: unknown): undefined {
  let cause = error;
  for (let depth = 0; depth < 4 && cause; depth++) {
    const http = replicaHttpFailure(cause);
    const detail =
      typeof cause === "object"
        ? (cause as {
            name?: string;
            code?: string;
            status?: number;
            statusCode?: number;
            $metadata?: { httpStatusCode?: number };
            cause?: unknown;
          })
        : undefined;
    const status = Number(
      detail?.status ?? detail?.statusCode ?? detail?.$metadata?.httpStatusCode ?? http?.status
    );
    if (
      cause instanceof ReplicaProviderSessionChanged ||
      detail?.name === "AbortError" ||
      detail?.code === "ABORT_ERR" ||
      detail?.code === "ERR_CANCELED" ||
      http?.backoff ||
      status === 429 ||
      status === 503 ||
      status === 401
    )
      throw error;
    cause = detail?.cause;
  }
  return undefined;
}

async function put(provider: ReplicaObjectProvider, name: string, bytes: Uint8Array) {
  let saved = await provider.get(name);
  if (!saved) {
    await provider.putImmutable(name, bytes);
    saved = await provider.get(name);
  }
  if (!saved || saved.byteLength !== bytes.byteLength || bytesHash(saved) !== bytesHash(bytes))
    return invalid();
}
export function fieldPayload(item: Uint8Array, kind: ReplicaRollupSection) {
  if (kind === "frames" && item.byteLength > 16 * 1024 * 1024) return invalid();
  if (kind === "current" || kind === "frames") return item;
  if (kind === "origins") {
    const origin = readObject(JSON.parse(decodeUtf8(item)));
    return origin.baseline === null ? undefined : encodeUtf8(canonicalJson(origin.baseline));
  }
  if (kind === "metadata") {
    const [name, payload] = decodeStoredNativeValues(item);
    if (typeof name !== "string" || !isReplicaBytes(payload)) return invalid();
    const index = name === "replica_events" ? 4 : name === "replica_inbox" ? 1 : undefined;
    if (index !== undefined) {
      const raw = decodeStoredNativeValues(payload)[index];
      if (!isReplicaBytes(raw)) return invalid();
      return raw;
    }
  }
  return undefined;
}
export function encodeReplicaRollupPage(page: readonly Uint8Array[]) {
  const encoded = encoding.createEncoder();
  encoding.writeVarUint(encoded, page.length);
  for (const item of page) {
    if (!isReplicaBytes(item) || !item.byteLength) return invalid();
    encoding.writeVarUint8Array(encoded, item);
  }
  const raw = encoding.toUint8Array(encoded);
  if (raw.byteLength > PAGE_BYTES) throw new Error("REPLICA_ROLLUP_CAPACITY");
  const bytes = encodeStoredPayload(raw, raw.byteLength);
  if (bytes.byteLength > WIRE_PAGE_BYTES) throw new Error("REPLICA_ROLLUP_CAPACITY");
  return { raw, bytes };
}
type PublicationSource = ReplicaRollupSource<readonly Uint8Array[] | PlannedRollupPage>;

// 复用的行没有经过大字段拆分，缺片时按需从同一快照还原。
async function recoverField(source: PublicationSource, name: string) {
  const match = /\/fields\/(roots|pages|chunks)\/([0-9a-f]{64})\.bin$/.exec(name);
  if (!source.fieldObjects || !match) return;
  const [, kind, hash] = match;
  if (kind !== "roots" && kind !== "pages" && kind !== "chunks") return;
  const { source: library, epoch, protocolEpoch } = source.header;
  if (replicaFieldObjectName(libraryObjectRoot(library, epoch), kind, hash, protocolEpoch) !== name)
    return invalid();
  const read = () => source.fieldObjects?.readFieldObject(kind, hash);
  let local = await read();
  for (const section of ["current", "origins"] as const) {
    if (local) break;
    for await (const item of source.pages(section)) {
      if (!("materialize" in item) || !item.prior || !item.source.roots?.length) continue;
      if (kind === "roots" && !item.source.roots.includes(hash)) continue;
      item.materialize();
      local = await read();
      if (local) break;
    }
  }
  if (!local || bytesHash(local) !== hash) return invalid();
  return local;
}

type RollupReader = Pick<ReplicaObjectProvider, "get" | "prepareRollup" | "proveObjects">;

// 仅在隔离恢复读到缺失时尝试补齐。已有字节一律交给原校验流程，不覆盖坏页。
function recoveryReader(
  provider: ReplicaObjectProvider,
  source: PublicationSource,
  reused: Map<string, ReplicaRollupPart>
): RollupReader {
  return {
    prepareRollup: provider.prepareRollup?.bind(provider),
    async get(name) {
      const saved = await provider.get(name);
      if (saved !== undefined) return saved;
      source.check();
      const part = reused.get(name);
      let bytes: Uint8Array | undefined;
      if (part) {
        for await (const input of source.pages(part.kind)) {
          if (!("materialize" in input) || input.prior?.hash !== part.hash) continue;
          bytes = encodeReplicaRollupPage(input.materialize()).bytes;
          break;
        }
        if (!bytes || bytes.length !== part.bytes || bytesHash(bytes) !== part.hash)
          return invalid();
        reused.delete(name);
      } else {
        bytes = await recoverField(source, name);
        if (!bytes) return;
      }
      source.check();
      await provider.putImmutable(name, bytes);
      return provider.get(name);
    },
  };
}

/** 状态页与原始输入分别封口；来源变化时不发布可见清单，重复发布复用原字节。 */
export async function publishReplicaRollup(
  provider: ReplicaObjectProvider,
  source: PublicationSource,
  beforeSeal?: (rollup: VerifiedReplicaRollup) => Promise<void>,
  onProgress?: ReplicaProgressListener,
  report?: (index: string | undefined, reused: number) => void
): Promise<VerifiedReplicaRollup> {
  const overflow = new Error("REPLICA_ROLLUP_CAPACITY");
  const publish = async () => {
    source.check();
    if (source.header.protocolEpoch < 1) throw new Error("REPLICA_PROTOCOL_EPOCH_REQUIRED");
    const declared = new Set<string>();
    const prefix = root(source.header),
      parts: ReplicaRollupPart[] = [];
    const reused = new Map<string, ReplicaRollupPart>();
    const sources: PageSource[] = [];
    const batch = new Map<string, Uint8Array>();
    let frameIndex: Uint8Array[] | undefined = beforeSeal ? [] : undefined;
    let indexBytes = 0;
    const indexFrames = (page: readonly Uint8Array[]) => {
      if (!frameIndex) return;
      indexBytes += page.length * 32;
      if (indexBytes > frameIndexLimit) {
        frameIndex = undefined;
        return;
      }
      const hashes = Buffer.alloc(page.length * 32);
      for (const [i, frame] of page.entries())
        hashes.set(Buffer.from(bytesHash(frame), "hex"), i * 32);
      frameIndex.push(hashes);
    };
    let bytesCompleted = 0,
      pendingBytes = 0;
    const flush = async () => {
      if (!batch.size) return;
      source.check();
      // 任一页失败也要排空同批请求，清单始终按来源顺序封口。
      const results = await Promise.allSettled(
        [...batch].map(([hash, bytes]) => put(provider, `${prefix}parts/${hash}.bin`, bytes))
      );
      for (const result of results) if (result.status === "rejected") throw result.reason;
      source.check();
      batch.clear();
      pendingBytes = 0;
      onProgress?.({ stage: "publishing-rollup", completed: parts.length, bytesCompleted });
    };
    for (const kind of kinds)
      for await (const input of source.pages(kind)) {
        source.check();
        const plan = "materialize" in input ? input : undefined;

        if (plan?.prior) {
          if (!beforeSeal || plan.prior.kind !== kind) return invalid();
          sources.push(plan.source);
          const part = plan.prior;
          if (kind === "frames" && frameIndex) indexFrames(plan.materialize());
          parts.push(part);
          reused.set(`${prefix}parts/${part.hash}.bin`, part);
          for (const root of plan.source.roots ?? []) declared.add(root);
          bytesCompleted += part.bytes;
          if (parts.length * 170 > MANIFEST_BYTES) throw overflow;
          continue;
        }
        const page = "materialize" in input ? input.materialize() : input;
        if (!Array.isArray(page) || !page.length || page.length > 1000) return invalid();
        {
          const libraryRoot = libraryObjectRoot(source.header.source, source.header.epoch);
          const roots = new Set<string>();
          for (const item of page) {
            const payload = fieldPayload(item, kind);
            for (const hash of payload
              ? await replicaTransferFieldRoots(payload, hash =>
                  source.fieldObjects?.readFieldObject("roots", hash)
                )
              : []) {
              roots.add(hash);
              if (declared.has(hash)) continue;
              declared.add(hash);
              if (!source.fieldObjects) throw new Error("REPLICA_FIELD_SCOPE_INVALID");
              await publishReplicaFieldClosure(
                provider,
                libraryRoot,
                source.fieldObjects,
                hash,
                source.header.protocolEpoch
              );
            }
          }
          if (plan) sources.push(roots.size ? { ...plan.source, roots: [...roots] } : plan.source);
        }
        if (kind === "frames") indexFrames(page);
        const { raw, bytes } = encodeReplicaRollupPage(page);
        const hash = bytesHash(bytes);
        if (pendingBytes + bytes.byteLength > TRANSFER_BYTES) await flush();
        if (!batch.has(hash)) {
          batch.set(hash, bytes);
          pendingBytes += bytes.byteLength;
        }
        parts.push({
          kind,
          hash,
          items: page.length,
          rawBytes: raw.byteLength,
          bytes: bytes.byteLength,
        });
        bytesCompleted += bytes.byteLength;
        if (parts.length * 170 > MANIFEST_BYTES) throw overflow;
        if (batch.size >= TRANSFER_PAGES || pendingBytes >= TRANSFER_BYTES) await flush();
      }
    await flush();
    source.check();
    const bytes = encodeUtf8(
        canonicalJson({
          ...source.header,
          parts,
          ...(declared.size ? { fieldRoots: [...declared].sort() } : {}),
        })
      ),
      id = bytesHash(bytes);
    if (bytes.byteLength > MANIFEST_BYTES) throw overflow;
    const manifest = decodeReplicaRollupManifest(bytes, {
      id,
      source: source.header.source,
      epoch: source.header.epoch,
      protocolEpoch: source.header.protocolEpoch,
    });
    onProgress?.({
      stage: "publishing-rollup",
      completed: parts.length,
      total: parts.length,
      bytesCompleted,
      bytesTotal: bytesCompleted,
    });
    if (beforeSeal) {
      onProgress?.({ stage: "verifying-rollup" });
      const reader = reused.size ? recoveryReader(provider, source, reused) : provider;
      await beforeSeal(verified(reader, id, manifest));
    }
    source.check();
    if (frameIndex?.length) {
      await put(provider, frameIndexName(manifest, id), Buffer.concat(frameIndex)).catch(
        frameIndexUnavailable
      );
      source.check();
    }
    await put(provider, `${prefix}manifests/${id}.json`, bytes);
    if (report) {
      const index = sources.length === parts.length ? JSON.stringify(sources) : undefined;
      report(index && index.length <= rollupIndexLimit ? index : undefined, reused.size);
    }
    return verified(provider, id, manifest);
  };
  try {
    return await publish();
  } catch (error) {
    // 稳定切页可能增加页数。只在清单封口前超限时，用同一快照紧凑重排一次。
    if (error !== overflow || !source.useFixedPages) throw error;
    source.check();
    source.useFixedPages();
    return await publish();
  } finally {
    await source.close?.();
  }
}
export async function readReplicaRollup(
  provider: RollupReader,
  expected: {
    id: string;
    source: string;
    epoch: string;
    protocolEpoch: number;
  },
  onProgress?: ReplicaProgressListener
): Promise<VerifiedReplicaRollup> {
  digest(expected.id);
  const bytes = await provider.get(`${root(expected)}manifests/${expected.id}.json`);
  if (!bytes) return invalid();
  return verified(
    provider,
    expected.id,
    decodeReplicaRollupManifest(bytes, {
      id: expected.id,
      source: expected.source,
      epoch: expected.epoch,
      protocolEpoch: expected.protocolEpoch,
    }),
    onProgress
  );
}
// 挑战可以跨分区，正文仍按小批次读取。
function proofWindows(manifest: ReplicaRollupManifest, first: ReplicaRollupSection) {
  const windows = new Map<ReplicaRollupPart, string[]>();
  const prefix = root(manifest) + "parts/";
  let names: string[] = [];
  let size = 0;
  for (const kind of kinds.slice(kinds.indexOf(first))) {
    for (const part of manifest.parts) {
      if (part.kind !== kind) continue;
      const name = prefix + part.hash + ".bin";
      if (
        !names.length ||
        names.length === 16 ||
        size + part.bytes > TRANSFER_BYTES ||
        names.includes(name)
      ) {
        names = [];
        size = 0;
        windows.set(part, names);
      }
      names.push(name);
      size += part.bytes;
    }
  }
  return windows;
}

function verified(
  provider: RollupReader,
  id: string,
  manifest: ReplicaRollupManifest,
  onProgress?: ReplicaProgressListener
): VerifiedReplicaRollup {
  let report: ReturnType<typeof downloadProgress> | undefined;
  let windows: ReturnType<typeof proofWindows> | undefined;
  async function* scan(
    kind: ReplicaRollupSection,
    options?: Parameters<VerifiedReplicaRollup["parts"]>[1],
    confirm?: ConfirmRollupPart,
    limit = TRANSFER_PAGES
  ) {
    if (onProgress && !report) {
      report = downloadProgress(manifest.parts, onProgress);
      report();
    }
    if (!kinds.includes(kind)) return invalid();
    if (provider.prepareRollup && options && !options.local)
      windows ??= proofWindows(manifest, kind);
    const selected = manifest.parts.filter(
      part => part.kind === kind && (!options?.only || options.only.has(part.hash))
    );
    for (let offset = 0; offset < selected.length;) {
      const window = windows?.get(selected[offset]);
      if (window && window.length > 1 && provider.prepareRollup) {
        options?.check?.();
        await provider.prepareRollup(window);
        options?.check?.();
      }
      const batch: ReplicaRollupPart[] = [];
      let size = 0;
      while (offset < selected.length && batch.length < (options ? limit : 1)) {
        const part = selected[offset];
        if (size && (size + part.bytes > TRANSFER_BYTES || windows?.has(part))) break;
        batch.push(part);
        size += part.bytes;
        offset++;
      }
      const candidates = new Map<string, Uint8Array>();
      if (options?.local)
        for (const part of batch) {
          options.check?.();
          const bytes = await options.local(part);
          if (bytes) candidates.set(part.hash, bytes);
        }
      options?.check?.();
      const results = await Promise.allSettled(
        batch.map(async part => {
          const name = `${root(manifest)}parts/${part.hash}.bin`;
          if (confirm && (await confirm(name, part))) return;
          const bytes = candidates.get(part.hash) ?? (await provider.get(name));
          if (!bytes || bytes.byteLength !== part.bytes || bytesHash(bytes) !== part.hash)
            return invalid();
          return { part, bytes };
        })
      );
      for (const result of results) {
        options?.check?.();
        if (result.status === "rejected") throw result.reason;
        if (!result.value) continue;
        report?.(result.value.part);
        yield result.value;
      }
    }
  }
  const parts: VerifiedReplicaRollup["parts"] = (kind, options) => scan(kind, options);
  const libraryRoot = libraryObjectRoot(manifest.source, manifest.epoch);
  return {
    id,
    manifest,
    async *confirmRemote(check, includeState, confirm, local) {
      let count = 0;
      for (const kind of kinds) {
        // 原包总会逐页接收，完整接纳还会读取状态、来源和元数据。
        if (kind === "frames" || (!includeState && kind !== "anchor" && kind !== "profiles"))
          continue;
        // 只读核验不解压、不提交，沿用相同的字节预算；原事件的接收窗口保持不变。
        const remaining = scan(kind, { check }, confirm, local ? 8 : TRANSFER_PAGES);
        while (!(await remaining.next()).done) {
          check();
          yield;
        }
        count += manifest.parts.filter(part => part.kind === kind).length;
      }
      for (const hash of manifest.fieldRoots ?? []) {
        check();
        await verifyReplicaFieldClosure(provider, libraryRoot, hash, manifest.protocolEpoch, local);
        yield;
      }
      return count;
    },
    ...{
      async fields(item: Uint8Array, kind: ReplicaRollupSection, local?: ReplicaFieldObjects) {
        const payload = fieldPayload(item, kind);
        for (const hash of payload
          ? await replicaTransferFieldRoots(
              payload,
              async hash =>
                (await local?.readFieldObject("roots", hash)) ??
                provider.get(
                  replicaFieldObjectName(libraryRoot, "roots", hash, manifest.protocolEpoch)
                )
            )
          : []) {
          if (!manifest.fieldRoots?.includes(hash)) return invalid();
          if (local)
            await receiveReplicaFieldClosure(
              provider,
              libraryRoot,
              local,
              hash,
              manifest.protocolEpoch
            );
          else await verifyReplicaFieldClosure(provider, libraryRoot, hash, manifest.protocolEpoch);
        }
      },
      frameProtocolEpoch: async (_frame: Uint8Array) => manifest.protocolEpoch,
    },
    parts,
    pages: async function* (kind) {
      for await (const item of parts(kind)) yield readReplicaRollupPage(item.bytes, item.part);
    },
  };
}
export function readReplicaRollupPage(bytes: Uint8Array, part: ReplicaRollupPart): Uint8Array[] {
  try {
    if (bytes.byteLength !== part.bytes || bytesHash(bytes) !== part.hash) return invalid();
    const raw = decodeStoredPayload(bytes, () => undefined, part.rawBytes);
    if (!raw || raw.bytes.byteLength !== part.rawBytes || raw.logicalByteLength !== part.rawBytes)
      return invalid();
    const reader = new StoredValueReader(raw.bytes),
      size = reader.count();
    if (size !== part.items) return invalid();
    const page: Uint8Array[] = [];
    for (let index = 0; index < size; index++) {
      const item = reader.data();
      if (!item.byteLength) return invalid();
      page.push(item);
    }
    reader.end();
    return page;
  } catch {
    return invalid();
  }
}

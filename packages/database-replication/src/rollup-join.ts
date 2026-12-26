import { readReplicaArchiveState } from "./archive-coordinator";
import { openReplicaArchive } from "./archive-baseline";
import { decodeReplicaProfileMaterial } from "./schema-history";
import { invalidArchive } from "./archive-pages";
import { type ReplicaProgressListener } from "./progress";
import {
  canonicalJson,
  classifyReplicaSchemaChange,
  readObject,
  readReplicaAppliedVector,
  replicaVectorCovers,
  type ReplicaCheckpoint,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import type { ReplicaBootstrapJoinSource } from "./bootstrap";
import { decodeUtf8 } from "./bytes";
import {
  readReplicaJoinHistory,
  readReplicaJoinCheckpoint,
  type ReplicaJoinOrigin,
} from "./checkpoint-transfer";
import { createReplicaList, type ReplicaListingProvider } from "./object-listing";
import { bytesHash, libraryObjectRoot } from "./objects";
import { replicaReadProtocolEpochs } from "./protocol-epochs";
import {
  readReplicaRollup,
  replicaRollupObjectRoot,
  type VerifiedReplicaRollup,
} from "./rollup-transfer";
import type { ReplicaObjectProvider } from "./transport";

export type ReplicaJoinObjectProvider = Pick<
  ReplicaObjectProvider,
  "get" | "archive" | "guardArchiveJoin" | "targetIdentity" | "isCurrent"
> &
  ReplicaListingProvider & { ensureConnected?(): Promise<void> };
type RollupScope = { source: string; epoch: string; protocolEpoch: number };

export async function readReplicaRollupListPage(
  provider: Pick<ReplicaJoinObjectProvider, "list">,
  scope: RollupScope,
  after?: string
) {
  if (!Number.isSafeInteger(scope.protocolEpoch) || scope.protocolEpoch < 1 || !provider.list)
    throw new Error("REPLICA_ROLLUP_DISCOVERY_UNAVAILABLE: 滚动资料须提供有界列举，原请求保留");
  const prefix = `${replicaRollupObjectRoot(scope)}manifests/`;
  const page = await provider.list(prefix, after);
  if (
    !page ||
    !Array.isArray(page.names) ||
    page.names.length > 256 ||
    (page.next !== undefined &&
      (typeof page.next !== "string" ||
        !page.next ||
        page.next.length > 4096 ||
        !page.names.length ||
        page.next === after)) ||
    page.names.some(
      name =>
        typeof name !== "string" ||
        !name.startsWith(prefix) ||
        !/^[a-f0-9]{64}\.json$/.test(name.slice(prefix.length))
    ) ||
    new Set(page.names).size !== page.names.length
  )
    throw new Error("REPLICA_ROLLUP_INVALID: 滚动列举回执无效");
  return page;
}

export async function* scanReplicaRollupNames(
  provider: ReplicaJoinObjectProvider,
  scope: RollupScope
): AsyncGenerator<void, readonly string[]> {
  const reader = { list: provider.list && createReplicaList(provider) };
  const names = new Set<string>(),
    cursors = new Set<string>();
  let after: string | undefined;
  do {
    const page = await readReplicaRollupListPage(reader, scope, after);
    for (const name of page.names) {
      if (names.has(name)) throw new Error("REPLICA_ROLLUP_INVALID: 滚动列举重复");
      names.add(name);
    }
    after = page.next;
    if (after && cursors.has(after)) throw new Error("REPLICA_ROLLUP_INVALID: 滚动列举游标未前进");
    if (after) {
      cursors.add(after);
      yield;
    }
  } while (after);
  return [...names].sort();
}

async function finishScan<T>(scan: AsyncGenerator<void, T>): Promise<T> {
  let next = await scan.next();
  while (!next.done) next = await scan.next();
  return next.value;
}

export function listReplicaRollupManifests(
  provider: ReplicaJoinObjectProvider,
  scope: RollupScope
) {
  return finishScan(scanReplicaRollupNames(provider, scope));
}

export interface ReplicaJoinPageCache {
  read(hash: string, limit: number): Promise<Uint8Array | undefined>;
  write(hash: string, bytes: Uint8Array): Promise<void>;
}

/** 临时副本仅复用已核验的内容寻址页；清单、版本公告始终从本次提供方读取。 */
export function cachedReplicaJoinRead(
  fetch: (name: string) => Promise<Uint8Array | undefined>,
  cache: ReplicaJoinPageCache,
  confirm?: (name: string, bytes: Uint8Array) => Promise<boolean>
) {
  return async (name: string) => {
    const page =
      /\/(checkpoint-parts|rollups\/parts|fields\/(?:chunks|roots|pages))\/([a-f0-9]{64})\.bin$/.exec(
        name
      );
    if (!page) return fetch(name);
    const hash = page[2]!;
    const limit =
      (page[1] === "checkpoint-parts" ? 16 : page[1] === "rollups/parts" ? 128 : 1) * 1024 * 1024;
    const saved = await cache.read(hash, limit).catch(() => undefined);
    if (
      saved &&
      saved.length <= limit &&
      bytesHash(saved) === hash &&
      (!confirm || (await confirm(name, saved)))
    )
      return saved;
    const bytes = await fetch(name);
    if (bytes && bytes.length <= limit && bytesHash(bytes) === hash)
      await cache.write(hash, bytes).catch(() => undefined);
    return bytes;
  };
}

/** 旧配对仍标识原基线；首次安装还须支持现在已公告的目标结构。 */
export async function assertReplicaJoinSchema(
  provider: ReplicaJoinObjectProvider,
  origin: ReplicaJoinOrigin,
  currentHash: string,
  schemaRevision: number,
  protocolEpoch: number,
  compatibleReadEpochs: readonly number[] = []
): Promise<void> {
  if (!provider.list) throw new Error("REPLICA_ROLLUP_DISCOVERY_UNAVAILABLE");
  const list = createReplicaList(provider);
  const prefix = `${libraryObjectRoot(origin.sourceId, origin.epoch)}schema/`;
  const cursors = new Set<string>();
  const dataScope = origin.dataScope ?? {
    profile: origin.profileHash,
    schemaRevision: origin.schemaRevision,
  };
  let after: string | undefined;
  do {
    const page = await list(prefix, after);
    if (!Array.isArray(page.names) || page.names.length > 256)
      throw new Error("REPLICA_JOIN_SCHEMA_INVALID");
    for (const name of page.names) {
      if (typeof name !== "string" || !name.startsWith(prefix))
        throw new Error("REPLICA_JOIN_SCHEMA_INVALID");
      const path = /^epoch-([1-9][0-9]*)\/([1-9][0-9]*)\/([a-f0-9]{64})\.json$/.exec(
        name.slice(prefix.length)
      );
      if (!path) throw new Error("REPLICA_JOIN_SCHEMA_INVALID");
      const epoch = Number(path[1] ?? 1),
        revision = Number(path[2]);
      if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(revision))
        throw new Error("REPLICA_JOIN_SCHEMA_INVALID");
      const relevant = epoch === protocolEpoch || compatibleReadEpochs.includes(epoch);
      if (
        epoch > protocolEpoch ||
        (relevant &&
          (revision > schemaRevision || (revision === schemaRevision && path[3] !== currentHash)))
      )
        throw new Error("REPLICA_PROFILE_CHANGED: 首次加入需要支持已公告结构的软件版本");
      if (!relevant) continue;
      const bytes = await provider.get(name);
      if (!bytes || bytes.byteLength > 64 * 1024) throw new Error("REPLICA_JOIN_SCHEMA_INVALID");
      let descriptor: ReturnType<typeof readObject>;
      try {
        descriptor = readObject(JSON.parse(decodeUtf8(bytes)));
      } catch {
        throw new Error("REPLICA_JOIN_SCHEMA_INVALID");
      }
      const scope = readObject(descriptor.dataScope ?? descriptor);
      if (
        descriptor.protocol !== 1 ||
        descriptor.protocolEpoch !== epoch ||
        descriptor.schemaRevision !== revision ||
        descriptor.profile !== path[3] ||
        scope.profile !== dataScope.profile ||
        scope.schemaRevision !== dataScope.schemaRevision
      )
        throw new Error("REPLICA_DATA_SCOPE_CONFLICT: 加入声明与原配对不一致");
    }
    after = page.next;
    if (
      after !== undefined &&
      (typeof after !== "string" ||
        !after ||
        after.length > 4096 ||
        !page.names.length ||
        cursors.has(after))
    )
      throw new Error("REPLICA_JOIN_SCHEMA_INVALID");
    if (after) cursors.add(after);
  } while (after);
}

export function replicaJoinRollupEpochs(
  current: number | undefined,
  compatible: readonly number[] = []
): readonly number[] {
  return [...replicaReadProtocolEpochs(current ?? 1, compatible)].reverse();
}

export async function* scanReadableRollupNames(
  provider: ReplicaJoinObjectProvider,
  scope: RollupScope,
  compatible: readonly number[] = []
): AsyncGenerator<void, readonly string[]> {
  const names: string[] = [];
  for (const protocolEpoch of replicaJoinRollupEpochs(scope.protocolEpoch, compatible))
    for (const name of yield* scanReplicaRollupNames(provider, { ...scope, protocolEpoch }))
      names.push(name);
  return names.sort();
}

export function readListedReplicaRollup(
  provider: ReplicaJoinObjectProvider,
  scope: RollupScope,
  name: string,
  compatible: readonly number[] = [],
  onProgress?: ReplicaProgressListener
) {
  for (const protocolEpoch of replicaJoinRollupEpochs(scope.protocolEpoch, compatible)) {
    const track = { ...scope, protocolEpoch },
      prefix = `${replicaRollupObjectRoot(track)}manifests/`;
    if (name.startsWith(prefix) && /^[a-f0-9]{64}\.json$/.test(name.slice(prefix.length)))
      return readReplicaRollup(
        provider,
        { ...track, id: name.slice(prefix.length, -5) },
        onProgress
      );
  }
  throw new Error("REPLICA_ROLLUP_INVALID");
}

/** 原检查点头固定配对身份；只有覆盖完整可比水位的当前规则滚动材料能替代分页接纳。 */
export async function readReplicaJoinSource(
  provider: ReplicaJoinObjectProvider,
  origin: ReplicaJoinOrigin & { actor?: string },
  current: ReplicationProfile,
  schemaRevision: number,
  protocolEpoch = 1,
  verifySchema?: () => Promise<void>,
  compatibleReadEpochs: readonly number[] = [],
  onProgress?: ReplicaProgressListener
): Promise<ReplicaBootstrapJoinSource> {
  onProgress?.({ stage: "reading-manifest" });
  if (!Number.isSafeInteger(protocolEpoch) || protocolEpoch < 1)
    throw new Error("REPLICA_PROTOCOL_EPOCH_REQUIRED");
  await provider.ensureConnected?.();
  if (origin.archive) {
    const pin = { ...origin.archive },
      target = provider.targetIdentity;
    const scope = {
      source: origin.sourceId,
      epoch: origin.epoch,
      protocolEpoch,
      schemaRevision,
      profile: current.hash,
      checkpoint: pin.checkpoint,
    };
    const read = async (command: "read" | "register", actor?: string) => {
      if (
        !provider.archive ||
        provider.targetIdentity !== target ||
        provider.isCurrent?.() === false
      )
        invalidArchive();
      const state = readReplicaArchiveState(
        await provider.archive({
          command,
          scope,
          ...(command === "register" ? { actor, pin: { target: pin.target, root: pin.root } } : {}),
        }),
        scope
      );
      if (
        provider.targetIdentity !== target ||
        provider.isCurrent?.() === false ||
        !state.committed ||
        (actor !== undefined && !state.members.includes(actor)) ||
        state.target !== pin.target ||
        state.committed.root !== pin.root
      )
        invalidArchive();
      return state.committed;
    };
    const { task, root } = await read("read");
    // 第一代配对没有历史链。只接纳正式根和配对同时指定的同一份起点规则。
    const single = !origin.schemaHistory && origin.profileHash !== current.hash;
    let path;
    if (single) {
      const first = origin.dataScope ?? {
        schemaRevision: origin.schemaRevision,
        profile: origin.profileHash,
      };
      if (
        origin.profileHash !== task.profile ||
        first.profile !== task.profile ||
        origin.schemaRevision >= schemaRevision ||
        first.schemaRevision > task.schemaRevision
      )
        invalidArchive();
      const material = await provider.get(
        libraryObjectRoot(task.source, task.epoch) + "profiles/" + task.profile + ".bin"
      );
      if (!material) throw new Error("REPLICA_SCHEMA_HISTORY_MISSING");
      path = [
        {
          schemaRevision: first.schemaRevision,
          profile: decodeReplicaProfileMaterial(material, task.profile),
          material,
        },
        { schemaRevision, profile: current },
      ];
    } else {
      path = (await readReplicaJoinHistory(provider, origin, current, schemaRevision))
        .profileHistory;
    }
    const published = path.find(step => step.profile.hash === task.profile);
    if (
      !published ||
      published.schemaRevision > task.schemaRevision ||
      task.schemaRevision > schemaRevision ||
      path.some(
        (step, index) =>
          index > 0 &&
          classifyReplicaSchemaChange(path[index - 1].profile, step.profile).kind !== "additive"
      )
    )
      throw new Error("REPLICA_SCHEMA_HISTORY_INVALID: 归档与配对规则不符");
    const register = async () => {
      await read("register", origin.actor);
    };
    const rollup = await openReplicaArchive(
      provider,
      task,
      root,
      async actor => {
        await read("read", actor);
      },
      register
    );
    if (
      path[0]?.profile.hash !== rollup.manifest.profiles[0] ||
      (single && rollup.manifest.profiles.length !== 1)
    )
      throw new Error("REPLICA_SCHEMA_HISTORY_INVALID: 归档起点与配对规则不符");
    if (!task.objects) await register();
    return { rollup, schemaRevision, profileHistory: path };
  }
  if (protocolEpoch !== undefined && protocolEpoch >= 1)
    await (verifySchema
      ? verifySchema()
      : assertReplicaJoinSchema(
          provider,
          origin,
          current.hash,
          schemaRevision,
          protocolEpoch,
          compatibleReadEpochs
        ));
  const baseline = await readReplicaJoinCheckpoint(
    provider,
    origin,
    current,
    schemaRevision,
    protocolEpoch ?? 1,
    compatibleReadEpochs,
    onProgress
  );
  const scope = { source: origin.sourceId, epoch: origin.epoch, protocolEpoch };
  if (provider.archive) {
    const initial = {
      ...scope,
      profile: current.hash,
      schemaRevision,
      checkpoint: baseline.header.id,
    };
    const target = provider.targetIdentity;
    // 首代发布前登记也会撤销在途领取。服务在同一事务内拒绝已经过期的旧配对。
    const state = readReplicaArchiveState(
      await provider.archive({ command: "read", scope: initial }),
      initial
    );
    if (
      state.committed ||
      provider.isCurrent?.() === false ||
      provider.targetIdentity !== target ||
      !provider.archive
    )
      invalidArchive();
    const registered = readReplicaArchiveState(
      await provider.archive({ command: "register", scope: initial, actor: origin.actor }),
      initial
    );
    if (
      registered.committed ||
      registered.target !== state.target ||
      (origin.actor !== undefined && !registered.members.includes(origin.actor)) ||
      provider.isCurrent?.() === false ||
      provider.targetIdentity !== target
    )
      invalidArchive();
  }
  const names = await finishScan(scanReadableRollupNames(provider, scope, compatibleReadEpochs));
  const selected = await selectReplicaRollup(provider, names, {
    ...scope,
    compatibleReadEpochs,
    profile: current.hash,
    schemaRevision,
    original: baseline.header,
    profiles: baseline.profileHistory?.map(step => step.profile.hash),
    joining: true,
    onProgress,
  });
  if (selected)
    return { rollup: selected, schemaRevision, profileHistory: baseline.profileHistory };
  return baseline;
}

export async function* scanReplicaRollups(
  provider: ReplicaJoinObjectProvider,
  names: readonly string[],
  scope: {
    source: string;
    epoch: string;
    protocolEpoch: number;
    profile: string;
    schemaRevision: number;
    original: ReplicaCheckpoint;
    profiles?: readonly string[];
    compatibleReadEpochs?: readonly number[];
    joining?: boolean;
    onProgress?: ReplicaProgressListener;
    onFork?(covered: Readonly<Record<string, string>>, manifests: readonly string[]): void;
  }
): AsyncGenerator<void, VerifiedReplicaRollup | undefined> {
  let selected: VerifiedReplicaRollup | undefined;
  let eligible = false;
  let required: Readonly<Record<string, string>> = {};
  const witnesses = new Map<string, string>();
  for (const name of names) {
    yield;
    const rollup = await readListedReplicaRollup(
      provider,
      scope,
      name,
      scope.compatibleReadEpochs,
      scope.onProgress
    );
    const manifest = rollup.manifest;
    if (canonicalJson(manifest.original) !== canonicalJson(scope.original))
      throw new Error("REPLICA_ROLLUP_INVALID: 滚动原基线与配对不符");
    if (manifest.schemaRevision > scope.schemaRevision) {
      if (scope.joining) throw new Error("REPLICA_PROFILE_CHANGED: 滚动状态要求更新软件");
      continue;
    }
    if (
      scope.joining &&
      manifest.schemaRevision === scope.schemaRevision &&
      manifest.current.profile !== scope.profile
    )
      throw new Error("REPLICA_PROFILE_CHANGED: 当前结构版本的滚动规则与本机不符");
    const restorable = !scope.joining || manifest.current.profile === scope.profile;
    // 发布快照和出示配对码的设备可能跳过不同版本。中间规则随选中快照的原件一起核验。
    if (
      restorable &&
      scope.profiles &&
      (scope.profiles[0] !== manifest.profiles[0] ||
        scope.profiles.at(-1) !== manifest.profiles.at(-1))
    )
      throw new Error("REPLICA_SCHEMA_HISTORY_INVALID: 滚动规则路径与配对见证不符");
    eligible ||= restorable;
    const union: Record<string, string> = { ...required };
    for (const [actor, sequence] of Object.entries(manifest.covered))
      if (BigInt(sequence) > BigInt(union[actor] ?? "0")) {
        union[actor] = sequence;
        if (scope.onFork) witnesses.set(actor, name);
      }
    required = readReplicaAppliedVector(union);
    if (restorable && replicaVectorCovers(manifest.covered, required)) selected = rollup;
    else if (selected && !replicaVectorCovers(selected.manifest.covered, required))
      selected = undefined;
  }
  if (eligible && !selected) {
    if (scope.joining) throw new Error("REPLICA_ROLLUP_WAITING: 并发滚动水位尚待合并，原请求保留");
    scope.onFork?.(required, [...new Set(witnesses.values())]);
  }
  return selected;
}

export async function selectReplicaRollup(...args: Parameters<typeof scanReplicaRollups>) {
  return finishScan(scanReplicaRollups(...args));
}

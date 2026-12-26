import { historyGraphComplete } from "./history-graph";
import { mergedHistoryProof } from "./content-history-proof";
import { isMobileHistoryBaseline, readDocumentState } from "@tau/collaboration";
import { verifiedDocumentId } from "./retention-roots";
import { standardReplicaCodecs, decodeReplicaHistoryPayload } from "@tau/collaboration/replication";
import { canonicalJson, replicaVectorCovers } from "@tau/db-schema/replication";
import * as Y from "yjs";
import { Buffer, encodeUtf8, isReplicaBytes } from "../bytes";
import type { ReplicaFieldOriginalRequest } from "../field-original";
import { bytesHash } from "../objects";
import type { ReplicaPeerPosition, ReplicaPeerView } from "../peers";
import type { ReplicaResourceGcScope } from "../resource-gc";
import { replicaResourceGcMembership } from "../resource-gc-control";
import type { ReplicaStore } from "../store";

const verifiedPayloads = new Map<string, string>();
function historyDigest(state: Uint8Array | null, codec: string) {
  if (codec !== "raw" && codec !== "gzip-v1") throw new Error("REPLICA_HISTORY_GC_INVALID");
  if (state === null) return null;
  if (!isReplicaBytes(state)) throw new Error("REPLICA_HISTORY_GC_INVALID");
  const digest = bytesHash(state);
  const key = codec + ":" + digest;
  const known = verifiedPayloads.get(key);
  if (known) return known;
  const bytes = new Uint8Array(state.buffer, state.byteOffset, state.byteLength);
  const payload = decodeReplicaHistoryPayload(codec, bytes);
  Y.decodeUpdate(payload);
  const value = bytes === payload ? digest : bytesHash(payload);
  if (verifiedPayloads.size < 16384) verifiedPayloads.set(key, value);
  return value;
}

interface HistoryPayload {
  readonly id: string;
  readonly document: string;
  readonly previous: string | null;
  readonly target: string | null;
  readonly checkpoint: boolean;
  readonly retired: boolean;
  readonly marked: boolean;
  readonly metadata: string;
  readonly payload: string | null;
  readonly physicalBytes: number;
  readonly original?: ReplicaFieldOriginalRequest;
  readonly guards?: Readonly<Record<string, string>>;
}
export interface ReplicaHistoryGcObservation {
  readonly scope: ReplicaResourceGcScope;
  readonly actor: string;
  readonly stamp: string;
  readonly position: ReplicaPeerPosition;
  readonly inventory: string;
  readonly roots: readonly string[];
  readonly blockers: readonly string[];
  readonly versions: readonly HistoryPayload[];
}
const digest = (value: unknown) => bytesHash(encodeUtf8(canonicalJson(value)));

/** 只读取既有退役事实；本机缓存、草稿与恢复持有必须由所属存储端口明确确认。 */
export function observeReplicaHistoryGc(
  store: ReplicaStore,
  schemaRevision: number,
  local?: { readonly complete: boolean; readonly versions: Iterable<string> }
): ReplicaHistoryGcObservation {
  const inventory = readHistoryInventory(store, schemaRevision, local);
  const position = store.peerPosition();
  const blockers =
    store.driver.stamp() === inventory.stamp
      ? inventory.blockers
      : [...new Set([...inventory.blockers, "source-changed"])].sort();
  return { ...inventory, position, blockers };
}

function readHistoryInventory(
  store: ReplicaStore,
  schemaRevision: number,
  local?: { readonly complete: boolean; readonly versions: Iterable<string> }
): Omit<ReplicaHistoryGcObservation, "position"> {
  const { db } = store.driver;
  if (db.inTransaction && !store.applyingMaintenance) throw new Error("REPLICA_TRANSACTION_ACTIVE");
  const stamp = store.driver.stamp();
  const readiness = store.retentionRoots(
    "content_history_versions",
    { read: () => ({ complete: local?.complete === true, roots: [] }) },
    ["content_history_versions", "content_history_retirements", "content_history_resources"]
  );
  const blockers = new Set<string>(readiness.blockers);
  let versions: HistoryPayload[] = [];
  let roots: string[] = [];
  const readOnly = Boolean(db.pragma("query_only", { simple: true }));
  try {
    if (!readOnly) db.pragma("query_only=ON");
    roots = [...new Set(local?.versions ?? [])].sort();
    db.transaction(() => {
      const mobileProofs: string[] = [];
      for (const row of db
        .prepare(
          `SELECT v.*,EXISTS(SELECT 1 FROM content_history_retirements r WHERE r.version_id=v.id) AS marked FROM content_history_versions v ORDER BY v.id`
        )
        .iterate() as Iterable<{
        id: string;
        document_id: string;
        version_key: string;
        previous_id: string | null;
        target_id: string | null;
        checkpoint: number | bigint;
        retired: number | bigint;
        marked: number | bigint;
        metadata: string;
        state: Uint8Array | null;
        payload_codec: string;
      }>) {
        if (
          row.id !== canonicalJson([row.document_id, row.version_key]) ||
          ![0, 1].includes(Number(row.checkpoint)) ||
          ![0, 1].includes(Number(row.retired))
        )
          throw new Error("REPLICA_HISTORY_GC_INVALID");
        const payload = historyDigest(row.state, row.payload_codec);
        const metadata = JSON.parse(row.metadata);
        if (!metadata || typeof metadata !== "object" || Array.isArray(metadata))
          throw new Error("REPLICA_HISTORY_GC_INVALID");
        if (metadata.kind === "edit" && metadata.sealed !== true) blockers.add("pending-input");
        if (payload && isMobileHistoryBaseline(row.version_key))
          mobileProofs.push(canonicalJson([row.document_id, "base:" + payload]));
        versions.push({
          id: row.id,
          document: row.document_id,
          previous: row.previous_id,
          target: row.target_id,
          checkpoint: Boolean(row.checkpoint),
          retired: Boolean(row.retired),
          marked: Boolean(row.marked),
          metadata: row.metadata,
          payload,
          physicalBytes: row.state?.length ?? 0,
        });
      }
      const table = store.profile.tables.find(table => table.name === "content_history_versions"),
        identity = table?.fields.find(
          field => field.columns.length === 1 && field.columns[0] === "id"
        ),
        payloadField = table?.fields.find(field => field.codec === "history-payload@1"),
        checkpoint = store.publicationCheckpointSource().header.id;
      if (!table || !identity || !payloadField) throw new Error("REPLICA_HISTORY_GC_INVALID");
      for (const reference of readiness.roots) {
        const field = store.logicalRow(reference)?.fields[identity.id]?.value;
        if (
          field?.kind !== "values" ||
          field.values.length !== 1 ||
          field.values[0]?.kind !== "text"
        )
          throw new Error("REPLICA_HISTORY_GC_INVALID");
        roots.push(field.values[0].value);
      }
      const byId = new Map(versions.map(version => [version.id, version]));
      for (const proof of mobileProofs) if (byId.get(proof)?.payload) roots.push(proof);
      // 旧会话的身份链必须回溯到原始基线，中间的完整检查点不能截断这条依赖。
      if (
        store.profile.tables.some(table => table.name === "content_history_resources") &&
        versions.some(version => version.marked)
      ) {
        const matches = db
          .prepare(`SELECT v.id FROM content_history_versions v
          JOIN content_history_resources r ON r.version_id=v.id
          WHERE v.document_id=? AND json_extract(r.data,'$.stateHash')=?`)
          .pluck();
        const protectedIds = new Set<string>();
        for (const row of db
          .prepare(`SELECT d.document_id,s.state,s.state_hash FROM content_documents d
          JOIN content_document_states s USING(content_id)
          WHERE EXISTS(SELECT 1 FROM content_history_retirements t WHERE t.document_id=d.document_id)`)
          .iterate() as Iterable<{ document_id: string; state: Uint8Array; state_hash: string }>) {
          if (verifiedDocumentId(row.state, row.state_hash) === row.document_id) continue;
          const proofs = matches.all(row.document_id, row.state_hash) as string[];
          if (!proofs.length) {
            const candidate = new Y.Doc({ gc: false });
            try {
              Y.applyUpdate(candidate, readDocumentState(row.state));
              const heads = mergedHistoryProof(db, row.document_id, candidate, row.state_hash);
              if (heads) proofs.push(...heads);
              else blockers.add("pending-input");
            } finally {
              candidate.destroy();
            }
          }
          for (const proof of proofs) {
            let id: string | null = proof;
            while (id && !protectedIds.has(id)) {
              protectedIds.add(id);
              id = byId.get(id)?.previous ?? null;
            }
          }
        }
        for (const id of protectedIds) roots.push(id);
      }
      roots = [...new Set(roots)].sort();
      const originals = new Map<string, ReplicaFieldOriginalRequest>(),
        guards = new Map<string, Record<string, string>>();
      for (const page of store.logicalRowPages(table.name))
        for (const row of page) {
          const id = row.fields[identity.id]?.value,
            field = row.fields[payloadField.id];
          if (
            id?.kind !== "values" ||
            id.values.length !== 1 ||
            id.values[0]?.kind !== "text" ||
            !field
          )
            throw new Error("REPLICA_HISTORY_GC_INVALID");
          const version = byId.get(id.values[0].value);
          if (!version?.marked || !version.payload) continue;
          const request: ReplicaFieldOriginalRequest = {
            source: store.configuration.source,
            epoch: store.configuration.epoch,
            row: row.ref,
            field: payloadField.id,
            origin:
              field.event === checkpoint
                ? { kind: "baseline", checkpoint }
                : { kind: "event", id: field.event },
            sha256: digest(field.value),
          };
          const original = store.fieldOriginal(request);
          const value =
            original && standardReplicaCodecs["history-payload@1"]!.toSql(original.field.value)[0];
          if (
            value?.kind !== "blob" ||
            bytesHash(Buffer.from(value.value, "hex")) !== version.payload
          )
            throw new Error("REPLICA_HISTORY_GC_ORIGINAL_UNAVAILABLE");
          originals.set(version.id, request);
          guards.set(
            version.id,
            Object.fromEntries(
              Object.entries(row.fields)
                .filter(
                  ([id]) =>
                    id !== payloadField.id &&
                    !table.fields.find(field => field.id === id)?.columns.includes("retired")
                )
                .map(([id, field]) => {
                  const definition = table.fields.find(item => item.id === id)!;
                  return [
                    id,
                    digest(
                      definition.codec
                        ? store.codecs[definition.codec]!.toSql(field.value)
                        : field.value
                    ),
                  ];
                })
            )
          );
        }
      if (versions.some(version => version.marked && version.payload && !originals.has(version.id)))
        blockers.add("original-unavailable");
      versions = versions.map(version => ({
        ...version,
        ...(originals.has(version.id)
          ? { original: originals.get(version.id)!, guards: guards.get(version.id)! }
          : {}),
      }));
    })();
  } catch {
    blockers.add("invalid-material");
  } finally {
    if (!readOnly) db.pragma("query_only=OFF");
  }
  if (store.driver.stamp() !== stamp) blockers.add("source-changed");
  return {
    scope: {
      source: store.configuration.source,
      epoch: store.configuration.epoch,
      profile: store.profile.hash,
      checkpoint: store.publicationCheckpointSource().header.id,
      protocolEpoch: store.protocolEpoch ?? 0,
      schemaRevision,
    },
    actor: store.configuration.actor,
    stamp,
    inventory: digest(versions.map(({ physicalBytes: _bytes, ...version }) => version)),
    roots,
    blockers: [...blockers].sort(),
    versions,
  };
}

/** 普通编辑依赖增量前驱；版本预览和撤销差异还需要所展示版本的前态。 */
export function replicaHistoryPayloadEdges(
  checkpoint: boolean,
  previous: string | null,
  target: string | null,
  root: boolean,
  previousOf: (id: string) => string | null
): (string | null)[] {
  return [root || !checkpoint ? previous : null, target, target ? previousOf(target) : null];
}

export function replicaHistoryPayloadDependencies(
  versions: ReadonlyMap<string, HistoryPayload>,
  privateRoots: Iterable<string>
) {
  const roots = new Set(privateRoots);
  const blockers = new Set<string>();
  for (const version of versions.values()) {
    if (!version.marked) roots.add(version.id);
    if (!version.previous && !version.checkpoint) blockers.add("invalid-history-chain");
  }
  if (
    !historyGraphComplete(versions.values(), row =>
      [row.previous, row.target].map(key => {
        if (key === null) return null;
        const edge = versions.get(key);
        return edge?.document === row.document ? edge : undefined;
      })
    )
  )
    blockers.add("invalid-history-chain");
  const needed = new Set<string>();
  const pending = [...roots];
  while (pending.length) {
    const id = pending.pop()!;
    if (needed.has(id)) continue;
    needed.add(id);
    const row = versions.get(id);
    if (!row) {
      blockers.add("invalid-history-chain");
      continue;
    }
    if (!row.payload) blockers.add("required-payload-missing");
    for (const edge of replicaHistoryPayloadEdges(
      row.checkpoint,
      row.previous,
      row.target,
      roots.has(id),
      target => versions.get(target)?.previous ?? null
    ))
      if (edge) pending.push(edge);
  }
  return { needed, blockers };
}

/** 试算没有安装或删除端口；水位与祖先证明不能替代之后的跨端写入屏障。 */
export function planReplicaHistoryGc(input: {
  readonly scope: ReplicaResourceGcScope;
  readonly peers: ReplicaPeerView;
  readonly observations: readonly ReplicaHistoryGcObservation[];
}) {
  const membership = replicaResourceGcMembership(input.peers, input.scope);
  const blockers = new Set<string>();
  if (!Number.isSafeInteger(input.scope.protocolEpoch) || input.scope.protocolEpoch < 1)
    blockers.add("protocol-unavailable");
  if (!membership) blockers.add("peer-unconfirmed");
  const observations = new Map(input.observations.map(item => [item.actor, item]));
  if (
    !membership ||
    observations.size !== input.observations.length ||
    observations.size !== membership.actors.length ||
    membership.actors.some(actor => !observations.has(actor))
  )
    blockers.add("observations-incomplete");
  const first = input.observations[0];
  for (const item of input.observations) {
    if (
      canonicalJson(item.scope) !== canonicalJson(input.scope) ||
      item.inventory !== first?.inventory
    )
      blockers.add("state-not-converged");
    if (item.blockers.length) blockers.add("roots-unconfirmed");
    if (
      !item.position.settled ||
      !membership ||
      !replicaVectorCovers(item.position.applied, membership.horizon) ||
      !replicaVectorCovers(membership.horizon, item.position.applied)
    )
      blockers.add("state-not-converged");
  }
  const versions = new Map(first?.versions.map(item => [item.id, item]));
  const { needed, blockers: dependencies } = replicaHistoryPayloadDependencies(
    versions,
    input.observations.flatMap(item => item.roots)
  );
  for (const blocker of dependencies) blockers.add(blocker);
  const eligible = [...versions.values()].filter(
    row => row.marked && row.payload && row.original && !needed.has(row.id)
  );
  const candidates = blockers.size
    ? []
    : eligible.slice(0, 256).map(row => ({
        id: row.id,
        payload: row.payload!,
        original: row.original!,
        guards: row.guards!,
      }));
  const selected = new Set(candidates.map(item => item.id));
  return {
    scope: input.scope,
    horizon: membership?.horizon ?? {},
    blockers: [...blockers].sort(),
    complete: blockers.size === 0,
    candidates,
    hasMore: blockers.size === 0 && eligible.length > candidates.length,
    physicalBytes: Object.fromEntries(
      input.observations.map(item => [
        item.actor,
        item.versions
          .filter(row => selected.has(row.id))
          .reduce((total, row) => total + row.physicalBytes, 0),
      ])
    ),
    inventory: first?.inventory,
  };
}

/** 提议只限定本机可证明的候选；删除仍须由完整控制轮次收齐全员见证。 */
export function proposeReplicaHistoryGc(
  store: ReplicaStore,
  schemaRevision: number,
  local?: Parameters<typeof observeReplicaHistoryGc>[2],
  ids?: readonly string[],
  excluded?: ReadonlySet<string>
) {
  const observation = observeReplicaHistoryGc(store, schemaRevision, local),
    versions = new Map(observation.versions.map(version => [version.id, version])),
    dependencies = replicaHistoryPayloadDependencies(versions, observation.roots),
    selected = ids && new Set(ids),
    complete =
      !observation.blockers.length && !dependencies.blockers.size && observation.position.settled;
  const entries = complete
    ? observation.versions
        .filter(
          version =>
            version.marked &&
            version.payload &&
            version.original &&
            version.guards &&
            !dependencies.needed.has(version.id) &&
            !excluded?.has(version.id) &&
            (!selected || selected.has(version.id))
        )
        .slice(0, 256)
        .map(version => ({
          id: version.id,
          payload: version.payload!,
          original: version.original!,
          guards: version.guards!,
        }))
    : [];
  return { scope: observation.scope, position: observation.position, complete, entries };
}

/** 只水合仍被依赖的空载荷，原输入先全部校验，再通过普通捕获一次提交。 */
export function restoreReplicaHistoryGcAncestors(
  store: ReplicaStore,
  schemaRevision: number,
  originals: Iterable<{
    readonly id: string;
    readonly payload: string;
    readonly original: ReplicaFieldOriginalRequest;
  }>,
  local?: { readonly complete: boolean; readonly versions: Iterable<string> },
  retiring?: readonly { readonly id: string }[]
) {
  return hydrateReplicaHistoryGcPayloads(
    store,
    missingHistoryAncestors(store, schemaRevision, local, retiring),
    originals
  );
}

export function missingHistoryAncestors(
  store: ReplicaStore,
  schemaRevision: number,
  local?: { readonly complete: boolean; readonly versions: Iterable<string> },
  retiring?: readonly { readonly id: string }[]
) {
  const observation = readHistoryInventory(store, schemaRevision, local),
    versions = new Map(observation.versions.map(version => [version.id, version]));
  if (
    observation.blockers.includes("invalid-material") ||
    observation.blockers.includes("source-changed")
  )
    throw new Error("REPLICA_HISTORY_GC_INVALID: 历史材料无法核对，原输入保留");
  const missing = (ids: ReadonlySet<string>) => [...ids].filter(id => !versions.get(id)?.payload);
  const { needed, blockers } = replicaHistoryPayloadDependencies(
    versions,
    local?.complete ? observation.roots : versions.keys()
  );
  if (blockers.has("invalid-history-chain"))
    throw new Error("REPLICA_HISTORY_GC_INVALID: 历史依赖不完整，原输入保留");
  // 本轮仍需要的退役项本身成为根，差异预览还可能需要该项的前态。
  if (retiring && local?.complete) {
    const protectedIds = retiring.filter(
      entry => observation.blockers.length || needed.has(entry.id)
    );
    if (protectedIds.length) {
      const expanded = replicaHistoryPayloadDependencies(versions, [
        ...observation.roots,
        ...protectedIds.map(entry => entry.id),
      ]);
      if (expanded.blockers.has("invalid-history-chain"))
        throw new Error("REPLICA_HISTORY_GC_INVALID: 历史依赖不完整，原输入保留");
      return missing(expanded.needed);
    }
  }
  return missing(needed);
}

/** 调用方证明依赖后，只点查并补回指定的NULL载荷；缺一原件不写。 */
export function hydrateReplicaHistoryGcPayloads(
  store: ReplicaStore,
  needed: Iterable<string>,
  originals: Iterable<{
    readonly id: string;
    readonly payload: string;
    readonly original: ReplicaFieldOriginalRequest;
  }>
) {
  const stamp = store.driver.stamp();
  const witnesses = new Map<
    string,
    {
      readonly id: string;
      readonly payload: string;
      readonly original: ReplicaFieldOriginalRequest;
    }
  >();
  for (const witness of originals) {
    const previous = witnesses.get(witness.id);
    if (previous && canonicalJson(previous) !== canonicalJson(witness))
      throw new Error("REPLICA_HISTORY_GC_INVALID: 同一历史原件分叉，材料保留");
    witnesses.set(witness.id, witness);
  }
  const pending: string[] = [],
    prepared: { id: string; bytes: Buffer }[] = [];
  const table = store.profile.tables.find(table => table.name === "content_history_versions"),
    identity = table?.fields.find(field => field.columns.length === 1 && field.columns[0] === "id"),
    payloadField = table?.fields.find(field => field.codec === "history-payload@1");
  if (!table || !identity || !payloadField) throw new Error("REPLICA_HISTORY_GC_INVALID");
  for (const id of [...needed].sort()) {
    const state = store.driver.db
      .prepare("SELECT state FROM content_history_versions WHERE id=?")
      .get(id) as { state: Uint8Array | null } | undefined;
    if (state?.state) continue;
    const witness = witnesses.get(id);
    if (!witness) {
      pending.push(id);
      continue;
    }
    const row = store.logicalRow(witness.original.row),
      identityValue = row?.fields[identity.id]?.value;
    if (
      witness.original.row.table !== table.name ||
      witness.original.field !== payloadField.id ||
      identityValue?.kind !== "values" ||
      identityValue.values.length !== 1 ||
      identityValue.values[0]?.kind !== "text" ||
      identityValue.values[0].value !== id
    )
      throw new Error("REPLICA_HISTORY_GC_INVALID: 原件身份不符，材料保留");
    const original = store.fieldOriginal(witness.original);
    if (!original) {
      pending.push(id);
      continue;
    }
    const value = standardReplicaCodecs["history-payload@1"]!.toSql(original.field.value)[0];
    if (value?.kind !== "blob") throw new Error("REPLICA_HISTORY_GC_INVALID");
    const bytes = Buffer.from(value.value, "hex");
    if (bytesHash(bytes) !== witness.payload)
      throw new Error("REPLICA_HISTORY_GC_INVALID: 原载荷摘要不符");
    Y.decodeUpdate(bytes);
    prepared.push({ id, bytes });
  }
  if (store.driver.stamp() !== stamp) throw new Error("REPLICA_HISTORY_GC_STALE");
  if (pending.length || !prepared.length) return { restored: [] as string[], pending };
  store.write(db => {
    if (store.driver.stamp() !== stamp) throw new Error("REPLICA_HISTORY_GC_STALE");
    const update = db.prepare(
      "UPDATE content_history_versions SET state=?,payload_codec='raw' WHERE id=? AND state IS NULL"
    );
    for (const item of prepared)
      if (update.run(item.bytes, item.id).changes !== 1)
        throw new Error("REPLICA_HISTORY_GC_STALE");
  });
  return { restored: prepared.map(item => item.id), pending };
}

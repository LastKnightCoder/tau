import { guardArchiveInput } from "./archive-input";
import { archiveAdvanced, commonReplicaProgress, inspectArchiveProgress } from "./archive-progress";
import { packetLengthSql } from "./packet-storage";
import { canonicalJson, replicaVectorCovers, type TablePolicy } from "@tau/db-schema/replication";
import { readReplicationCatalog } from "./catalog";
import { publishPeerBundle } from "./peer-bundle";
import { readReplicaCheckpointPartNames } from "./checkpoint-transfer";
import { encodeUtf8 } from "./bytes";
import { createReplicaList } from "./object-listing";
import { deleteReplicaObjects, replicaDeletionUnavailable } from "./object-deletion";
import { importReplicaRollup } from "./rollup-import";
import {
  replicaRollupBarrier,
  rollupCoverageId,
  type ReplicaRollupWitness,
} from "./rollup-installation";
import { receiveReplicaRollup } from "./rollup-receive";
import { baselineDigest, type RollupReplayProof, type RollupVerification } from "./rollup-replay";
import { prepareRollupPages } from "./rollup-state";
import {
  REPLICA_ROLLUP_SECTIONS,
  publishReplicaRollup,
  readReplicaRollup,
  readReplicaRollupPage,
  replicaRollupObjectRoot,
  type ConfirmRollupPart,
  type VerifiedReplicaRollup,
} from "./rollup-transfer";
import type { ReplicaStore, ReplicaStoreOptions } from "./store";
import type { ReplicaMaintenanceContext, ReplicaObjectProvider } from "./transport";
import { ReplicaProviderSessionChanged } from "./transport";

export type { RollupReplayProof, RollupVerification } from "./rollup-replay";

export interface RollupProofStorage {
  read(target: string, id: string): RollupReplayProof | undefined;
  save(target: string, proof: RollupReplayProof): void;
}

export interface ReplicaRollupSnapshot {
  readonly store: ReplicaStore;
  close(): void | Promise<void>;
}

export type RollupObjectRead = ((
  name: string,
  onVerifiedLocal?: (bytes: number) => void
) => Promise<Uint8Array | undefined>) &
  Pick<ReplicaObjectProvider, "prepareRollup"> & {
    beginAdoption?(): ConfirmRollupPart | undefined;
  };

export interface ReplicaRollupProcess {
  /** 普通收发可在网络批次间先行，未完成的副本不能用于接纳或裁剪。 */
  execute(
    existing: string | undefined,
    context: ReplicaMaintenanceContext,
    verification: RollupVerification,
    read?: RollupObjectRead
  ): Promise<string | undefined>;
  close(): Promise<void>;
}

export function createRollupVerificationTables(
  snapshot: ReplicaStore,
  driver: ReplicaStore["driver"]
) {
  const catalog = readReplicationCatalog(snapshot.driver.db);
  for (const table of catalog) driver.db.exec(table.sql);
  // 正文投影和业务触发器读取的视图不在复制表清单内。
  const views = snapshot.driver.db
    .prepare("SELECT sql FROM sqlite_schema WHERE type='view' AND sql IS NOT NULL ORDER BY name")
    .pluck()
    .all() as string[];
  for (const sql of views) driver.db.exec(sql);
  for (const table of catalog) {
    for (const index of table.indexes) driver.db.exec(index.sql);
    for (const trigger of table.triggers) driver.db.exec(trigger.sql);
  }
}

/** 封口前必须在空库恢复并核对原检查点，只有本机已核验的历史前缀可复用。 */
export async function buildVerifiedReplicaRollup(
  snapshot: ReplicaStore,
  provider: ReplicaObjectProvider,
  schemaRevision: number,
  policies: Readonly<Record<string, TablePolicy>>,
  options: ReplicaStoreOptions,
  existing?: VerifiedReplicaRollup,
  progress?: ReplicaMaintenanceContext["onProgress"],
  verification: RollupVerification = {}
): Promise<VerifiedReplicaRollup> {
  const result: RollupVerification = {};
  const proof = verification.previous;
  const receipt = proof && !existing ? snapshot.rollupReceipt() : undefined;
  let prior: { proof: RollupReplayProof; material: VerifiedReplicaRollup } | undefined;
  if (proof && receipt?.id === proof.id) {
    const scope = {
      ...snapshot.configuration,
      protocolEpoch: snapshot.protocolEpoch ?? 0,
      id: receipt.id,
    };
    const name = `${replicaRollupObjectRoot(scope)}manifests/${receipt.id}.json`;
    const material = await readReplicaRollup(
      {
        get: key =>
          key === name ? Promise.resolve(encodeUtf8(receipt.manifest)) : provider.get(key),
      },
      scope
    );
    prior = { proof, material };
  }
  async function verify(rollup: VerifiedReplicaRollup) {
    const driver = snapshot.driver.scratch();
    let imported: ReplicaStore | undefined;
    try {
      createRollupVerificationTables(snapshot, driver);
      imported = await importReplicaRollup(
        {
          driver,
          configuration: snapshot.configuration,
          policies,
          codecs: snapshot.codecs,
          schemaRevision,
          rollup,
          options: {
            ...options,
            initialization: "create",
            diagnosticRole: "candidate",
            previousProfiles: undefined,
            resolvePreviousProfiles: undefined,
          },
        },
        {
          baseline: await baselineDigest(snapshot.publicationCheckpointSource()),
          session: result,
          prior,
        }
      );
    } finally {
      if (imported) imported.close();
      else driver.close();
    }
  }

  let verified = existing;
  if (verified) await verify(verified);
  else
    verified = await publishReplicaRollup(
      provider,
      await prepareRollupPages(
        snapshot,
        schemaRevision,
        prior && {
          manifest: prior.material.manifest,
          index: prior.proof.pages,
        }
      ),
      verify,
      progress,
      (pages, reused) => {
        if (result.confirmed && pages) result.confirmed = { ...result.confirmed, pages };
        result.reusedPages = reused;
      }
    );
  if (!existing) result.restoredId = verified.id;
  Object.assign(verification, result);
  return verified;
}

/** 完整恢复核验先于事件裁剪；快照与提供方均只由所属宿主提供。 */
export class ReplicaRollupMaintenance {
  private verified: string | undefined;
  private proof?: { target?: string; value: RollupReplayProof };
  private deletionUnavailable = false;
  private pruned: string | undefined;
  private peerBundle?: string;
  private takeoverCandidate?: string;
  private inspected = -Infinity;
  private retryAfter = -Infinity;
  private failures = 0;
  private generation: number | undefined;
  private deferredInspection?: { key: string; until: number };
  private belowLimit?: { stamp: string; witness?: string };
  private async measure<T>(
    step:
      | "rollup-snapshot"
      | "rollup-verify"
      | "rollup-adopt"
      | "rollup-prune"
      | "rollup-peers"
      | "rollup-inventory"
      | "rollup-manifest",
    operation: () => Promise<T>
  ): Promise<T> {
    const started = Date.now();
    try {
      const result = await operation();
      const durationMs = Date.now() - started;
      if (durationMs >= 500)
        this.source.diagnostics.emit("transport", "summary", { step, durationMs });
      return result;
    } catch (error) {
      this.source.diagnostics.changed(
        "transport",
        "summary",
        { step, durationMs: Date.now() - started, outcome: "error" },
        error
      );
      throw error;
    }
  }
  constructor(
    private readonly source: ReplicaStore,
    private readonly provider: ReplicaObjectProvider,
    private readonly schemaRevision: number,
    private readonly policies: Readonly<Record<string, TablePolicy>>,
    private readonly options: ReplicaStoreOptions,
    private readonly snapshot: (
      check: () => void
    ) => Promise<ReplicaRollupSnapshot | ReplicaRollupProcess | undefined>,
    private readonly limits = { events: 5000, bytes: 32 * 1024 * 1024, intervalMs: 60000 },
    private readonly proofs?: RollupProofStorage,
    private readonly openReader?: (target: string) => RollupObjectRead | undefined
  ) {}

  private previousProof(target: string | undefined, id: string) {
    if (this.proof?.value.id === id && this.proof.target === target) return this.proof.value;
    if (!target || !this.proofs) return;
    try {
      const saved = this.proofs.read(target, id);
      // 本机证明只供后继归档复用，不能恢复本轮的裁剪资格。
      if (saved?.id === id) return saved;
    } catch (error) {
      this.source.diagnostics.changed(
        "transport",
        "summary",
        { step: "rollup-proof-read", outcome: "error" },
        error
      );
    }
  }

  private saveProof(target: string | undefined, proof?: RollupReplayProof) {
    // 裁剪前重验同一清单不生成分页，保留与本次核验结果一致的旧索引。
    if (proof && !proof.pages) {
      const saved = this.previousProof(target, proof.id);
      if (saved?.inputs === proof.inputs && saved.pages) proof = saved;
    }
    this.proof = proof ? { target, value: proof } : undefined;
    if (!this.proofs || !proof || !target) return;
    try {
      if (target === this.provider.targetIdentity) this.proofs.save(target, proof);
    } catch (error) {
      this.source.diagnostics.changed(
        "transport",
        "summary",
        { step: "rollup-proof-save", outcome: "error" },
        error
      );
    }
  }

  private due(
    stamp: string,
    applied: Readonly<Record<string, string>>,
    witness?: ReplicaRollupWitness
  ): boolean {
    if (this.belowLimit?.stamp === stamp && this.belowLimit.witness === witness?.id) return false;
    const manifest = witness
      ? (JSON.parse(witness.manifest) as VerifiedReplicaRollup["manifest"])
      : undefined;
    if (manifest && manifest.current.profile !== this.source.profile.hash) return true;
    // 只有已结算的连续水位可按序号差计数。达到条数门槛后不再读取原包。
    const ranges = [];
    let count = 0;
    for (const [actor, sequence] of Object.entries(applied)) {
      const floor = BigInt(
        manifest && Object.hasOwn(manifest.covered, actor) ? manifest.covered[actor] : "0"
      );
      const last = BigInt(sequence);
      if (last <= floor) continue;
      count += Number(last - floor);
      if (count >= this.limits.events) return true;
      ranges.push({ actor, floor, last });
    }
    if (ranges.length) {
      const query = this.source.driver.db
        .prepare(
          `SELECT COALESCE(sum(${packetLengthSql("payload")}),0) FROM replica_events WHERE actor=? AND sequence>? AND sequence<=?`
        )
        .pluck();
      let bytes = 0;
      for (const { actor, floor, last } of ranges) {
        bytes += Number(query.get(actor, floor, last));
        if (bytes >= this.limits.bytes) return true;
      }
    }
    this.belowLimit = { stamp, witness: witness?.id };
    return false;
  }

  private async barrier(
    context: ReplicaMaintenanceContext,
    rollup: VerifiedReplicaRollup,
    purpose: "verify" | "prune" = "prune"
  ): Promise<boolean> {
    context.check();
    if (context.shouldYield?.()) return false;
    const peers = await this.measure("rollup-peers", () => context.peers());
    context.check();
    if (context.shouldYield?.()) return false;
    const stamp = this.source.driver.stamp();
    await this.source.preparePeerHorizon();
    context.check();
    if (stamp !== this.source.driver.stamp() || context.shouldYield?.()) return false;
    const position = this.source.peerPosition();
    const own = peers.devices.find(device => device.current)?.watermark;
    const ready =
      position.settled &&
      own?.applied[this.source.configuration.actor] === position.localSequence &&
      replicaVectorCovers(position.applied, rollup.manifest.covered);
    const permitted =
      ready &&
      replicaRollupBarrier(
        { id: rollup.id, manifest: canonicalJson(rollup.manifest) },
        rollup.manifest,
        peers,
        purpose
      );
    if (ready && !permitted && peers.verified && context.onRollupWait) {
      const coverage = rollupCoverageId(rollup.id);
      const waiting = peers.devices.filter(
        device =>
          !device.current &&
          device.state === "active" &&
          device.watermark &&
          device.watermark.rollup !== rollup.id &&
          device.watermark.rollup !== coverage
      );
      if (waiting.length)
        context.onRollupWait(
          peers,
          waiting.map(device => device.actor)
        );
    }
    return permitted;
  }

  private async remove(
    context: ReplicaMaintenanceContext,
    rollup: VerifiedReplicaRollup,
    names: readonly string[]
  ): Promise<boolean> {
    if (!names.length) return true;
    if (!this.provider.deleteObjects) return false;
    context.check();
    const stamp = this.source.driver.stamp();
    let confirm: (() => Promise<void>) | undefined;
    const remove = async () => {
      context.check();
      // 排队期间成员可能变化。持锁后重新核验，不能借普通设备查询再次申请同一把锁。
      const inspect = context.exclusive ? context.peersInExclusive : context.peers;
      if (
        !inspect ||
        this.source.driver.stamp() !== stamp ||
        context.shouldYield?.() ||
        !(await this.barrier({ ...context, peers: inspect }, rollup)) ||
        this.source.driver.stamp() !== stamp ||
        this.source.rollupReceipt()?.id !== rollup.id ||
        !this.provider.deleteObjects
      )
        return false;
      context.check();
      if (context.shouldYield?.() || this.source.driver.stamp() !== stamp) return false;
      const receipt = await deleteReplicaObjects(
        this.provider.deleteObjects.bind(this.provider),
        names
      );
      if (receipt.deleted.length !== names.length)
        throw new Error("REPLICA_DELETE_UNCONFIRMED: 删除回执不完整");
      confirm = context.trackPrune?.(names);
      return true;
    };
    try {
      if (!(await (context.exclusive ? context.exclusive(remove) : remove()))) return false;
    } catch (error) {
      context.check();
      if (!replicaDeletionUnavailable(error)) throw error;
      this.deletionUnavailable = true;
      if (error.message === "REPLICA_DELETE_FORBIDDEN") context.onDeletePermission?.(true);
      return false;
    }
    for (const name of names) {
      context.check();
      if ((await this.provider.get(name)) !== undefined)
        throw new Error("REPLICA_DELETE_UNCONFIRMED: 原件仍在滚动材料，等待重试删除");
    }
    await confirm?.();
    this.source.diagnostics.emit("transport", "prune", {
      count: names.length,
      eventHash: rollup.id,
    });
    return true;
  }

  private async prune(
    context: ReplicaMaintenanceContext,
    candidate: VerifiedReplicaRollup
  ): Promise<boolean> {
    if (!(await this.barrier(context, candidate))) return false;
    // 裁剪不继承发布和接纳的读取器，直接从原提供方重新取得并核验清单及全部替代页。
    const rollup = await readReplicaRollup(
      { get: this.provider.get.bind(this.provider) },
      {
        ...this.source.configuration,
        protocolEpoch: candidate.manifest.protocolEpoch,
        id: candidate.id,
      }
    );
    context.check();
    for (const kind of REPLICA_ROLLUP_SECTIONS)
      for await (const { part, bytes } of rollup.parts(kind, { check: context.check })) {
        context.check();
        if (rollup.fields)
          for (const item of readReplicaRollupPage(bytes, part)) {
            await rollup.fields(item, kind);
            context.check();
          }
      }
    for (const root of context.eventRoots) {
      for await (const names of this.names(context, root)) {
        for (let offset = 0; offset < names.length; offset += 128) {
          const batch = names.slice(offset, offset + 128),
            covered = new Set(
              this.source.archivedEncodings({
                id: rollup.id,
                hashes: batch.map(name => name.slice(root.length, -4)),
              })
            );
          if (
            !(await this.remove(
              context,
              rollup,
              batch.filter(name => covered.has(name.slice(root.length, -4)))
            ))
          )
            return false;
        }
      }
    }
    const parts = await readReplicaCheckpointPartNames(
      this.provider,
      context.dataRoot,
      rollup.manifest.original,
      rollup.manifest.baselineRowCount
    );
    for (let offset = 0; offset < parts.length; offset += 256)
      if (!(await this.remove(context, rollup, parts.slice(offset, offset + 256)))) return false;
    return true;
  }

  private async *names(
    context: ReplicaMaintenanceContext,
    root: string
  ): AsyncGenerator<readonly string[]> {
    const list = createReplicaList(this.provider);
    let after: string | undefined;
    const cursors = new Set<string>();
    do {
      context.check();
      const page = await list(root, after);
      context.check();
      if (
        !Array.isArray(page.names) ||
        new Set(page.names).size !== page.names.length ||
        page.names.some(
          name => !name.startsWith(root) || !/^[a-f0-9]{64}\.bin$/.test(name.slice(root.length))
        )
      )
        throw new Error("REPLICA_DELETE_INVALID: 对象列举越界，原材料保留");
      yield page.names;
      after = page.next || undefined;
      if (after && (!page.names.length || cursors.has(after)))
        throw new Error("REPLICA_DELETE_INVALID: 对象列举游标未前进");
      if (after) cursors.add(after);
    } while (after);
  }

  private async hasPrunable(
    context: ReplicaMaintenanceContext,
    rollup: VerifiedReplicaRollup
  ): Promise<boolean> {
    for (const root of context.eventRoots)
      for await (const names of this.names(context, root))
        for (let offset = 0; offset < names.length; offset += 128)
          if (
            this.source.archivedEncodings({
              id: rollup.id,
              hashes: names.slice(offset, offset + 128).map(name => name.slice(root.length, -4)),
            }).length
          )
            return true;
    const allowed = new Set(
      await readReplicaCheckpointPartNames(
        this.provider,
        context.dataRoot,
        rollup.manifest.original,
        rollup.manifest.baselineRowCount
      )
    );
    for await (const names of this.names(context, `${context.dataRoot}checkpoint-parts/`))
      if (names.some(name => allowed.has(name))) return true;
    return false;
  }

  async run(context: ReplicaMaintenanceContext): Promise<void> {
    if (this.generation !== context.generation) {
      this.generation = context.generation;
      this.peerBundle = undefined;
      this.verified = undefined;
      this.proof = undefined;
      this.pruned = undefined;
      this.takeoverCandidate = undefined;
      this.deletionUnavailable = false;
      this.inspected = -Infinity;
      this.belowLimit = undefined;
      this.deferredInspection = undefined;
      this.retryAfter = -Infinity;
      this.failures = 0;
    }
    const now = Date.now();
    if (
      now < this.retryAfter ||
      now - this.inspected < this.limits.intervalMs ||
      this.source.protocolEpoch === undefined ||
      this.source.protocolEpoch < 1 ||
      context.shouldYield?.()
    )
      return;
    await this.source.preparePeerHorizon();
    context.check();
    const stamp = this.source.driver.stamp();
    const position = this.source.peerPosition();
    if (!position.settled) return;
    this.inspected = now;
    if (this.provider.proveObjects && this.provider.targetIdentity) {
      const target = this.provider.targetIdentity;
      try {
        this.peerBundle = await publishPeerBundle(
          this.source.driver.db,
          this.source.configuration,
          this.provider,
          () => {
            context.check();
            if (context.shouldYield?.() || target !== this.provider.targetIdentity)
              throw new DOMException("设备副本已让出", "AbortError");
          },
          this.peerBundle
        );
      } catch {
        // 可选副本不可用时，原声明与滚动检查点仍可独立核验。
      }
      context.check();
      if (context.shouldYield?.() || target !== this.provider.targetIdentity) return;
    }
    try {
      context.check();
      const receipt = this.source.rollupReceipt({
        requireFrameIndex: false,
        coverageTarget: this.provider.targetIdentity,
      });
      const scope = { ...this.source.configuration, protocolEpoch: this.source.protocolEpoch };
      const manifestName =
        receipt && `${replicaRollupObjectRoot(scope)}manifests/${receipt.id}.json`;
      const bytes = manifestName
        ? await this.measure("rollup-manifest", () => this.provider.get(manifestName))
        : undefined;
      const missing = receipt && !bytes;
      context.check();
      if (context.shouldYield?.() || this.source.driver.stamp() !== stamp) return;
      const merge =
        context.rollupUnion !== undefined &&
        replicaVectorCovers(position.applied, context.rollupUnion);
      let due = merge || Boolean(missing) || this.due(stamp, position.applied, receipt);
      // 只有普通后继可以等待共同进度。首份、缺件修复、合并、升级和已有清单核验仍按原流程。
      if (due && receipt && !missing && !merge) {
        const previous = JSON.parse(receipt.manifest) as VerifiedReplicaRollup["manifest"];
        if (
          previous.current.profile === this.source.profile.hash &&
          previous.protocolEpoch === this.source.protocolEpoch &&
          previous.schemaRevision === this.schemaRevision
        ) {
          const peers = this.source.peerView();
          const upper = commonReplicaProgress(peers);
          // 兼容快照仍保留全部日志，历史冲突不能永久阻塞它的更新。
          due = !!upper.reason || archiveAdvanced(upper, previous.covered);
          context.onArchiveProgress?.(peers, upper);
          if (!due && upper.waiting.length) context.onRollupWait?.(peers, upper.waiting);
        }
      }
      if (
        !due &&
        receipt &&
        this.verified === receipt.id &&
        (this.pruned === receipt.id || this.deletionUnavailable || !this.provider.deleteObjects)
      )
        return;
      // 只缓存“暂不做”的决定，不能用它授权发布或删除。无推送时仍定期重新盘点。
      const inspectionKey =
        receipt && !missing && !merge && context.remoteWake !== undefined
          ? canonicalJson([
              receipt.id,
              position.applied,
              this.source.peerView(),
              due,
              context.remoteWake,
            ])
          : undefined;
      if (
        inspectionKey &&
        this.deferredInspection?.key === inspectionKey &&
        now < this.deferredInspection.until
      )
        return;
      this.deferredInspection = undefined;
      const deferInspection = () => {
        if (inspectionKey && !context.shouldYield?.())
          this.deferredInspection = { key: inspectionKey, until: Date.now() + 60 * 60_000 };
      };
      let rollup =
        receipt && bytes
          ? await readReplicaRollup(
              {
                get: name =>
                  name === manifestName ? Promise.resolve(bytes) : this.provider.get(name),
              },
              { ...scope, id: receipt.id }
            )
          : undefined;
      if (due || (receipt && this.verified !== receipt.id)) {
        if (!due && rollup) {
          if (this.deletionUnavailable || !this.provider.deleteObjects) return;
          const existing = rollup;
          if (!(await this.barrier(context, existing, "verify"))) return deferInspection();
          // 先给已完整接纳的设备一轮维护机会，避免普通接收刚复用完就重复下载。
          if (
            this.source.rollupReceipt()?.id !== existing.id &&
            this.takeoverCandidate !== existing.id
          ) {
            this.takeoverCandidate = existing.id;
            return;
          }
          if (!(await this.measure("rollup-inventory", () => this.hasPrunable(context, existing))))
            return deferInspection();
        }
        if (
          rollup &&
          due &&
          !merge &&
          rollup.manifest.current.profile === this.source.profile.hash &&
          !(await this.barrier(context, rollup, "verify"))
        )
          return deferInspection();
        if (due && context.onArchiveProgress) {
          const peers = this.source.peerView();
          const progress = await inspectArchiveProgress(
            this.source,
            commonReplicaProgress(peers),
            context.shouldYield
          );
          context.check();
          if (progress.reason === "changed" || context.shouldYield?.()) return;
          context.onArchiveProgress(peers, progress);
        }
        const target = this.provider.targetIdentity;
        const snapshotStamp = this.source.driver.stamp();
        let validate = guardArchiveInput(this.source, target);
        const checkSnapshot = () => {
          context.check();
          if (target !== this.provider.targetIdentity || this.provider.isCurrent?.() === false)
            throw new ReplicaProviderSessionChanged();
        };
        const checkArchive = () => {
          checkSnapshot();
          validate();
        };
        const snapshot = await this.measure("rollup-snapshot", () => this.snapshot(checkSnapshot));
        if (!snapshot) return;
        const verification: RollupVerification = {};
        let verifiedLocalBytes = 0;
        let read: RollupObjectRead;
        try {
          await context.yieldToSync?.();
          checkArchive();
          // 读事务固定前可能又进入了一批，后续检查也要涵盖这部分。
          if (this.source.driver.stamp() !== snapshotStamp)
            validate = guardArchiveInput(this.source, target);
          if (due && receipt && !merge && !missing)
            verification.previous = this.previousProof(target, receipt.id);
          const reader = due && target ? this.openReader?.(target) : undefined;
          read = reader
            ? (name, hit) =>
                reader(name, bytes => {
                  verifiedLocalBytes += bytes;
                  hit?.(bytes);
                })
            : this.provider.get.bind(this.provider);
          read.prepareRollup = reader?.prepareRollup;
          read.beginAdoption = reader?.beginAdoption;
          context.onProgress?.({ stage: due ? "publishing-rollup" : "verifying-rollup" });
          if ("execute" in snapshot) {
            const id = await this.measure("rollup-verify", () =>
              snapshot.execute(
                due ? undefined : rollup?.id,
                { ...context, check: checkSnapshot, checkArchive },
                verification,
                read
              )
            );
            context.check();
            if (id === undefined) return;
            if (!due && id !== rollup?.id) throw new Error("REPLICA_ROLLUP_INVALID");
            if (due)
              rollup = await readReplicaRollup(
                { get: read, prepareRollup: read.prepareRollup },
                { ...scope, id }
              );
          } else {
            rollup = await buildVerifiedReplicaRollup(
              snapshot.store,
              {
                list: createReplicaList(this.provider),
                get: async name => {
                  await context.yieldToSync?.();
                  checkSnapshot();
                  return read(name);
                },
                prepareRollup: read.prepareRollup,
                putImmutable: async (name, bytes) => {
                  await context.yieldToSync?.();
                  checkSnapshot();
                  if (name.includes("/rollups/manifests/")) checkArchive();
                  await this.provider.putImmutable(name, bytes);
                  context.onRollupUpload?.(bytes.byteLength);
                },
              },
              this.schemaRevision,
              this.policies,
              this.options,
              due ? undefined : rollup,
              context.onProgress,
              verification
            );
          }
        } finally {
          await snapshot.close();
        }
        if (!rollup) return;
        context.check();
        const verified = rollup;
        const check = () => {
          checkSnapshot();
          validate(verified.id);
        };
        const current = () => {
          check();
          return (
            this.source.driver.stamp() === snapshotStamp &&
            this.source.configuration.actor === scope.actor &&
            this.source.profile.hash === verified.manifest.current.profile &&
            this.source.protocolEpoch === verified.manifest.protocolEpoch &&
            this.schemaRevision === verified.manifest.schemaRevision
          );
        };
        await context.yieldToSync?.();
        check();
        let restoredPages = 0;
        const result = await this.measure("rollup-adopt", () =>
          receiveReplicaRollup(
            this.source,
            verified,
            this.schemaRevision,
            check,
            context.exclusive,
            due && !merge && !missing && target && verification.restoredId === verified.id
              ? {
                  id: verification.restoredId,
                  provider: { get: read },
                  current,
                  beginAdoption: read.beginAdoption,
                  reused(pages, bytes) {
                    restoredPages = pages;
                    verifiedLocalBytes += bytes;
                  },
                }
              : undefined
          )
        );
        check();
        if (!result.adopted) return;
        this.verified = rollup.id;
        this.saveProof(
          target,
          verification.confirmed?.id === rollup.id ? verification.confirmed : undefined
        );
        this.source.diagnostics.emit("transport", "summary", {
          step: "rollup-history",
          mode: verification.reused ? "append" : "full",
          count: verification.replayed,
          reusedEvents: verification.reused,
          reusedPages: verification.reusedPages,
          verifiedLocalBytes,
          restoredPages,
        });
        if (due)
          this.source.diagnostics.emit("transport", "rollup", {
            count: rollup.manifest.currentRowCount,
            eventHash: rollup.id,
          });
        this.failures = 0;
        this.retryAfter = -Infinity;
      }
      if (
        rollup &&
        !this.deletionUnavailable &&
        this.provider.deleteObjects &&
        this.verified === rollup.id &&
        this.pruned !== rollup.id &&
        !context.shouldYield?.()
      ) {
        const verified = rollup;
        if (await this.measure("rollup-prune", () => this.prune(context, verified)))
          this.pruned = verified.id;
        else if (verified.id === receipt?.id) deferInspection();
      }
    } catch (error) {
      if (error instanceof ReplicaProviderSessionChanged) throw error;
      if (error instanceof DOMException && error.name === "AbortError") return;
      // 完整校验可能比例行检查间隔更长，从失败时刻开始退避，避免积压的唤醒立即重跑。
      this.failures = Math.min(this.failures + 1, 4);
      this.retryAfter =
        Date.now() + Math.min(3600000, this.limits.intervalMs * 10 * 2 ** (this.failures - 1));
      this.source.diagnostics.changed("transport", "unconfirmed", {}, error);
    }
  }
}

import { classifyPeer, confirmedRetirements, inspectInvalidPeers } from "./peer-evidence";
import { replicaDeviceRetired } from "./progress";
import { replicaEventActors } from "./applied-horizon";
import type { ReplicaDriver } from "./driver";
import {
  canonicalJson,
  decodeReplicaPeerRecord,
  encodeReplicaPeerRecord,
  MAX_COUNTER,
  type ReplicaPeerRecord,
  type ReplicaPeerWatermark,
} from "@tau/db-schema/replication";
import { Buffer } from "./bytes";
import { bytesHash } from "./objects";
import type { ReplicaConfiguration } from "./store";

export interface ReplicaPeerDevice {
  readonly actor: string;
  readonly name: string;
  readonly current: boolean;
  readonly state: "active" | "retired" | "unconfirmed";
  readonly watermark?: ReplicaPeerWatermark;
}
export interface ReplicaPeerView {
  readonly devices: readonly ReplicaPeerDevice[];
  readonly verified: boolean;
  readonly issue?: "unreadable" | "invalid" | "fork" | "unconfirmed" | "retirement-pending";
  readonly retirementDigests?: readonly string[];
  readonly forkDigests?: readonly string[];
  readonly recovered?: boolean;
  readonly localPending?: boolean;
}
export interface ReplicaPeerPosition {
  readonly localSequence: string;
  readonly applied: Readonly<Record<string, string>>;
  readonly settled: boolean;
}
export interface ReplicaPeerReceipt {
  readonly published: bigint;
  readonly digest: string;
  readonly status: "known" | "invalid";
  readonly actor: string | null;
}
export interface ReplicaPeerEndpoint {
  peerPosition(): ReplicaPeerPosition | Promise<ReplicaPeerPosition>;
  preparePeerWatermark(input: {
    deviceName?: string;
    schemaRevision: number;
    publishedSequence?: string;
    coverageTarget?: string;
    now: number;
  }): Uint8Array | Promise<Uint8Array>;
  peerView(mode?: "maintenance"): ReplicaPeerView | Promise<ReplicaPeerView>;
  peerRecords(): readonly Uint8Array[] | Promise<readonly Uint8Array[]>;
  knownPeerRecords(
    hashes: readonly string[]
  ): readonly ReplicaPeerReceipt[] | Promise<readonly ReplicaPeerReceipt[]>;
  receivePeer(bytes: Uint8Array): "known" | "invalid" | Promise<"known" | "invalid">;
  confirmPeer(digest: string): void | Promise<void>;
  retirePeer(actor: string): Uint8Array | Promise<Uint8Array>;
}
const position = (record: ReplicaPeerWatermark) =>
  canonicalJson(
    Object.fromEntries(
      Object.entries(record).filter(([key]) => key !== "sequence" && key !== "updatedAt")
    )
  );

export type PeerRow = {
  digest: string;
  payload: Uint8Array;
  actor_id: string;
  issuer_id: string;
  sequence: bigint;
  kind: string;
  published: bigint;
};
type PeerKey = Pick<PeerRow, "digest" | "kind" | "issuer_id" | "sequence">;
interface PeerSelection {
  stamp: string;
  keys: PeerKey[];
  forks?: Set<string>;
  invalid?: boolean;
  historyVerified?: boolean;
}
const peerRecordsSql =
  "WITH latest AS (SELECT issuer_id,MAX(sequence) AS watermark FROM replica_peer_records WHERE status='known' AND kind='watermark' GROUP BY issuer_id) SELECT digest,payload,actor_id,issuer_id,sequence,kind,published FROM replica_peer_records LEFT JOIN latest USING(issuer_id) WHERE status='known' AND (kind='retirement' OR sequence=watermark) ORDER BY issuer_id,sequence,digest";
const forkedPeerSql =
  "SELECT DISTINCT issuer_id FROM replica_peer_records WHERE status='known' GROUP BY issuer_id,sequence HAVING count(*)>1";
const invalidPeerSql = "SELECT 1 FROM replica_peer_records WHERE status='invalid' LIMIT 1";

export function readReplicaPeerRow(
  row: PeerRow,
  scope: Pick<ReplicaConfiguration, "source" | "epoch">
) {
  if (bytesHash(row.payload) !== row.digest)
    throw new Error("REPLICA_PEER_INVALID: 本机设备记录损坏，原材料保留");
  const record = decodeReplicaPeerRecord(row.payload);
  if (record.source !== scope.source || record.epoch !== scope.epoch)
    throw new Error("REPLICA_PEER_INVALID");
  if (
    record.actor !== row.actor_id ||
    record.issuer !== row.issuer_id ||
    BigInt(record.sequence) !== row.sequence ||
    record.kind !== row.kind
  )
    throw new Error("REPLICA_PEER_INVALID: 设备投影与原包不符");
  return { record, digest: row.digest, confirmed: row.published === 1n };
}

/** 设备声明是本机耐久元数据；退役不可被后继active声明撤销。 */
export class ReplicaPeers {
  constructor(
    private readonly driver: ReplicaDriver,
    private readonly configuration: ReplicaConfiguration
  ) {}

  private get db() {
    return this.driver.db;
  }
  #page?: { stamp: string; rows: PeerRow[]; invalid: boolean; forks: Set<string> };
  #selection?: PeerSelection;
  #receipt?: { selection?: PeerSelection };

  readSelection() {
    const keys = this.db
      .prepare(`SELECT digest,issuer_id,sequence,kind FROM (${peerRecordsSql})`)
      .all() as PeerKey[];
    const forks = new Set(this.db.prepare(forkedPeerSql).pluck().all() as string[]);
    return { keys, forks, invalid: Boolean(this.db.prepare(invalidPeerSql).get()) };
  }

  acceptSelection(stamp: string, selection: ReturnType<ReplicaPeers["readSelection"]>) {
    this.#selection = { ...selection, stamp };
    this.#page = undefined;
  }

  hasSelection(stamp: string) {
    return this.#selection?.stamp === stamp;
  }

  advanceFacts(previous: string, stamp: string) {
    if (this.#selection?.stamp !== previous) return;
    this.#selection.stamp = stamp;
    this.#page = undefined;
  }

  private selection(stamp: string) {
    return this.#selection?.stamp === stamp ? this.#selection : undefined;
  }

  // 水位写入与恢复标记共用外层事务，选择集也只能在这次提交成功后交付。
  commitReceipt<T>(body: () => T): T {
    return this.write(selection => {
      this.#receipt = { selection };
      try {
        return body();
      } finally {
        this.#receipt = undefined;
      }
    });
  }

  // 只缓存摘要键。原件与发布确认仍取自当前连接，嵌套事务不能提前交付可复用结果。
  private write<T>(body: (selection?: PeerSelection) => T): T {
    if (this.#receipt) return body(this.#receipt.selection);
    const nested = this.db.inTransaction;
    let selection: PeerSelection | undefined;
    const result = this.db
      .transaction(() => {
        if (!nested && this.#selection) selection = this.selection(this.driver.stamp());
        this.#selection = undefined;
        this.#page = undefined;
        const value = body(selection);
        if (selection) selection.stamp = this.driver.stamp();
        return value;
      })
      .immediate();
    this.#selection = selection;
    return result;
  }

  // 设备水位原包分散在历史页中，按同一原生快照筛选，仍逐份核对摘要、身份和投影。
  async preparePageRecords(
    read: (sql: string) => Promise<readonly Record<string, unknown>[] | undefined>
  ) {
    const before = this.driver.stamp();
    if (this.#page?.stamp === before || this.selection(before)) return;
    const result =
      await read(`WITH selected AS (${peerRecordsSql} LIMIT 513), forks AS (${forkedPeerSql} LIMIT 513)
      SELECT 0 AS summary,digest,payload,actor_id,issuer_id,sequence,kind,published FROM selected
      UNION ALL SELECT 1,NULL,NULL,NULL,issuer_id,NULL,NULL,NULL FROM forks
      UNION ALL SELECT 2,NULL,NULL,NULL,NULL,count(*)+(SELECT count(*) FROM forks),NULL,EXISTS(${invalidPeerSql}) FROM selected
      ORDER BY summary,issuer_id,sequence,digest`);
    const summary = result?.at(-1);
    if (
      !result ||
      !summary ||
      summary.summary !== 2n ||
      summary.sequence !== BigInt(result.length - 1) ||
      result.length > 513 ||
      (summary.published !== 0n && summary.published !== 1n) ||
      this.driver.stamp() !== before
    )
      return;
    const rows: PeerRow[] = [];
    const forks = new Set<string>();
    for (const record of result.slice(0, -1)) {
      if (record.summary === 0n) rows.push(record as PeerRow);
      else if (record.summary === 1n && typeof record.issuer_id === "string")
        forks.add(record.issuer_id);
      else return;
    }
    this.#page = {
      forks,
      stamp: before,
      rows,
      invalid: summary.published === 1n,
    };
  }

  private record(
    selection: PeerSelection | undefined,
    bytes: Uint8Array,
    value?: ReplicaPeerRecord,
    published = false
  ): void {
    const digest = bytesHash(bytes);
    // 旧读取器可能不认识当前版本。仅允许同一原件在重新接收后补齐空投影。
    const saved = this.db
      .prepare(
        `INSERT INTO replica_peer_records(digest,payload,status,actor_id,issuer_id,sequence,kind,published)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(digest) DO UPDATE SET
          published=max(published,excluded.published), status=excluded.status,
          actor_id=excluded.actor_id, issuer_id=excluded.issuer_id, sequence=excluded.sequence, kind=excluded.kind
        WHERE payload=excluded.payload AND (
          (status='invalid' AND actor_id IS NULL AND issuer_id IS NULL AND sequence IS NULL AND kind IS NULL
            AND (excluded.status='invalid' OR excluded.published=1))
          OR (status=excluded.status AND actor_id=excluded.actor_id AND issuer_id=excluded.issuer_id
            AND sequence=excluded.sequence AND kind=excluded.kind))`
      )
      .run(
        digest,
        Buffer.from(bytes),
        value ? "known" : "invalid",
        value?.actor ?? null,
        value?.issuer ?? null,
        value ? BigInt(value.sequence) : null,
        value?.kind ?? null,
        Number(published)
      );
    if (!saved.changes) throw new Error("REPLICA_PEER_INVALID: 设备原件与已有记录不符");
    if (value?.issuer === this.configuration.actor)
      this.db
        .prepare(
          "INSERT INTO replica_peer_counter VALUES('main',?) ON CONFLICT(id) DO UPDATE SET sequence=max(sequence,excluded.sequence)"
        )
        .run(BigInt(value.sequence));
    if (!selection) return;
    if (!value) {
      selection.invalid = true;
      return;
    }
    if (selection.invalid) selection.invalid = undefined;
    const sequence = BigInt(value.sequence);
    // 更旧的分叉仍撤销安全资格，即使分叉两边都已被后继水位覆盖。
    if (
      selection.forks &&
      this.db
        .prepare(
          "SELECT 1 FROM replica_peer_records WHERE status='known' AND issuer_id=? AND sequence=? AND digest<>? LIMIT 1"
        )
        .get(value.issuer, sequence, digest)
    )
      selection.forks.add(value.issuer);
    if (selection.keys.some(key => key.digest === digest)) return;
    if (value.kind === "watermark") {
      const own = (key: PeerKey) => key.kind === "watermark" && key.issuer_id === value.issuer;
      if (selection.keys.some(key => own(key) && key.sequence > sequence)) return;
      selection.keys = selection.keys.filter(key => !own(key) || key.sequence === sequence);
    }
    selection.keys.push({ digest, issuer_id: value.issuer, sequence, kind: value.kind });
  }

  receive(bytes: Uint8Array): "known" | "invalid" {
    if (bytes.byteLength > 1024 * 1024) throw new Error("REPLICA_PEER_CAPACITY");
    const evidence = classifyPeer(bytes, this.configuration);
    const value = evidence.kind === "known" ? evidence.record : undefined;
    this.write(selection => this.record(selection, bytes, value, true));
    return value ? "known" : "invalid";
  }

  private watermarkFork(issuer: string): string[] | undefined {
    const rows = this.db
      .prepare(
        `SELECT digest,payload,actor_id,issuer_id,sequence,kind,published FROM replica_peer_records
      WHERE status='known' AND issuer_id=? AND sequence IN (
        SELECT sequence FROM replica_peer_records WHERE status='known' AND issuer_id=?
        GROUP BY sequence HAVING count(*)>1)`
      )
      .iterate(issuer, issuer) as Iterable<PeerRow>;
    const digests: string[] = [];
    for (const row of rows) {
      const { record, confirmed } = readReplicaPeerRow(row, this.configuration);
      if (!confirmed || record.kind !== "watermark") return;
      digests.push(row.digest);
    }
    return digests.length >= 2 ? digests : undefined;
  }

  private records() {
    const stamp = this.driver.stamp();
    if (this.#page?.stamp !== stamp) this.#page = undefined;
    const page = this.#page;
    const selection = this.selection(stamp);
    const rows =
      page?.rows ??
      ((selection
        ? this.db
            .prepare(
              "SELECT digest,payload,actor_id,issuer_id,sequence,kind,published FROM replica_peer_records WHERE digest IN (SELECT value FROM json_each(?)) AND status='known' ORDER BY issuer_id,sequence,digest"
            )
            .all(JSON.stringify(selection.keys.map(key => key.digest)))
        : this.db.prepare(peerRecordsSql).all()) as PeerRow[]);
    if (selection && rows.length !== selection.keys.length) throw new Error("REPLICA_PEER_INVALID");
    const result = rows.map(row => readReplicaPeerRow(row, this.configuration));
    if (!selection && !this.db.inTransaction && this.driver.stamp() === stamp) {
      this.#selection = {
        stamp,
        keys: rows.map(({ digest, issuer_id, sequence, kind }) => ({
          digest,
          issuer_id,
          sequence,
          kind,
        })),
        invalid: page?.invalid,
        forks: page?.forks,
      };
    }
    return result;
  }

  private verifyHistory() {
    const stamp = this.driver.stamp();
    if (this.selection(stamp)?.historyVerified) return;
    // 错误的历史投影能隐藏同序分叉。按连接快照流式核对，普通设备展示不扫描历史。
    const rows = this.db
      .prepare(
        "SELECT digest,payload,actor_id,issuer_id,sequence,kind,published FROM replica_peer_records WHERE status='known'"
      )
      .iterate() as Iterable<PeerRow>;
    for (const row of rows) readReplicaPeerRow(row, this.configuration);
    const selection = this.readSelection();
    if (stamp !== this.driver.stamp()) throw new Error("REPLICA_PLAN_STALE");
    this.#page = undefined;
    this.#selection = { stamp, ...selection, historyVerified: true };
  }

  view(mode?: "maintenance"): ReplicaPeerView {
    if (mode === "maintenance") this.verifyHistory();
    const envelopes = this.records();
    const selection = this.selection(this.driver.stamp());
    const forks =
      selection?.forks ?? new Set(this.db.prepare(forkedPeerSql).pluck().all() as string[]);
    // 原生筛选返回的声明也要独立核对，不能靠副本的历史分组掩盖重复序号。
    const identities = new Set<string>();
    for (const { record } of envelopes) {
      const identity = canonicalJson([record.issuer, record.sequence]);
      if (identities.has(identity)) forks.add(record.issuer);
      identities.add(identity);
    }
    const invalid = selection?.invalid ?? Boolean(this.db.prepare(invalidPeerSql).get());
    if (selection) {
      selection.forks = forks;
      selection.invalid = invalid;
    }
    const unresolved = invalid ? inspectInvalidPeers(this.db, this.configuration) : undefined;
    const actors = new Set<string>([this.configuration.actor]);
    const sources = this.db
      .prepare(`${replicaEventActors} SELECT actor FROM sources WHERE actor IS NOT NULL`)
      .pluck();
    for (const actor of sources.iterate() as Iterable<string>) actors.add(actor);
    const watermarks = new Map<string, ReplicaPeerWatermark>();
    const pending = new Set<string>();
    if (unresolved?.localPending) pending.add(this.configuration.actor);
    const retirements: ReplicaPeerRecord[] = [];
    const retirementDigests: string[] = [];
    for (const { record, confirmed, digest } of envelopes) {
      actors.add(record.actor);
      actors.add(record.issuer);
      if (!confirmed) pending.add(record.actor);
      if (record.kind === "watermark") watermarks.set(record.actor, record);
      else {
        retirements.push(record);
        if (confirmed) retirementDigests.push(digest);
      }
    }
    const retired = confirmedRetirements(new Set(watermarks.keys()), retirements, forks, pending);
    const forkDigests: string[] = [];
    for (const issuer of forks) {
      if (!retired.has(issuer)) continue;
      const digests = this.watermarkFork(issuer);
      if (!digests) retired.delete(issuer);
      else for (const digest of digests) forkDigests.push(digest);
    }
    const targets = new Set(retirements.map(record => record.actor));
    const devices = [...actors].sort().map(actor => {
      const watermark = watermarks.get(actor);
      const state = retired.has(actor)
        ? ("retired" as const)
        : watermark && !targets.has(actor) && !pending.has(actor) && !forks.has(actor)
          ? ("active" as const)
          : ("unconfirmed" as const);
      return {
        actor,
        name: watermark?.name ?? "Tau",
        current: actor === this.configuration.actor,
        state,
        ...(watermark ? { watermark } : {}),
      };
    });
    const issue =
      unresolved && !unresolved.isolated
        ? "invalid"
        : retirements.some(record => pending.has(record.actor))
          ? "retirement-pending"
          : devices.some(device => device.state === "unconfirmed")
            ? forks.size
              ? "fork"
              : "unconfirmed"
            : undefined;
    return {
      devices,
      verified: !issue,
      ...(issue ? { issue } : {}),
      ...(unresolved?.localPending ? { localPending: true } : {}),
      ...(retirementDigests.length ? { retirementDigests: retirementDigests.sort() } : {}),
      ...(forkDigests.length ? { forkDigests: forkDigests.sort() } : {}),
      ...(invalid || forks.size ? { recovered: true } : {}),
    };
  }

  confirm(digest: string): void {
    this.write(() =>
      this.db
        .prepare("UPDATE replica_peer_records SET published=1 WHERE digest=? AND published=0")
        .run(digest)
    );
  }

  known(digests: readonly string[]): readonly ReplicaPeerReceipt[] {
    return this.db
      .prepare(
        "SELECT digest,status,actor_id AS actor,published FROM replica_peer_records WHERE digest IN(SELECT value FROM json_each(?))"
      )
      .all(JSON.stringify(digests)) as ReplicaPeerReceipt[];
  }

  outgoing(): readonly Uint8Array[] {
    return this.records().map(item => encodeReplicaPeerRecord(item.record));
  }

  private allocate(make: (sequence: string) => ReplicaPeerRecord): Uint8Array {
    return this.write(selection => {
      const local =
        (this.db
          .prepare("SELECT sequence FROM replica_peer_counter WHERE id='main'")
          .pluck()
          .get() as bigint | undefined) ?? 0n;
      const received = this.db
        .prepare(
          "SELECT COALESCE(MAX(sequence),0) FROM replica_peer_records WHERE status='known' AND issuer_id=?"
        )
        .pluck()
        .get(this.configuration.actor) as bigint;
      const current = local > received ? local : received;
      if (current >= MAX_COUNTER) throw new Error("REPLICA_PEER_CAPACITY");
      const record = make((current + 1n).toString());
      const bytes = encodeReplicaPeerRecord(record);
      this.record(selection, bytes, record);
      return bytes;
    });
  }

  private recordsForIssue() {
    const records = this.records();
    if (
      records.some(
        item => item.record.kind === "retirement" && item.record.actor === this.configuration.actor
      )
    )
      throw new Error(replicaDeviceRetired);
    const invalid =
      this.selection(this.driver.stamp())?.invalid ??
      Boolean(this.db.prepare(invalidPeerSql).get());
    if (invalid && inspectInvalidPeers(this.db, this.configuration).localPending)
      throw new Error("REPLICA_PEER_INVALID: 本机设备原件尚未核实");
    return records;
  }

  watermark(
    input: Omit<
      ReplicaPeerWatermark,
      | "format"
      | "version"
      | "kind"
      | "source"
      | "epoch"
      | "actor"
      | "issuer"
      | "sequence"
      | "updatedAt"
    >,
    now: number
  ): Uint8Array {
    const records = this.recordsForIssue();
    const base = {
      ...input,
      format: "tau-replica-peer" as const,
      version: 1 as const,
      kind: "watermark" as const,
      source: this.configuration.source,
      epoch: this.configuration.epoch,
      actor: this.configuration.actor,
      issuer: this.configuration.actor,
    };
    const latest = records
      .map(item => item.record)
      .filter(record => record.kind === "watermark" && record.actor === this.configuration.actor)
      .at(-1) as ReplicaPeerWatermark | undefined;
    if (
      latest &&
      position(latest) ===
        position({ ...base, sequence: latest.sequence, updatedAt: latest.updatedAt })
    )
      return encodeReplicaPeerRecord(latest);
    return this.allocate(sequence => ({ ...base, sequence, updatedAt: now }));
  }

  retire(actor: string, now: number): Uint8Array {
    const view = this.view();
    if (!view.devices.some(device => device.actor === actor))
      throw new Error("REPLICA_PEER_UNKNOWN");
    const records = this.recordsForIssue();
    if (actor === this.configuration.actor) throw new Error("REPLICA_PEER_INVALID");
    const retired = view.devices.some(
      device => device.actor === actor && device.state === "retired"
    );
    const previous = records.find(
      ({ record }) =>
        record.kind === "retirement" &&
        record.actor === actor &&
        (record.issuer === this.configuration.actor ||
          (retired &&
            view.devices.some(
              device => device.actor === record.issuer && device.state === "active"
            )))
    )?.record;
    if (previous) return encodeReplicaPeerRecord(previous);
    return this.allocate(sequence => ({
      format: "tau-replica-peer",
      version: 1,
      kind: "retirement",
      source: this.configuration.source,
      epoch: this.configuration.epoch,
      actor,
      issuer: this.configuration.actor,
      sequence,
      updatedAt: now,
    }));
  }
}

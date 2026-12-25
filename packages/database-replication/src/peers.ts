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
  peerView(): ReplicaPeerView | Promise<ReplicaPeerView>;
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

type PeerRow = {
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
}
const peerRecordsSql =
  "WITH latest AS (SELECT issuer_id,MAX(sequence) AS watermark FROM replica_peer_records WHERE status='known' AND kind='watermark' GROUP BY issuer_id) SELECT digest,payload,actor_id,issuer_id,sequence,kind,published FROM replica_peer_records LEFT JOIN latest USING(issuer_id) WHERE status='known' AND (kind='retirement' OR sequence=watermark) ORDER BY issuer_id,sequence,digest";
const forkedPeerSql =
  "SELECT DISTINCT issuer_id FROM replica_peer_records WHERE status='known' GROUP BY issuer_id,sequence HAVING count(*)>1";
const invalidPeerSql = "SELECT 1 FROM replica_peer_records WHERE status='invalid' LIMIT 1";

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
    this.db
      .prepare(
        "INSERT INTO replica_peer_records(digest,payload,status,actor_id,issuer_id,sequence,kind,published) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(digest) DO UPDATE SET published=max(published,excluded.published)"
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
    let value: ReplicaPeerRecord | undefined;
    try {
      value = decodeReplicaPeerRecord(bytes);
      if (value.source !== this.configuration.source || value.epoch !== this.configuration.epoch)
        value = undefined;
    } catch {
      value = undefined;
    }
    this.write(selection => this.record(selection, bytes, value, true));
    return value ? "known" : "invalid";
  }

  private records(): { record: ReplicaPeerRecord; confirmed: boolean }[] {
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
    const result = rows.map(row => {
      if (bytesHash(row.payload) !== row.digest)
        throw new Error("REPLICA_PEER_INVALID: 本机设备记录损坏，原材料保留");
      const record = decodeReplicaPeerRecord(row.payload);
      if (record.source !== this.configuration.source || record.epoch !== this.configuration.epoch)
        throw new Error("REPLICA_PEER_INVALID");
      if (
        record.actor !== row.actor_id ||
        record.issuer !== row.issuer_id ||
        BigInt(record.sequence) !== row.sequence ||
        record.kind !== row.kind
      )
        throw new Error("REPLICA_PEER_INVALID: 设备投影与原包不符");
      return { record, confirmed: row.published === 1n };
    });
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

  view(): ReplicaPeerView {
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
    const actors = new Set<string>([this.configuration.actor]);
    const sources = this.db
      .prepare(`${replicaEventActors} SELECT actor FROM sources WHERE actor IS NOT NULL`)
      .pluck();
    for (const actor of sources.iterate() as Iterable<string>) actors.add(actor);
    const watermarks = new Map<string, ReplicaPeerWatermark>();
    const retired = new Set<string>();
    const uncertain = new Set(forks);
    for (const { record, confirmed } of envelopes) {
      actors.add(record.actor);
      actors.add(record.issuer);
      if (record.kind === "watermark") watermarks.set(record.actor, record);
      else retired.add(record.actor);
      if (!confirmed || forks.has(record.issuer)) uncertain.add(record.actor);
    }
    const devices = [...actors].sort().map(actor => {
      const watermark = watermarks.get(actor);
      const state = uncertain.has(actor)
        ? ("unconfirmed" as const)
        : retired.has(actor)
          ? ("retired" as const)
          : watermark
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
    return {
      devices,
      verified: !forks.size && !invalid && devices.every(device => device.state !== "unconfirmed"),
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
    const previous = this.recordsForIssue()
      .map(item => item.record)
      .find(record => record.kind === "retirement" && record.actor === actor);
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

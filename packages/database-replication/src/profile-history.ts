import {
  classifyReplicaSchemaChange,
  decodeReplicaCheckpoint,
  readLogicalRows,
  readObject,
  UnsupportedReplicaProtocol,
  type ReplicaCodecs,
  type ReplicaDecodeLimits,
  type ReplicaEvent,
  type Mutation,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import { decodeUtf8, isReplicaBytes } from "./bytes";
import { decodeReplicaProfileMaterial } from "./schema-history";
import type { ReplicaDriver } from "./driver";
import { prepareReplicaProfileUpgrade } from "./profile-upgrade";

/** 历史路径与可证明纯新增的旧规则只产生派生视图，原检查点及事件继续保留。 */
export class ReplicaProfileHistory {
  private readonly future = new Set<string>();
  private readonly prior = new Set<string>();
  private readonly active = new Map<
    string,
    {
      profile: ReplicationProfile;
      bytes: number;
      upgrade?: ReturnType<typeof prepareReplicaProfileUpgrade>;
    }
  >();
  private activeBytes = 0;
  private readonly profiles: readonly ReplicationProfile[];
  private readonly positions = new Map<string, number>();
  private currentCodecs?: ReplicaCodecs;
  private readonly upgrades: readonly ReturnType<typeof prepareReplicaProfileUpgrade>[];
  constructor(
    private readonly driver: ReplicaDriver,
    private readonly current: ReplicationProfile,
    previous: readonly ReplicationProfile[],
    private readonly codecs: ReplicaCodecs
  ) {
    this.profiles = [...previous, current];
    for (const [index, profile] of this.profiles.entries()) {
      if (this.positions.has(profile.hash))
        throw new Error("REPLICA_PROFILE_MIGRATION_REQUIRED: 历史规则路径重复");
      this.positions.set(profile.hash, index);
    }
    this.upgrades = previous.map((profile, index) => {
      const next = this.profiles[index + 1];
      if (!next) throw new Error("REPLICA_PROFILE_MIGRATION_REQUIRED: 历史规则路径缺失");
      return prepareReplicaProfileUpgrade(driver, profile, next, this.bindCodecs(next));
    });
  }
  private bindCodecs(profile: ReplicationProfile) {
    if (profile === this.current && this.currentCodecs) return this.currentCodecs;
    const bound = Object.fromEntries(
      Object.entries(this.codecs).map(([name, codec]) => [
        name,
        codec.forProfile?.(profile, this.codecs) ?? codec,
      ])
    );
    if (profile === this.current) this.currentCodecs = bound;
    return bound;
  }
  private index(hash: unknown): number {
    const index = typeof hash === "string" ? this.positions.get(hash) : undefined;
    if (index === undefined)
      throw new UnsupportedReplicaProtocol("复制schema缺少显式升级路径，原材料保留");
    return index;
  }
  accepts(hash: string): boolean {
    return this.positions.has(hash);
  }
  private load(hash: string) {
    const known = this.active.get(hash);
    if (known) {
      this.active.delete(hash);
      this.active.set(hash, known);
      return known;
    }
    if (!this.prior.has(hash) && !this.future.has(hash))
      throw new UnsupportedReplicaProtocol("复制schema缺少显式升级路径，原材料保留");
    const bytes = this.driver.db
      .prepare("SELECT material FROM replica_schema_versions WHERE profile_hash=?")
      .pluck()
      .get(hash);
    if (!isReplicaBytes(bytes)) throw new UnsupportedReplicaProtocol("复制schema原材料缺失");
    return this.remember(
      decodeReplicaProfileMaterial(bytes, hash),
      bytes.byteLength,
      this.prior.has(hash)
    );
  }
  private remember(profile: ReplicationProfile, bytes: number, prior: boolean) {
    const entry = {
      profile,
      bytes,
      upgrade: prior
        ? prepareReplicaProfileUpgrade(
            this.driver,
            profile,
            this.current,
            this.bindCodecs(this.current)
          )
        : undefined,
    };
    // 只驻留近期实际使用的旁支版本。显式升级链按原顺序独立核验。
    if (bytes <= 8 * 1024 * 1024) {
      while (this.active.size >= 8 || this.activeBytes + bytes > 8 * 1024 * 1024) {
        const oldest = this.active.entries().next().value;
        if (!oldest) break;
        this.activeBytes -= oldest[1].bytes;
        this.active.delete(oldest[0]);
      }
      this.active.set(profile.hash, entry);
      this.activeBytes += bytes;
    }
    return entry;
  }
  private priorUpgrade(hash: string) {
    if (!this.prior.has(hash)) return;
    const upgrade = this.load(hash).upgrade;
    if (!upgrade) throw new UnsupportedReplicaProtocol("复制schema缺少显式升级路径，原材料保留");
    return upgrade;
  }
  storedProfile(hash: string): ReplicationProfile {
    return this.profiles[this.positions.get(hash) ?? -1] ?? this.load(hash).profile;
  }
  get hasFutureSchema(): boolean {
    return this.future.size > 0;
  }
  private schemaDirection(profile: ReplicationProfile) {
    if (this.accepts(profile.hash) || this.future.has(profile.hash) || this.prior.has(profile.hash))
      return "known";
    // 仅普通索引有差异时双向都可升级，没有未知字段需要留待未来版本处理。
    if (classifyReplicaSchemaChange(profile, this.current).kind !== "breaking") return "prior";
    if (classifyReplicaSchemaChange(this.current, profile).kind === "additive") return "future";
    return "incompatible";
  }
  canReadSchema(profile: ReplicationProfile): boolean {
    return this.schemaDirection(profile) !== "incompatible";
  }
  registerSchema(profile: ReplicationProfile, bytes: number): void {
    const direction = this.schemaDirection(profile);
    if (direction === "known") return;
    if (direction === "incompatible")
      throw new UnsupportedReplicaProtocol(
        "REPLICA_PROTOCOL_EPOCH_REQUIRED: 新规则改变既有存储契约"
      );
    this.remember(profile, bytes, direction === "prior");
    if (direction === "future") this.future.add(profile.hash);
    else this.prior.add(profile.hash);
  }
  frameProfile(bytes: Uint8Array): ReplicationProfile {
    if (!this.upgrades.length && !this.future.size && !this.prior.size) return this.current;
    return this.decodedProfile(readObject(JSON.parse(decodeUtf8(bytes))));
  }
  decodedProfile(value: Record<string, unknown>): ReplicationProfile {
    const event = value.kind === "publication" ? readObject(value.event) : value;
    if (
      typeof event.profile === "string" &&
      (this.future.has(event.profile) || this.prior.has(event.profile))
    )
      return this.load(event.profile).profile;
    const profile = this.profiles[this.index(event.profile)];
    if (!profile) throw new UnsupportedReplicaProtocol("复制schema缺失");
    return profile;
  }
  checkpoint(bytes: Uint8Array) {
    const first = this.frameProfile(bytes);
    const prior = this.priorUpgrade(first.hash);
    if (prior) return prior.checkpoint(bytes);
    let checkpoint = decodeReplicaCheckpoint(bytes, first);
    for (let index = this.index(first.hash); index < this.upgrades.length; index++) {
      const upgrade = this.upgrades[index];
      if (!upgrade) throw new UnsupportedReplicaProtocol("复制schema升级路径缺失");
      checkpoint = upgrade.decodedCheckpoint(checkpoint);
    }
    return checkpoint;
  }
  rows(input: unknown, hash: string, checkpoint: string) {
    const prior = this.priorUpgrade(hash);
    if (prior) return prior.rows(input, checkpoint);
    const index = this.index(hash);
    const profile = this.profiles[index];
    if (!profile) throw new UnsupportedReplicaProtocol("复制schema缺失");
    let rows = readLogicalRows(input, profile);
    for (let i = index; i < this.upgrades.length; i++)
      rows = this.upgrades[i].decodedRows(rows, checkpoint);
    return rows;
  }
  convert(event: ReplicaEvent, limits: ReplicaDecodeLimits): ReplicaEvent {
    const prior = this.priorUpgrade(event.profile);
    if (prior) return prior.decodedEvent(event, limits);
    if (this.future.has(event.profile)) {
      return {
        ...event,
        profile: this.current.hash,
        mutations: event.mutations.flatMap<Mutation>(mutation => {
          const table = this.current.tables.find(table => table.name === mutation.row.table);
          if (!table) return [];
          if (mutation.kind === "delete") return [mutation];
          const fields = Object.fromEntries(
            Object.entries(mutation.fields).filter(([id]) =>
              table.fields.some(field => field.id === id)
            )
          );
          return mutation.kind === "update" && !Object.keys(fields).length
            ? []
            : [{ ...mutation, fields }];
        }),
      };
    }
    for (let i = this.index(event.profile); i < this.upgrades.length; i++)
      event = this.upgrades[i].decodedEvent(event, limits);
    return event;
  }
}

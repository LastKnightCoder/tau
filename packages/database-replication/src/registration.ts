import { canonicalJson, readObject } from "@tau/db-schema/replication";
import {
  readReplicaActorReplacement,
  replicaActorReplacementKey,
  type ReplicaActorReplacement,
} from "./actor-replacement";
import { Buffer, encodeUtf8 } from "./bytes";
import { createHash, randomUUID } from "./crypto";
import { ReplicaDiagnostics, replicaDiagnosticId } from "./diagnostics";
import { readReplicaSyncConfiguration, type ReplicaSyncConfiguration } from "./schedule";
import type { ReplicaDataScope } from "./transport";

export interface ReplicaRegistrationScope {
  readonly sourceId: string;
  readonly generation: string;
}
export interface ReplicaArchivePin {
  readonly target: string;
  readonly root: string;
  readonly checkpoint: string;
}
export interface ReplicaSchemaBinding {
  readonly archive?: ReplicaArchivePin;
  readonly dataScope?: ReplicaDataScope;
  readonly schemaHistory?: string;
}
export interface ReplicaRegistration extends ReplicaRegistrationScope, ReplicaSchemaBinding {
  readonly format: "tau-replica-registration";
  readonly version: 1;
  readonly epoch: string;
  readonly actor: string;
  readonly profileHash: string;
  readonly schemaRevision: number;
  readonly providerId: string;
  readonly initialization: "create" | "join";
  readonly phase: "requested" | "active";
  readonly enabled: boolean;
  readonly intentId: string;
}
export interface ReplicaRegistrationPort {
  read(key: string): Promise<string | undefined>;
  compare(key: string, expected: string | undefined, value: string): Promise<boolean>;
}
export interface ReplicaRegistrationLibrary extends ReplicaRegistrationScope {
  readonly profileHash: string;
  readonly schemaRevision: number;
  readonly hasReplicaMaterial: boolean;
}
export interface ReplicaPairing extends ReplicaSchemaBinding {
  readonly format: "tau-replica-pairing";
  readonly version: 1;
  readonly sourceId: string;
  readonly epoch: string;
  readonly profileHash: string;
  readonly schemaRevision: number;
}
export function readReplicaPairing(value: string): ReplicaPairing {
  try {
    if (encodeUtf8(value).length > 4096) throw new Error("pairing too large");
    const data = JSON.parse(value) as ReplicaPairing;
    const keys = ["format", "version", "sourceId", "epoch", "profileHash", "schemaRevision"];
    if (
      !data ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      keys.some(key => !Object.hasOwn(data, key)) ||
      Object.keys(data).some(
        key => ![...keys, "dataScope", "schemaHistory", "archive"].includes(key)
      ) ||
      data.format !== "tau-replica-pairing" ||
      data.version !== 1 ||
      !identifier(data.sourceId) ||
      !identifier(data.epoch) ||
      typeof data.profileHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(data.profileHash) ||
      !Number.isSafeInteger(data.schemaRevision) ||
      data.schemaRevision < 1 ||
      !validSchemaBinding(data)
    )
      throw new Error("invalid pairing");
    return data;
  } catch {
    throw new Error("REPLICA_PAIRING_INVALID: 配对资料无效或版本不兼容，原资料保留");
  }
}
export function assertReplicaRejoinPairing(
  value: string,
  expected: Pick<ReplicaPairing, "sourceId" | "epoch" | "profileHash" | "schemaRevision">
): void {
  const pairing = readReplicaPairing(value.trim());
  if (pairing.sourceId !== expected.sourceId || pairing.epoch !== expected.epoch)
    throw new Error("REPLICA_PAIRING_MISMATCH: 请使用同一资料库的配对码");
  if (
    pairing.profileHash !== expected.profileHash ||
    pairing.schemaRevision !== expected.schemaRevision
  )
    throw new Error("REPLICA_PROFILE_CHANGED: 请将两端更新到相同版本后重新配对");
}

export function replicaPairing(
  registration: ReplicaRegistration,
  current: Pick<
    ReplicaPairing,
    "profileHash" | "schemaRevision" | "dataScope" | "schemaHistory" | "archive"
  > = registration
): string {
  if (registration.phase !== "active")
    throw new Error("REPLICA_PAIRING_NOT_READY: 来源基线尚未就绪");
  return canonicalJson(
    readReplicaPairing(
      canonicalJson({
        format: "tau-replica-pairing",
        version: 1,
        sourceId: registration.sourceId,
        epoch: registration.epoch,
        profileHash: current.profileHash,
        schemaRevision: current.schemaRevision,
        ...(current.dataScope ? { dataScope: current.dataScope } : {}),
        ...(current.archive ? { archive: current.archive } : {}),
        ...(current.schemaHistory ? { schemaHistory: current.schemaHistory } : {}),
      })
    )
  );
}
const fields = [
  "format",
  "version",
  "sourceId",
  "generation",
  "epoch",
  "actor",
  "profileHash",
  "schemaRevision",
  "providerId",
  "initialization",
  "phase",
  "enabled",
  "intentId",
];
const identifier = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  !value.includes("\0") &&
  encodeUtf8(value).length <= 256;
function validSchemaBinding(
  value: ReplicaSchemaBinding & { schemaRevision: number; profileHash: string }
): boolean {
  try {
    if (value.archive !== undefined) {
      const pin = value.archive;
      if (
        !pin ||
        Object.keys(pin).length !== 3 ||
        !identifier(pin.checkpoint) ||
        ![pin.target, pin.root].every(
          hash => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash)
        )
      )
        return false;
    }
    if (value.dataScope === undefined) return value.schemaHistory === undefined;
    const scope = readObject(value.dataScope);
    return (
      Object.keys(scope).length === 2 &&
      Number.isSafeInteger(scope.schemaRevision) &&
      Number(scope.schemaRevision) > 0 &&
      Number(scope.schemaRevision) <= value.schemaRevision &&
      typeof scope.profile === "string" &&
      /^[a-f0-9]{64}$/.test(scope.profile) &&
      (scope.schemaRevision !== value.schemaRevision || scope.profile === value.profileHash) &&
      (scope.profile === value.profileHash || value.schemaHistory !== undefined) &&
      (value.schemaHistory === undefined ||
        (typeof value.schemaHistory === "string" && /^[a-f0-9]{64}$/.test(value.schemaHistory)))
    );
  } catch {
    return false;
  }
}
function sameSchemaBinding(left: ReplicaSchemaBinding, right: ReplicaSchemaBinding): boolean {
  return (
    canonicalJson(left.dataScope ?? null) === canonicalJson(right.dataScope ?? null) &&
    left.schemaHistory === right.schemaHistory &&
    canonicalJson(left.archive ?? null) === canonicalJson(right.archive ?? null)
  );
}
const migration = () =>
  new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 登记身份或结构不匹配，原登记和队列保留");

/** 同一设备可能并发开多个会话。只使用安全存储确认过的值，损坏时保留原件。 */
export function createReplicaDeviceCredential(port: ReplicaRegistrationPort) {
  const valid = (value: unknown): value is string =>
    typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  return async (target: string, actor: string): Promise<string> => {
    if (!valid(target) || !identifier(actor) || actor.includes("#"))
      throw new Error("REPLICA_SCOPE_INVALID");
    const key = createHash("sha256")
      .update(canonicalJson(["tau-replica-device-credential", 1, target, actor]))
      .digest("hex");
    try {
      let value = await port.read(key);
      if (value === undefined) {
        const candidate = Buffer.from(
          globalThis.crypto.getRandomValues(new Uint8Array(32))
        ).toString("hex");
        const applied = await port.compare(key, undefined, candidate);
        value = await port.read(key);
        if (typeof applied !== "boolean" || (applied && value !== candidate))
          throw new Error("安全存储写入核验失败");
      }
      if (valid(value)) return value;
    } catch {
      // 原生错误可能包含调用参数，只向同步宿主返回固定错误码。
    }
    throw new Error("REPLICA_DEVICE_CREDENTIAL_UNAVAILABLE");
  };
}

export function replicaRegistrationKey(scope: ReplicaRegistrationScope): string {
  if (!identifier(scope.sourceId) || !identifier(scope.generation)) throw migration();
  return createHash("sha256")
    .update(canonicalJson([scope.sourceId, scope.generation]))
    .digest("hex");
}
export function replicaGenerationKey(generation: string): string {
  if (!identifier(generation)) throw migration();
  return createHash("sha256")
    .update(canonicalJson(["tau-replica-generation", 1, generation]))
    .digest("hex");
}
function readGenerationScope(value: string, generation: string): ReplicaRegistrationScope {
  let scope: ReplicaRegistrationScope;
  try {
    const data = JSON.parse(value);
    if (
      !data ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      Object.keys(data).length !== 2 ||
      Object.keys(data).some(key => !["sourceId", "generation"].includes(key)) ||
      !identifier(data.sourceId) ||
      !identifier(data.generation)
    )
      throw new Error("invalid registration scope");
    scope = data;
  } catch {
    throw new Error("REPLICA_REGISTRATION_CORRUPT: 本机代次登记损坏，原材料保留");
  }
  if (scope.generation !== generation) throw migration();
  return scope;
}
export function readReplicaRegistration(
  value: string,
  scope: ReplicaRegistrationScope
): ReplicaRegistration {
  let data: ReplicaRegistration;
  try {
    data = JSON.parse(value) as ReplicaRegistration;
    if (
      !data ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      fields.some(key => !Object.hasOwn(data, key)) ||
      Object.keys(data).some(
        key => ![...fields, "dataScope", "schemaHistory", "archive"].includes(key)
      ) ||
      data.format !== "tau-replica-registration" ||
      data.version !== 1 ||
      ![
        data.sourceId,
        data.generation,
        data.epoch,
        data.actor,
        data.providerId,
        data.intentId,
      ].every(identifier) ||
      data.actor.includes("#") ||
      typeof data.profileHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(data.profileHash) ||
      !Number.isSafeInteger(data.schemaRevision) ||
      data.schemaRevision < 1 ||
      !validSchemaBinding(data) ||
      !["create", "join"].includes(data.initialization) ||
      !["requested", "active"].includes(data.phase) ||
      typeof data.enabled !== "boolean"
    )
      throw new Error("invalid registration");
  } catch {
    throw new Error("REPLICA_REGISTRATION_CORRUPT: 本机登记损坏或格式不兼容，原材料保留");
  }
  if (data.sourceId !== scope.sourceId || data.generation !== scope.generation) throw migration();
  return data;
}

const exitedRegistration = (scope: ReplicaRegistrationScope) =>
  canonicalJson(["tau-replica-exit", 1, scope.generation, scope.sourceId]);
/** 本机安全存储先保存准确意图，基线就绪后才确认；重试不重新分配actor。 */
export class ReplicaRegistrations {
  constructor(
    private readonly port: ReplicaRegistrationPort,
    private readonly thresholdMB: () => Promise<number | undefined> = async () => undefined
  ) {}
  uploadPolicy(
    registration: ReplicaRegistration
  ): import("./resource-sync-page").ReplicaUploadPolicy {
    // 启停会更换 intentId，已确认的原件只按本机库、云端代次和服务隔离。
    const { generation, sourceId, epoch, providerId } = registration;
    const scope = createHash("sha256")
      .update(encodeUtf8(canonicalJson([generation, sourceId, epoch, providerId])))
      .digest("hex");
    const key = (id: string) => canonicalJson(["large-upload", scope, id]);
    return {
      thresholdMB: this.thresholdMB,
      approved: async id => (await this.port.read(key(id))) === "1",
      approve: async id => {
        const name = key(id);
        if (
          !(await this.port.compare(name, undefined, "1")) &&
          (await this.port.read(name)) !== "1"
        )
          throw new Error("REPLICA_SCHEDULE_CONFLICT");
      },
    };
  }
  async readSyncConfiguration(generation: string): Promise<ReplicaSyncConfiguration> {
    if (!identifier(generation)) throw new Error("REPLICA_SCHEDULE_INVALID");
    const value = await this.port.read(canonicalJson(["sync-schedule", generation]));
    return readReplicaSyncConfiguration(value === undefined ? undefined : JSON.parse(value));
  }
  async writeSyncConfiguration(
    generation: string,
    value: ReplicaSyncConfiguration,
    check: () => void = () => undefined
  ): Promise<ReplicaSyncConfiguration> {
    if (!identifier(generation)) throw new Error("REPLICA_SCHEDULE_INVALID");
    const config = readReplicaSyncConfiguration(value),
      key = canonicalJson(["sync-schedule", generation]);
    for (let attempt = 0; attempt < 3; attempt++) {
      check();
      const before = await this.port.read(key);
      check();
      if (await this.port.compare(key, before, canonicalJson(config))) {
        check();
        return config;
      }
    }
    throw new Error("REPLICA_SCHEDULE_CONFLICT: 本机同步配置同时变化");
  }
  private async indexed(generation: string): Promise<ReplicaRegistrationScope | undefined> {
    const raw = await this.port.read(replicaGenerationKey(generation));
    return raw === undefined ? undefined : readGenerationScope(raw, generation);
  }
  private async assertScope(scope: ReplicaRegistrationScope): Promise<void> {
    const indexed = await this.indexed(scope.generation);
    if (
      indexed &&
      indexed.sourceId !== scope.sourceId &&
      (await this.port.read(replicaRegistrationKey(indexed))) !== exitedRegistration(indexed)
    )
      throw migration();
  }
  private async remember(scope: ReplicaRegistrationScope): Promise<void> {
    const key = replicaGenerationKey(scope.generation);
    for (let attempt = 0; attempt < 3; attempt++) {
      const raw = await this.port.read(key);
      if (raw !== undefined) {
        const existing = readGenerationScope(raw, scope.generation);
        if (existing.sourceId === scope.sourceId) return;
        if (
          (await this.port.read(replicaRegistrationKey(existing))) !== exitedRegistration(existing)
        )
          throw migration();
      }
      if (
        await this.port.compare(
          key,
          raw,
          canonicalJson({ sourceId: scope.sourceId, generation: scope.generation })
        )
      )
        return;
    }
    throw new Error("REPLICA_REGISTRATION_CONFLICT: 本机代次登记同时变化，原材料保留");
  }
  /** 仅核销已提交退出事务的暂停意图。旧回执不能注销重新启用的登记。 */
  async completeExit(generation: string, intentId: string) {
    const scope = await this.indexed(generation);
    if (!scope) return;
    const key = replicaRegistrationKey(scope);
    const raw = await this.port.read(key);
    if (raw === undefined || raw === exitedRegistration(scope)) return;
    const saved = readReplicaRegistration(raw, scope);
    if (saved.intentId !== intentId) return;
    if (saved.enabled) throw new Error("REPLICA_REGISTRATION_CONFLICT");
    // 缺失原件仍属于旧云端代次，重新启用后的登记不能覆盖这份来源。
    const originKey = canonicalJson(["resource-origin", generation, intentId]);
    const origin = canonicalJson({
      sourceId: saved.sourceId,
      epoch: saved.epoch,
      providerId: saved.providerId,
    });
    if (
      !(await this.port.compare(originKey, undefined, origin)) &&
      (await this.port.read(originKey)) !== origin
    )
      throw new Error("REPLICA_REGISTRATION_CONFLICT");
    if (!(await this.port.compare(key, raw, exitedRegistration(scope)))) {
      if ((await this.port.read(key)) !== exitedRegistration(scope))
        throw new Error("REPLICA_REGISTRATION_CONFLICT");
    }
  }
  async readGeneration(generation: string): Promise<ReplicaRegistration | undefined> {
    const scope = await this.indexed(generation);
    if (!scope) return;
    const raw = await this.port.read(replicaRegistrationKey(scope));
    if (raw === undefined)
      throw new Error("REPLICA_REGISTRATION_INCOMPLETE: 本机登记尚未完成，请沿原配对重试");
    return raw === exitedRegistration(scope) ? undefined : readReplicaRegistration(raw, scope);
  }
  async read(scope: ReplicaRegistrationScope): Promise<ReplicaRegistration | undefined> {
    await this.assertScope(scope);
    const value = await this.port.read(replicaRegistrationKey(scope));
    return value === undefined || value === exitedRegistration(scope)
      ? undefined
      : readReplicaRegistration(value, scope);
  }
  async request(
    library: ReplicaRegistrationLibrary,
    input: {
      readonly providerId: string;
      readonly initialization: "create" | "join";
      readonly epoch?: string;
      readonly archive?: ReplicaArchivePin;
      readonly dataScope?: ReplicaDataScope;
      readonly schemaHistory?: string;
    }
  ): Promise<ReplicaRegistration> {
    const diagnostic = new ReplicaDiagnostics({
      source: library.sourceId,
      epoch: input.epoch ?? "registration",
      actor: "unassigned",
    });
    const scopeHash = replicaDiagnosticId(canonicalJson([library.sourceId, library.generation]));
    try {
      const key = replicaRegistrationKey(library);
      for (let attempt = 0; attempt < 3; attempt++) {
        await this.assertScope(library);
        const raw = await this.port.read(key);
        if (raw !== undefined && raw !== exitedRegistration(library)) {
          const existing = readReplicaRegistration(raw, library);
          if (
            existing.profileHash !== library.profileHash ||
            existing.schemaRevision !== library.schemaRevision ||
            (existing.phase === "active" && !library.hasReplicaMaterial)
          )
            throw migration();
          if (
            existing.providerId !== input.providerId ||
            existing.initialization !== input.initialization ||
            (input.epoch !== undefined && existing.epoch !== input.epoch) ||
            !sameSchemaBinding(existing, input)
          )
            throw new Error("REPLICA_REGISTRATION_CONFLICT: 已有另一份登记，原绑定和队列保留");
          await this.remember(existing);
          return existing;
        }
        if (library.hasReplicaMaterial) throw migration();
        if (input.initialization === "join" && !input.epoch) throw migration();
        const next = readReplicaRegistration(
          canonicalJson({
            format: "tau-replica-registration",
            version: 1,
            sourceId: library.sourceId,
            generation: library.generation,
            actor: randomUUID(),
            epoch: input.epoch ?? randomUUID(),
            profileHash: library.profileHash,
            schemaRevision: library.schemaRevision,
            ...(input.dataScope ? { dataScope: input.dataScope } : {}),
            ...(input.archive ? { archive: input.archive } : {}),
            ...(input.schemaHistory ? { schemaHistory: input.schemaHistory } : {}),
            providerId: input.providerId,
            initialization: input.initialization,
            phase: "requested",
            enabled: true,
            intentId: randomUUID(),
          }),
          library
        );
        await this.remember(next);
        if (await this.port.compare(key, raw, canonicalJson(next))) {
          new ReplicaDiagnostics({
            source: next.sourceId,
            epoch: next.epoch,
            actor: next.actor,
          }).emit("lifecycle", "register", {
            scopeHash,
            eventHash: replicaDiagnosticId(next.intentId),
            state: next.phase,
          });
          return next;
        }
      }
      throw new Error("REPLICA_REGISTRATION_CONFLICT: 登记同时变化，原材料保留，可重试");
    } catch (error) {
      diagnostic.emit("lifecycle", "register", { scopeHash }, error);
      throw error;
    }
  }

  async update(
    expected: ReplicaRegistration,
    patch: { readonly phase?: "active"; readonly enabled?: boolean }
  ): Promise<ReplicaRegistration> {
    const diagnostic = new ReplicaDiagnostics({
      source: expected.sourceId,
      epoch: expected.epoch,
      actor: expected.actor,
    });
    try {
      const key = replicaRegistrationKey(expected);
      for (let attempt = 0; attempt < 3; attempt++) {
        await this.assertScope(expected);
        const raw = await this.port.read(key);
        if (raw === undefined) throw migration();
        const current = readReplicaRegistration(raw, expected);
        if (!sameSchemaBinding(current, expected)) throw migration();
        for (const field of fields.filter(
          field => !["phase", "enabled", "intentId"].includes(field)
        ))
          if (Reflect.get(current, field) !== Reflect.get(expected, field)) throw migration();
        if (expected.phase === "active" && current.phase !== "active") throw migration();
        if (
          patch.enabled !== undefined &&
          current.intentId !== expected.intentId &&
          current.enabled !== patch.enabled
        )
          throw new Error("REPLICA_REGISTRATION_CONFLICT: 启停意图已变化，请读取当前登记后重试");
        const next = readReplicaRegistration(
          canonicalJson({
            ...current,
            ...patch,
            intentId:
              patch.enabled !== undefined && current.enabled !== patch.enabled
                ? randomUUID()
                : current.intentId,
          }),
          current
        );
        await this.remember(current);
        if (canonicalJson(current) === canonicalJson(next)) return current;
        if (await this.port.compare(key, raw, canonicalJson(next))) {
          diagnostic.emit(
            "lifecycle",
            patch.enabled === undefined ? "register" : patch.enabled ? "resume" : "pause",
            {
              eventHash: replicaDiagnosticId(next.intentId),
              state: patch.enabled === false ? "paused" : next.phase,
            }
          );
          return next;
        }
      }
      throw new Error("REPLICA_REGISTRATION_CONFLICT: 登记同时变化，原材料保留，可重试");
    } catch (error) {
      diagnostic.emit(
        "lifecycle",
        patch.enabled === undefined ? "register" : patch.enabled ? "resume" : "pause",
        { eventHash: replicaDiagnosticId(expected.intentId) },
        error
      );
      throw error;
    }
  }
  async actorReplacement(
    scope: ReplicaRegistrationScope,
    includeCompleted = false
  ): Promise<ReplicaActorReplacement | undefined> {
    await this.assertScope(scope);
    const raw = await this.port.read(replicaActorReplacementKey(scope));
    if (raw === undefined) return;
    const intent = readReplicaActorReplacement(raw, scope);
    return intent.phase === "pending" || includeCompleted ? intent : undefined;
  }
  async requestActorReplacement(
    expected: ReplicaRegistration,
    retirement: string
  ): Promise<ReplicaActorReplacement> {
    if (!/^[a-f0-9]{64}$/.test(retirement) || expected.phase !== "active") throw migration();
    const key = replicaActorReplacementKey(expected);
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await this.read(expected);
      if (!current || current.epoch !== expected.epoch || current.phase !== "active")
        throw migration();
      const raw = await this.port.read(key),
        known = raw === undefined ? undefined : readReplicaActorReplacement(raw, expected);
      if (
        known?.epoch === current.epoch &&
        known.previousActor === expected.actor &&
        (current.actor === known.actor ||
          (known.phase === "pending" && current.actor === known.previousActor))
      )
        return known;
      if (known?.phase === "complete" && known.previousActor === current.actor) continue;
      if (current.actor !== expected.actor || known?.phase === "pending") throw migration();
      const intent = readReplicaActorReplacement(
        canonicalJson({
          format: "tau-replica-actor-replacement",
          version: 1,
          sourceId: current.sourceId,
          generation: current.generation,
          epoch: current.epoch,
          previousActor: current.actor,
          actor: randomUUID(),
          retirement,
          id: randomUUID(),
          phase: "pending",
        }),
        current
      );
      if (await this.port.compare(key, raw, canonicalJson(intent))) return intent;
    }
    throw new Error("REPLICA_REGISTRATION_CONFLICT: 重新加入意图同时变化，原材料保留");
  }
  // 原生安装端持有旧库租约，确认候选从未发布并移走目录后才能复用这个登记槽。
  async discardRejoinCandidate(
    scope: ReplicaRegistrationScope,
    previous: ReplicaRegistration
  ): Promise<void> {
    if (
      scope.generation !== "rejoin-" + replicaRegistrationKey(previous) ||
      scope.sourceId !== previous.sourceId
    )
      throw migration();
    await this.assertScope(scope);
    const owner = await this.read(previous);
    if (
      !owner ||
      owner.actor !== previous.actor ||
      owner.epoch !== previous.epoch ||
      owner.providerId !== previous.providerId ||
      owner.intentId !== previous.intentId
    )
      throw migration();
    const key = replicaRegistrationKey(scope);
    const raw = await this.port.read(key);
    if (raw === undefined || raw === exitedRegistration(scope)) return;
    const candidate = readReplicaRegistration(raw, scope);
    if (
      candidate.initialization !== "join" ||
      candidate.epoch !== previous.epoch ||
      candidate.providerId !== previous.providerId ||
      !(await this.port.compare(key, raw, exitedRegistration(scope)))
    )
      throw migration();
  }
  async alignPendingActor(intent: ReplicaActorReplacement, installedActor: string) {
    return this.recordActor(intent, installedActor, false);
  }
  async completeActorReplacement(intent: ReplicaActorReplacement, installedActor: string) {
    return this.recordActor(intent, installedActor, true);
  }
  private async recordActor(
    intent: ReplicaActorReplacement,
    installedActor: string,
    complete: boolean
  ): Promise<ReplicaRegistration> {
    if (installedActor !== intent.actor) throw migration();
    const key = replicaRegistrationKey(intent),
      intentKey = replicaActorReplacementKey(intent);
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.assertScope(intent);
      const raw = await this.port.read(key);
      if (raw === undefined) throw migration();
      const current = readReplicaRegistration(raw, intent);
      if (
        current.epoch !== intent.epoch ||
        current.phase !== "active" ||
        ![intent.previousActor, intent.actor].includes(current.actor)
      )
        throw migration();
      const pending = await this.port.read(intentKey);
      if (pending === undefined) throw migration();
      const saved = readReplicaActorReplacement(pending, intent);
      if (saved.id !== intent.id) {
        if (current.actor !== intent.actor || saved.previousActor !== intent.actor)
          throw migration();
        return current;
      }
      if (
        canonicalJson({ ...saved, phase: "pending" }) !==
        canonicalJson({ ...intent, phase: "pending" })
      )
        throw migration();
      const next = readReplicaRegistration(
        canonicalJson({ ...current, actor: intent.actor }),
        intent
      );
      if (
        current.actor !== intent.actor &&
        !(await this.port.compare(key, raw, canonicalJson(next)))
      )
        continue;
      if (
        !complete ||
        saved.phase === "complete" ||
        (await this.port.compare(
          intentKey,
          pending,
          canonicalJson({ ...saved, phase: "complete" })
        ))
      )
        return next;
    }
    throw new Error("REPLICA_REGISTRATION_CONFLICT: 重新加入确认同时变化，原意图保留");
  }
}

/** 启停意图可更新，已登记的资料身份和提供方不能被异步恢复换掉。 */
export async function requireCurrentReplicaRegistration(
  registrations: Pick<ReplicaRegistrations, "read">,
  expected: ReplicaRegistration
): Promise<ReplicaRegistration> {
  const saved = await registrations.read(expected);
  if (
    !saved ||
    saved.actor !== expected.actor ||
    saved.epoch !== expected.epoch ||
    saved.profileHash !== expected.profileHash ||
    saved.schemaRevision !== expected.schemaRevision ||
    saved.providerId !== expected.providerId ||
    saved.initialization !== expected.initialization ||
    !sameSchemaBinding(saved, expected)
  )
    throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 本机登记已变化，原材料保留");
  return saved;
}

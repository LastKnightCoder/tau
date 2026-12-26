import type Database from "better-sqlite3";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { replicaMaterialExists as mainReplicaMaterial } from "../replica-material";
export { replicaMaterialExists as mainReplicaMaterial } from "../replica-material";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import {
  compileReplicationProfile,
  canonicalJson,
  replicaMetadataPolicies,
  type TableDefinition,
  type TablePolicy,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import { readReplicationCatalog } from "../catalog";
import { createHash } from "../crypto";
import {
  readPluginStorageReadiness,
  assertPluginStorageReady,
  type PluginStorageReadiness,
} from "./plugin-storage-values";
import type { ReplicationStatus } from "../transport";
import type { ReplicaDataScope } from "../transport";
import { recoverMainReplicaProfilePath, readMainReplicaProfilePath } from "./profile-material";
import {
  readReplicaPairing,
  type ReplicaPairing,
  type ReplicaRegistration,
  type ReplicaRegistrationLibrary,
  type ReplicaRegistrations,
} from "../registration";

const migration = () =>
  new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 实际库与本机登记不匹配，原材料保留");
export function mainReplicaSource(database: Database.Database): string | undefined {
  if (
    !database
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='library_identity'")
      .get()
  )
    return;
  return database
    .prepare<[], { source_id: string }>("SELECT source_id FROM library_identity WHERE id=1")
    .get()?.source_id;
}
export interface MainReplicaRegistration {
  readonly registration: ReplicaRegistration;
  readonly library: ReplicaRegistrationLibrary;
  readonly policies: Readonly<Record<string, TablePolicy>>;
  readonly profile: ReplicationProfile;
  readonly initialized: boolean;
  readonly previousProfiles?: readonly ReplicationProfile[];
  readonly dataScope?: ReplicaDataScope;
}
export interface MainReplicaControlStatus {
  /** 仅本次启用时发现的缺失会话文件数。 */
  readonly missingSessions?: number;
  readonly pluginStorage?: PluginStorageReadiness;
  readonly registration?: Pick<
    ReplicaRegistration,
    "providerId" | "enabled" | "phase" | "intentId"
  >;
  readonly runtime: ReplicationStatus;
}
export interface MainReplicaControlRequest {
  readonly exitToOverwrite?: true;
  /** 同一次首次启用和请求停止共用，普通暂停或恢复不携带。 */
  readonly activationId?: string;
  readonly collection?: ReplicaCollectionRequest;
  readonly retireActor?: string;
  readonly rejoinPairing?: string;
  readonly localReadOnlyPlugins?: readonly string[];
  readonly enabled: boolean;
  readonly providerId?: string;
  readonly intentId?: string;
}
export type ReplicaCollectionTarget = "resources" | "history";
export type ReplicaCollectionRequest = { readonly target?: ReplicaCollectionTarget } & (
  | { readonly action: "dry-run" }
  | { readonly action: "execute"; readonly id: string }
  | { readonly action: "cancel"; readonly id: string }
);

export function isReplicaCollectionRequest(value: unknown): value is ReplicaCollectionRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  if (
    request.target !== undefined &&
    (typeof request.target !== "string" || !["resources", "history"].includes(request.target))
  )
    return false;
  const extra = request.target === undefined ? 0 : 1;
  if (request.action === "dry-run") return Object.keys(request).length === 1 + extra;
  return (
    (request.action === "execute" || request.action === "cancel") &&
    typeof request.id === "string" &&
    /^[a-f0-9]{64}$/.test(request.id) &&
    Object.keys(request).length === 2 + extra
  );
}
export interface MainReplicaRegistrationObservation {
  readonly pluginStorage?: PluginStorageReadiness;
  readonly sourceId?: string;
  readonly generation: string;
  readonly schemaRevision?: number;
  readonly hasReplicaMaterial: boolean;
  readonly catalog: readonly TableDefinition[];
  readonly state?: { sourceId: string; epoch: string; actor: string; profileHash: string };
  readonly profilePath?: string;
}
export type MainReplicaEnrollment =
  | { readonly initialization: "create"; readonly providerId: string }
  | { readonly initialization: "join"; readonly providerId: string; readonly pairing: string };

export interface ReplicaLibraryRequest {
  readonly id: string;
  readonly name: string;
  readonly intent: string;
}

export function mainReplicaLibraryRequest(
  id: string,
  name: string,
  enrollment: Extract<MainReplicaEnrollment, { initialization: "join" }>
): ReplicaLibraryRequest {
  if (
    typeof id !== "string" ||
    !/^[A-Za-z\d_-]{1,128}$/.test(id) ||
    typeof name !== "string" ||
    !name ||
    new TextEncoder().encode(name).length > 512 ||
    typeof enrollment.providerId !== "string" ||
    !enrollment.providerId ||
    enrollment.providerId.includes("\0") ||
    new TextEncoder().encode(enrollment.providerId).length > 256
  )
    throw new Error("REPLICA_CANDIDATE_INVALID: 配对候选身份无效");
  const pairing = readReplicaPairing(enrollment.pairing);
  return {
    id,
    name,
    intent: createHash("sha256")
      .update(canonicalJson(["tau-replica-candidate", 1, enrollment.providerId, pairing]))
      .digest("hex"),
  };
}

export function assertMainReplicaPairingRevision(pairing: ReplicaPairing): void {
  if (pairing.schemaRevision > SCHEMA_REVISION)
    throw new Error(
      "REPLICA_PROFILE_CHANGED: 配对码来自更新的资料库结构。请先更新本机 Tau，再继续保留的配对。原资料已保留。"
    );
}

export async function requestMainReplicaRegistrationObservation(
  observation: MainReplicaRegistrationObservation,
  registrations: Pick<ReplicaRegistrations, "request">,
  input: MainReplicaEnrollment,
  selectPolicies: (
    catalog: readonly TableDefinition[]
  ) => Readonly<Record<string, TablePolicy>> = requireMainReplicationPolicies,
  check: () => void = () => undefined
): Promise<ReplicaRegistration> {
  check();
  assertPluginStorageReady(observation.pluginStorage);
  const policies = selectPolicies(observation.catalog);
  if (observation.schemaRevision !== undefined && observation.schemaRevision !== SCHEMA_REVISION)
    throw migration();
  const profile = await compileReplicationProfile(
    observation.catalog,
    { ...policies, ...replicaMetadataPolicies },
    async bytes => createHash("sha256").update(bytes).digest("hex")
  );
  let pairing: ReplicaPairing | undefined;
  if (input.initialization === "join") {
    pairing = readReplicaPairing(input.pairing);
    assertMainReplicaPairingRevision(pairing);
    if (pairing.profileHash !== profile.hash) {
      if (pairing.schemaRevision === SCHEMA_REVISION)
        throw new Error(
          "REPLICA_PROFILE_CHANGED: 两端的资料库结构版本相同，但同步规则不一致。请更新两端 Tau 后重新获取配对码。若仍失败，请发送错误反馈。原资料已保留。"
        );
      if (!pairing.schemaHistory && !pairing.archive)
        throw new Error(
          "REPLICA_SCHEMA_HISTORY_MISSING: 旧配对码缺少升级记录。请在另一台设备更新 Tau，打开原资料库完成同步，再用新配对码加入。原资料已保留。"
        );
    }
    if (!profile.tables.some(table => table.name === "library_identity")) throw migration();
  }
  const sourceId = pairing?.sourceId ?? observation.sourceId;
  if (!sourceId || (observation.sourceId !== undefined && sourceId !== observation.sourceId))
    throw migration();
  check();
  const library: ReplicaRegistrationLibrary = {
    sourceId,
    generation: observation.generation,
    profileHash: pairing?.profileHash ?? profile.hash,
    schemaRevision: pairing?.schemaRevision ?? SCHEMA_REVISION,
    hasReplicaMaterial: observation.hasReplicaMaterial,
  };
  const registration = await registrations.request(library, {
    providerId: input.providerId,
    initialization: input.initialization,
    ...(pairing
      ? {
          epoch: pairing.epoch,
          dataScope: pairing.dataScope,
          schemaHistory: pairing.schemaHistory,
          archive: pairing.archive,
        }
      : {}),
  });
  check();
  assertObservedMainReplicaRegistration(observation, {
    ...registration,
    profileHash: profile.hash,
  });
  return registration;
}

export function assertObservedMainReplicaRegistration(
  observation: Pick<
    MainReplicaRegistrationObservation,
    "sourceId" | "generation" | "state" | "hasReplicaMaterial"
  >,
  registration: ReplicaRegistration
): boolean {
  if (observation.generation !== registration.generation) throw migration();
  if (observation.sourceId !== registration.sourceId) {
    if (
      observation.sourceId === undefined &&
      !observation.state &&
      !observation.hasReplicaMaterial &&
      registration.phase === "requested" &&
      registration.initialization === "join"
    )
      return false;
    throw migration();
  }
  const state = observation.state;
  if (state) {
    if (
      state.sourceId !== registration.sourceId ||
      state.epoch !== registration.epoch ||
      state.actor !== registration.actor ||
      state.profileHash !== registration.profileHash
    )
      throw migration();
    return true;
  }
  if (registration.phase === "active" || observation.hasReplicaMaterial) throw migration();
  return false;
}

function mainReplicaState(database: Database.Database) {
  if (
    !database
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='replica_state'")
      .get()
  )
    return;
  return database
    .prepare(
      "SELECT source_id AS sourceId,epoch,actor_id AS actor,profile_hash AS profileHash FROM replica_state WHERE id='main'"
    )
    .get() as MainReplicaRegistrationObservation["state"];
}

export function assertMainReplicaRegistration(
  database: Database.Database,
  registration: ReplicaRegistration,
  profileHash?: string
): boolean {
  return assertObservedMainReplicaRegistration(
    {
      sourceId: mainReplicaSource(database),
      generation: registration.generation,
      state: mainReplicaState(database),
      hasReplicaMaterial: mainReplicaMaterial(database),
    },
    {
      ...registration,
      profileHash:
        profileHash ??
        (mainReplicaState(database)
          ? readMainReplicaProfilePath(database, registration).steps.at(-1)?.profile
          : undefined) ??
        registration.profileHash,
    }
  );
}

export function observeMainReplicaRegistration(
  database: Database.Database,
  generation: string
): MainReplicaRegistrationObservation {
  return database
    .transaction(() => {
      const catalog = readReplicationCatalog(database);
      const prepared =
        ["plugin_entities", "plugin_records", "plugin_operations", "schema_meta"].every(name =>
          catalog.some(table => table.name === name)
        ) &&
        ["plugin_entities", "plugin_records"].every(name =>
          catalog
            .find(table => table.name === name)
            ?.columns.some(column => column.name === "storage_contract")
        );
      return {
        sourceId: mainReplicaSource(database),
        generation,
        hasReplicaMaterial: mainReplicaMaterial(database),
        catalog,
        state: mainReplicaState(database),
        pluginStorage: prepared ? readPluginStorageReadiness(database) : undefined,
      };
    })
    .deferred();
}

export async function inspectMainReplicaRegistrationObservation(
  observation: MainReplicaRegistrationObservation,
  registrations: Pick<ReplicaRegistrations, "read" | "readGeneration">,
  selectPolicies: (
    catalog: readonly TableDefinition[]
  ) => Readonly<Record<string, TablePolicy>> = requireMainReplicationPolicies,
  resolveHistory?: (
    registration: ReplicaRegistration,
    profile: ReplicationProfile
  ) => Promise<{
    previousProfiles?: readonly ReplicationProfile[];
    dataScope: ReplicaDataScope;
  }>,
  materializedProfile?: string
): Promise<MainReplicaRegistration | undefined> {
  const { sourceId, generation, hasReplicaMaterial, catalog } = observation;
  const registration = sourceId
    ? await registrations.read({ sourceId, generation })
    : await registrations.readGeneration(generation);
  if (!registration) {
    if (hasReplicaMaterial) throw migration();
    return;
  }
  if (observation.schemaRevision !== undefined && observation.schemaRevision !== SCHEMA_REVISION)
    throw migration();
  const policies = selectPolicies(catalog);
  const profile = await compileReplicationProfile(
    catalog,
    { ...policies, ...replicaMetadataPolicies },
    async bytes => createHash("sha256").update(bytes).digest("hex")
  );
  const history = await resolveHistory?.(registration, profile);
  if (
    (registration.schemaRevision !== SCHEMA_REVISION ||
      profile.hash !== registration.profileHash) &&
    !history
  )
    throw migration();
  if (sourceId === undefined && !profile.tables.some(table => table.name === "library_identity"))
    throw migration();
  if (
    materializedProfile &&
    materializedProfile !== profile.hash &&
    !history?.previousProfiles?.some(previous => previous.hash === materializedProfile)
  )
    throw migration();
  const initialized = assertObservedMainReplicaRegistration(observation, {
    ...registration,
    profileHash: materializedProfile ?? profile.hash,
  });
  return {
    registration,
    policies,
    profile,
    initialized,
    ...history,
    library: {
      sourceId: registration.sourceId,
      generation,
      profileHash: profile.hash,
      schemaRevision: SCHEMA_REVISION,
      hasReplicaMaterial,
    },
  };
}

/** 实际catalog通过完整门禁后才恢复登记；局部策略只由受控宿主夹具注入。 */
export async function inspectMainReplicaRegistration(
  database: Database.Database,
  generation: string,
  registrations: Pick<ReplicaRegistrations, "read" | "readGeneration">,
  selectPolicies: (
    catalog: readonly TableDefinition[]
  ) => Readonly<Record<string, TablePolicy>> = requireMainReplicationPolicies,
  materializedProfile?: string
): Promise<MainReplicaRegistration | undefined> {
  const cookie = database.pragma("schema_version", { simple: true });
  const inspected = await inspectMainReplicaRegistrationObservation(
    observeMainReplicaRegistration(database, generation),
    registrations,
    selectPolicies,
    async (registration, profile) => {
      if (
        !mainReplicaMaterial(database) &&
        registration.phase === "requested" &&
        registration.initialization === "join"
      )
        return {
          dataScope: registration.dataScope ?? {
            schemaRevision: registration.schemaRevision,
            profile: registration.profileHash,
          },
        };
      return recoverMainReplicaProfilePath(database, registration, profile, SCHEMA_REVISION);
    },
    materializedProfile
  );
  if (cookie !== database.pragma("schema_version", { simple: true })) throw migration();
  if (inspected)
    assertMainReplicaRegistration(
      database,
      inspected.registration,
      materializedProfile ?? inspected.profile.hash
    );
  return inspected;
}

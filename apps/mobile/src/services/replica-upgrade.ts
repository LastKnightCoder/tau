import { declaredMainReplicationPolicies } from "@tau/db-schema/main-replication";
import { mainReplicaCaptureTables } from "@tau/database-replication/main/storage";
import type { WorkerReplicaCalls } from "./replica-worker/protocol";
import { invoke } from "@tauri-apps/api/core";
import { resolveReplicationCatalog } from "@tau/database-replication/catalog";
import {
  requireCurrentReplicaRegistration,
  type ReplicaRegistrations,
} from "@tau/database-replication/registration";
import { mobileReplicaRegistrations } from "./replica-registration-storage";
import type { NativeRegistrationObservation } from "./replica-registration";
import type { ReplicaInvoke } from "./replica-capture";
import { upgradeMobileReplicaWorker } from "./replica-worker/endpoint";
import { trackLibraryRequest } from "./ipc-requests";
import type { TableDefinition, TablePolicy } from "@tau/db-schema/replication";
import { confirmMobileReplicaActor } from "./replica-actor-replacement";
import { beginBackgroundUpgrade } from "./replica-upgrade-progress";

/** 本机结构迁移只依赖原生身份和捕获范围。安全登记、旧队列与规则核验在后台恢复。 */
export async function prepareActiveMobileReplicaUpgrade(
  input: {
    localOnly?: boolean;
    context?: { database: string; generation: string };
    check?: () => void;
    signal?: AbortSignal;
    transport?: ReplicaInvoke;
    registrations?: ReplicaRegistrations;
    policies?: (catalog: readonly TableDefinition[]) => Readonly<Record<string, TablePolicy>>;
  } = {}
): Promise<void> {
  const transport = input.transport ?? invoke;
  const registrations = input.registrations ?? mobileReplicaRegistrations;
  const check = input.check ?? (() => undefined);
  check();
  const { database, observation, boundary } = await trackLibraryRequest(
    transport<{
      database: string;
      observation: NativeRegistrationObservation;
      boundary?: WorkerReplicaCalls["upgrade"]["input"]["boundary"];
    }>("replica_upgrade", {
      payload: { command: "observe" },
    }),
    "replica_upgrade"
  );
  check();
  if (
    input.context &&
    (input.context.database !== database || input.context.generation !== observation.generation)
  )
    throw new Error("DATABASE_REPLACED");
  const capture = observation.capture;
  if (
    !capture ||
    !observation.state ||
    observation.state.profileHash !== (boundary?.replay?.profile ?? capture.profileHash)
  )
    throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 原捕获与资料库不符，原材料保留");
  if (input.localOnly) {
    const policies =
      input.policies?.(resolveReplicationCatalog(observation.catalog)) ??
      declaredMainReplicationPolicies();
    const result = await trackLibraryRequest(
      transport<{ prepared: boolean }>("replica_upgrade", {
        payload: {
          command: "begin",
          scope: { database, configuration: capture },
          tables: mainReplicaCaptureTables(policies),
          policies,
        },
      }),
      "replica_upgrade"
    );
    if (result?.prepared !== true) throw new Error("REPLICA_REPLY_INVALID: 本机结构升级回执无效");
    return;
  }
  if (input.context && !boundary) return;
  await confirmMobileReplicaActor({
    database,
    observation,
    registrations,
    transport,
    check,
  });
  check();
  const registration = observation.sourceId
    ? await registrations.read({
        sourceId: observation.sourceId,
        generation: observation.generation,
      })
    : await registrations.readGeneration(observation.generation);
  if (
    !registration ||
    capture.sourceId !== registration.sourceId ||
    capture.generation !== registration.generation ||
    capture.actor !== registration.actor ||
    capture.epoch !== registration.epoch
  )
    throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 旧资料库与原登记不符，原材料保留");
  await requireCurrentReplicaRegistration(registrations, registration);
  check();
  const result = boundary
    ? { resumed: false }
    : await trackLibraryRequest(
        transport<{ resumed: boolean }>("replica_upgrade", {
          payload: { command: "resume", scope: { database, configuration: capture } },
        }),
        "replica_upgrade"
      );
  if (typeof result?.resumed !== "boolean")
    throw new Error("REPLICA_REPLY_INVALID: 升级续接回执无效，原材料保留");
  check();
  if (!result.resumed) {
    const handoff = async () => {
      if (!boundary?.layout) return false;
      check();
      await requireCurrentReplicaRegistration(registrations, registration);
      const remaining = await trackLibraryRequest(
        transport<{ database: string; pending: boolean }>("replica_upgrade", {
          payload: {
            command: "handoff",
            scope: { database, configuration: capture },
            id: boundary.id,
          },
        }),
        "replica_upgrade"
      );
      check();
      if (remaining.database !== database || typeof remaining.pending !== "boolean")
        throw new Error("DATABASE_REPLACED");
      return remaining.pending;
    };
    if (boundary?.layout && boundary.replay?.segment === boundary.layout && !(await handoff()))
      return;
    do {
      check();
      await upgradeMobileReplicaWorker(
        { database, configuration: capture },
        registration,
        check,
        transport,
        input.policies?.(resolveReplicationCatalog(observation.catalog)),
        boundary,
        input.signal,
        boundary ? observation.catalog : undefined
      );
    } while (await handoff());
  }
  await requireCurrentReplicaRegistration(registrations, registration);
}

export async function resumeMobileReplicaUpgrade(
  context: { database: string; generation: string },
  check: () => void,
  signal: AbortSignal,
  onPending: () => void,
  transport: ReplicaInvoke = invoke
) {
  const result = await trackLibraryRequest(
    transport<{ database: string; pending: boolean }>("replica_upgrade", {
      payload: { command: "pending" },
    }),
    "replica_upgrade"
  );
  check();
  if (result?.database !== context.database || typeof result.pending !== "boolean")
    throw new Error("DATABASE_REPLACED");
  if (!result.pending) return;
  onPending();
  // 独立写连接或捕获轨迹超出预算时，旧水位不能安装，重新固定一次输入。
  for (let attempt = 0; ; attempt++) {
    const diagnostics = beginBackgroundUpgrade(context);
    try {
      await prepareActiveMobileReplicaUpgrade({ context, check, signal, transport });
      diagnostics.finish();
      return;
    } catch (error) {
      diagnostics.finish(true);
      check();
      if (attempt || !String(error).includes("REPLICA_UPGRADE_STALE")) throw error;
    }
  }
}

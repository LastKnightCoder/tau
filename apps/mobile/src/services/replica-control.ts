import { invoke } from "@tauri-apps/api/core";
import { trackLibraryRequest } from "./ipc-requests";
import { replicaDiagnosticError } from "@tau/database-replication/diagnostics";
import { DocumentNodeError } from "@tau/plugins/content";
import { ReplicaActivations } from "@tau/database-replication/main/activation";
import {
  isReplicaCollectionRequest,
  type MainReplicaControlRequest,
  type MainReplicaControlStatus,
} from "@tau/database-replication/main/registration";
import {
  requireCurrentReplicaRegistration,
  type ReplicaRegistrations,
} from "@tau/database-replication/registration";
import {
  readReplicaSyncConfiguration,
  type ReplicaSyncConfiguration,
} from "@tau/database-replication/schedule";
import { assertContentWriteContext, type ContentWriteContext } from "./content-write-context";
import { notifyReplicaIntent, replaceLocalLibrary } from "./database-runtime";
import { confirmMobileReplicaActor } from "./replica-actor-replacement";
import {
  cancelMobileReplicaCollection,
  configureMobileReplicaBackground,
  mobileReplicaBackgroundStatus,
  refreshMobileReplicaLocalStatus,
  rejoinMobileReplicaDevice,
  retireMobileReplicaDevice,
  stopMobileReplicaBackground,
  syncMobileReplicaBackgroundNow,
} from "./replica-background";
import {
  type ActivationTrace,
  inspectMobileReplicaRegistration,
  observeMobileReplicaRegistration,
  prepareMobileReplicaRegistration,
  requestMobileReplicaRegistration,
} from "./replica-registration";
import { mobileReplicaRegistrations } from "./replica-registration-storage";

interface ControlInput {
  readonly context: ContentWriteContext;
  readonly check: () => void;
  readonly registrations?: ReplicaRegistrations;
}
export async function readMobileReplicaSyncConfiguration(
  input: ControlInput
): Promise<ReplicaSyncConfiguration> {
  input.check();
  assertContentWriteContext(input.context);
  const config = await (input.registrations ?? mobileReplicaRegistrations).readSyncConfiguration(
    input.context.generation
  );
  input.check();
  assertContentWriteContext(input.context);
  return config;
}
export async function writeMobileReplicaSyncConfiguration(
  input: ControlInput,
  value: ReplicaSyncConfiguration
): Promise<ReplicaSyncConfiguration> {
  input.check();
  assertContentWriteContext(input.context);
  const config = await (input.registrations ?? mobileReplicaRegistrations).writeSyncConfiguration(
    input.context.generation,
    readReplicaSyncConfiguration(value),
    input.check
  );
  input.check();
  assertContentWriteContext(input.context);
  await configureMobileReplicaBackground(input.context, config);
  return config;
}
export async function syncMobileReplicaNow(
  input: ControlInput,
  approved?: readonly string[]
): Promise<MainReplicaControlStatus> {
  input.check();
  assertContentWriteContext(input.context);
  await syncMobileReplicaBackgroundNow(input.context, approved);
  input.check();
  return readMobileReplicaControl(input);
}
export async function readMobileReplicaControl(
  input: ControlInput
): Promise<MainReplicaControlStatus> {
  input.check();
  assertContentWriteContext(input.context);
  const saved = await (input.registrations ?? mobileReplicaRegistrations).readGeneration(
    input.context.generation
  );
  input.check();
  assertContentWriteContext(input.context);
  const pluginStorage = !saved
    ? (await observeMobileReplicaRegistration(input)).pluginStorage
    : undefined;
  await refreshMobileReplicaLocalStatus(input.context);
  return {
    ...(pluginStorage?.undeclared.length ? { pluginStorage } : {}),
    ...(saved
      ? {
          registration: {
            providerId: saved.providerId,
            enabled: saved.enabled,
            phase: saved.phase,
            intentId: saved.intentId,
          },
        }
      : {}),
    runtime: mobileReplicaBackgroundStatus(input.context),
  };
}

const activations = new ReplicaActivations();
type ControlChange = ControlInput &
  Pick<
    Parameters<typeof requestMobileReplicaRegistration>[0],
    "transport" | "policies" | "onProgress"
  > & {
    readonly request: MainReplicaControlRequest;
  };

export async function setMobileReplicaControl(
  input: ControlChange
): Promise<MainReplicaControlStatus> {
  const trace: ActivationTrace = { stage: "control" };
  try {
    return await activations.control(
      input.context.database,
      input.context.generation,
      input.request,
      {
        check: input.check,
        status: () => mobileReplicaBackgroundStatus(input.context),
        read: () => readMobileReplicaControl(input),
        set: async (request, signal) => {
          const result = await changeControl({ ...input, request }, trace, signal);
          trace.stage = "initial-sync";
          return result;
        },
      }
    );
  } catch (error) {
    if (input.request.enabled && input.request.activationId) {
      const location = trace.location;
      console.error("[sync-activation] failed", {
        stage: trace.stage,
        table: location?.table,
        rowId: location?.rowId,
        field: location?.field,
        noteIndex: location?.noteIndex,
        step: location?.content?.step ?? location?.step,
        code: replicaDiagnosticError(typeof error === "string" ? new Error(error) : error),
        ...(error instanceof DocumentNodeError
          ? { nodePath: error.nodePath, reason: error.reason }
          : {}),
      });
    }
    throw error;
  }
}

async function changeControl(
  input: ControlChange,
  trace: ActivationTrace,
  signal?: AbortSignal
): Promise<MainReplicaControlStatus> {
  const { request } = input;
  let missingSessions = 0;
  const conflict = () =>
    new Error("REPLICA_REGISTRATION_CONFLICT: 启停意图已变化，请读取当前状态后重试");
  if (
    !request ||
    typeof request.enabled !== "boolean" ||
    (request.intentId !== undefined && typeof request.intentId !== "string") ||
    (request.retireActor !== undefined &&
      (typeof request.retireActor !== "string" ||
        !request.retireActor ||
        new TextEncoder().encode(request.retireActor).length > 256 ||
        /[#\0]/.test(request.retireActor))) ||
    (request.providerId !== undefined && typeof request.providerId !== "string")
  )
    throw conflict();
  const check = () => {
    input.check();
    assertContentWriteContext(input.context);
  };
  const registrations = input.registrations ?? mobileReplicaRegistrations;
  check();
  let saved = await registrations.readGeneration(input.context.generation);
  check();
  if (saved?.intentId !== request.intentId) throw conflict();
  if (request.rejoinPairing !== undefined) {
    if (!saved?.enabled || saved.phase !== "active" || request.providerId !== saved.providerId)
      throw conflict();
    const prepared = await rejoinMobileReplicaDevice(input.context, request.rejoinPairing, check);
    check();
    await replaceLocalLibrary(input.context.database, prepared.install);
    const { providerId, enabled, phase, intentId } = prepared.registration;
    return {
      registration: { providerId, enabled, phase, intentId },
      runtime: { phase: "stopped" },
    };
  }
  if (request.retireActor !== undefined || request.collection !== undefined) {
    if (
      !request.enabled ||
      !saved?.enabled ||
      saved.phase !== "active" ||
      request.providerId !== saved.providerId ||
      request.localReadOnlyPlugins !== undefined ||
      (request.collection !== undefined &&
        (!isReplicaCollectionRequest(request.collection) ||
          request.collection.action !== "cancel" ||
          request.retireActor !== undefined))
    )
      throw conflict();
    if (request.collection?.action === "cancel")
      await cancelMobileReplicaCollection(
        input.context,
        request.collection.id,
        request.collection.target
      );
    else if (request.retireActor !== undefined)
      await retireMobileReplicaDevice(input.context, request.retireActor);
    check();
    return readMobileReplicaControl(input);
  }
  let changed = false;
  try {
    if (request.enabled) {
      if (!request.providerId || (saved && saved.providerId !== request.providerId))
        throw new Error("REPLICA_PROVIDER_CHANGED: 请使用原同步服务继续，原登记与队列保留");
      if (saved) {
        const observation = await observeMobileReplicaRegistration({ ...input, check });
        await confirmMobileReplicaActor({
          database: input.context.database,
          observation,
          registrations,
          transport: input.transport,
          check,
        });
        saved = await registrations.readGeneration(input.context.generation);
        if (!saved) throw conflict();
        const inspected = await inspectMobileReplicaRegistration(
          observation,
          registrations,
          input.policies
        );
        check();
        if (!inspected) throw conflict();
        const admitted = await prepareMobileReplicaRegistration({ ...input, check });
        const confirmed = await inspectMobileReplicaRegistration(
          admitted,
          registrations,
          input.policies
        );
        check();
        if (!confirmed) throw conflict();
        const current = await requireCurrentReplicaRegistration(registrations, saved);
        check();
        if (current.intentId !== saved.intentId) throw conflict();
      } else {
        let preparing = true;
        saved = await requestMobileReplicaRegistration({
          ...input,
          onMissingSession: () => {
            missingSessions++;
          },
          trace,
          onProgress: progress => {
            if (progress.stage === "registering") preparing = false;
            input.onProgress?.(progress);
          },
          localReadOnlyPlugins: request.localReadOnlyPlugins,
          check: () => {
            check();
            if (preparing) signal?.throwIfAborted();
          },
          registrations,
          enrollment: { initialization: "create", providerId: request.providerId },
        });
      }
      check();
      await registrations.update(saved, { enabled: true });
      changed = true;
      check();
    } else {
      if (!saved) throw conflict();
      const paused = await registrations.update(saved, { enabled: false });
      changed = true;
      check();
      await stopMobileReplicaBackground(input.context);
      check();
      if (request.exitToOverwrite) {
        const current = await requireCurrentReplicaRegistration(registrations, paused);
        if (current.enabled || current.intentId !== paused.intentId) throw conflict();
        check();
        await trackLibraryRequest(
          (input.transport ?? invoke)<void>("replica_exit", {
            payload: {
              database: input.context.database,
              generation: paused.generation,
              sourceId: paused.sourceId,
              actor: paused.actor,
              epoch: paused.epoch,
              intentId: paused.intentId,
            },
          }),
          "replica_exit"
        );
        await registrations.completeExit(paused.generation, paused.intentId);
      }
    }
  } finally {
    // 普通后台是唯一宿主入口；暂停后原生捕获继续保留本机写入。
    if (changed) notifyReplicaIntent(input.context.database);
  }
  const status = await readMobileReplicaControl(input);
  return missingSessions ? { ...status, missingSessions } : status;
}

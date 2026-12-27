import { mainReplicaLibraryRequest } from "@tau/database-replication/main/registration";
import { invoke } from "@tauri-apps/api/core";
import {
  replicaRegistrationKey,
  requireCurrentReplicaRegistration,
  type ReplicaRegistration,
  type ReplicaRegistrations,
} from "@tau/database-replication/registration";
import type { ReplicaObjectProvider } from "@tau/database-replication/transport";
import { canonicalJson } from "@tau/db-schema/replication";
import type {
  NativeRegistrationObservation,
  installMobileReplicaLibrary,
} from "./replica-registration";
import type { MobileCaptureScope, ReplicaInvoke } from "./replica-capture";
import { trackLibraryRequest } from "./ipc-requests";
import { getMobileSettingSnapshot } from "./mobileSettingsBridge";

export async function confirmMobileReplicaActor(input: {
  database: string;
  observation: Pick<NativeRegistrationObservation, "generation" | "state" | "capture">;
  registrations: ReplicaRegistrations;
  transport?: ReplicaInvoke;
  check: () => void;
}): Promise<ReplicaRegistration | undefined> {
  input.check();
  const saved = await input.registrations.readGeneration(input.observation.generation);
  if (!saved) return;
  const intent = await input.registrations.actorReplacement(saved);
  input.check();
  if (!intent) return;
  const actor = input.observation.state?.actor;
  if (
    !actor ||
    input.observation.capture?.actor !== actor ||
    input.observation.capture.generation !== saved.generation ||
    input.observation.capture.sourceId !== saved.sourceId ||
    input.observation.capture.epoch !== saved.epoch ||
    input.observation.state?.sourceId !== saved.sourceId ||
    input.observation.state.epoch !== saved.epoch ||
    ![intent.previousActor, intent.actor].includes(actor) ||
    intent.epoch !== saved.epoch
  )
    throw new Error("REPLICA_ACTOR_REPLACEMENT_INVALID");
  // 旧版可能已在原库换身份。仅对齐本机登记以便继续编辑，保留 pending 阻止任何补传。
  if (actor === intent.previousActor) {
    if (saved.actor !== actor) throw new Error("REPLICA_ACTOR_REPLACEMENT_INVALID");
    return saved;
  }
  const aligned = await input.registrations.alignPendingActor(intent, actor);
  input.check();
  return aligned;
}

export async function rejoinMobileReplicaActor(input: {
  registration: ReplicaRegistration;
  registrations: ReplicaRegistrations;
  scope: MobileCaptureScope;
  pairing: string;
  provider: () => Promise<ReplicaObjectProvider & { close?(): Promise<void> }>;
  check: () => void;
  transport?: ReplicaInvoke;
  policies?: Parameters<typeof installMobileReplicaLibrary>[0]["policies"];
}) {
  const { registration, registrations, check, scope, transport = invoke } = input;
  const current = async (expected: ReplicaRegistration) => {
    const saved = await requireCurrentReplicaRegistration(registrations, expected);
    if (!saved.enabled || saved.phase !== "active" || saved.intentId !== expected.intentId)
      throw new Error("REPLICA_REGISTRATION_CONFLICT");
  };
  const target = () =>
    canonicalJson(
      getMobileSettingSnapshot()?.sync.plugin?.configurations?.[registration.providerId] ?? null
    );
  check();
  const destination = target();
  const id = "rejoin-" + replicaRegistrationKey(registration);
  const name = `rejoin-${id}.db`;
  const enrollment = {
    initialization: "join" as const,
    pairing: input.pairing,
    providerId: registration.providerId,
  };
  const candidate = mainReplicaLibraryRequest(id, name, enrollment);
  const observed = await trackLibraryRequest(
    transport<{ actor: string; stamp: string; retirement: string | null; retry: boolean }>(
      "replica_actor_observe",
      { payload: { scope, candidate } }
    ),
    "replica_actor_observe"
  );
  const intent = await registrations.actorReplacement(registration);
  const retired = {
    actor: intent?.previousActor ?? observed.actor,
    digest: intent?.retirement ?? observed.retirement,
  };
  if (
    !retired.digest ||
    !observed.stamp ||
    observed.actor !== registration.actor ||
    (observed.actor !== retired.actor && observed.actor !== intent?.actor)
  )
    throw new Error("REPLICA_ACTOR_REPLACEMENT_WAITING: 尚无已确认退役原件");
  await current(registration);
  check();
  if (observed.retry) {
    await registrations.discardRejoinCandidate(
      { generation: id, sourceId: registration.sourceId },
      registration
    );
    check();
  }
  const provider = await input.provider();
  const active = () => {
    check();
    if (provider.isCurrent?.() === false || target() !== destination)
      throw new Error("REPLICA_PROVIDER_CHANGED");
  };
  try {
    active();
    const { installMobileReplicaLibrary } = await import("./replica-registration");
    const prepared = await installMobileReplicaLibrary({
      id,
      name,
      enrollment,
      registrations,
      transport,
      policies: input.policies,
      check: active,
      checkpointProvider: provider,
      rejoin: { provider, retired: { actor: retired.actor, digest: retired.digest } },
    });
    const next = prepared.registration;
    const schedule = await registrations.readSyncConfiguration(registration.generation);
    await registrations.writeSyncConfiguration(next.generation, schedule, active);
    // 释放配对会话、关闭原库前，给追赶尾部后的安装重新留出时间。
    if (!prepared.guardRejoin) throw new Error("REPLICA_ACTOR_REPLACEMENT_WAITING");
    const renewedAt = provider.archive || provider.guardArchiveJoin ? Date.now() : undefined;
    await prepared.guardRejoin();
    active();
    return {
      registration: next,
      async install() {
        await current(registration);
        await current(next);
        const pending = await registrations.actorReplacement(registration);
        const elapsed = renewedAt === undefined ? 0 : Date.now() - renewedAt;
        if (
          pending?.id !== intent?.id ||
          target() !== destination ||
          elapsed < 0 ||
          elapsed >= 15 * 60_000
        )
          throw new Error("REPLICA_REGISTRATION_CONFLICT");
        await transport<void>("replica_actor_install", {
          payload: {
            scope,
            expected: observed.stamp,
            retired,
            intent,
            archive: next.archive,
            candidate: prepared.candidate,
            configuration: prepared.configuration,
          },
        });
        // 新登记在切换前已生效。清理旧登记失败不应导致重复覆盖新库。
        await registrations
          .update(registration, { enabled: false })
          .then(saved => registrations.completeExit(saved.generation, saved.intentId))
          .catch(() => undefined);
      },
    };
  } finally {
    await provider.close?.();
  }
}

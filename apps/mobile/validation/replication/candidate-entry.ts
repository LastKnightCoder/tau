import { ReplicaRegistrations } from "@tau/database-replication/registration";
import { HttpReplicaProvider } from "@tau/database-replication/http-provider";
import {
  installMobileReplicaLibrary,
  prepareMobileReplicaLibrary,
  publishMobileReplicaLibrary,
} from "../../src/services/replica-registration";
import {
  activeDatabase,
  databaseReplacementState,
  setActiveDatabase,
} from "../../src/services/database-runtime";
import type { ReplicaInvoke } from "../../src/services/replica-capture";
import type { MobileCandidateFixture, MobileCandidateResult } from "./candidate-fixture";

function incompatible(fixture: MobileCandidateFixture) {
  const policies = fixture.incompatiblePolicies;
  return policies ? { policies: () => policies } : {};
}
const assert = (value: unknown, message: string) => {
  if (!value) throw new Error(message);
};

window.publishMobileCandidateBrowser = async fixture => {
  setActiveDatabase("working-library");
  const original = databaseReplacementState();
  const commands: string[] = [];
  const registrations = new ReplicaRegistrations({
    async read(key) {
      return localStorage.getItem(key) ?? undefined;
    },
    async compare() {
      throw new Error("publication must retain original registration");
    },
  });
  const transport: ReplicaInvoke = async <T>(
    command: string,
    args: { payload: unknown }
  ): Promise<T> => {
    commands.push(command);
    const action =
      command === "replica_library_publication_observe"
        ? "publicationObserve"
        : command === "replica_library_publish"
          ? "publish"
          : undefined;
    if (!action) throw new Error("publication attempted to prepare or reinstall its old candidate");
    const response = await fetch(`/candidate-native/${fixture.name}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action,
        payload: args.payload,
        fault: action === "publish" ? fixture.fault : undefined,
        kill: true,
      }),
    });
    const reply = (await response.json()) as { result?: T; error?: string };
    if (!response.ok || reply.error) throw new Error(reply.error ?? "publication transport failed");
    return reply.result as T;
  };
  const base = {
    id: `candidate-${fixture.name}`,
    name: "paired.db",
    enrollment: {
      initialization: "join" as const,
      providerId: "candidate.storage",
      pairing: fixture.pairing,
    },
    registrations,
    transport,
    check: () => undefined,
  };
  let fullGateRetained = false;
  try {
    await publishMobileReplicaLibrary({ ...base, ...incompatible(fixture) });
    throw new Error("full publication gate unexpectedly opened");
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith("REPLICA_PROFILE_PATH_INVALID:"))
      throw error;
    assert(
      !commands.includes("replica_library_publish"),
      "incompatible profile reached publication"
    );
    fullGateRetained = true;
  }
  let database: string | undefined, failed: string | undefined;
  try {
    database = (await publishMobileReplicaLibrary({ ...base, policies: () => fixture.policies }))
      .database;
  } catch (error) {
    failed = error instanceof Error ? error.message : String(error);
  }
  return {
    database,
    failed,
    commands,
    registration: await registrations.readGeneration(base.id),
    fullGateRetained,
    activeScopePreserved:
      activeDatabase() === "working-library" && databaseReplacementState() === original,
  };
};

window.runMobileCandidateBrowser = async (
  fixture: MobileCandidateFixture
): Promise<MobileCandidateResult> => {
  setActiveDatabase("working-library");
  const original = databaseReplacementState();
  const records = new Map<string, string>();
  const registrations = new ReplicaRegistrations({
    async read(key) {
      const raw = localStorage.getItem(key) ?? undefined;
      if (raw !== undefined) records.set(key, raw);
      return raw;
    },
    async compare(key, expected, value) {
      if ((localStorage.getItem(key) ?? undefined) !== expected) return false;
      localStorage.setItem(key, value);
      records.set(key, value);
      return true;
    },
  });
  const nativeCommands: string[] = [];
  const native = async <T>(input: unknown): Promise<T> => {
    const response = await fetch(`/candidate-native/${fixture.name}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    const reply = (await response.json()) as { result?: T; error?: string };
    if (!response.ok || reply.error)
      throw new Error(reply.error ?? "candidate native transport failed");
    return reply.result as T;
  };
  let injected = fixture.resume === true;
  let lastLease: string | undefined;
  const transport: ReplicaInvoke = async <T>(
    command: string,
    args: { payload: unknown }
  ): Promise<T> => {
    nativeCommands.push(command);
    const actions: Record<string, string> = {
      replica_library_prepare: "prepare",
      replica_library_observe: "observe",
      replica_library_bootstrap_observe: "bootstrapObserve",
      replica_library_bootstrap_commit: "bootstrapCommit",
      replica_library_bootstrap_planning: "planning",
      replica_library_bootstrap_open: "leaseOpen",
      replica_library_bootstrap_close: "leaseClose",
    };
    const action = actions[command];
    if (!action) throw new Error("candidate attempted a command outside its isolated lease");
    let fault: string | undefined;
    if (
      (action === "bootstrapCommit" ||
        (action === "planning" &&
          (args.payload as { command?: string }).command === "replica_changeset_transfer" &&
          (args.payload as { payload?: { command?: string } }).payload?.command === "commit")) &&
      !injected &&
      ["commit", "before", "after"].includes(fixture.name)
    ) {
      fault = fixture.name;
      injected = true;
    }
    const result = await native<T>(
      action === "prepare" || action === "observe"
        ? { action, request: args.payload }
        : { action, payload: args.payload, fault }
    );
    if (action === "leaseOpen") {
      if (typeof result !== "string") throw new Error("candidate lease reply invalid");
      lastLease = result;
    }
    return result;
  };
  const assertReleased = async () => {
    if (!lastLease) throw new Error("candidate lease was not acquired");
    let closed = false;
    try {
      await native({ action: "bootstrapObserve", payload: { lease: lastLease } });
    } catch (error) {
      closed = error instanceof Error && error.message.includes("REPLICA_CANDIDATE_CLOSED");
    }
    assert(closed, "finished candidate still holds its native connection lease");
  };
  const id = fixture.retired ? "rejoin-candidate" : `candidate-${fixture.name}`;
  const base = {
    id,
    name: fixture.retired ? `rejoin-${id}.db` : "paired.db",
    enrollment: {
      initialization: "join" as const,
      providerId: "candidate.storage",
      pairing: fixture.pairing,
    },
    registrations,
    transport,
    check: () => undefined,
  };
  let fullGateRetained = false;
  if (!fixture.resume) {
    try {
      await prepareMobileReplicaLibrary({ ...base, ...incompatible(fixture) });
      throw new Error("full gate unexpectedly opened");
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith("REPLICA_PROFILE_CHANGED:"))
        throw error;
      assert(!(await registrations.readGeneration(id)), "incompatible profile registered");
      fullGateRetained = true;
    }
  }
  const options = { ...base, policies: () => fixture.policies };
  if (fixture.name === "legacy") {
    const prepared = await prepareMobileReplicaLibrary(options);
    await native({ action: "seed", request: prepared.candidate });
    await native({ action: "backup", name: "before" });
    let failed: string | undefined;
    try {
      await installMobileReplicaLibrary({
        ...options,
        checkpointProvider: {
          get: async () => {
            throw new Error("legacy material reached network");
          },
        },
      });
    } catch (error) {
      failed = error instanceof Error ? error.message : String(error);
    }
    assert(
      failed?.includes("MIGRATION_REQUIRED"),
      "legacy queue was not rejected before bootstrap"
    );
    await native({ action: "backup", name: "after-failure" });
    const saved = await registrations.readGeneration(id);
    if (!saved) throw new Error("legacy request lost its original registration");
    assert(saved.actor === prepared.registration.actor, "legacy request allocated another actor");
    return {
      name: fixture.name,
      registration: saved,
      requested: prepared.registration,
      raw: [...records],
      nativeCommands,
      checkpointReads: 0,
      failed,
      fullGateRetained,
      activeScopePreserved:
        activeDatabase() === "working-library" && databaseReplacementState() === original,
    };
  }
  const provider = new HttpReplicaProvider(fixture.relayUrl, fixture.relayToken);
  let checkpointReads = 0;
  let controller = new AbortController();
  const checkpointProvider = {
    list: provider.list.bind(provider),
    async get(name: string) {
      checkpointReads++;
      if (!injected && fixture.name === "cancel") {
        injected = true;
        controller.abort();
      }
      if (!injected && fixture.name === "pause") {
        injected = true;
        const saved = await registrations.readGeneration(id);
        if (!saved) throw new Error("pause lacks durable requested intent");
        await registrations.update(saved, { enabled: false });
      }
      return provider.get(name);
    },
  };
  let failed: string | undefined;
  let requested: MobileCandidateResult["requested"];
  if (!fixture.resume && fixture.name !== "clean" && !fixture.retired) {
    try {
      await installMobileReplicaLibrary({
        ...options,
        checkpointProvider,
        signal: controller.signal,
      });
    } catch (error) {
      failed = error instanceof Error ? error.message : String(error);
      if (fixture.name === "commit")
        assert(failed.includes("constraint failed"), "expected actual COMMIT hook failure");
      if (fixture.name === "before")
        assert(failed.includes("exited 96"), "expected pre-COMMIT process exit");
      if (fixture.name === "after")
        assert(failed.includes("exited 98"), "expected committed process exit with lost reply");
      if (fixture.name === "pause")
        assert(failed.includes("REPLICA_REGISTRATION_PAUSED"), "pause did not fence candidate I/O");
      if (fixture.name === "cancel")
        assert(
          (error instanceof DOMException && error.name === "AbortError") ||
            failed.includes("REPLICA_CLOSED"),
          "candidate cancellation failed for another reason"
        );
    }
    assert(failed !== undefined, "candidate fault unexpectedly succeeded");
    await native({ action: "backup", name: "after-failure" });
    requested = await registrations.readGeneration(id);
    assert(requested?.phase === "requested", "failed candidate was confirmed active");
    if (fixture.name === "pause" && requested)
      await registrations.update(requested, { enabled: true });
    controller = new AbortController();
    if (fixture.name === "before" || fixture.name === "after") {
      await native({ action: "reopen" });
      await assertReleased();
    } else {
      await assertReleased();
      await native({ action: "reopen" });
    }
  }
  const rejoin = fixture.retired ? { provider, retired: fixture.retired } : undefined;
  const result = await installMobileReplicaLibrary({
    ...options,
    checkpointProvider,
    rejoin,
    signal: controller.signal,
  });
  assert(result.registration.phase === "active", "installed candidate was not confirmed");
  await assertReleased();
  if (requested)
    assert(
      result.registration.actor === requested.actor &&
        result.registration.epoch === requested.epoch,
      "retry replaced the durable actor or epoch"
    );
  await native({ action: "backup", name: fixture.resume ? "after-resume" : "after-install" });
  const reads = checkpointReads;
  await native({ action: "reopen" });
  const repeated = await installMobileReplicaLibrary({ ...options, checkpointProvider, rejoin });
  await assertReleased();
  assert(checkpointReads === reads, "ready candidate downloaded the original baseline again");
  assert(
    repeated.registration.actor === result.registration.actor &&
      repeated.registration.intentId === result.registration.intentId,
    "ready retry rewrote the durable registration"
  );
  assert(
    !nativeCommands.some(
      command => command.startsWith("replica_capture_") || command === "replica_endpoint"
    ),
    "candidate started an ordinary receive or publication endpoint"
  );
  const activeScopePreserved =
    activeDatabase() === "working-library" && databaseReplacementState() === original;
  assert(activeScopePreserved, "candidate replaced the active content scope");
  return {
    name: fixture.name,
    registration: repeated.registration,
    requested,
    raw: [...records],
    nativeCommands,
    checkpointReads,
    failed,
    fullGateRetained,
    activeScopePreserved,
    leaseReleased: true,
  };
};

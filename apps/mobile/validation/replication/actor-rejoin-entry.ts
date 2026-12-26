import wasmUrl from "@sqlite.org/sqlite-wasm/sqlite3.wasm?url";
import { Buffer } from "@tau/database-replication/bytes";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { HttpReplicaProvider } from "@tau/database-replication/http-provider";
import {
  ReplicaRegistrations,
  replicaRegistrationKey,
  type ReplicaRegistration,
} from "@tau/database-replication/registration";
import { mainReplicaProtocolOptions } from "@tau/database-replication/main/storage";
import { readReplicaJoinSource } from "@tau/database-replication/rollup-join";
import { ReplicaStore } from "@tau/database-replication/store";
import { AutomaticReplicaSync, bytesHash } from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import {
  canonicalJson,
  compileReplicationProfile,
  replicaMetadataPolicies,
} from "@tau/db-schema/replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { databaseReplacementState, setActiveDatabase } from "../../src/services/database-runtime";
import type { ReplicaInvoke } from "../../src/services/replica-capture";
import type { MobileReplicaHost } from "../../src/services/replica-host";
import { restoreMobileReplicaRegistration } from "../../src/services/replica-registration";
import { prepareOfflineCaptures } from "../../src/services/replica-worker/endpoint";
import type { BrowserReplicaFixture } from "./browser-entry";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function browserNativePort() {
  const native = async <T>(input: unknown): Promise<T> => {
    const response = await fetch("/replica-native", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    const value = (await response.json()) as { result?: T; error?: string };
    if (!response.ok || value.error) throw new Error(value.error ?? "native boundary failed");
    return value.result as T;
  };
  const transport: ReplicaInvoke = async <T>(
    command: string,
    { payload }: { payload: unknown }
  ): Promise<T> => {
    const value = payload as Record<string, unknown>;
    const direct: Record<string, string> = {
      replica_changeset_transfer: "bootstrapStream",
      replica_snapshot_open: "snapshotOpen",
      replica_snapshot_read: "snapshotRead",
      replica_snapshot_release: "snapshotRelease",
      replica_snapshot_receipt: "snapshotReceipt",
      replica_storage: "storage",
      replica_endpoint: "endpoint",
    };
    if (direct[command]) return native<T>({ action: direct[command], payload });
    const names: Record<string, string> = {
      replica_registration_observe: "registrationObserve",
      replica_capture_registration: "registration",
      replica_capture_extend: "extendCapture",
      replica_capture_observe: "observe",
      replica_capture_snapshot: "snapshot",
      replica_capture_inverse: "inverse",
      replica_capture_tail: "tail",
      replica_capture_commit: "convert",
    };
    const action = names[command];
    if (!action) throw new Error(`unexpected native boundary ${command}`);
    return native<T>(
      action === "tail"
        ? { action, request: value }
        : action === "snapshot"
          ? { action }
          : {
              action,
              ...(["registration", "observe"].includes(action)
                ? { scope: value, ...(value.profile ? { profile: value.profile } : {}) }
                : value),
            }
    );
  };
  return { native, transport };
}

export async function runReplicationActorRejoin(fixture: BrowserReplicaFixture) {
  const { native, transport } = browserNativePort();
  const original: ReplicaRegistration = {
    format: "tau-replica-registration",
    version: 1,
    sourceId: fixture.configuration.sourceId,
    generation: fixture.configuration.generation,
    epoch: fixture.configuration.epoch,
    actor: fixture.configuration.actor,
    profileHash: fixture.configuration.profileHash,
    schemaRevision: SCHEMA_REVISION,
    providerId: "bytes",
    initialization: "create",
    phase: "requested",
    enabled: true,
    intentId: "ordinary-rejoin-test",
  };
  const values = new Map([[replicaRegistrationKey(original), canonicalJson(original)]]);
  const registrations = new ReplicaRegistrations({
    read: async key => values.get(key),
    compare: async (key, expected, value) => {
      if (values.get(key) !== expected) return false;
      values.set(key, value);
      return true;
    },
  });
  setActiveDatabase("library");
  const context = {
    database: "library",
    generation: original.generation,
    version: databaseReplacementState("library").version,
  };
  const provider = new HttpReplicaProvider(location.origin, fixture.relayToken),
    puts: string[] = [];
  const restore = () =>
    restoreMobileReplicaRegistration({
      context,
      registrations,
      transport,
      check: () => undefined,
      policies: () => fixture.policies,
      provider: async () => ({
        get: provider.get.bind(provider),
        list: provider.list.bind(provider),
        changes: provider.changes.bind(provider),
        async putImmutable(name, bytes) {
          puts.push(name);
          await provider.putImmutable(name, bytes);
        },
      }),
    });
  let host: MobileReplicaHost | undefined,
    other: ReplicaStore | undefined,
    sync: AutomaticReplicaSync | undefined;
  try {
    host = await restore();
    if (!host) throw new Error("ordinary host missing");
    await host.resume();
    const runtime = await WasmReplicaRuntime.create({ wasmUrl }),
      driver = runtime.open();
    driver.db.exec(fixture.schema);
    const profile = await compileReplicationProfile(
      readReplicationCatalog(driver.db),
      { ...fixture.policies, ...replicaMetadataPolicies },
      async bytes => bytesHash(bytes)
    );
    const protocol = mainReplicaProtocolOptions();
    const checkpoint = await readReplicaJoinSource(
      provider,
      original,
      profile,
      SCHEMA_REVISION,
      protocol.protocolEpoch,
      undefined,
      protocol.compatibleReadEpochs
    );
    if ("rollup" in checkpoint) throw new Error("unexpected first rollup");
    other = await ReplicaStore.open(
      driver,
      { source: original.sourceId, epoch: original.epoch, actor: "other" },
      fixture.policies,
      checkpoint,
      undefined,
      {},
      protocol
    );
    sync = new AutomaticReplicaSync(other, provider, SCHEMA_REVISION, 60000);
    await sync.start();
    await host.resume();
    await host.pause();
    await native({
      action: "write",
      sql: "UPDATE browser_facts SET label='offline-before-rejoin',bytes=x'00FF80' WHERE id=1",
    });
    await sync.retireDevice(original.actor);
    await host.resume().catch(error => {
      if (!String(error).includes("REPLICA_DEVICE_RETIRED")) throw error;
    });
    assert(host.status.error?.includes("REPLICA_DEVICE_RETIRED"), "removal was not reported");
    await host.close();
    host = await restore();
    if (!host) throw new Error("removed host missing");
    await host.resume();
    assert(host.status.error?.includes("REPLICA_DEVICE_RETIRED"), "reopen restored access");
    assert(
      !(await registrations.actorReplacement(original)),
      "automatic replacement was requested"
    );
    let refused = false;
    try {
      await host.syncNow();
    } catch (error) {
      refused = String(error).includes("REPLICA_DEVICE_RETIRED");
    }
    assert(refused, "manual sync restored access without pairing");
    // 从旧版已在主库换身份、登记尚未完成的断点升级，必须保全原库且不自动补发。
    await host.close();
    host = undefined;
    const scope = { database: "library", configuration: fixture.configuration };
    const active = await registrations.read(original);
    assert(active?.phase === "active", "retired registration missing");
    await prepareOfflineCaptures(
      scope,
      { policies: fixture.policies, profileAnchor: active },
      () => undefined,
      new AbortController().signal,
      undefined,
      transport
    );
    const observed = await native<{ stamp: string; retirement: string }>({
      action: "actorObserve",
      payload: scope,
    });
    const intent = await registrations.requestActorReplacement(active, observed.retirement);
    const changed = await native<string | null>({
      action: "actorReplace",
      payload: { scope, expected: observed.stamp, intent },
    });
    assert(changed, "old native replacement failed");
    puts.length = 0;
    await native({ action: "reopen" });
    host = await restore();
    assert(host, "reopened host missing");
    await host.resume();
    assert(host.status.error?.includes("REPLICA_DEVICE_RETIRED"), "pending actor regained access");
    const pending = await registrations.actorReplacement(original);
    assert(pending?.id === intent.id, "old intent was automatically completed");
    const local = await registrations.read(original);
    assert(local?.actor === intent.actor, "installed actor was lost");
    await native({
      action: "write",
      sql: "UPDATE browser_facts SET note='pending-local' WHERE id=1",
    });
    await host.syncNow().then(
      () => {
        throw new Error("pending actor started synchronization");
      },
      error => assert(String(error).includes("REPLICA_DEVICE_RETIRED"), "unexpected sync failure")
    );
    await sync.flush();
    const remote = other.driver.db.prepare("SELECT label,note FROM browser_facts WHERE id=1").get();
    assert(
      canonicalJson(remote) === canonicalJson({ label: "initial", note: "initial" }),
      "pending changes reached the receiver"
    );
    return {
      actor: local.actor,
      previousActor: original.actor,
      coldPuts: puts.length,
      receiver: Buffer.from(other.driver.db.serialize()).toString("base64"),
    };
  } finally {
    await host?.close();
    await sync?.stop();
    other?.close();
    setActiveDatabase("");
  }
}

declare global {
  interface Window {
    runReplicationActorRejoin: typeof runReplicationActorRejoin;
  }
}
window.runReplicationActorRejoin = runReplicationActorRejoin;

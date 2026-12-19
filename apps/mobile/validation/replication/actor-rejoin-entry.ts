import wasmUrl from "@sqlite.org/sqlite-wasm/sqlite3.wasm?url";
import { Buffer } from "@tau/database-replication/bytes";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { HttpReplicaProvider } from "@tau/database-replication/http-provider";
import {
  ReplicaRegistrations,
  replicaRegistrationKey,
  replicaPairing,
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
import type { BrowserReplicaFixture } from "./browser-entry";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export async function runReplicationActorRejoin(fixture: BrowserReplicaFixture) {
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
  let lost = false,
    switches = 0,
    late = true;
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
      replica_endpoint: "endpoint",
      replica_actor_observe: "actorObserve",
      replica_actor_replace: "actorReplace",
    };
    if (direct[command]) {
      if (command === "replica_actor_replace" && late) {
        late = false;
        await native({ action: "write", sql: "UPDATE browser_facts SET score=score+1 WHERE id=1" });
      }
      const result = await native<T>({ action: direct[command], payload });
      if (command === "replica_actor_replace" && result && lost) {
        lost = false;
        switches++;
        throw new Error("lost native actor acknowledgement");
      }
      return result;
    }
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
    const pairing = replicaPairing({ ...original, phase: "active" });
    lost = true;
    let stale = false;
    try {
      await host.rejoin(pairing, () => undefined);
    } catch (error) {
      stale = String(error).includes("REPLICA_ACTOR_REPLACEMENT_WAITING");
    }
    assert(
      stale && (await registrations.actorReplacement(original))?.previousActor === original.actor,
      "concurrent native input did not preserve the original pending intent"
    );
    let failed = false;
    try {
      await host.rejoin(pairing, () => undefined);
    } catch (error) {
      failed = String(error).includes("lost native actor acknowledgement");
    }
    assert(failed && switches === 1, "native committed/lost acknowledgement was not observed");
    const intent = await registrations.actorReplacement(original);
    assert(
      intent?.previousActor === original.actor,
      "native loss did not preserve one durable intent"
    );
    await host.close();
    host = undefined;
    await native({ action: "reopen" });
    host = await restore();
    if (!host) throw new Error("reopened ordinary host missing");
    await host.resume();
    await sync.flush();
    await host.resume();
    const saved = await registrations.read(original);
    assert(
      saved?.actor === intent?.actor && saved?.actor !== original.actor,
      "reopen changed or lost the target actor"
    );
    assert(
      (await registrations.actorReplacement(original)) === undefined,
      "reopen did not finish the durable intent"
    );
    const before = other.driver.db
      .prepare(
        "SELECT label,hex(bytes) AS bytes FROM browser_facts WHERE label='offline-before-rejoin'"
      )
      .all();
    assert(
      canonicalJson(before) ===
        canonicalJson([{ label: "offline-before-rejoin", bytes: "00FF80" }]),
      "offline native operation or bytes were lost"
    );
    await native({
      action: "write",
      sql: "UPDATE browser_facts SET note='after-rejoin' WHERE id=1",
    });
    await host.syncNow();
    await sync.flush();
    assert(
      other.driver.db
        .prepare("SELECT note FROM browser_facts WHERE label='offline-before-rejoin'")
        .pluck()
        .get() === "after-rejoin",
      "new native actor input was not captured"
    );
    const events = (
      other.driver.db
        .prepare("SELECT actor,sequence,lamport FROM replica_events ORDER BY lamport")
        .all() as { actor: string; sequence: bigint; lamport: bigint }[]
    ).map(row => ({ ...row, sequence: String(row.sequence), lamport: String(row.lamport) }));
    assert(
      canonicalJson(events) ===
        canonicalJson([
          { actor: original.actor, sequence: "1", lamport: "1" },
          { actor: original.actor, sequence: "2", lamport: "2" },
          { actor: saved.actor, sequence: "1", lamport: "3" },
        ]),
      "old identities, new sequence or clock changed"
    );
    await sync.stop();
    await host.pause();
    puts.length = 0;
    sync = new AutomaticReplicaSync(other, provider, SCHEMA_REVISION, 60000);
    await sync.start();
    await host.close();
    host = await restore();
    if (!host) throw new Error("cold host missing");
    await host.resume();
    await sync.flush();
    await host.resume();
    assert(puts.length === 0, "stable cold reopen re-published material");
    const coldPuts = puts.length;
    await host.writeSyncConfiguration({
      ...(await host.readSyncConfiguration()),
      autoSyncEnabled: false,
    });
    await sync.retireDevice(saved.actor);
    await host.syncNow().catch(error => {
      if (!String(error).includes("REPLICA_DEVICE_RETIRED")) throw error;
    });
    assert(host.status.error?.includes("REPLICA_DEVICE_RETIRED"), "manual sync missed retirement");
    await host.rejoin(pairing, () => undefined);
    assert(!host.status.error, "manual pairing retained the removal error");
    assert(!(await host.readSyncConfiguration()).autoSyncEnabled, "pairing enabled automatic sync");
    await host.syncNow();
    await sync.flush();
    const paired = await registrations.read(original);
    assert(
      paired &&
        paired.actor !== saved.actor &&
        sync.status.peers?.devices.some(
          device => device.actor === paired.actor && device.state === "active"
        ),
      "manual pairing did not publish the new identity"
    );
    return {
      actor: paired.actor,
      previousActor: original.actor,
      switches,
      coldPuts,
      events: 3,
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

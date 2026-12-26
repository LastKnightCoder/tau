import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { recoverMainReplicaProfilePath } from "@tau/database-replication/main/profile-material";
import type { ReplicaRegistration } from "@tau/database-replication/registration";
import { ReplicaStore } from "@tau/database-replication/store";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { desktopBackgroundPlan } from "../../main/modules/database-replication/background-plan";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopLocalCapture } from "../../main/modules/database-replication/local-capture";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import {
  hasPendingUpgrade,
  prepareLocalSchema,
  type DesktopSyncUpgrade,
} from "../../main/modules/database-replication/pending-upgrade";
import { assertCurrentMainSchema, ensureMainSchema } from "../../main/modules/main-schema";

export async function openUpgradeFixture(
  file: string,
  registration: ReplicaRegistration,
  directory: string,
  workers: Pick<
    typeof import("./background-worker-fixture"),
    "desktopBackgroundPlan" | "desktopLocalCapture"
  > = { desktopBackgroundPlan, desktopLocalCapture },
  options: Partial<Pick<DesktopSyncUpgrade, "progress" | "current">> = {},
  migrate = ensureMainSchema
) {
  const driver = new ReplicaDriver({}, file);
  const { db } = driver;
  const controller = new AbortController();
  const { signal } = controller;
  try {
    db.pragma("journal_mode=WAL");
    const materialized = db
      .prepare("SELECT profile_hash FROM replica_state WHERE id='main'")
      .pluck()
      .get();
    const pending =
      materialized !== registration.profileHash && !hasPendingUpgrade(db)
        ? undefined
        : await prepareLocalSchema(
            db,
            registration,
            typeof materialized === "string" &&
              db
                .prepare(
                  "SELECT 1 FROM replica_capture_state WHERE json_type(configuration,'$.writeLayout')='object'"
                )
                .get()
              ? materialized
              : registration.profileHash,
            directory,
            migrate,
            () => signal.throwIfAborted()
          );
    assertCurrentMainSchema(db);
    const policies = requireMainReplicationPolicies(readReplicationCatalog(db));
    const store = await ReplicaStore.open(
      driver,
      { source: registration.sourceId, actor: registration.actor, epoch: registration.epoch },
      policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      {
        ...desktopMainReplicaStoreOptions(policies),
        initialization: "resume",
        deferUpgradeFrom: pending?.boundary.from,
        resolvePreviousProfiles: async (db, profile) =>
          (await recoverMainReplicaProfilePath(db, registration, profile, SCHEMA_REVISION))
            .previousProfiles,
        backgroundPlan: workers.desktopBackgroundPlan(policies, () => undefined, signal),
      }
    );
    const queue = workers.desktopLocalCapture(
      store,
      registration.generation,
      policies,
      signal,
      undefined,
      pending && {
        ...pending,
        current: async () => undefined,
        ...options,
      }
    );
    return {
      db,
      store,
      queue,
      pending,
      controller,
      close() {
        controller.abort();
        store.close();
      },
    };
  } catch (error) {
    controller.abort();
    if (db.open) driver.close();
    throw error;
  }
}

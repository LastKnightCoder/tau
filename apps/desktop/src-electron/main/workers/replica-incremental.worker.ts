import { memorySample } from "../services/replica-memory";
import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { readSmallCaptureBatches } from "@tau/database-replication/captured-source";
import { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import { ReplicaPlanningInputStale, ReplicaStore } from "@tau/database-replication/store";
import { desktopReplicaCodecs } from "../modules/database-replication/codecs";
import { openPlanningSnapshot, ReplicaDriver } from "../modules/database-replication/driver";
import { desktopMainReplicaStoreOptions } from "../modules/database-replication/main-storage";
import type {
  PlanningReader,
  PlanningReply,
  PlanningRequest,
} from "../modules/database-replication/incremental-plan";

import { requiresIsolatedInstall } from "../modules/database-replication/isolated-install";

const job: PlanningReader = workerData;
const send = (reply: PlanningReply) => parentPort?.postMessage(reply);
const fail = (error: unknown) =>
  send({ error: error instanceof Error ? error.message : "REPLICA_PLAN_INVALID" });
async function run() {
  const db = new Database(job.file, { fileMustExist: true, readonly: true });
  const diagnostics = new ReplicaDiagnostics(job.configuration, diagnostic => send({ diagnostic }));
  const options = {
    ...desktopMainReplicaStoreOptions(job.policies),
    initialization: "resume" as const,
    diagnosticRole: "candidate" as const,
    diagnostics,
    previousProfiles: job.previousProfiles,
  };
  const store = await ReplicaStore.open(
    new ReplicaDriver({}, db),
    job.configuration,
    job.policies,
    undefined,
    undefined,
    desktopReplicaCodecs,
    options
  );
  if (store.profile.hash !== job.profileHash) throw new Error("REPLICA_PROFILE_CHANGED");
  let lastSample = 0;
  parentPort?.on("message", ({ input, changes, round }: PlanningRequest) => {
    const started = performance.now();
    const sample = (stage: string) => {
      if (lastSample && performance.now() - lastSample < 5000 && performance.now() - started < 500)
        return;
      lastSample = performance.now();
      send({ memory: memorySample("incremental", stage) });
    };
    try {
      diagnostics.setRound(round);
      if ("horizon" in input) {
        const result = store.planPeerHorizon(input);
        sample("horizon");
        send({ result });
      } else if ("publication" in input) {
        const { after, limit } = input.publication;
        const result = store.planPublications(input.revision, after, limit);
        sample("publication");
        send({ result });
      } else if ("batch" in input || "batches" in input) {
        const copy = openPlanningSnapshot(db);
        try {
          const driver = new ReplicaDriver({}, copy);
          copy.exec(
            "PRAGMA journal_mode=MEMORY; PRAGMA cache_spill=OFF; PRAGMA temp_store=MEMORY; BEGIN"
          );
          if ("batches" in input) {
            const result = store.planCapturedBatches(
              driver,
              input.revision,
              readSmallCaptureBatches(driver, input.batches),
              options,
              desktopReplicaCodecs
            );
            copy.exec("ROLLBACK");
            send({ result });
            return;
          }
          const result = store.planBatch(
            driver,
            input.revision,
            input.batch,
            options,
            desktopReplicaCodecs
          );
          sample("batch");
          copy.exec("ROLLBACK");
          if (result?.delta && result.delta.byteLength > 1024 * 1024) {
            // 原生 Buffer 可能不可转移。只转交独占的有效区间。
            const delta = Uint8Array.from(result.delta);
            parentPort?.postMessage({ result: { ...result, delta } }, [delta.buffer]);
          } else send({ result });
        } finally {
          copy.close();
        }
      } else {
        const result = store.planReadOnly(input, changes);
        sample(input.warm ? "warm" : "reconcile");
        if (result && "prepared" in result && requiresIsolatedInstall(result)) {
          const { prepared } = result;
          const canRecheck =
            !input.replayRequired && !prepared.adoption && !prepared.reordered && result.events > 0;
          if (canRecheck && prepared.independentWindow)
            send({ result: { windowRevision: prepared.revision } });
          else if (canRecheck && prepared.ledger === "extend" && !prepared.windowed)
            send({ result: { appendRevision: prepared.revision } });
          else send({ result: undefined });
        } else send({ result });
      }
    } catch (error) {
      if (!("batch" in input) && error instanceof ReplicaPlanningInputStale)
        send({ unconsumed: true });
      else fail(error);
    }
  });
}
void run().catch(fail);

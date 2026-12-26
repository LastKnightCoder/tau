import { libraryObjectRoot } from "@tau/database-replication/transport";
import type Database from "better-sqlite3";
import { statSync } from "node:fs";
import { parentPort } from "node:worker_threads";
import { databaseProfile } from "@tau/database-replication/catalog";
import { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import {
  initializeMainReplicaProfileHistory,
  recoverMainReplicaProfilePath,
} from "@tau/database-replication/main/profile-material";
import { mainReplicaSource } from "@tau/database-replication/main/registration";
import { throttleReplicaProgress } from "@tau/database-replication/progress";
import { importReplicaRollup } from "@tau/database-replication/rollup-import";
import {
  assertReplicaJoinSchema,
  cachedReplicaJoinRead,
  readReplicaJoinSource,
} from "@tau/database-replication/rollup-join";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import type { ReplicaObjectProvider } from "@tau/database-replication/transport";
import { replicaMetadataPolicies } from "@tau/db-schema/replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import type { ActivationMessage, JoinJob, JoinReply, JoinRequest } from "./activation-worker";
import { desktopReplicaCodecs } from "./codecs";
import { ReplicaDriver } from "./driver";
import { desktopReplicaJoinPages } from "./join-pages";
import { desktopMainReplicaStoreOptions } from "./main-storage";

export async function joinDesktopReplica(
  db: Database.Database,
  job: JoinJob,
  check: () => void,
  send: (message: ActivationMessage) => void
) {
  const port = parentPort;
  if (!port) throw new Error("REPLICA_ACTIVATION_WORKER_CLOSED");
  const { anchor, policies, configuration, schemaRevision } = job;
  const version = String(db.pragma("data_version", { simple: true }));
  const checkTarget = () => {
    check();
    const file = statSync(job.file, { bigint: true });
    if (
      file.dev !== job.device ||
      file.ino !== job.inode ||
      String(db.pragma("data_version", { simple: true })) !== version
    )
      throw new Error("REPLICA_PLAN_STALE: 加入期间目标库发生变化，保留原件");
  };
  checkTarget();
  const source = mainReplicaSource(db);
  if (
    (source && source !== configuration.source) ||
    anchor.sourceId !== configuration.source ||
    anchor.epoch !== configuration.epoch ||
    anchor.actor !== configuration.actor ||
    db.prepare("SELECT 1 FROM replica_state LIMIT 1").get()
  )
    throw new Error("REPLICA_BOOTSTRAP_CONFLICT: 加入目标身份发生变化");
  const driver = new ReplicaDriver({}, db);
  const profile = await databaseProfile(db, { ...policies, ...replicaMetadataPolicies });
  if (profile.hash !== job.profileHash) throw new Error("REPLICA_PROFILE_CHANGED");
  const report = throttleReplicaProgress(progress => send({ progress }));
  const options = desktopMainReplicaStoreOptions(policies);
  const { protocolEpoch, compatibleReadEpochs } = options;
  if (protocolEpoch === undefined) throw new Error("REPLICA_PROTOCOL_EPOCH_REQUIRED");
  let sequence = 0;
  const pending = new Map<number, (reply: JoinReply) => void>();
  const reply = (message: JoinReply) => {
    if ("cancelled" in message) {
      for (const receive of pending.values()) receive(message);
      pending.clear();
      return;
    }
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  };
  const request = <T>(op: JoinRequest["op"], name: string, after?: string) => {
    check();
    return new Promise<T>((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, message => {
        if ("cancelled" in message) reject(new Error("REPLICA_ACTIVATION_CANCELLED"));
        else resolve(message.value as T);
      });
      send({ join: { id, op, name, after } });
    });
  };
  const provider: Pick<ReplicaObjectProvider, "get" | "list" | "archive"> = {
    archive:
      job.archiveAvailable || anchor.archive
        ? async input => {
            if (input.command !== "read" && input.command !== "register")
              throw new Error("REPLICA_JOIN_INVALID");
            return request(
              input.command,
              libraryObjectRoot(configuration.source, configuration.epoch),
              input.scope.checkpoint
            );
          }
        : undefined,
    get: name => request("get", name),
    list: (name, after) => request("list", name, after),
  };
  port.on("message", reply);
  try {
    const cache = desktopReplicaJoinPages(job.file + ".replica-join-pages");
    const checkpoint = await readReplicaJoinSource(
      { ...provider, get: cachedReplicaJoinRead(provider.get, cache) },
      anchor,
      profile,
      schemaRevision,
      protocolEpoch,
      undefined,
      compatibleReadEpochs,
      report
    );
    checkTarget();
    const initial: ReplicaStoreOptions = {
      ...options,
      initialization: "create",
      diagnosticRole: "candidate",
      diagnostics: new ReplicaDiagnostics(configuration, diagnostic => send({ diagnostic })),
      onBootstrapProgress: report,
      checkBootstrap: checkTarget,
      resolvePreviousProfiles: async (database, current, input) =>
        input?.profileHistory
          ? initializeMainReplicaProfileHistory(database, anchor, current, SCHEMA_REVISION, input)
          : (await recoverMainReplicaProfilePath(database, anchor, current, SCHEMA_REVISION))
              .previousProfiles,
      beforeCheckpointInstall: async () => {
        checkTarget();
        await assertReplicaJoinSchema(
          provider,
          anchor,
          profile.hash,
          schemaRevision,
          protocolEpoch,
          compatibleReadEpochs
        );
        if (!provider.archive)
          await request("guardJoin", libraryObjectRoot(configuration.source, configuration.epoch));
        checkTarget();
      },
    };
    const store =
      "rollup" in checkpoint
        ? await importReplicaRollup({
            driver,
            configuration,
            policies,
            rollup: checkpoint.rollup,
            schemaRevision,
            profileHistory: checkpoint.profileHistory,
            codecs: desktopReplicaCodecs,
            options: initial,
          })
        : await ReplicaStore.open(
            driver,
            configuration,
            policies,
            checkpoint,
            undefined,
            desktopReplicaCodecs,
            initial
          );
    store.close({ keepDatabase: true });
    checkTarget();
  } finally {
    port.off("message", reply);
  }
}

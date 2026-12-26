import { createReplicaList } from "@tau/database-replication/object-listing";
import { join } from "node:path";
import { Worker, type MessagePort } from "node:worker_threads";
import type { ReplicaSyncProgress } from "@tau/database-replication/progress";
import {
  readReplicaPairing,
  type ReplicaRegistrations,
} from "@tau/database-replication/registration";
import { libraryObjectRoot } from "@tau/database-replication/transport";
import type { DesktopReplicaJoin, installOwnedDesktopReplicaLibrary } from "./replica-installation";

export type JoinJob = Pick<
  DesktopReplicaJoin,
  "id" | "name" | "profileDirectory" | "enrollment"
> & {
  canList: boolean;
  archive: boolean;
};
export type JoinRequest =
  | { kind: "archive"; command: "read" | "register"; checkpoint: string }
  | { kind: "guardJoin" }
  | { kind: "get"; name: string }
  | { kind: "list"; prefix: string; after?: string }
  | { kind: "read" }
  | { kind: "readGeneration" }
  | { kind: "request"; args: Parameters<ReplicaRegistrations["request"]> }
  | { kind: "activate"; expected: Parameters<ReplicaRegistrations["update"]>[0] };
type Installed = Awaited<ReturnType<typeof installOwnedDesktopReplicaLibrary>>;
export type JoinMessage =
  | { check: Int32Array }
  | { request: JoinRequest; reply: MessagePort }
  | { progress: ReplicaSyncProgress }
  | { result: Installed }
  | { error: string };

export async function runReplicaJoinWorker(input: DesktopReplicaJoin, owned: () => void) {
  const { id, name, profileDirectory, enrollment, checkpointProvider, registrations } = input;
  await checkpointProvider.ensureConnected?.();
  const list = createReplicaList(checkpointProvider);
  const pairing = readReplicaPairing(enrollment.pairing);
  const scope = { sourceId: pairing.sourceId, generation: id };
  const root = libraryObjectRoot(pairing.sourceId, pairing.epoch);
  const job: JoinJob = {
    id,
    name,
    profileDirectory,
    enrollment,
    canList: !!checkpointProvider.list,
    archive: !!checkpointProvider.archive,
  };
  let failure: unknown;
  let archiveTarget: string | undefined;
  let bound = false;
  const check = () => {
    if (failure) throw failure;
    input.signal?.throwIfAborted();
    input.check();
    owned();
    if (
      bound &&
      (checkpointProvider.targetIdentity !== archiveTarget ||
        checkpointProvider.isCurrent?.() === false)
    )
      throw new Error("REPLICA_PROVIDER_CHANGED");
  };
  // 凭据、登记写入和配对锁留在宿主，只开放本次配对范围内的读取与登记。
  const handle = async (request: JoinRequest) => {
    check();
    switch (request.kind) {
      case "guardJoin":
        if (!job.archive) return checkpointProvider.guardArchiveJoin?.();
        break;
      case "archive": {
        if (request.command !== "read" && request.command !== "register") break;
        await checkpointProvider.ensureConnected?.();
        check();
        if (!checkpointProvider.archive) break;
        if (!bound) {
          archiveTarget = checkpointProvider.targetIdentity;
          bound = true;
        }
        const pin = pairing.archive;
        const registration =
          request.command === "register" ? await registrations.read(scope) : undefined;
        if (
          request.command === "register" &&
          (!registration ||
            registration.epoch !== pairing.epoch ||
            registration.providerId !== enrollment.providerId)
        )
          throw new Error("REPLICA_SCOPE_INVALID");
        check();
        const state = await checkpointProvider.archive({
          ...(registration ? { actor: registration.actor } : {}),
          command: request.command,
          scope: {
            source: pairing.sourceId,
            epoch: pairing.epoch,
            profile: pairing.profileHash,
            schemaRevision: pairing.schemaRevision,
            protocolEpoch: 1,
            checkpoint: pin?.checkpoint ?? request.checkpoint,
          },
          ...(request.command === "register" && pin
            ? { pin: { target: pin.target, root: pin.root } }
            : {}),
        });
        check();
        return state;
      }
      case "get":
        if (request.name.startsWith(root)) return checkpointProvider.get(request.name);
        break;
      case "list":
        if (request.prefix.startsWith(root) && checkpointProvider.list)
          return list(request.prefix, request.after);
        break;
      case "read":
        return registrations.read(scope);
      case "readGeneration":
        return registrations.readGeneration(id);
      case "request": {
        const [library, binding] = request.args;
        if (
          library.sourceId === scope.sourceId &&
          library.generation === id &&
          binding.initialization === "join" &&
          binding.epoch === pairing.epoch &&
          binding.providerId === enrollment.providerId
        )
          return registrations.request(library, binding);
        break;
      }
      case "activate": {
        const { expected } = request;
        if (
          expected.generation === id &&
          expected.sourceId === scope.sourceId &&
          expected.epoch === pairing.epoch &&
          expected.providerId === enrollment.providerId &&
          expected.initialization === "join"
        )
          return registrations.update(expected, { phase: "active" });
      }
    }
    throw new Error("REPLICA_SCOPE_INVALID: 候选超出配对范围");
  };
  check();
  return new Promise<Installed>((resolve, reject) => {
    const worker = new Worker(join(__dirname, "replica-join-worker.js"), { workerData: job });
    let result: Installed | undefined;
    const pending = new Set<Promise<void>>();
    worker.on("message", (message: JoinMessage) => {
      if ("check" in message) {
        try {
          check();
        } catch (error) {
          failure ??= error;
        }
        Atomics.store(message.check, 0, failure ? -1 : 1);
        Atomics.notify(message.check, 0);
      } else if ("request" in message) {
        const task = handle(message.request)
          .then(value => {
            check();
            message.reply.postMessage({ value });
          })
          .catch(error => {
            message.reply.postMessage({
              error: error instanceof Error ? error.message : String(error),
            });
          })
          .finally(() => {
            message.reply.close();
            pending.delete(task);
          });
        pending.add(task);
      } else if ("progress" in message) {
        try {
          input.onProgress?.(message.progress);
        } catch (error) {
          failure ??= error;
        }
      } else if ("error" in message) failure ??= new Error(message.error);
      else result = message.result;
    });
    worker.once("error", error => {
      failure ??= error;
    });
    worker.once("exit", code => {
      void Promise.allSettled(pending).then(() => {
        if (failure || code !== 0 || !result)
          reject(failure ?? new Error("REPLICA_JOIN_WORKER_CLOSED"));
        else {
          try {
            check();
            resolve(result);
          } catch (error) {
            reject(error);
          }
        }
      });
    });
  });
}

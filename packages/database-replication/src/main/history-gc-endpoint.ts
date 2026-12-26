import type { PlannedReplicaRetention } from "../planned-endpoint";
import type { ReplicaStore } from "../store";
import type { ReplicaFactGcAuthorization } from "../fact-gc-control";
import { decodeReplicaFactGcMark } from "../fact-gc-mark";
import { bytesHash } from "../objects";
import {
  observeReplicaHistoryGc,
  proposeReplicaHistoryGc,
  restoreReplicaHistoryGcAncestors,
} from "./history-gc";
import {
  inspectReplicaHistoryGc,
  inspectReplicaHistoryGcProbe,
  canTransitionReplicaHistoryGc,
  type ReplicaHistoryGcRequest,
} from "./history-gc-participant";
import {
  executeReplicaHistoryGc,
  acceptReplicaHistoryGc,
  committedReplicaHistoryGc,
  replicaHistoryGcOriginals,
} from "./history-gc-exchange";

export interface ReplicaHistoryGcCollection {
  <T>(
    operation: (store: ReplicaStore, retention?: PlannedReplicaRetention) => T | Promise<T>
  ): Promise<T>;
}
const changed = (): never => {
  throw new Error("REPLICA_HISTORY_GC_SOURCE_CHANGED: 本机持有证明已变化，原件保留");
};
const valid = async (proof: PlannedReplicaRetention | undefined) => {
  if (!proof || !(await proof.valid())) return changed();
};
function localRoots(store: ReplicaStore, proof: PlannedReplicaRetention | undefined) {
  const roots = store.factRoots("history-payload@1", proof?.local);
  return { complete: roots.complete, versions: roots.identities };
}

/** 原生端每个命令是一轮规划；所属租约由调用方持有到外层短CAS完成。 */
export class ReplicaHistoryGcEndpoint {
  constructor(
    private readonly collect: ReplicaHistoryGcCollection,
    private readonly schemaRevision: number
  ) {}
  observe() {
    return this.collect(async (store, proof) => {
      await valid(proof);
      const result = observeReplicaHistoryGc(store, this.schemaRevision, localRoots(store, proof));
      await valid(proof);
      return result;
    });
  }
  propose(ids?: readonly string[], excluded?: ReadonlySet<string>) {
    const selected = ids && [...ids];
    return this.collect(async (store, proof) => {
      await valid(proof);
      const result = proposeReplicaHistoryGc(
        store,
        this.schemaRevision,
        localRoots(store, proof),
        selected,
        excluded
      );
      await valid(proof);
      return result;
    });
  }
  probe(input: Uint8Array) {
    const bytes = Uint8Array.from(input);
    return this.collect(async (store, proof) => {
      await valid(proof);
      const result = inspectReplicaHistoryGcProbe(
        store,
        bytes,
        this.schemaRevision,
        localRoots(store, proof)
      );
      await valid(proof);
      return result;
    });
  }
  committed(input: { readonly plan: Uint8Array; readonly issuer: string }) {
    const request = structuredClone(input);
    return this.collect(async (store, proof) => {
      await valid(proof);
      const result = committedReplicaHistoryGc(store, request.plan, request.issuer);
      await valid(proof);
      return result;
    });
  }
  participate(input: ReplicaHistoryGcRequest) {
    const request = structuredClone(input);
    return this.collect(async (store, proof) => {
      const inspection = inspectReplicaHistoryGc(
        store,
        request.plan,
        this.schemaRevision,
        localRoots(store, proof)
      );
      const current = Boolean(proof && (await proof.valid()));
      if (
        request.action === "inspect" ||
        !proof?.transition ||
        !canTransitionReplicaHistoryGc(request, inspection) ||
        (request.action !== "remember" && !current)
      )
        return { inspection, valid: current, transition: { applied: false as const } };
      const transition = await proof.transition({
        action: request.action,
        plan: request.plan,
        roots: inspection.roots,
      });
      return { inspection, valid: transition.applied, transition };
    });
  }
  execute(input: ReplicaFactGcAuthorization, check?: () => void) {
    if (!input.probe) return changed();
    const authorization = structuredClone(input);
    return this.collect(async (store, proof) => {
      await store.reconcileRemote();
      await store.preparePeerHorizon();
      await valid(proof);
      check?.();
      const result = executeReplicaHistoryGc(
        store,
        authorization,
        store.peerView(),
        this.schemaRevision,
        localRoots(store, proof)
      );
      await valid(proof);
      return result;
    });
  }
  accept(input: {
    readonly authorization: ReplicaFactGcAuthorization;
    readonly frame: Uint8Array;
  }) {
    const request = structuredClone(input);
    return this.collect(async (store, proof) => {
      await valid(proof);
      const result = await acceptReplicaHistoryGc(
        store,
        request.authorization,
        request.frame,
        this.schemaRevision,
        localRoots(store, proof),
        replicaHistoryGcOriginals(store, request.authorization.plan),
        () => valid(proof)
      );
      await valid(proof);
      return result;
    });
  }
  restore(input: { readonly plan: Uint8Array; readonly all?: boolean }) {
    const request = structuredClone(input);
    return this.collect(async (store, proof) => {
      await valid(proof);
      const { mark } = decodeReplicaFactGcMark(request.plan, {
        ...store.configuration,
        id: bytesHash(request.plan),
      });
      if (
        mark.handler !== "history-payload@1" ||
        mark.scope.checkpoint !== store.publicationCheckpointSource().header.id
      )
        throw new Error("REPLICA_HISTORY_GC_INVALID");
      const roots = localRoots(store, proof);
      const result = restoreReplicaHistoryGcAncestors(
        store,
        this.schemaRevision,
        replicaHistoryGcOriginals(store, request.plan),
        request.all ? { complete: false, versions: roots.versions } : roots
      );
      if (result.restored.length) await store.preparePeerHorizon();
      await valid(proof);
      return {
        result,
        inspection: inspectReplicaHistoryGc(store, request.plan, this.schemaRevision, roots),
      };
    });
  }
}

export type ReplicaHistoryGcPort = Pick<ReplicaHistoryGcEndpoint, keyof ReplicaHistoryGcEndpoint>;
export function replicaHistoryGcPorts(
  endpoint: ReplicaHistoryGcPort,
  input: Pick<import("../fact-gc-channel").ReplicaFactGcPorts, "scope" | "actor" | "local">,
  allowPlanning = false
): import("../fact-gc-channel").ReplicaFactGcPorts {
  return {
    ...input,
    handler: "history-payload@1",
    ...(allowPlanning
      ? {
          propose: (ids?: readonly string[], excluded?: ReadonlySet<string>) =>
            endpoint.propose(ids, excluded),
        }
      : {}),
    probe: bytes => endpoint.probe(bytes),
    participate: request => endpoint.participate(request),
    restore: request => endpoint.restore(request),
    committed: request => endpoint.committed(request),
    execute: (request, check) => endpoint.execute(request, check),
    accept: request => endpoint.accept(request),
    publication: (authorization, frame) => ({ handler: "history-payload@1", authorization, frame }),
  };
}

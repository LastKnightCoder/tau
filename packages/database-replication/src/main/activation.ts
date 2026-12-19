import type { ReplicationStatus } from "../transport";
import type { MainReplicaControlRequest, MainReplicaControlStatus } from "./registration";

interface Activation {
  id: string;
  owner: string;
  controller: AbortController;
  finished: Promise<MainReplicaControlStatus>;
}

interface ActivationHost {
  check(): void;
  status(): ReplicationStatus;
  read(): Promise<MainReplicaControlStatus>;
  set(request: MainReplicaControlRequest, signal?: AbortSignal): Promise<MainReplicaControlStatus>;
}

/** 启用和停止共用一个结果。仅在准备已退出后暂停已落盘的登记，避免迟到启用覆盖暂停。 */
export class ReplicaActivations {
  private readonly exiting = new Set<string>();
  private readonly jobs = new Map<string, Activation>();

  active(library: string) {
    return this.jobs.has(library) || this.exiting.has(library);
  }

  async control(
    library: string,
    owner: string,
    request: MainReplicaControlRequest,
    host: ActivationHost
  ) {
    const id = request.activationId;
    const current = this.jobs.get(library);
    host.check();
    if (this.exiting.has(library)) throw new Error("REPLICA_ACTIVATION_BUSY");
    if (
      request.rejoinPairing !== undefined &&
      (typeof request.rejoinPairing !== "string" ||
        !request.enabled ||
        !request.intentId ||
        request.exitToOverwrite !== undefined ||
        id !== undefined ||
        request.collection !== undefined ||
        request.retireActor !== undefined ||
        request.localReadOnlyPlugins !== undefined)
    )
      throw new Error("REPLICA_REGISTRATION_CONFLICT");
    if (request.exitToOverwrite !== undefined) {
      if (
        current ||
        request.exitToOverwrite !== true ||
        request.enabled !== false ||
        !request.intentId ||
        id !== undefined ||
        request.collection ||
        request.retireActor ||
        request.localReadOnlyPlugins
      )
        throw new Error("REPLICA_REGISTRATION_CONFLICT");
      this.exiting.add(library);
      try {
        return await host.set(request);
      } finally {
        this.exiting.delete(library);
      }
    }
    if (id === undefined && !current) return host.set(request);
    if (
      typeof id !== "string" ||
      !id ||
      id.length > 128 ||
      request.collection ||
      request.retireActor
    )
      throw new Error("REPLICA_ACTIVATION_BUSY");
    if (!request.enabled) {
      if (!current || current.owner !== owner || current.id !== id)
        throw new Error("REPLICA_ACTIVATION_CHANGED");
      current.controller.abort();
      return current.finished;
    }
    if (current) throw new Error("REPLICA_ACTIVATION_BUSY");
    const controller = new AbortController();
    const finished = this.enable(request, host, controller.signal).finally(() => {
      this.jobs.delete(library);
    });
    this.jobs.set(library, { id, owner, controller, finished });
    return finished;
  }

  private async enable(
    request: MainReplicaControlRequest,
    host: ActivationHost,
    signal: AbortSignal
  ) {
    let result: MainReplicaControlStatus;
    try {
      result = await host.set(request, signal);
    } catch (error) {
      if (!signal.aborted) throw error;
      host.check();
      result = await host.read();
    }
    const saved = result.registration;
    if (!saved) {
      if (signal.aborted) return result;
      throw new Error("REPLICA_REGISTRATION_MISSING");
    }
    const started = Date.now();
    let startedSync = false;
    for (;;) {
      host.check();
      const runtime = host.status();
      if (runtime.checkpointPublished) {
        const status = await host.read();
        return result.missingSessions
          ? { ...status, missingSessions: result.missingSessions }
          : status;
      }
      if (signal.aborted) {
        if (!saved.enabled) return result;
        return host.set({ enabled: false, providerId: saved.providerId, intentId: saved.intentId });
      }
      if (runtime.phase === "error") throw new Error(runtime.error || "REPLICA_SYNC_FAILED");
      if (runtime.phase === "syncing") startedSync = true;
      // 未启动的宿主不能永久阻塞设置。正在传输时不限制总时长。
      if (!startedSync && Date.now() - started > 120_000) throw new Error("REPLICA_START_TIMEOUT");
      await new Promise<void>(resolve => setTimeout(resolve, 300));
    }
  }
}

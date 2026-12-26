import { invoke, on } from "@/electron";
import {
  registerSpaceOptimizationAdapter,
  type SpaceOptimizationProgressEvent,
} from "@tau/shared/space-optimization";

registerSpaceOptimizationAdapter({
  async recover(request, signal) {
    if (signal.aborted) return "deferred";
    const stop = () => void invoke("database-space:stop", request).catch(() => {});
    signal.addEventListener("abort", stop, { once: true });
    try {
      return await invoke("database-space:recover", request);
    } finally {
      signal.removeEventListener("abort", stop);
    }
  },
  inspect: (database, precheck) => invoke("database-space:inspect", database, precheck),
  async run(request, progress) {
    const off = on(
      "database-space:progress",
      (_event: unknown, id: string, event: SpaceOptimizationProgressEvent) => {
        if (id === request.runId) progress(event);
      }
    );
    try {
      return await invoke("database-space:run", request);
    } finally {
      off?.();
    }
  },
  stop: request => invoke("database-space:stop", request),
  retry: request => invoke("database-space:retry", request),
});

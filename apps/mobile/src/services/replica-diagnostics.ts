import { invoke } from "@tauri-apps/api/core";
import { nativeValue, readSqlValue } from "@tau/db-schema/replication";
import {
  sampleReplicaDiagnosticState,
  readReplicaDiagnosticEvent,
  recentReplicaDiagnostics,
  type ReplicaDiagnosticEvent,
  type ReplicaDiagnosticSummary,
} from "@tau/database-replication/diagnostics";
import { assertContentWriteContext, type ContentWriteContext } from "./content-write-context";
import { mobileReplicaBackgroundDiagnostics } from "./replica-background";
import { readUpgradeDiagnostics } from "./replica-upgrade-progress";
import { trackLibraryRequest } from "./ipc-requests";
import type { ReplicaInvoke } from "./replica-capture";

export async function readMobileReplicaDiagnostics(
  context: ContentWriteContext,
  check: () => void,
  transport: ReplicaInvoke = invoke
): Promise<ReplicaDiagnosticSummary> {
  const active = () => {
    check();
    assertContentWriteContext(context);
  };
  let nativeEvents: ReplicaDiagnosticEvent[] = [];
  const query = async (sql: string) => {
    active();
    const result = await trackLibraryRequest(
      transport<{ rows: Record<string, unknown>[]; recent?: unknown }>("replica_diagnostic_query", {
        payload: { database: context.database, generation: context.generation, sql },
      }),
      "replica_diagnostic_query"
    );
    active();
    if (!result || !Array.isArray(result.rows))
      throw new Error("REPLICA_DIAGNOSTICS_INVALID: 只读回执无效");
    if (Array.isArray(result.recent) && result.recent.length <= 128)
      nativeEvents = result.recent
        .map(readReplicaDiagnosticEvent)
        .filter((value): value is ReplicaDiagnosticEvent => value !== undefined);

    return result.rows.map(row =>
      Object.fromEntries(
        Object.entries(row).map(([key, value]) => [key, nativeValue(readSqlValue(value))])
      )
    );
  };
  const state = await sampleReplicaDiagnosticState(query);
  active();
  const runtime = mobileReplicaBackgroundDiagnostics(context) ?? {
    version: 1 as const,
    recent: [],
    suppressed: 0,
  };
  // 长摘要粘贴时可能被截断，先给出队列和水位，避免密集的本机回执挤掉同步线程的事件。
  const limit = 128;
  const runtimeEvents = recentReplicaDiagnostics(
    runtime.recent,
    limit - Math.min(limit / 2, nativeEvents.length)
  );
  const retainedNative = nativeEvents.slice(
    Math.max(0, nativeEvents.length + runtimeEvents.length - limit)
  );
  return {
    state,
    upgrade: readUpgradeDiagnostics(context),
    ...runtime,
    recent: [...runtimeEvents, ...retainedNative].sort((left, right) => left.time - right.time),
  };
}

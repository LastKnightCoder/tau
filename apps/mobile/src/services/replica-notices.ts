import { isMobileForeground, observeMobileLifecycle } from "./mobile-lifecycle";
import { recordReplicaDiagnostic } from "@tau/database-replication/diagnostics";
import { listen } from "@tauri-apps/api/event";
import type { QueryClient } from "@tanstack/react-query";
import { refreshReplicaReaders } from "./contentWriteCoordinator";
import { getQueryClient } from "../router/query/PageQueryProvider";
import { publishReminderChange } from "../features/reminders/changes";
import { assertContentWriteContext, type ContentWriteContext } from "./content-write-context";

const chatTables = ["chat_session", "chat_session_records"];

export async function subscribeReplicaCaptured(
  context: ContentWriteContext,
  committed: () => void
): Promise<() => void> {
  let closed = false;
  const stop = await listen<unknown>("database:replica-captured", ({ payload }) => {
    if (
      closed ||
      !payload ||
      typeof payload !== "object" ||
      Reflect.get(payload, "database") !== context.database ||
      Reflect.get(payload, "generation") !== context.generation
    )
      return;
    try {
      assertContentWriteContext(context);
    } catch {
      return;
    }
    committed();
  });
  return () => {
    closed = true;
    stop();
  };
}

export async function subscribeReplicaCommits(
  context: ContentWriteContext,
  changed: (tables: readonly string[], diagnosticContext?: unknown) => void
): Promise<() => void> {
  let closed = false;
  const stop = await listen<unknown>("database:replica-committed", ({ payload }) => {
    if (!payload || typeof payload !== "object") return;
    const tables = Reflect.get(payload, "tables");
    if (
      Reflect.get(payload, "database") !== context.database ||
      !Array.isArray(tables) ||
      !tables.length ||
      tables.length > 256 ||
      tables.some(table => typeof table !== "string")
    )
      return;
    if (closed || Reflect.get(payload, "generation") !== context.generation) {
      recordReplicaDiagnostic(Reflect.get(payload, "diagnosticContext"), "apply", "late", {
        reason: closed ? "closed" : "generation",
      });
      return;
    }
    try {
      assertContentWriteContext(context);
    } catch (error) {
      recordReplicaDiagnostic(
        Reflect.get(payload, "diagnosticContext"),
        "apply",
        "late",
        { reason: "generation" },
        error
      );
      return;
    }
    changed(tables as string[], Reflect.get(payload, "diagnosticContext"));
  });
  return () => {
    closed = true;
    stop();
  };
}

/** 提交通知只在当前资料库后台刷新，进行中的查询完成后再补追一次较新的提交。 */
export async function subscribeReplicaNotices(
  context: ContentWriteContext,
  client: QueryClient = getQueryClient()
): Promise<() => void> {
  let closed = false,
    dirty = false,
    chatsDirty = true;
  let pendingTables: Set<string> | undefined;
  let diagnosticContext: unknown;
  let task: Promise<void> | undefined;
  let chatsTask: Promise<void> | undefined;
  const active = () => {
    if (closed) return false;
    try {
      assertContentWriteContext(context);
      return true;
    } catch {
      return false;
    }
  };
  const refreshChats = () => {
    if (!__TAU_MOBILE_AI_ENABLED__) return;
    if (chatsTask || !chatsDirty || !active() || !isMobileForeground()) return;
    chatsDirty = false;
    chatsTask = import("./aiChat/chatController")
      .then(async ({ refreshChatLibrary }) => {
        if (!isMobileForeground()) {
          chatsDirty = true;
          return;
        }
        if (active())
          await refreshChatLibrary(context.database, () => {
            if (!active()) throw new Error("DATABASE_REPLACED: 对话接收作用域已失效");
          });
      })
      .catch(error => {
        if (active()) recordReplicaDiagnostic(diagnosticContext, "apply", "invalidate", {}, error);
      })
      .finally(() => {
        chatsTask = undefined;
        refreshChats();
      });
  };
  const refresh = () => {
    if (!active()) return;
    dirty = true;
    task ??= Promise.resolve()
      .then(async () => {
        while (dirty && active()) {
          dirty = false;
          const trace = diagnosticContext;
          const tables = pendingTables;
          pendingTables = new Set();
          const started = Date.now();
          recordReplicaDiagnostic(trace, "apply", "invalidate");
          // cancelRefetch: false 会复用页面在提交前发起的读取，它返回的目录可能还没有新会话。
          const loadingChatLists =
            __TAU_MOBILE_AI_ENABLED__ && (!tables || chatTables.some(table => tables.has(table)))
              ? client.getQueryCache().findAll({
                  queryKey: ["aiChat"],
                  type: "active",
                  fetchStatus: "fetching",
                  predicate: query => query.queryKey[2] === context.database,
                })
              : [];
          // 首次查询还没有 data，invalidateQueries 本身不会取消它。
          await client.cancelQueries({
            queryKey: ["ebooks", context.database],
            fetchStatus: "fetching",
          });
          if (!active()) return;
          await client.invalidateQueries(
            {
              refetchType: "active",
              predicate(query) {
                const reads = query.meta?.replicaTables;
                // 初始订阅、来源丢失或查询未声明完整依赖时保留全量失效。
                return (
                  !tables ||
                  !Array.isArray(reads) ||
                  !reads.length ||
                  reads.some(table => typeof table !== "string" || tables.has(table))
                );
              },
            },
            { cancelRefetch: false }
          );
          // 若期间又收到提交，下一轮刷新会一并读到最新目录。
          if (loadingChatLists.length && !dirty && active())
            await client.invalidateQueries(
              { predicate: query => loadingChatLists.includes(query) },
              { cancelRefetch: false }
            );
          if (active() && Date.now() - started >= 500)
            recordReplicaDiagnostic(trace, "apply", "summary", {
              durationMs: Date.now() - started,
              step: "refresh",
            });
          refreshChats();
          if (active()) publishReminderChange();
        }
      })
      .catch(error => {
        if (active()) recordReplicaDiagnostic(diagnosticContext, "apply", "invalidate", {}, error);
      })
      .finally(() => {
        task = undefined;
        if (dirty && active()) refresh();
      });
  };
  const stop = await subscribeReplicaCommits(context, (tables, trace) => {
    diagnosticContext = trace;
    if (
      tables.some(table =>
        [
          "*",
          "content_document_states",
          "content_documents",
          "contents",
          "content_document_intents",
        ].includes(table)
      )
    )
      refreshReplicaReaders(context, trace);
    for (const table of tables) pendingTables?.add(table);
    if (pendingTables && (pendingTables.size > 256 || pendingTables.has("*")))
      pendingTables = undefined;
    if (chatTables.some(table => tables.includes(table))) chatsDirty = true;
    refresh();
  });
  const stopLifecycle = observeMobileLifecycle(foreground => {
    if (!foreground && chatsTask) chatsDirty = true;
    if (foreground) refreshChats();
  });
  refreshReplicaReaders(context);
  refresh();
  return () => {
    stopLifecycle();
    closed = true;
    dirty = false;
    chatsDirty = false;
    stop();
  };
}

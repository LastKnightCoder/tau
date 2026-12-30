// @vitest-environment node
import { replicaRollupObjectRoot } from "@tau/database-replication/rollup-transfer";
import { replicaFeedbackMessage } from "@tau/database-replication/feedback";
import { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import { contentStateReplicationPolicy } from "@tau/db-schema/schema/main/11_content_contracts.replication.ts";
import REPLICA_VERSION from "@tau/db-schema/schema/replication-version.json";
import { invoke } from "@tauri-apps/api/core";
import { afterEach, expect, it, vi } from "vitest";
import { onReminderSourceChanged } from "../../features/reminders/changes";
import {
  activeDatabase,
  closeBeforeLibraryReplacement,
  databaseReplacementState,
  prepareLibraryReplacement,
  setActiveDatabase,
} from "../database-runtime";
import { settleLibraryRequests } from "../ipc-requests";
import { recordingDocumentKey, recoverRecording } from "../recording";
import * as replicaUpgrade from "../replica-upgrade";
import { readMobileReplicaDiagnostics } from "../replica-diagnostics";
import {
  beginBackgroundUpgrade,
  readUpgradeDiagnostics,
  startupUpgrade,
  reportUpgradeStep,
  reportUpgradeProgress,
} from "../replica-upgrade-progress";
import {
  bootstrapMobileReplicaWorker,
  createMobileReplicaWorker,
} from "../replica-worker/endpoint";
import type {
  WorkerNativeReply,
  WorkerReplicaCall,
  WorkerReplicaReply,
} from "../replica-worker/protocol";
import {
  articleDelete,
  bootstrapApp,
  LibraryUpgradeFailure,
  rememberUpgradeFailure,
  openRecoveryLibrary,
  collabProjectContent,
  collabResource,
  getContentDetail,
  prepareContentHistory,
  settleOperationDailyCounts,
  remoteResourceToLocal,
  resourceSyncRefresh,
  setActiveDatabase as switchDatabase,
  syncCheckVersions,
  todoCreateGroup,
} from "../tauri";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../../utils/perf", () => ({ logPerf: vi.fn() }));
vi.mock("../../features/calendar/cache", () => ({ invalidateCalendarAfterMutation: vi.fn() }));

const cleanups: Array<() => void> = [];
function deferred() {
  let resolve!: (value?: unknown) => void;
  const promise = new Promise<unknown>(done => {
    resolve = done;
  });
  cleanups.push(() => resolve());
  return { promise, resolve };
}
async function flush() {
  for (let index = 0; index < 12; index++) await Promise.resolve();
}
afterEach(async () => {
  setActiveDatabase("");
  cleanups.splice(0).forEach(cleanup => cleanup());
  await flush();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.useRealTimers();
});

it("通用媒体入口按原库解析同步资源，切库后不交付迟到路径，普通链接仍沿HTTP缓存", async () => {
  // 真机回归：已完整接收的音频曾被通用编辑器资源入口送进只支持HTTP的下载器。
  setActiveDatabase("media-library");
  const reference = `tau-resource:${"a".repeat(64)}`;
  const native = deferred();
  const requests: unknown[] = [];
  let delayed = false;
  vi.mocked(invoke).mockImplementation((command, args) => {
    if (command === "database_generation") return Promise.resolve("media-generation");
    if (command === "library_resource") {
      requests.push(args);
      return delayed ? native.promise : Promise.resolve("/media/received.bin");
    }
    if (command === "remote_resource_to_local") {
      if ((args as { url: string }).url.startsWith("tau-resource:"))
        return Promise.reject(new Error("REMOTE_RESOURCE_UNSUPPORTED_SCHEME"));
      return Promise.resolve("/media/http-cache.m4a");
    }
    throw new Error(`unexpected media boundary: ${command}`);
  });
  await expect(remoteResourceToLocal(reference)).resolves.toBe("/media/received.bin");
  expect(requests).toEqual([
    {
      payload: {
        scope: {
          expectedDatabaseName: "media-library",
          expectedGeneration: "media-generation",
        },
        action: "resolve",
        reference,
      },
    },
  ]);
  await expect(remoteResourceToLocal("https://example.com/audio.m4a")).resolves.toBe(
    "/media/http-cache.m4a"
  );
  delayed = true;
  const pending = remoteResourceToLocal(reference);
  await flush();
  setActiveDatabase("other-library");
  const rejected = expect(pending).rejects.toThrow("DATABASE_REPLACED");
  native.resolve("/media/old-library.bin");
  await rejected;
});

it("录音找回携带原资料库与正文身份，切库排空后不交付旧结果", async () => {
  setActiveDatabase("recording-source");
  const native = deferred();
  let requested: unknown;
  let replaced = false;
  vi.mocked(invoke).mockImplementation((command, args) => {
    if (command === "database_generation") return Promise.resolve("recording-generation");
    if (command === "recording_recover") {
      requested = args;
      return native.promise;
    }
    if (command === "set_active_database") {
      replaced = true;
      return Promise.resolve({ activeDatabase: "recording-target", created: false });
    }
    throw new Error(`unexpected recording boundary: ${command}`);
  });
  const document = recordingDocumentKey({ librarySourceId: "source", documentId: "body" });
  if (!document) throw new Error("recording identity absent");
  const recovery = recoverRecording("recording-id", document);
  await flush();
  expect(requested).toMatchObject({
    id: "recording-id",
    document,
    scope: {
      expectedDatabaseName: "recording-source",
      expectedGeneration: "recording-generation",
      expectedSourceId: "source",
    },
  });
  const failure = expect(recovery).rejects.toThrow("DATABASE_REPLACED");
  const switching = switchDatabase("recording-target", value =>
    setActiveDatabase(value.activeDatabase)
  );
  await flush();
  expect(replaced).toBe(false);
  native.resolve({ src: "original.m4a", durationMs: 2000, sizeBytes: 10 });
  await failure;
  await switching;
  expect(replaced).toBe(true);
  expect(activeDatabase()).toBe("recording-target");
});

it("共享受管附件携带原库代次，换库后拒绝交付旧资源结果", async () => {
  setActiveDatabase("resource-library");
  const native = deferred();
  let payload: unknown;
  vi.mocked(invoke).mockImplementation((command, args) => {
    if (command === "database_generation") return Promise.resolve("resource-generation");
    if (command === "collab_transfer") return Promise.resolve("transfer-id");
    if (command !== "collab_resource") throw new Error(command);
    payload = args;
    return native.promise;
  });
  const pending = collabResource(
    { serverUrl: "https://collab.example", documentId: "shared" },
    "prepare",
    ["tau-resource:original"]
  );
  await flush();
  expect(payload).toMatchObject({
    payload: {
      resourceScope: {
        expectedDatabaseName: "resource-library",
        expectedGeneration: "resource-generation",
      },
    },
  });
  setActiveDatabase("other-library");
  const rejected = expect(pending).rejects.toThrow("DATABASE_REPLACED");
  native.resolve({ "tau-resource:original": "tau-collab-asset:prepared" });
  await rejected;
});

it("活动日桶结算绑定原资料库，切库后的迟到回执不交付", async () => {
  setActiveDatabase("activity-library");
  const native = deferred();
  vi.mocked(invoke).mockReturnValue(native.promise);
  const context = {
    database: "activity-library",
    generation: "generation",
    version: databaseReplacementState().version,
  };
  const pending = settleOperationDailyCounts(context);
  setActiveDatabase("other-library");
  const failure = expect(pending).rejects.toThrow("DATABASE_REPLACED");
  native.resolve(undefined);
  await failure;
  await expect(settleOperationDailyCounts(context)).rejects.toThrow("DATABASE_REPLACED");
  await expect(settleLibraryRequests()).resolves.toBeUndefined();
});

it("切库后不交付迟到的共享投影结果，也不为新库触发提醒", async () => {
  setActiveDatabase("shared-source");
  const native = deferred();
  let requested: unknown;
  let changes = 0;
  const unsubscribe = onReminderSourceChanged(() => changes++);
  vi.mocked(invoke).mockImplementation((command, args) => {
    if (command === "database_generation") return Promise.resolve("shared-generation");
    if (command !== "collab_project_content") throw new Error(`unexpected boundary: ${command}`);
    requested = args;
    return native.promise;
  });
  try {
    const pending = collabProjectContent({
      contentId: 1,
      documentId: "shared",
      expectedSourceId: "original-source",
      content: [],
      contracts: {},
      count: 0,
    });
    await vi.waitFor(() =>
      expect(requested).toMatchObject({
        payload: {
          resourceScope: {
            expectedDatabaseName: "shared-source",
            expectedGeneration: "shared-generation",
            expectedSourceId: "original-source",
          },
        },
      })
    );
    setActiveDatabase("other-library");
    const rejected = expect(pending).rejects.toThrow("DATABASE_REPLACED");
    native.resolve({ projected: true, changed: true, revision: "committed-original" });
    await rejected;
    expect(changes).toBe(0);
    await expect(settleLibraryRequests()).resolves.toBeUndefined();
  } finally {
    unsubscribe();
  }
});

it("协作投影提交了正文变更后才触发提醒重排", async () => {
  let changes = 0;
  const unsubscribe = onReminderSourceChanged(() => changes++);
  const project = () =>
    collabProjectContent({ contentId: 1, documentId: "shared", content: [], count: 0 });
  try {
    for (const result of [{ projected: false }, { projected: true, changed: false }]) {
      vi.mocked(invoke).mockResolvedValueOnce(result);
      await project();
    }
    expect(changes).toBe(0);
    vi.mocked(invoke).mockResolvedValueOnce({ projected: true, changed: true });
    await project();
    expect(changes).toBe(1);
  } finally {
    unsubscribe();
  }
});

it("云端版本检查与资源账本刷新未完成时，不阻止主库替换", async () => {
  const remote = deferred();
  vi.mocked(invoke).mockImplementation(() => remote.promise);
  void syncCheckVersions();
  void resourceSyncRefresh();
  let ready = false;
  const drain = settleLibraryRequests().then(() => {
    ready = true;
  });
  await flush();
  expect(ready).toBe(true);
  await drain;
});

it("真正的本机写入完成后才放行，不继续等待后台网络读取", async () => {
  const remote = deferred();
  const local = deferred();
  vi.mocked(invoke).mockImplementation(command =>
    command === "todo_create_group" ? local.promise : remote.promise
  );
  void resourceSyncRefresh();
  const write = todoCreateGroup({ title: "任务分组" });
  let ready = false;
  const drain = settleLibraryRequests().then(() => {
    ready = true;
  });
  await flush();
  expect(ready).toBe(false);
  local.resolve();
  await write;
  await drain;
  expect(ready).toBe(true);
});

it("本机写入失败后释放等待，不留下永久忙态", async () => {
  vi.mocked(invoke).mockRejectedValue(new Error("写入失败"));
  await expect(todoCreateGroup({ title: "任务分组" })).rejects.toThrow("写入失败");
  await expect(settleLibraryRequests()).resolves.toBeUndefined();
});

it("历史归档后仍等待资源缺口，换库后不把旧资源响应交付为完成", async () => {
  setActiveDatabase("history-library");
  const context = {
    database: "history-library",
    generation: "generation",
    version: databaseReplacementState().version,
  };
  const detail = {
    contentId: 7,
    createTime: 1,
    updateTime: 1,
    content: [],
    count: 0,
    card: null,
    librarySourceId: "source",
    documentId: "document",
    revision: "revision",
    stateHash: "a".repeat(64),
  };
  const late = deferred();
  let waiting = false;
  vi.mocked(invoke).mockImplementation(command => {
    if (command === "collab_cache_read") return Promise.resolve(null);
    if (command === "prepare_content_history")
      return Promise.resolve({ phase: "prepared", prepared: true });
    if (command === "read_content_history_resources") {
      if (waiting) return late.promise;
      return Promise.resolve({ phase: "pending", ready: false, chain: [] });
    }
    throw new Error(`unexpected history boundary ${command}`);
  });
  expect(await prepareContentHistory(context, detail)).toEqual({
    phase: "pending",
    prepared: false,
  });
  waiting = true;
  const task = prepareContentHistory(context, detail);
  await vi.waitFor(() =>
    expect(
      vi.mocked(invoke).mock.calls.filter(call => call[0] === "read_content_history_resources")
        .length
    ).toBe(2)
  );
  setActiveDatabase("another-library");
  const rejected = expect(task).rejects.toThrow("DATABASE_REPLACED");
  late.resolve({ phase: "prepared", ready: true, chain: [] });
  await rejected;
  await expect(settleLibraryRequests()).resolves.toBeUndefined();
});

it("等待真实写入超时时只记录命令与耗时，不记录内容", async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const local = deferred();
  vi.mocked(invoke).mockImplementation(() => local.promise);
  void todoCreateGroup({ title: "不应记录的私人内容" });
  const failure = expect(settleLibraryRequests()).rejects.toThrow("DATABASE_BUSY");
  await vi.advanceTimersByTimeAsync(8000);
  await failure;
  expect(warn).toHaveBeenCalledWith("[sync] 等待本机数据请求超时", [
    { command: "todo_create_group", elapsedMs: 8000 },
  ]);
  expect(JSON.stringify(warn.mock.calls)).not.toContain("不应记录的私人内容");
});

it("未观察正文准备回执的旧捕获配置拒绝启动规划，等待显式迁移", async () => {
  // 旧配置只捕获事实时，归档完成不会释放仍等待的发布组。
  await expect(
    createMobileReplicaWorker(
      {
        database: "library",
        configuration: {
          sourceId: "source",
          generation: "generation",
          epoch: "epoch",
          actor: "actor",
          profileHash: "a".repeat(64),
          tables: ["content_document_states"],
        },
      },
      { policies: { content_document_states: contentStateReplicationPolicy } },
      () => undefined
    )
  ).rejects.toThrow("REPLICA_CAPTURE_MIGRATION_REQUIRED");
});

it.each([1, 2])(
  "旧调用方参数%d不改写正式协议代次，只允许同库已登记的当前与旧滚动原件",
  async protocolEpoch => {
    const scope = {
      database: "library",
      configuration: {
        sourceId: "source",
        generation: "generation",
        epoch: "epoch",
        actor: "actor",
        profileHash: "a".repeat(64),
        tables: ["entries"],
      },
    };
    const currentEpoch = REPLICA_VERSION.protocolEpoch;
    const rollupRoot = (epoch: number) =>
      replicaRollupObjectRoot({ source: "source", epoch: "epoch", protocolEpoch: epoch });
    const root = rollupRoot(currentEpoch);
    const manifest = `${root}manifests/${"b".repeat(64)}.json`,
      part = `${root}parts/${"c".repeat(64)}.bin`;
    const previousPart = `${rollupRoot(currentEpoch + 1)}parts/${"c".repeat(64)}.bin`;
    const canJoinPrevious = (REPLICA_VERSION.compatibleReadEpochs as readonly number[]).includes(
      currentEpoch + 1
    );
    const reads: string[] = [],
      lists: string[] = [],
      results: WorkerNativeReply[] = [];
    let receiver: ((event: MessageEvent<WorkerReplicaReply>) => void) | undefined;
    let sequence = 0;
    const pending = new Map<number, (reply: WorkerNativeReply) => void>();
    async function send(
      message:
        | Omit<Extract<WorkerReplicaReply, { type: "checkpoint" }>, "id">
        | { type: "rollups" | "joinSchema" }
    ) {
      const id = ++sequence;
      const promise = new Promise<WorkerNativeReply>(resolve => pending.set(id, resolve));
      if (!receiver) throw new Error("工作线程边界未安装");
      receiver({ data: { ...message, id } } as MessageEvent<WorkerReplicaReply>);
      const result = await promise;
      results.push(result);
      return result;
    }
    class ProtocolWorker {
      set onmessage(value: (event: MessageEvent<WorkerReplicaReply>) => void) {
        receiver = value;
      }
      postMessage(value: WorkerReplicaCall | WorkerNativeReply) {
        if (value.type === "nativeReply") {
          pending.get(value.id)?.(value);
          pending.delete(value.id);
          return;
        }
        void (async () => {
          if (value.method !== "bootstrap") throw new Error("unexpected worker call");
          expect(value.input.options.protocolEpoch).toBe(currentEpoch);
          await send({ type: "rollups" });
          await send({ type: "joinSchema" });
          for (const name of [
            part,
            manifest,
            `${rollupRoot(currentEpoch + 1)}parts/${"c".repeat(64)}.bin`,
            previousPart,
            part.replace("tau-replica-v1/", "other-library/"),
          ])
            await send({ type: "checkpoint", name });
          receiver?.({
            data: { type: "reply", id: value.id, ok: true, value: undefined },
          } as MessageEvent<WorkerReplicaReply>);
        })();
      }
      terminate() {
        receiver = undefined;
      }
    }
    vi.stubGlobal("Worker", ProtocolWorker);
    vi.mocked(invoke).mockImplementation(async () => undefined);
    try {
      await bootstrapMobileReplicaWorker(
        scope,
        { bootstrap: "join", schemaRevision: 1, protocolEpoch, policies: { entries: {} } },
        () => undefined,
        invoke,
        {
          async get(name) {
            reads.push(name);
            return Uint8Array.of(0, 255);
          },
          async list(prefix) {
            lists.push(prefix);
            return {
              names: prefix.endsWith("/schema/")
                ? [prefix + "epoch-1/2/" + "b".repeat(64) + ".json"]
                : [manifest],
            };
          },
        }
      );
      expect(results.map(reply => reply.ok)).toEqual([
        true,
        false,
        true,
        true,
        false,
        canJoinPrevious,
        false,
      ]);
      expect(reads).toEqual([part, manifest, ...(canJoinPrevious ? [previousPart] : [])]);
      expect(lists).toEqual([`${root}manifests/`, root.split("data/epoch-")[0] + "schema/"]);
    } finally {
      vi.unstubAllGlobals();
    }
  }
);

it("普通切库先保存输入并排空旧请求，切换期间所有业务前缀命令均不能落入新库", async () => {
  setActiveDatabase("switch-first");
  let nativeDatabase = "switch-first";
  const facts = new Map<string, string[]>([
    [nativeDatabase, []],
    ["switch-second", []],
  ]);
  const local = deferred(),
    closing = deferred(),
    entered = deferred();
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "set_active_database") {
      nativeDatabase = String((args as { name: string }).name);
      return { activeDatabase: nativeDatabase, created: false };
    }
    if (command === "todo_create_group") {
      const database = nativeDatabase;
      const title = (args as { payload: { title: string } }).payload.title;
      if (title === "original") await local.promise;
      facts.get(database)!.push(title);
      return { title };
    }
    if (command === "sync_check_versions") return {};
    throw new Error(`unexpected replacement boundary ${command}`);
  });
  let input = "saved-before-switch";
  cleanups.push(
    prepareLibraryReplacement("switch-first", async () => {
      await todoCreateGroup({ title: input });
      input = "";
      return () => {
        if (input) throw new Error("DATABASE_BUSY: newer input");
      };
    })
  );
  cleanups.push(
    closeBeforeLibraryReplacement("switch-first", async () => {
      entered.resolve();
      await closing.promise;
    })
  );
  const original = todoCreateGroup({ title: "original" });
  let adoptedWhileFenced = false;
  const switching = switchDatabase("switch-second", result => {
    setActiveDatabase(result.activeDatabase);
    adoptedWhileFenced = databaseReplacementState().active;
  });
  await entered.promise;
  await expect(todoCreateGroup({ title: "must-not-write" })).rejects.toThrow("DATABASE_REPLACED");
  await expect(articleDelete(3)).rejects.toThrow("DATABASE_REPLACED");
  await expect(getContentDetail(7)).rejects.toThrow("DATABASE_REPLACED");
  await expect(switchDatabase("another", () => {})).rejects.toThrow("DATABASE_BUSY");
  await syncCheckVersions();
  closing.resolve();
  await flush();
  expect(nativeDatabase).toBe("switch-first");
  local.resolve();
  await original;
  await switching;
  await todoCreateGroup({ title: "new-library-input" });
  expect(adoptedWhileFenced).toBe(true);
  expect(databaseReplacementState().active).toBe(false);
  expect(facts.get("switch-first")).toEqual(["saved-before-switch", "original"]);
  expect(facts.get("switch-second")).toEqual(["new-library-input"]);
});

it.each([false, true])(
  "切换旧库在升级期间保持写屏障，失败后界面仍对应原生活动库且可重试：%#",
  async fail => {
    setActiveDatabase("upgrade-source");
    let nativeDatabase = activeDatabase(),
      shouldFail = fail,
      ready = false;
    const writes: string[] = [];
    const entered = deferred(),
      upgrading = deferred();
    vi.spyOn(replicaUpgrade, "prepareActiveMobileReplicaUpgrade").mockImplementation(async () => {
      entered.resolve();
      await upgrading.promise;
      if (shouldFail) throw new Error("upgrade commit failed; originals retained");
      ready = true;
    });
    vi.mocked(invoke).mockImplementation(async command => {
      if (command === "set_active_database") {
        nativeDatabase = "upgrade-target";
        return { activeDatabase: nativeDatabase, created: false, replicaUpgradeRequired: !ready };
      }
      if (command === "bootstrap_app") {
        if (!ready) throw new Error("REPLICA_UPGRADE_REQUIRED: old schema");
        return { activeDatabase: nativeDatabase };
      }
      if (command === "todo_create_group") {
        if (!ready) throw new Error("REPLICA_UPGRADE_REQUIRED: old schema");
        writes.push(nativeDatabase);
        return {};
      }
      throw new Error(`unexpected upgrade boundary ${command}`);
    });
    const adopt = (result: { activeDatabase: string }) => setActiveDatabase(result.activeDatabase);
    const switching = switchDatabase("upgrade-target", adopt);
    const settled = fail ? expect(switching).rejects.toThrow("upgrade commit failed") : switching;
    await entered.promise;
    expect(activeDatabase()).toBe(nativeDatabase);
    expect(databaseReplacementState().active).toBe(true);
    await expect(todoCreateGroup({ title: "while-upgrading" })).rejects.toThrow(
      "DATABASE_REPLACED"
    );
    upgrading.resolve();
    await settled;
    expect(activeDatabase()).toBe(nativeDatabase);
    expect(databaseReplacementState().active).toBe(false);
    expect(writes).toEqual([]);
    if (fail) {
      await expect(todoCreateGroup({ title: "before-retry" })).rejects.toThrow(
        "REPLICA_UPGRADE_REQUIRED"
      );
      shouldFail = false;
      await switchDatabase("upgrade-target", adopt);
    }
    await todoCreateGroup({ title: "after-upgrade" });
    expect(writes).toEqual(["upgrade-target"]);
  }
);

it("准备期间新增输入时保留原上下文，复核通过后才允许切库", async () => {
  setActiveDatabase("preflight-library");
  const version = databaseReplacementState().version;
  let input = "first",
    saved = "",
    nativeDatabase = activeDatabase();
  const saving = deferred(),
    entered = deferred();
  cleanups.push(
    prepareLibraryReplacement(nativeDatabase, async () => {
      saved = input;
      return () => {
        if (saved !== input) throw new Error("DATABASE_BUSY: newer input");
      };
    })
  );
  cleanups.push(
    prepareLibraryReplacement(nativeDatabase, async () => {
      entered.resolve();
      await saving.promise;
      return () => {};
    })
  );
  vi.mocked(invoke).mockImplementation(async (_command, args) => {
    nativeDatabase = String((args as { name: string }).name);
    return { activeDatabase: nativeDatabase, created: false };
  });
  const switching = switchDatabase("after-preflight", result =>
    setActiveDatabase(result.activeDatabase)
  );
  const failure = expect(switching).rejects.toThrow("DATABASE_BUSY");
  await entered.promise;
  input = "continued-typing";
  saving.resolve();
  await failure;
  expect([nativeDatabase, activeDatabase()]).toEqual(["preflight-library", "preflight-library"]);
  expect(databaseReplacementState()).toEqual({ version, active: false });
  expect([saved, input]).toEqual(["first", "continued-typing"]);
  await switchDatabase("after-preflight", result => setActiveDatabase(result.activeDatabase));
  expect([nativeDatabase, saved]).toEqual(["after-preflight", "continued-typing"]);
});

it("旧宿主关闭失败时不执行原生切库，重试沿原资料继续", async () => {
  setActiveDatabase("closing-library");
  let nativeDatabase = activeDatabase(),
    failed = true;
  cleanups.push(
    closeBeforeLibraryReplacement(nativeDatabase, async () => {
      if (failed) throw new Error("provider close failed");
    })
  );
  vi.mocked(invoke).mockImplementation(async (_command, args) => {
    nativeDatabase = String((args as { name: string }).name);
    return { activeDatabase: nativeDatabase, created: false };
  });
  await expect(
    switchDatabase("closed-next", result => setActiveDatabase(result.activeDatabase))
  ).rejects.toThrow("provider close failed");
  expect([nativeDatabase, activeDatabase()]).toEqual(["closing-library", "closing-library"]);
  expect(databaseReplacementState().active).toBe(false);
  failed = false;
  await switchDatabase("closed-next", result => setActiveDatabase(result.activeDatabase));
  expect(nativeDatabase).toBe("closed-next");
});

it("旧准备回调重复释放不能移除后继编辑会话的输入守护", async () => {
  setActiveDatabase("preparation-owner");
  const old = prepareLibraryReplacement(activeDatabase(), async () => () => {});
  old();
  cleanups.push(
    prepareLibraryReplacement(activeDatabase(), async () => {
      throw new Error("DATABASE_BUSY: pending successor input");
    })
  );
  old();
  await expect(
    switchDatabase("other", result => setActiveDatabase(result.activeDatabase))
  ).rejects.toThrow("pending successor input");
  expect(activeDatabase()).toBe("preparation-owner");
});

it("升级失败后清空启动进度，重试不沿用上轮计数或迟到的文件进度", async () => {
  vi.mocked(invoke).mockRejectedValue(new Error("REPLICA_UPGRADE_REQUIRED: upgrade"));
  const upgrade = vi
    .spyOn(replicaUpgrade, "prepareActiveMobileReplicaUpgrade")
    .mockImplementation(async () => {
      expect(startupUpgrade.getState().current?.detail).toBeUndefined();
      reportUpgradeStep("logical-storage-and-profile");
      reportUpgradeProgress({ stage: "verifying-facts", completed: 32, total: 80 });
      reportUpgradeProgress({ stage: "backing-up", completed: 512, total: 512 });
      expect(startupUpgrade.getState().current?.detail).toMatchObject({ completed: 32, total: 80 });
      throw new Error("upgrade interrupted");
    });
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(bootstrapApp()).rejects.toThrow("upgrade interrupted");
    expect(startupUpgrade.getState().current).toBeNull();
  }
  upgrade.mockRestore();
});

it("升级安装成功后历史捕获回滚只作线索，当前轮次失败独立归因", () => {
  // 真机反馈曾把升级前的本机回滚标为安装失败。
  const trace = new ReplicaDiagnostics({ source: "library", epoch: "epoch", actor: "phone" });
  const header = () =>
    JSON.parse(
      replicaFeedbackMessage(
        "feedback",
        {
          ...trace.snapshot(),
          state: { registered: true, queues: {}, watermarks: [], watermarksTruncated: false },
        },
        1200
      ).split("\n")[1]
    );
  trace.emit("capture", "rollback", {}, new Error("REPLICA_TRANSACTION_ABORTED: private"));
  trace.emit("commit", "installed");
  expect(header().errorCode).toBeUndefined();
  expect(header().lastError).toMatchObject({
    phase: "capture",
    action: "rollback",
    errorCode: "REPLICA_TRANSACTION_ABORTED",
  });
  trace.changed(
    "plan",
    "unconfirmed",
    { trigger: "retry", step: "reconcile" },
    new Error("REPLICA_UPGRADE_INVALID: private")
  );
  trace.emit("capture", "rollback", {}, new Error("REPLICA_TRANSACTION_ABORTED"));
  expect(header()).toMatchObject({ errorCode: "REPLICA_UPGRADE_INVALID", step: "reconcile" });
  trace.changed("lifecycle", "state", { outcome: "idle" });
  expect(header().errorCode).toBeUndefined();
  expect(JSON.stringify(header())).not.toContain("private");
});

it("后台升级诊断只属于当前库和代次，同库重试后忽略旧轮的进度与结束通知", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
  const context = { database: "private.db", generation: "private-generation", version: 0 };
  setActiveDatabase(context.database);
  const first = beginBackgroundUpgrade(context);
  first.step("prepare-upgrade-file");
  first.progress({ stage: "backing-up", completed: 1024, total: 2048 });
  expect(readUpgradeDiagnostics(context)).toMatchObject({ completed: 1024 });
  first.step("prepare-upgrade-file", "complete");
  expect(readUpgradeDiagnostics(context)?.completed).toBeUndefined();
  first.progress({ stage: "preparing-local", checked: 3, checkedTotal: 775 });
  expect(readUpgradeDiagnostics(context)).toMatchObject({
    task: "rewind",
    completed: 3,
    total: 775,
  });
  expect(readUpgradeDiagnostics({ ...context, generation: "other" })).toBeUndefined();
  expect(readUpgradeDiagnostics({ ...context, database: "other.db" })).toBeUndefined();

  const retry = beginBackgroundUpgrade(context);
  cleanups.push(() => retry.finish());
  expect(readUpgradeDiagnostics(context)?.completed).toBeUndefined();
  retry.step("logical-storage-and-profile");
  retry.progress({ stage: "applying", completed: 31, total: 61 });
  vi.advanceTimersByTime(1250);
  first.step("commit-upgrade-changes");
  first.progress({ stage: "installing", completed: 2048, total: 2048 });
  first.finish();
  const summary = await readMobileReplicaDiagnostics(
    context,
    () => undefined,
    async <T>() => ({ rows: [] }) as T
  );
  const expected = {
    stage: "verifying",
    task: "replay",
    elapsedMs: 1250,
    completed: 31,
    total: 61,
  };
  expect(summary.upgrade).toMatchObject(expected);
  const feedback = replicaFeedbackMessage("feedback", summary, 4000, "stopped");
  expect(JSON.parse(feedback.split("\n")[1]).upgrade).toMatchObject(expected);
  expect(JSON.stringify(summary)).not.toContain("private");
  expect(feedback).not.toContain("private");
  retry.finish();
  expect(readUpgradeDiagnostics(context)).toBeUndefined();
});

it("同一构建重开故障库不重复长时间升级，切换失败保留原目标，成功后正常启动普通库", async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    setItem: (key: string, value: string) => storage.set(key, value),
    getItem: (key: string) => storage.get(key),
    removeItem: (key: string) => storage.delete(key),
  });
  try {
    setActiveDatabase("fault.db");
    let native = "fault.db";
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === "bootstrap_app") {
        if (native === "fault.db") throw new Error("REPLICA_UPGRADE_REQUIRED: pending");
        return { activeDatabase: native, needsDatabase: false };
      }
      if (command === "list_databases") return { activeDatabase: native };
      if (command === "startup_recovery") {
        const { payload } = args as {
          payload: { command: string; database: string; name: string };
        };
        if (
          payload.database !== native ||
          payload.command !== "switch" ||
          payload.name !== "local.db"
        )
          throw new Error("RECOVERY_UNAVAILABLE");
        native = payload.name;
        return native;
      }
      throw new Error("unexpected " + command);
    });
    rememberUpgradeFailure(native);
    await expect(bootstrapApp()).rejects.toMatchObject({
      constructor: LibraryUpgradeFailure,
      message: "REPLICA_UPGRADE_REQUIRED",
    });
    await expect(
      openRecoveryLibrary(native, "missing.db", undefined, setActiveDatabase)
    ).rejects.toThrow("RECOVERY_UNAVAILABLE");
    expect(activeDatabase()).toBe("fault.db");
    await openRecoveryLibrary(native, "local.db", undefined, setActiveDatabase);
    expect(activeDatabase()).toBe("local.db");
    await expect(bootstrapApp()).resolves.toMatchObject({
      activeDatabase: "local.db",
      needsDatabase: false,
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

import { withCollaborationTransfer } from "./collaboration-transfers";
import { beginStartupUpgrade } from "./replica-upgrade-progress";
import { mediaSourceLocation } from "@tau/collaboration/replication";
import type { TodoReminderAnchor } from "@tau/shared/reminders";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import { prepareQuestionResources } from "@tau/db-schema/flashcard-content";
import type {
  ContentCacheReceipt,
  HistoryPreparationHead,
  HistoryPreparationMode,
  PreparationTrace,
  SavedHistoryHead,
} from "./content-history-preparation";
import type { PomodoroNoteRequest, PomodoroNotePage } from "@tau/db-schema/pomodoro";
import {
  normalizeContentStateRead,
  type ContentSaveSnapshot,
  type ContentStateReadResponse,
} from "./content-document-state";
import { countTextWords } from "@tau/db-schema/content-metrics";
import { mobileContentMetrics, mobileContentPlugins } from "../app/plugins/content";
import type { SettingCompat } from "../types";
import { databaseGeneration } from "./database-runtime";
import { Channel, invoke } from "@tauri-apps/api/core";
import type { TodoRecurrenceDay } from "../types";
import type {
  ActiveDatabaseResponse,
  ArchiveTodoGroupPayload,
  BootstrapResponse,
  CardDetailResponse,
  CardListSort,
  CreateTodoGroupPayload,
  CreateTodoItemPayload,
  CreateTodoItemRelativePayload,
  CreateTodoRecurrencePayload,
  ContentDetailResponse,
  CardsOverviewResponse,
  TagListResponse,
  UnifiedSearchResponse,
  CollaborationBinding,
  DatabaseDeleteInfo,
  DatabaseItem,
  DatabaseListResponse,
  DatabaseSyncState,
  DeleteDatabaseResponse,
  DiaryEntry,
  HomeStats,
  DiaryListPayload,
  DiaryTagSetting,
  DiaryUpsertPayload,
  DiaryAppendPayload,
  DiaryAppendResponse,
  DiaryWeatherMood,
  ListPomodoroSessionsPayload,
  ListTodoItemsPayload,
  ListTodoItemsByTypePayload,
  MoveAndReorderTodoItemPayload,
  ArticleDetail,
  CommittedShareAttachment,
  IncomingMarkdownFile,
  IncomingShareTakeResult,
  QuickActionPayload,
  WidgetSnapshot,
  ArticleListResponse,
  Project,
  ProjectItem,
  ProjectListResponse,
  ReorderTodoGroupsPayload,
  ResourceSyncActionResponse,
  ResourceSyncProgress,
  ResourceSyncStatusFile,
  SettingWriteResponse,
  SyncActionResponse,
  SyncProgress,
  SyncVersionResponse,
  UploadTestResponse,
  PomodoroBindTarget,
  PomodoroDailySummary,
  PomodoroCycleSettings,
  PomodoroMode,
  PomodoroPreset,
  PomodoroSession,
  PomodoroSummary,
  TodoGroup,
  TodoGroupStats,
  TodoItem,
  TodoPriority,
  TodoRecurrence,
  TodoRecurrenceCompletion,
  TodoBatchUpdatePayload,
  TodoBatchUpdateResult,
  ToggleTodoCompletePayload,
  UpdateTodoGroupPayload,
  UpdateTodoItemPayload,
  UpdateTodoRecurrencePayload,
} from "../types";
import type {
  Flashcard,
  FlashcardBuryResult,
  FlashcardDeck,
  FlashcardDiagnosisReport,
  FlashcardDifficulty,
  FlashcardPlanCard,
  FlashcardProgressSnapshot,
  FlashcardRescheduleResult,
  FlashcardResetProgressResult,
  FlashcardRetentionStats,
  FlashcardReviewDayStats,
  FlashcardReviewRating,
  FlashcardReviewResult,
  FlashcardScheduleConfig,
  FlashcardStatus,
  FlashcardTodayUsage,
  FlashcardType,
  FlashcardUndoReviewPayload,
  FlashcardUndoReviewResult,
} from "../features/flashcard/types";
import type {
  Calendar,
  CalendarEvent,
  CreateCalendarEventInput,
  UpdateCalendarEventInput,
} from "../features/calendar/types";
import { logPerf } from "../utils/perf";
import type { ReplicaInvoke } from "./replica-capture";
import { invalidateCalendarAfterMutation } from "../features/calendar/cache";
import { requestContentPreparation } from "../features/cards/contentSyncBus";
import { notifyReminderSourceChanged, publishReminderChange } from "../features/reminders/changes";
import type { ContextEntity, EntityContext, PendingRefBatch } from "../features/context/types";
import {
  activeDatabase,
  databaseReplacementState,
  runLibraryRequest,
  replaceLocalLibrary,
} from "./database-runtime";
import {
  assertContentWriteContext,
  captureContentWriteContext,
  type ContentWriteContext,
} from "./content-write-context";

// 云端元数据和共享资源账本不持有主库连接，不参与数据库替换前的排空。
const LIBRARY_INDEPENDENT_COMMANDS = new Set(["sync_check_versions", "resource_sync_refresh"]);

// IPC 计时包装：诊断卡顿时看每条命令的真实耗时（连接复用前后对比也靠它）
function trackedInvoke<T>(
  cmd: string,
  args?: Record<string, unknown>,
  replacementControl = false
): Promise<T> {
  const start = performance.now();
  return runLibraryRequest(
    cmd,
    () =>
      invoke<T>(cmd, args)
        .then(result => {
          if (
            cmd === "update_content" &&
            result &&
            typeof result === "object" &&
            "contentChanged" in result &&
            result.contentChanged === false
          )
            return result;
          invalidateCalendarAfterMutation(cmd);
          notifyReminderSourceChanged(cmd);
          return result;
        })
        .finally(() => {
          logPerf("ipc", cmd, performance.now() - start);
        }),
    { replacementControl, independent: LIBRARY_INDEPENDENT_COMMANDS.has(cmd) }
  );
}

// 传递时区身份，Rust 按目标日期解析偏移，覆盖历史和未来的夏令时。
export function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

const SYNC_CHECK_TIMEOUT_MS = 35_000;
// 卡片链路被 DB 写锁卡住时 invoke 可能永不返回（见冒烟报告 R2），
// 关闭/保存流程会随之永久挂起——超时兜底让用户可重试而非卡死
const CARD_INVOKE_TIMEOUT_MS = 8_000;

function withCardTimeout<T>(promise: Promise<T>, action: string): Promise<T> {
  return withTimeout(
    promise,
    CARD_INVOKE_TIMEOUT_MS,
    `CARD_INVOKE_TIMEOUT: ${action}超时（${CARD_INVOKE_TIMEOUT_MS / 1000} 秒），请重试`
  );
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(timeoutMessage));
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  });
}

type RawDiaryEntry = Omit<DiaryEntry, "weather" | "mood" | "content"> & {
  weather?: string | DiaryWeatherMood | null;
  mood?: string | DiaryWeatherMood | null;
  content?: unknown;
};

function parseDiaryWeatherMood(raw: unknown): DiaryWeatherMood | null {
  if (raw == null) {
    return null;
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as DiaryWeatherMood;
      if (
        parsed &&
        (parsed.type === "emoji" || parsed.type === "image") &&
        typeof parsed.value === "string"
      ) {
        return parsed;
      }
    } catch {
      return null;
    }
    return null;
  }
  if (
    typeof raw === "object" &&
    raw !== null &&
    ((raw as DiaryWeatherMood).type === "emoji" || (raw as DiaryWeatherMood).type === "image") &&
    typeof (raw as DiaryWeatherMood).value === "string"
  ) {
    return raw as DiaryWeatherMood;
  }
  return null;
}

function normalizeDiaryEntry(raw: RawDiaryEntry): DiaryEntry {
  return {
    ...raw,
    weather: parseDiaryWeatherMood(raw.weather),
    mood: parseDiaryWeatherMood(raw.mood),
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    segments: (raw.segments ?? []).map(segment => ({
      ...segment,
      content: Array.isArray(segment.content) ? segment.content : [],
      tags: Array.isArray(segment.tags) ? segment.tags : [],
    })),
    content: Array.isArray(raw.content) ? (raw.content as DiaryEntry["content"]) : [],
  };
}

// Android WebView 首次加载期间，最早的 invoke 可能被 IPC 层直接丢弃（既不 resolve 也不 reject），
// 首启引导若不重试会永久卡死在初始化；后续 IPC 就绪后重试即可正常返回。
const BOOTSTRAP_TIMEOUT_MS = 8_000;
let bootstrapInFlight: Promise<BootstrapResponse> | null = null;

export class LibraryUpgradeFailure extends Error {}

export function rememberUpgradeFailure(database: string | null, detail = "") {
  try {
    if (database)
      localStorage.setItem(
        "tau.failedUpgrade",
        JSON.stringify([
          database,
          import.meta.url,
          detail.includes("REPLICA_UNTRACKED_WRITE:")
            ? "REPLICA_UNTRACKED_WRITE:"
            : "REPLICA_UPGRADE_REQUIRED",
        ])
      );
    else localStorage.removeItem("tau.failedUpgrade");
  } catch {
    // 浏览器存储不可用时仍允许正常重试。
  }
}

function failedOnThisBuild(database: string) {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem("tau.failedUpgrade") ?? "null");
    if (Array.isArray(saved) && saved[0] === database && saved[1] === import.meta.url)
      return saved[2] === "REPLICA_UNTRACKED_WRITE:"
        ? "REPLICA_UNTRACKED_WRITE:"
        : "REPLICA_UPGRADE_REQUIRED";
  } catch {
    return;
  }
}

async function runBootstrap(): Promise<BootstrapResponse> {
  const load = () =>
    withTimeout(
      trackedInvoke<BootstrapResponse>("bootstrap_app"),
      BOOTSTRAP_TIMEOUT_MS,
      `BOOTSTRAP_TIMEOUT: 引导超时（${BOOTSTRAP_TIMEOUT_MS / 1000} 秒），请重试`
    );
  try {
    return await load();
  } catch (error) {
    if (!String(error).includes("REPLICA_UPGRADE_REQUIRED:")) throw error;
    const database = (await listDatabases().catch(() => undefined))?.activeDatabase;
    const previous = database && failedOnThisBuild(database);
    if (previous) throw new LibraryUpgradeFailure(previous);
    const finishUpgrade = beginStartupUpgrade(database);
    try {
      const { prepareActiveMobileReplicaUpgrade } = await import("./replica-upgrade");
      await prepareActiveMobileReplicaUpgrade({ localOnly: true });
      return await load();
    } catch (cause) {
      throw new LibraryUpgradeFailure(String(cause).replace(/^Error:\s*/, ""), { cause });
    } finally {
      finishUpgrade();
    }
  }
}

export function bootstrapApp(): Promise<BootstrapResponse> {
  if (!bootstrapInFlight) {
    bootstrapInFlight = runBootstrap().finally(() => {
      bootstrapInFlight = null;
    });
  }
  return bootstrapInFlight;
}

export function readSettingJson() {
  return trackedInvoke<string>("read_setting_json");
}

export function writeSettingJson(payload: string) {
  return trackedInvoke<SettingWriteResponse>("write_setting_json", { payload });
}

export type RecoveryLibraries = { database: string; names: string[]; backup: number | null };
export function recoveryLibraries() {
  return trackedInvoke<RecoveryLibraries>("startup_recovery", { payload: { command: "list" } });
}
export function recoveryCards(database: string, query: string, offset: number) {
  return trackedInvoke<{ items: { id: string; text: string }[]; more: boolean }>(
    "startup_recovery",
    { payload: { command: "read", database, query, offset } }
  );
}
export function openRecoveryLibrary(
  database: string,
  name: string,
  timestamp: number | undefined,
  adopt: (name: string) => void
) {
  return replaceLocalLibrary(activeDatabase(), async () => {
    const selected = await trackedInvoke<string>(
      "startup_recovery",
      {
        payload:
          timestamp === undefined
            ? { command: "switch", database, name }
            : { command: "restore", database, name, timestamp },
      },
      true
    );
    adopt(selected);
  });
}

export function listDatabases() {
  return trackedInvoke<DatabaseListResponse>("list_databases");
}

export function listDatabaseSyncStates() {
  return trackedInvoke<DatabaseSyncState[]>("list_database_sync_states");
}

export function inspectDatabaseDelete(name: string) {
  return trackedInvoke<DatabaseDeleteInfo>("inspect_database_delete", { name });
}

export function deleteDatabase(name: string, targetId: string) {
  return trackedInvoke<DeleteDatabaseResponse>("delete_database", { name, targetId });
}

/** 当前激活数据库文件大小（字节，含 WAL/SHM） */
export function getActiveDatabaseSize() {
  return trackedInvoke<number>("get_active_database_size");
}

export function createDatabase(name: string, adopt: (result: DatabaseItem) => void) {
  return replaceLocalLibrary(activeDatabase(), async () => {
    const result = await trackedInvoke<DatabaseItem>("create_database", { name }, true);
    adopt(result);
    return result;
  });
}

export function setActiveDatabase(name: string, adopt: (result: ActiveDatabaseResponse) => void) {
  return replaceLocalLibrary(activeDatabase(), async () => {
    const result = await trackedInvoke<ActiveDatabaseResponse>(
      "set_active_database",
      { name },
      true
    );
    adopt(result);
    if (result.replicaUpgradeRequired) {
      const previous = failedOnThisBuild(result.activeDatabase);
      if (previous) throw new LibraryUpgradeFailure(previous);
      const { prepareActiveMobileReplicaUpgrade } = await import("./replica-upgrade");
      await prepareActiveMobileReplicaUpgrade({ localOnly: true });
      const ready = await trackedInvoke<BootstrapResponse>("bootstrap_app", undefined, true);
      if (ready.activeDatabase !== result.activeDatabase)
        throw new Error("DATABASE_REPLACED: 升级期间活动资料库已变化");
    }
    return result;
  });
}

export function getCardsOverview(params: {
  page: number;
  pageSize: number;
  query?: string;
  tag?: string;
  untagged?: boolean;
  sort?: CardListSort;
}) {
  return withCardTimeout(
    trackedInvoke<CardsOverviewResponse>("get_cards_overview", params),
    "读取卡片列表"
  );
}

export function getCardTags() {
  return withCardTimeout(trackedInvoke<TagListResponse>("get_card_tags"), "读取卡片标签");
}

export function searchAllContent(params: {
  query: string;
  page?: number;
  pageSize?: number;
  types?: string[];
  pluginEntityKinds?: readonly { pluginId: string; kind: string }[];
}) {
  return withCardTimeout(
    trackedInvoke<UnifiedSearchResponse>("search_all_content", params),
    "搜索内容"
  );
}

function databaseContextArgs(context?: ContentWriteContext) {
  if (!context) return {};
  assertContentWriteContext(context);
  return { context: { database: context.database, generation: context.generation } };
}

export function getCardDetail(id: number, context?: ContentWriteContext) {
  return withCardTimeout(
    trackedInvoke<CardDetailResponse>("get_card_detail", { id, ...databaseContextArgs(context) }),
    "读取卡片详情"
  );
}

export function getContentDetail(contentId: number, context?: ContentWriteContext) {
  return trackedInvoke<ContentDetailResponse>("get_content_detail", {
    contentId,
    ...databaseContextArgs(context),
  });
}

function existingResourceDocument(
  current: ContentDetailResponse,
  expected: {
    contentId: number;
    expectedRevision?: string;
    expectedDocumentId?: string;
    expectedSourceId?: string;
  }
) {
  if (
    current.contentId !== expected.contentId ||
    !expected.expectedRevision ||
    current.revision !== expected.expectedRevision ||
    !expected.expectedDocumentId ||
    current.documentId !== expected.expectedDocumentId ||
    !expected.expectedSourceId ||
    current.librarySourceId !== expected.expectedSourceId
  )
    throw new Error("CONTENT_SOURCE_CONFLICT: 正文附件来源已变化，原正文保留");
  return current;
}

export interface BatchItem {
  id: number;
  contentId: number | null;
  tags: string[];
  isTop: boolean;
  title?: string;
}

export interface BatchItemsFilter {
  kind: "card" | "article";
  tag?: string;
  untagged?: boolean;
  sort?: CardListSort;
}

export function getBatchItems(payload: BatchItemsFilter, context: ContentWriteContext) {
  return trackedInvoke<BatchItem[]>("get_batch_items", {
    payload,
    ...databaseContextArgs(context),
  });
}

export async function settleOperationDailyCounts(
  context: import("./content-write-context").ContentWriteContext
): Promise<void> {
  assertContentWriteContext(context);
  await trackedInvoke<void>("settle_operation_daily_counts", {
    expectedDatabaseName: context.database,
    expectedGeneration: context.generation,
  });
  assertContentWriteContext(context);
}

export async function readContentPreparationPage(
  context: import("./content-write-context").ContentWriteContext,
  options: {
    after?: number;
    limit?: number;
    pendingOnly?: boolean;
    resourceContentIds?: number[];
    waitingResources?: Record<number, string>;
  } = {},
  transport: ReplicaInvoke = trackedInvoke
) {
  assertContentWriteContext(context);
  const page = await transport<{
    contentIds: number[];
    history: SavedHistoryHead[];
    after: number;
    hasMore: boolean;
    total?: number;
  }>("read_content_preparation_page", {
    payload: {
      expectedDatabaseName: context.database,
      expectedGeneration: context.generation,
      after: options.after ?? 0,
      limit: options.limit ?? 8,
      pendingOnly: options.pendingOnly ?? true,
      resourceContentIds: options.resourceContentIds,
      waitingResources: options.waitingResources,
    },
  });
  assertContentWriteContext(context);
  return page;
}

export async function prepareContentHistory(
  context: ContentWriteContext,
  detail: HistoryPreparationHead,
  trace?: PreparationTrace,
  mode: HistoryPreparationMode = "complete",
  checkScope?: () => void,
  calculate?: import("./content-history-resources").HistoryCalculator
) {
  assertContentWriteContext(context);
  const { prepareContentHistoryWithAccess } = await import("./content-history-preparation");
  return prepareContentHistoryWithAccess(
    detail,
    context,
    {
      calculate,
      readState: () => readContentState(detail, context),
      readCache: id => collabReadCache(id, { preserveCorrupt: true }),
      prepare: payload => trackedInvoke("prepare_content_history", { payload }),
      readResources: payload => trackedInvoke("read_content_history_resources", { payload }),
      commitResources: payload => trackedInvoke("commit_content_history_resources", { payload }),
      check: () => {
        assertContentWriteContext(context);
        checkScope?.();
      },
    },
    trace,
    mode
  );
}

export async function prepareLibraryResource(
  context: ContentWriteContext,
  sourceId: string | undefined,
  reference: string,
  field = "",
  legacyOriginalMissing = false,
  retained?: (reference: string) => boolean
) {
  assertContentWriteContext(context);
  const { assertContentResourceUrl, isSafeResource } = await import("@tau/collaboration");
  assertContentWriteContext(context);
  assertContentResourceUrl(reference, field, retained);
  if (isSafeResource(reference, field) && !reference.startsWith("tau-collab")) return reference;
  const prepared = await trackedInvoke<string>("library_resource", {
    payload: {
      scope: {
        expectedDatabaseName: context.database,
        expectedGeneration: context.generation,
        expectedSourceId: sourceId,
      },
      action: legacyOriginalMissing ? "archiveLegacy" : "prepare",
      reference,
    },
  });
  assertContentWriteContext(context);
  return prepared;
}

export async function resolveLibraryResource(
  reference: string,
  scope?: { context: ContentWriteContext; sourceId: string }
) {
  const context = scope?.context ?? (await captureContentWriteContext());
  assertContentWriteContext(context);
  let path = await trackedInvoke<string | null>("library_resource", {
    payload: {
      scope: {
        expectedDatabaseName: context.database,
        expectedGeneration: context.generation,
        ...(scope ? { expectedSourceId: scope.sourceId } : {}),
      },
      action: "resolve",
      reference,
    },
  });
  assertContentWriteContext(context);
  if (!path) {
    const { resolveMobileReplicaResource } = await import("./replica-background");
    path = (await resolveMobileReplicaResource(context, reference)) ?? null;
    assertContentWriteContext(context);
  }
  if (!path) throw new Error("RESOURCE_PENDING: 附件尚未就绪，请确认来源设备已上传原件后重试");
  return path;
}

export async function readContentState(
  detail: HistoryPreparationHead,
  writeContext?: ContentWriteContext
) {
  const context = writeContext ?? (await captureContentWriteContext());
  assertContentWriteContext(context);
  if (!detail.librarySourceId || !detail.documentId || !detail.revision)
    throw new Error("正文来源身份尚未建立");
  const result = await trackedInvoke<ContentStateReadResponse | null>("read_content_state", {
    payload: {
      contentId: detail.contentId,
      expectedDatabaseName: context.database,
      expectedGeneration: context.generation,
      expectedSourceId: detail.librarySourceId,
      expectedDocumentId: detail.documentId,
      expectedRevision: detail.revision,
    },
  });
  assertContentWriteContext(context);
  const normalized = await normalizeContentStateRead(result, {
    sourceId: detail.librarySourceId,
    documentId: detail.documentId,
  });
  assertContentWriteContext(context);
  return normalized;
}

export async function prepareContentMetadataProperties(
  properties: Record<string, unknown>,
  owner: string,
  type: string,
  context: ContentWriteContext,
  sourceId?: string
): Promise<Record<string, unknown> | null> {
  const { CONTENT_ENTITY_METADATA_SLOTS, isContentEntityReference } =
    await import("@tau/db-schema/content-identities");
  const slot = CONTENT_ENTITY_METADATA_SLOTS[type];
  if (!slot || slot.owner !== owner) return null;
  const binding = properties.taskGroup as Record<string, unknown> | undefined;
  if (!binding || binding.unresolved === true || isContentEntityReference(binding.reference))
    return null;
  if (!Number.isSafeInteger(binding.id) || !Number.isSafeInteger(binding.createdAt))
    return { taskGroup: { ...binding, reference: null, unresolved: true } };
  assertContentWriteContext(context);
  const reference = await trackedInvoke<
    import("@tau/db-schema/content-identities").ContentEntityReference | null
  >("prepare_content_entity_reference", {
    payload: {
      expectedDatabaseName: context.database,
      expectedGeneration: context.generation,
      expectedSourceId: sourceId,
      kind: slot.kind,
      id: binding.id,
      createdAt: binding.createdAt,
    },
  });
  assertContentWriteContext(context);
  return { taskGroup: { ...binding, reference, ...(!reference ? { unresolved: true } : {}) } };
}

export async function prepareCreatedContent(
  content: readonly unknown[],
  contracts?: ContentContractDictionary,
  writeContext?: ContentWriteContext,
  extensions?: import("@tau/editor").EditorKit["extensions"]
) {
  const context = writeContext ?? (await captureContentWriteContext());
  const { getMobileContentKit } = await import("./editorKit");
  const catalog = await mobileContentPlugins.prepareEditorContracts(
    extensions ?? getMobileContentKit().extensions
  );
  assertContentWriteContext(context);
  const document = await catalog.createDocument(content as import("slate").Descendant[], contracts);
  const prepareMetadata = async (nodes: readonly unknown[]): Promise<void> => {
    for (const raw of nodes) {
      if (!raw || typeof raw !== "object") continue;
      const node = raw as Record<string, unknown>;
      const contract = typeof node.tauContract === "string" && document.contracts[node.tauContract];
      if (contract) {
        const patch = await prepareContentMetadataProperties(
          node,
          contract.owner,
          contract.type,
          context
        );
        if (patch) Object.assign(node, patch);
      }
      if (Array.isArray(node.children)) await prepareMetadata(node.children);
    }
  };
  await prepareMetadata(document.content);
  const { prepareLibraryContentResources } = await import("./library-content-resources");
  const prepared = await prepareLibraryContentResources(document.content, document.contracts, {
    prepare: (reference, field) => prepareLibraryResource(context, undefined, reference, field),
    check: () => assertContentWriteContext(context),
  });
  return {
    ...prepared,
    resourceScope: {
      expectedDatabaseName: context.database,
      expectedGeneration: context.generation,
    },
  };
}

export async function createQuickCard(
  params: {
    content: unknown[];
    count: number;
    contracts?: ContentContractDictionary;
    tags?: string[];
  },
  context?: ContentWriteContext
) {
  const value = await prepareCreatedContent(params.content, params.contracts, context);
  // 创建是非幂等操作：超时只代表放弃等待，后端事务可能仍会提交，
  // 引导用户确认而非盲目重试，避免产生重复卡片
  const card = await withTimeout(
    trackedInvoke<CardDetailResponse>("create_quick_card", {
      payload: { ...params, ...value, count: mobileContentMetrics.count(value.content) },
    }),
    CARD_INVOKE_TIMEOUT_MS,
    `CARD_INVOKE_TIMEOUT: 创建卡片超时（${CARD_INVOKE_TIMEOUT_MS / 1000} 秒），请返回列表确认是否已创建，勿直接重试`
  );
  requestContentPreparation(value.resourceScope.expectedDatabaseName, card.contentId);
  return card;
}

export async function updateContent(params: {
  snapshot?: ContentSaveSnapshot;
  cacheReceipt?: ContentCacheReceipt;
  writeContext?: ContentWriteContext;
  contentId: number;
  content: unknown[];
  count: number;
  contracts?: ContentContractDictionary;
  expectedRevision?: string;
  expectedDocumentId?: string;
  expectedSourceId?: string;
}) {
  const cacheReceipt = params.cacheReceipt && Object.freeze({ ...params.cacheReceipt });
  if (cacheReceipt && !params.snapshot)
    throw new Error("CONTENT_STATE_CONFLICT: 缓存前缀需要准确正文候选");
  const context =
    params.snapshot?.context ?? params.writeContext ?? (await captureContentWriteContext());
  if (
    params.snapshot &&
    params.writeContext &&
    (params.writeContext.database !== context.database ||
      params.writeContext.generation !== context.generation ||
      params.writeContext.version !== context.version)
  )
    throw new Error("DATABASE_REPLACED: 保存候选上下文不一致");
  assertContentWriteContext(context);
  const { snapshot, ...input } = params;
  delete input.cacheReceipt;
  delete input.writeContext;
  const prepared = snapshot ? await snapshot.prepare() : undefined;
  if (prepared && prepared.contentId !== params.contentId)
    throw new Error("CONTENT_SOURCE_CONFLICT: 正文保存候选不属于当前目标");
  assertContentWriteContext(context);
  const mapped =
    !snapshot && params.contracts
      ? await (
          await import("./library-content-resources")
        ).prepareLibraryContentResources(params.content, params.contracts, {
          prepare: (reference, field) =>
            prepareLibraryResource(context, params.expectedSourceId, reference, field),
          check: () => assertContentWriteContext(context),
          previous: async () => {
            const current = await getContentDetail(params.contentId, context);
            assertContentWriteContext(context);
            return existingResourceDocument(current, params);
          },
        })
      : undefined;
  const content = prepared?.content ?? mapped?.content ?? params.content;
  assertContentWriteContext(context);
  const result = await withCardTimeout(
    trackedInvoke<ContentDetailResponse>("update_content", {
      payload: {
        ...input,
        ...prepared,
        ...(mapped ? { content: mapped.content } : {}),
        ...(prepared && cacheReceipt
          ? { documentState: { ...prepared.documentState, cacheReceipt } }
          : {}),
        expectedGeneration: context.generation,
        expectedDatabaseName: context.database || undefined,
        count: mobileContentMetrics.count(content),
      },
    }),
    "保存卡片内容"
  );
  assertContentWriteContext(context);
  await snapshot?.assertCommitted(result);
  if (!snapshot && !("contentChanged" in result && result.contentChanged === false))
    requestContentPreparation(context.database, result.contentId);
  return result;
}

export function updateCardTags(
  params: { id: number; tags: string[] },
  context?: ContentWriteContext
) {
  return withCardTimeout(
    trackedInvoke<CardDetailResponse>("update_card_tags", {
      payload: params,
      ...databaseContextArgs(context),
    }),
    "更新卡片标签"
  );
}

export function updateCardTop(
  params: { id: number; isTop: boolean },
  context?: ContentWriteContext
) {
  return withCardTimeout(
    trackedInvoke<CardDetailResponse>("update_card_top", {
      payload: params,
      ...databaseContextArgs(context),
    }),
    "更新卡片置顶状态"
  );
}

export function updateCardLinks(params: { id: number; links: number[] }) {
  return withCardTimeout(
    trackedInvoke<CardDetailResponse>("update_card_links", {
      payload: params,
    }),
    "更新卡片关联"
  );
}

export function addContentLink(
  fromContentId: number,
  toContentId: number,
  context: ContentWriteContext
) {
  return trackedInvoke<boolean>("add_content_link", {
    payload: { fromContentId, toContentId },
    ...databaseContextArgs(context),
  });
}

export function removeContentLink(
  fromContentId: number,
  toContentId: number,
  context: ContentWriteContext
) {
  return trackedInvoke<boolean>("remove_content_link", {
    payload: { fromContentId, toContentId },
    ...databaseContextArgs(context),
  });
}

export function entityContextGet(kind: string, id: number) {
  return trackedInvoke<EntityContext>("entity_context_get", { kind, id });
}

export function entityContextResolveEntities(refs: Array<{ kind: string; id: number }>) {
  return trackedInvoke<Array<ContextEntity | null>>("entity_context_resolve_entities", {
    payload: { refs },
  });
}

export function entityRefsPending(limit: number) {
  return trackedInvoke<PendingRefBatch>("entity_refs_pending", { limit });
}

export function entityRefsApply(payload: {
  database: string;
  generation: string;
  applied: Array<{
    contentId: number;
    updateTime: number;
    refs: Array<{
      dstKind: string;
      dstId: number;
      dstContentId: number | null;
      snippetBefore: string;
      snippetLabel: string;
      snippetAfter: string;
      srcBlock: number;
    }>;
  }>;
  removed: number[];
}) {
  return trackedInvoke<void>("entity_refs_apply", { payload });
}

export function deleteCard(id: number, context?: ContentWriteContext) {
  return withCardTimeout(
    trackedInvoke<number>("delete_card", { id, ...databaseContextArgs(context) }),
    "删除卡片"
  );
}

export async function createContent(
  params: {
    content: unknown[];
    count?: number;
    contracts?: ContentContractDictionary;
  },
  context?: ContentWriteContext
) {
  const document = await prepareCreatedContent(params.content, params.contracts, context);
  return trackedInvoke<number>("create_content", {
    payload: { ...params, ...document, count: mobileContentMetrics.count(document.content) },
  });
}

export function diaryListEntries(payload?: DiaryListPayload) {
  const call = payload
    ? trackedInvoke<RawDiaryEntry[]>("diary_list_entries", { payload })
    : trackedInvoke<RawDiaryEntry[]>("diary_list_entries");
  return call.then(rows => rows.map(normalizeDiaryEntry));
}

export async function diaryUpsertEntry(payload: DiaryUpsertPayload) {
  const context = await captureContentWriteContext();
  const document = await prepareCreatedContent(payload.content, payload.contracts);
  const prepared = { ...payload };
  let previous: DiaryEntry | null | undefined;
  for (const field of ["weather", "mood"] as const) {
    const value = payload[field];
    if (
      value &&
      typeof value === "object" &&
      "type" in value &&
      value.type === "image" &&
      mediaSourceLocation(value) &&
      "value" in value &&
      typeof value.value === "string"
    ) {
      const { isTransientContentUrl } = await import("@tau/collaboration");
      if (isTransientContentUrl(value.value) && previous === undefined) {
        previous = await diaryGetEntry({ type: payload.type, date: payload.date }, context);
        assertContentWriteContext(context);
      }
      prepared[field] = {
        ...value,
        value: await prepareLibraryResource(
          context,
          undefined,
          value.value,
          "",
          false,
          reference =>
            previous?.date === payload.date &&
            previous.type === payload.type &&
            previous[field]?.type === "image" &&
            previous[field]?.value === reference
        ),
      };
    }
  }
  assertContentWriteContext(context);
  return trackedInvoke<RawDiaryEntry>("diary_upsert_entry", {
    payload: { ...prepared, ...document, wordCount: mobileContentMetrics.count(document.content) },
  }).then(normalizeDiaryEntry);
}

export function diaryGetEntry(
  payload: { type: DiaryEntry["type"]; date: string },
  context?: ContentWriteContext
) {
  return trackedInvoke<RawDiaryEntry | null>("diary_get_entry", {
    payload,
    ...databaseContextArgs(context),
  }).then(raw => (raw ? normalizeDiaryEntry(raw) : null));
}

export async function diaryAppendSegment(
  payload: DiaryAppendPayload,
  context?: ContentWriteContext
): Promise<DiaryAppendResponse> {
  const document = await prepareCreatedContent(payload.content, payload.contracts, context);
  const result = await trackedInvoke<Omit<DiaryAppendResponse, "entry"> & { entry: RawDiaryEntry }>(
    "diary_append_segment",
    {
      payload: { ...payload, ...document, wordCount: mobileContentMetrics.count(document.content) },
    }
  );
  return { ...result, entry: normalizeDiaryEntry(result.entry) };
}

/** 删除日记片段；返回 null 表示该日记已无片段、后端连空壳 entry 一起删掉了 */
export function diaryDeleteSegment(
  diaryId: number,
  segmentId: number,
  context?: ContentWriteContext
) {
  return trackedInvoke<RawDiaryEntry | null>("diary_delete_segment", {
    payload: { diaryId, segmentId },
    ...databaseContextArgs(context),
  }).then(raw => (raw ? normalizeDiaryEntry(raw) : null));
}

export function diaryGetTagSettings(context?: ContentWriteContext) {
  return trackedInvoke<DiaryTagSetting[]>("diary_get_tag_settings", databaseContextArgs(context));
}

export function diaryUpsertTagSetting(
  payload: { name: string; color: string },
  context?: ContentWriteContext
) {
  return trackedInvoke<DiaryTagSetting[]>("diary_upsert_tag_setting", {
    payload,
    ...databaseContextArgs(context),
  });
}

export function diaryRenameTagSetting(payload: { name: string; newName: string }) {
  return trackedInvoke<DiaryTagSetting[]>("diary_rename_tag_setting", { payload });
}

export function diaryDeleteTagSetting(name: string, context?: ContentWriteContext) {
  return trackedInvoke<DiaryTagSetting[]>("diary_delete_tag_setting", {
    payload: { name },
    ...databaseContextArgs(context),
  });
}

// 标签按片段更新（产品设计：标签与具体 segment 绑定，一天多条日记互不影响）
export function diaryUpdateTags(
  payload: { segmentId: number; tags: string[] },
  context?: ContentWriteContext
) {
  return trackedInvoke<RawDiaryEntry>("diary_update_tags", {
    payload,
    ...databaseContextArgs(context),
  }).then(normalizeDiaryEntry);
}

export function todoListGroups() {
  return trackedInvoke<TodoGroup[]>("todo_list_groups");
}

export function todoAssistantGroups(context: ContentWriteContext, includeArchived = true) {
  return trackedInvoke<TodoGroup[]>("todo_list_groups", {
    includeArchived,
    ...databaseContextArgs(context),
  });
}

export function todoGetSystemGroups() {
  return trackedInvoke<TodoGroup[]>("todo_get_system_groups");
}

export function todoCreateGroup(payload: CreateTodoGroupPayload) {
  return trackedInvoke<TodoGroup>("todo_create_group", { payload });
}

export function todoUpdateGroup(payload: UpdateTodoGroupPayload) {
  return trackedInvoke<TodoGroup>("todo_update_group", { payload });
}

export function todoArchiveGroup(payload: ArchiveTodoGroupPayload) {
  return trackedInvoke<number>("todo_archive_group", { payload });
}

export interface GroupDeletePreview {
  title: string;
  count: number;
  revision: string;
}

export function todoAssistantGroupPreview(
  id: number,
  context: ContentWriteContext,
  calendar: boolean
) {
  return trackedInvoke<GroupDeletePreview>("todo_assistant_group_preview", {
    id,
    calendar,
    ...databaseContextArgs(context),
  });
}

export function todoDeleteGroup(
  id: number,
  expectedRevision: string,
  context: ContentWriteContext
) {
  return trackedInvoke<number>("todo_delete_group", {
    payload: { id },
    expectedRevision,
    ...databaseContextArgs(context),
  });
}

export interface NativeTaskUndo {
  entityId: number;
  expectedRevision: string;
  before: {
    type:
      | "delete_created_todo"
      | "restore_todo"
      | "restore_completion"
      | "restore_doc_task"
      | "delete_created_event"
      | "restore_event"
      | "restore_todo_group"
      | "delete_created_group"
      | "delete_created_calendar"
      | "restore_calendar"
      | "detach_note";
    reminders?: number[];
  };
}

type DirectoryChange = {
  id?: number;
  expectedRevision?: number;
  title?: string;
  color?: string;
  archived?: boolean;
  visible?: boolean;
};
type AssistantChanges = {
  createTodo: {
    payload: CreateTodoItemPayload & { descriptionCount: number };
    recurrence?: CreateTodoRecurrencePayload;
    reminders?: number[];
  };
  updateTodo: { payload: UpdateTodoItemPayload; expectedRevision: number; reminders?: number[] };
  complete: { id: number; expectedRevision: number; completed: boolean };
  toggleDoc: { id: number; taskId: string; checked: boolean };
  deleteTodo: { id: number; expectedRevision: number; cascade: boolean };
  createEvent: { payload: CreateCalendarEventInput; reminders?: number[] };
  updateEvent: {
    payload: UpdateCalendarEventInput & { expectedUpdateTime: number };
    reminders?: number[];
  };
  deleteEvent: { id: number; expectedRevision: number };
  saveGroup: DirectoryChange;
  saveCalendar: DirectoryChange;
  deleteCalendar: { id: number; expectedRevision: string };
  attachNote: { payload: Parameters<typeof todoNoteLinkAdd>[0] };
  detachNote: { id: number; ownerId: number; contentId: number };
  undo: { undo: NativeTaskUndo; checkOnly: boolean };
};
type AssistantValues = {
  createTodo: { item: TodoItem; reminders: number[] };
  updateTodo: { item: TodoItem; reminders: number[] };
  complete: TodoItem;
  toggleDoc: boolean;
  createEvent: { event: CalendarEvent; reminders: number[] };
  updateEvent: { event: CalendarEvent; reminders: number[] };
  saveGroup: TodoGroup;
  saveCalendar: Calendar;
  attachNote: MobileNoteLink;
};

export function todoAssistantChange<K extends keyof AssistantChanges>(
  action: K,
  fields: AssistantChanges[K],
  context: ContentWriteContext
) {
  return trackedInvoke<
    K extends keyof AssistantValues ? { value: AssistantValues[K]; undo: NativeTaskUndo } : null
  >("todo_assistant_change", {
    change: { action, ...fields },
    timeZone: localTimeZone(),
    ...databaseContextArgs(context),
  });
}

export function todoConvertEventToTodo(
  payload: {
    eventId: number;
    groupId: number;
    priority?: TodoPriority;
  },
  context: ContentWriteContext
) {
  return trackedInvoke<{ item: TodoItem; event: CalendarEvent }>("todo_convert_event_to_todo", {
    payload,
    timeZone: localTimeZone(),
    ...databaseContextArgs(context),
  });
}

export function todoUnlinkSchedule(eventId: number, context: ContentWriteContext) {
  return trackedInvoke<CalendarEvent>("todo_unlink_schedule", {
    payload: { eventId },
    timeZone: localTimeZone(),
    ...databaseContextArgs(context),
  });
}

export function todoGetAssistantStates(ids: number[], context?: ContentWriteContext) {
  return trackedInvoke<
    Record<
      string,
      {
        segments: Array<{
          seriesId: string;
          effectiveDate: string;
          rule: Record<string, unknown> | null;
        }>;
        occurrenceState: Record<
          string,
          { completedAt?: number | null; skipped?: boolean; scheduledAt?: string | null }
        >;
      }
    >
  >("todo_get_assistant_states", {
    ids,
    timeZone: localTimeZone(),
    ...databaseContextArgs(context),
  });
}

export function todoSetAssistantRecurrence(
  payload: {
    todoId: number;
    expectedRevision: number;
    effectiveDate: string;
    rule: CreateTodoRecurrencePayload | null;
  },
  context: ContentWriteContext
) {
  return trackedInvoke<{ revision: number }>("todo_set_assistant_recurrence", {
    payload,
    timeZone: localTimeZone(),
    ...databaseContextArgs(context),
  });
}

export interface OccurrenceBefore {
  seriesId: string;
  occurrenceDate: string;
  beforeState: Record<string, unknown> | null;
}

export function todoUpdateOccurrenceOverride(
  payload: {
    todoId: number;
    expectedRevision: number;
    occurrenceDate: string;
    action: "skip" | "restore" | "reschedule" | "patch" | "undo";
    scheduledAt?: string | null;
    completed?: boolean;
    skipped?: boolean;
    seriesId?: string;
    beforeState?: Record<string, unknown> | null;
  },
  context: ContentWriteContext
) {
  return trackedInvoke<{
    todoId: number;
    seriesId: string;
    occurrenceDate: string;
    revision: number;
    before: OccurrenceBefore;
    state: { completedAt?: number | null; skipped?: boolean; scheduledAt?: string | null } | null;
  }>("todo_update_occurrence_override", {
    payload,
    timeZone: localTimeZone(),
    ...databaseContextArgs(context),
  });
}

export function todoReorderGroups(payload: ReorderTodoGroupsPayload) {
  return trackedInvoke<number>("todo_reorder_groups", { payload });
}

export function todoGetGroupStats() {
  return trackedInvoke<TodoGroupStats[]>("todo_get_group_stats");
}

export function todoGetSystemGroupStats() {
  return trackedInvoke<TodoGroupStats[]>("todo_get_system_group_stats");
}

export function todoListItems(payload: ListTodoItemsPayload) {
  return trackedInvoke<TodoItem[]>("todo_list_items", { payload }).then(withAssistantItems);
}

export function todoListItemsByType(payload: ListTodoItemsByTypePayload) {
  return trackedInvoke<TodoItem[]>("todo_list_items_by_type", { payload }).then(withAssistantItems);
}

export async function todoGetItemById(
  id: number,
  context?: ContentWriteContext
): Promise<TodoItem | null> {
  const item = await trackedInvoke<TodoItem | null>("todo_get_item_by_id", {
    payload: { id },
    ...databaseContextArgs(context),
  });
  if (!item) return null;
  const [enriched] = await withAssistantItems([item], context);
  return enriched ?? item;
}

async function withAssistantItems(
  items: TodoItem[],
  context?: ContentWriteContext
): Promise<TodoItem[]> {
  const ids = items.filter(item => item.recurrence).map(item => item.id);
  const states: Record<string, Pick<TodoRecurrence, "segments" | "occurrenceState">> = {};
  for (let offset = 0; offset < ids.length; offset += 500)
    Object.assign(
      states,
      await trackedInvoke<typeof states>("todo_get_assistant_states", {
        ids: ids.slice(offset, offset + 500),
        timeZone: localTimeZone(),
        ...databaseContextArgs(context),
      })
    );
  return items.map(item =>
    item.recurrence
      ? { ...item, recurrence: { ...item.recurrence, ...states[String(item.id)] } }
      : item
  );
}

export async function todoCreateItem(payload: CreateTodoItemPayload) {
  const { activeDatabase: databaseName } = await listDatabases();
  const { description, ...input } = payload;
  const document = description?.trim()
    ? await prepareCreatedContent([
        { type: "paragraph", children: [{ type: "formatted", text: description }] },
      ])
    : undefined;
  return trackedInvoke<TodoItem>("todo_create_item", {
    databaseName,
    payload: {
      ...input,
      descriptionContent: document?.content,
      contracts: document?.contracts,
      descriptionCount: countTextWords(description ?? ""),
    },
    timeZone: localTimeZone(),
  });
}

export async function todoCreateItemRelative(payload: CreateTodoItemRelativePayload) {
  const { activeDatabase: databaseName } = await listDatabases();
  const { description, ...input } = payload;
  const document = description?.trim()
    ? await prepareCreatedContent([
        { type: "paragraph", children: [{ type: "formatted", text: description }] },
      ])
    : undefined;
  return trackedInvoke<TodoItem>("todo_create_item_relative", {
    databaseName,
    payload: {
      ...input,
      descriptionContent: document?.content,
      contracts: document?.contracts,
      descriptionCount: countTextWords(description ?? ""),
    },
    timeZone: localTimeZone(),
  });
}

export function todoUpdateItem(payload: UpdateTodoItemPayload) {
  return trackedInvoke<TodoItem>("todo_update_item", {
    payload,
    timeZone: localTimeZone(),
  });
}

export async function todoBatchContext() {
  const databaseName = activeDatabase();
  const replacement = databaseReplacementState(databaseName);
  if (!databaseName || replacement.active) throw new Error("DATABASE_REPLACED");
  const generation = await databaseGeneration(databaseName);
  if (databaseReplacementState(databaseName).version !== replacement.version)
    throw new Error("DATABASE_REPLACED");
  return { databaseName, generation };
}

export async function todoBatchUpdateItems(
  payload: TodoBatchUpdatePayload,
  context?: { databaseName: string; generation: string }
) {
  const scope = context ?? (await todoBatchContext());
  return trackedInvoke<TodoBatchUpdateResult>("todo_batch_update_items", {
    payload,
    databaseName: scope.databaseName,
    expectedGeneration: scope.generation,
    timeZone: localTimeZone(),
  });
}

export interface MobileNoteLink {
  id: number;
  ownerId: number;
  contentId: number;
  title?: string | null;
  type?: string | null;
  sortIndex: number;
  createTime: number;
  updateTime: number;
}

export interface MobileDocTaskItem {
  contentId: number;
  taskId: string;
  title: string;
  checked: boolean;
  sourceKind: string;
  sourceId: string;
  sourceTitle: string;
}

export function todoNoteLinkList(todoId: number) {
  return trackedInvoke<MobileNoteLink[]>("todo_note_link_list", { todoId });
}

export function todoNoteLinkAdd(payload: {
  ownerId: number;
  contentId: number;
  title?: string | null;
  type?: string | null;
}) {
  return trackedInvoke<MobileNoteLink>("todo_note_link_add", { payload });
}

export function todoNoteLinkRemove(linkId: number) {
  return trackedInvoke<number>("todo_note_link_remove", { linkId });
}

export function calendarNoteLinkList(eventId: number) {
  return trackedInvoke<MobileNoteLink[]>("calendar_note_link_list", { eventId });
}

export function calendarNoteLinkAdd(payload: {
  ownerId: number;
  contentId: number;
  title?: string | null;
  type?: string | null;
}) {
  return trackedInvoke<MobileNoteLink>("calendar_note_link_add", { payload });
}

export function calendarNoteLinkRemove(linkId: number) {
  return trackedInvoke<number>("calendar_note_link_remove", { linkId });
}

export function docTasksList() {
  return trackedInvoke<MobileDocTaskItem[]>("doc_tasks_list");
}

export function docTasksToggle(contentId: number, taskId: string, checked: boolean) {
  return trackedInvoke<boolean>("doc_tasks_toggle", { contentId, taskId, checked });
}

export function docTasksPromote(contentId: number, taskId: string, groupId?: number | null) {
  return trackedInvoke<number>("doc_tasks_promote", {
    contentId,
    taskId,
    groupId: groupId ?? null,
    timeZone: localTimeZone(),
  });
}

export function docTasksExcludeDocument(contentId: number) {
  return trackedInvoke<void>("doc_tasks_exclude_document", { contentId });
}

export function todoToggleCompleteCascade(payload: ToggleTodoCompletePayload) {
  return trackedInvoke<number>("todo_toggle_complete_cascade", { payload });
}

export function todoMoveAndReorder(payload: MoveAndReorderTodoItemPayload) {
  return trackedInvoke<TodoItem>("todo_move_and_reorder", { payload });
}

export function todoArchiveItem(id: number, isArchived: boolean) {
  return trackedInvoke<number>("todo_archive_item", {
    payload: { id, isArchived },
    timeZone: localTimeZone(),
  });
}

export function todoDeleteItem(id: number) {
  return trackedInvoke<number>("todo_delete_item", { payload: { id } });
}

export function todoDeleteItemCascade(id: number) {
  return trackedInvoke<number>("todo_delete_item_cascade", { payload: { id } });
}

export function todoGetRecurrenceByItem(todoItemId: number) {
  return trackedInvoke<TodoRecurrence | null>("todo_get_recurrence_by_item", {
    payload: { todoItemId },
  }).then(withAssistantRecurrence);
}

async function withAssistantRecurrence(
  value: TodoRecurrence | null
): Promise<TodoRecurrence | null> {
  if (!value) return null;
  const states = await trackedInvoke<
    Record<string, Pick<TodoRecurrence, "segments" | "occurrenceState">>
  >("todo_get_assistant_states", { ids: [value.todoItemId], timeZone: localTimeZone() });
  return { ...value, ...states[String(value.todoItemId)] };
}

export function todoCreateRecurrence(payload: CreateTodoRecurrencePayload) {
  return trackedInvoke<TodoRecurrence>("todo_create_recurrence", {
    payload,
    timeZone: localTimeZone(),
  });
}

export function todoUpdateRecurrence(payload: UpdateTodoRecurrencePayload) {
  return trackedInvoke<TodoRecurrence>("todo_update_recurrence", {
    payload,
    timeZone: localTimeZone(),
  });
}

export function todoDeleteRecurrence(id: number) {
  return trackedInvoke<number>("todo_delete_recurrence", {
    payload: { id },
    timeZone: localTimeZone(),
  });
}

export function todoDeleteRecurrenceByItem(todoItemId: number) {
  return trackedInvoke<number>("todo_delete_recurrence_by_item", {
    payload: { todoItemId },
    timeZone: localTimeZone(),
  });
}

export function todoCompleteRecurrence(recurrenceId: number, scheduledDate: number) {
  return trackedInvoke<TodoRecurrenceCompletion>("todo_complete_recurrence", {
    payload: { recurrenceId, scheduledDate },
    timeZone: localTimeZone(),
  });
}

export function todoUncompleteRecurrence(recurrenceId: number, scheduledDate: number) {
  return trackedInvoke<number>("todo_uncomplete_recurrence", {
    payload: { recurrenceId, scheduledDate },
    timeZone: localTimeZone(),
  });
}

export function todoSkipRecurrence(recurrenceId: number, scheduledDate: number) {
  return trackedInvoke<TodoRecurrenceCompletion>("todo_skip_recurrence", {
    payload: { recurrenceId, scheduledDate },
    timeZone: localTimeZone(),
  });
}

export async function todoGetRecurrenceDays(
  ids: number[],
  startDate: number,
  endDate: number,
  timeZone = localTimeZone()
) {
  const result: Record<number, TodoRecurrenceDay[]> = {};
  for (let offset = 0; offset < ids.length; offset += 1000) {
    Object.assign(
      result,
      await trackedInvoke<typeof result>("todo_get_recurrence_days", {
        payload: { ids: ids.slice(offset, offset + 1000), startDate, endDate },
        timeZone,
      })
    );
  }
  return result;
}

/* ── 番茄专注 ── */

function pomodoroContextArgs(context?: ContentWriteContext, sessionId?: number) {
  if (!context) return {};
  assertContentWriteContext(context);
  return { context: { database: context.database, generation: context.generation, sessionId } };
}

export function pomodoroListPresets(context?: ContentWriteContext) {
  return trackedInvoke<PomodoroPreset[]>("pomodoro_list_presets", pomodoroContextArgs(context));
}

export function pomodoroCreatePreset(
  payload: {
    name: string;
    mode: PomodoroMode;
    durationMin?: number;
  } & Partial<PomodoroCycleSettings>,
  context?: ContentWriteContext
) {
  return trackedInvoke<PomodoroPreset>("pomodoro_create_preset", {
    payload,
    ...pomodoroContextArgs(context),
  });
}

export function pomodoroUpdatePreset(
  payload: {
    id: number;
    name?: string;
    mode?: PomodoroMode;
    durationMin?: number;
  } & Partial<PomodoroCycleSettings>,
  context?: ContentWriteContext
) {
  return trackedInvoke<PomodoroPreset>("pomodoro_update_preset", {
    payload,
    ...pomodoroContextArgs(context),
  });
}

export function pomodoroArchivePreset(
  id: number,
  archived: boolean,
  context?: ContentWriteContext
) {
  return trackedInvoke<number>("pomodoro_archive_preset", {
    payload: { id, archived },
    ...pomodoroContextArgs(context),
  });
}

export function pomodoroReorderPresets(orderedIds: number[]) {
  return trackedInvoke<number>("pomodoro_reorder_presets", { payload: { orderedIds } });
}

export function pomodoroDeletePreset(id: number, context?: ContentWriteContext) {
  return trackedInvoke<number>("pomodoro_delete_preset", {
    payload: { id },
    ...pomodoroContextArgs(context),
  });
}

export interface PomodoroLiveSnapshot {
  sessionId: number;
  owner: string;
  presetName: string;
  boundTitle?: string;
  status: "running" | "paused" | "waiting";
  mode: "countdown" | "countup";
  phase: "focus" | "break" | "long-break";
  waitingNext?: "focus" | "break" | "long-break";
  round?: number;
  rounds?: number;
  elapsedMs: number;
  remainMs?: number;
  targetAt?: number;
  syncedAt: number;
}

/** 读取活动会话，到点的单次专注和循环阶段都会先结算 */
export function pomodoroGetActiveSession(context?: ContentWriteContext) {
  return trackedInvoke<PomodoroSession | null>("pomodoro_get_active_session", {
    ...pomodoroContextArgs(context),
    timeZone: localTimeZone(),
  });
}

/** 读取进行中番茄的实时横幅快照（含预设名与系统计时器基准时刻） */
export function pomodoroGetLiveSnapshot() {
  return trackedInvoke<PomodoroLiveSnapshot | null>("pomodoro_get_live_snapshot", {
    timeZone: localTimeZone(),
  });
}

export async function pomodoroStartSession(
  presetId: number,
  expectedMs?: number,
  target?: PomodoroBindTarget | null,
  context?: ContentWriteContext
) {
  const scope = context ?? (await captureContentWriteContext());
  assertContentWriteContext(scope);
  return trackedInvoke<PomodoroSession>("pomodoro_start_session", {
    timeZone: localTimeZone(),
    payload: {
      presetId,
      expectedMs: expectedMs ?? null,
      target: target ?? null,
      expectedGeneration: scope.generation,
      expectedDatabaseName: scope.database,
    },
  });
}

export async function pomodoroUpdateBinding(
  target: PomodoroBindTarget | null,
  context?: ContentWriteContext
) {
  const scope = context ?? (await captureContentWriteContext());
  assertContentWriteContext(scope);
  return trackedInvoke<PomodoroSession | null>("pomodoro_update_binding", {
    payload: { target, expectedGeneration: scope.generation, expectedDatabaseName: scope.database },
    timeZone: localTimeZone(),
  });
}

export function pomodoroPauseSession(context?: ContentWriteContext, sessionId?: number) {
  return trackedInvoke<PomodoroSession | null>("pomodoro_pause_session", {
    ...pomodoroContextArgs(context, sessionId),
    timeZone: localTimeZone(),
  });
}

/** 跳过休息：普通休息进下一轮专注，长休息直接收组（返回 null） */
export function pomodoroSkipBreak(context?: ContentWriteContext, sessionId?: number) {
  return trackedInvoke<PomodoroSession | null>("pomodoro_skip_break", {
    ...pomodoroContextArgs(context, sessionId),
    timeZone: localTimeZone(),
  });
}

/** 停住等确认时继续下一阶段 */
export function pomodoroAdvancePhase(context?: ContentWriteContext, sessionId?: number) {
  return trackedInvoke<PomodoroSession | null>("pomodoro_advance_phase", {
    ...pomodoroContextArgs(context, sessionId),
    timeZone: localTimeZone(),
  });
}

export function pomodoroResumeSession(context?: ContentWriteContext, sessionId?: number) {
  return trackedInvoke<PomodoroSession | null>("pomodoro_resume_session", {
    ...pomodoroContextArgs(context, sessionId),
    timeZone: localTimeZone(),
  });
}

export function pomodoroStopSession(
  asComplete = true,
  context?: ContentWriteContext,
  sessionId?: number,
  snapshot?: Pick<PomodoroSession, "createTime" | "id" | "updateTime">
) {
  return trackedInvoke<PomodoroSession | null>("pomodoro_stop_session", {
    ...pomodoroContextArgs(context, sessionId),
    payload: {
      asComplete,
      check: snapshot && {
        run: snapshot.createTime,
        phaseId: snapshot.id,
        updated: snapshot.updateTime,
      },
    },
    timeZone: localTimeZone(),
  });
}

export function pomodoroListSessions(payload: ListPomodoroSessionsPayload = {}) {
  return trackedInvoke<PomodoroSession[]>("pomodoro_list_sessions", { payload });
}

export function pomodoroListNotes(payload: PomodoroNoteRequest) {
  return trackedInvoke<PomodoroNotePage>("pomodoro_list_notes", { payload });
}

export function pomodoroUpdateSession(sessionId: number, focusMs: number) {
  return trackedInvoke<PomodoroSession>("pomodoro_update_session", {
    payload: { sessionId, focusMs },
    timeZone: localTimeZone(),
  });
}

export function pomodoroDeleteSession(sessionId: number) {
  return trackedInvoke<number>("pomodoro_delete_session", { payload: { sessionId } });
}

/** 今日汇总；时间边界由前端算（本地时区当天零点~23:59:59.999），后端无时区依赖 */
export function pomodoroSummaryToday(start: number, end: number) {
  return trackedInvoke<PomodoroSummary>("pomodoro_summary_today", { payload: { start, end } });
}

export function pomodoroSummaryTotal() {
  return trackedInvoke<PomodoroSummary>("pomodoro_summary_total");
}

/** 按日聚合（用于周条形图）；day_starts 为各天本地零点毫秒 */
export function pomodoroSummaryDaily(dayStarts: number[]) {
  return trackedInvoke<PomodoroDailySummary[]>("pomodoro_summary_daily", {
    payload: { dayStarts },
  });
}

export function pomodoroSummaryByTarget(target: PomodoroBindTarget) {
  return trackedInvoke<PomodoroSummary>("pomodoro_summary_by_target", {
    payload: { target },
  });
}

/** provider 为空时检查当前同步服务；传入服务 id 只探测该服务，不改动当前选择 */
export function savePluginProviderConfig(
  database: string,
  target: "sync" | "upload" | "asr" | "video" | "audio",
  pluginId: string,
  config: import("@tau/plugins").JsonValue
) {
  return trackedInvoke<SettingCompat>("plugin_provider_save", {
    database,
    target,
    pluginId,
    config,
  });
}
export function selectPluginProvider(
  database: string,
  target: "sync" | "upload" | "asr",
  pluginId: string,
  expectedConfig: import("@tau/plugins").JsonValue
) {
  return trackedInvoke<SettingCompat>("plugin_provider_select", {
    database,
    target,
    pluginId,
    expectedConfig,
  });
}

export function mutatePluginTts(database: string, mutation: import("../types").PluginTtsMutation) {
  return trackedInvoke<SettingCompat>("plugin_tts_mutate", { database, mutation });
}

export function mutateAiSettings(mutation: import("../types").AiSettingsMutation) {
  return trackedInvoke<import("../types").AiSettingsSnapshot>("ai_settings_mutate", { mutation });
}

export interface AiSqlQueryInput {
  sql: string;
  params?: Record<string, string | number | boolean | null> | (string | number | boolean | null)[];
  maxRows?: number;
  timeoutMs?: number;
}

/** 只读 SQL（AI 工具 sql_query）；错误串为 `CODE: message|hint` */
export function aiSqlQuery(database: string, input: AiSqlQueryInput) {
  return trackedInvoke<{
    columns: { name: string; declaredType?: string }[];
    rows: Record<string, unknown>[];
    rowCount: number;
    returnedRowCount: number;
    truncated: boolean;
    durationMs: number;
  }>("ai_sql_query", { database, input });
}

export function syncCheckVersions(provider?: string) {
  return withTimeout(
    trackedInvoke<SyncVersionResponse>("sync_check_versions", provider ? { provider } : undefined),
    SYNC_CHECK_TIMEOUT_MS,
    `SYNC_CHECK_FAILED:同步状态刷新超时（${Math.floor(
      SYNC_CHECK_TIMEOUT_MS / 1000
    )} 秒），请检查网络、Endpoint 或 URL 风格`
  );
}

export function syncUploadDatabase(onProgress?: (progress: SyncProgress) => void) {
  return runDatabaseSync("sync_upload_database", onProgress);
}

export function syncDownloadDatabase(onProgress?: (progress: SyncProgress) => void) {
  return replaceLocalLibrary(activeDatabase(), () =>
    runDatabaseSync("sync_download_database", onProgress)
  );
}

async function runDatabaseSync(
  command: "sync_upload_database" | "sync_download_database",
  onProgress?: (progress: SyncProgress) => void
) {
  const channel = new Channel<SyncProgress>();
  channel.onmessage = progress => onProgress?.(progress);
  try {
    return await trackedInvoke<SyncActionResponse>(
      command,
      { onProgress: channel },
      command === "sync_download_database"
    );
  } finally {
    channel.onmessage = () => undefined;
  }
}

export function resourceSyncRefresh() {
  return trackedInvoke<ResourceSyncStatusFile | null>("resource_sync_refresh");
}

export interface ExportShareFilePayload {
  fileName: string;
  mimeType: "text/markdown" | "text/plain" | "image/png" | "application/zip";
  title?: string;
  text?: string;
  base64Data?: string;
}

export interface ExportSaveImagePayload {
  fileName: string;
  base64Data: string;
}

export interface ExportSaveImageResult {
  mode: "saved" | "shared";
  location?: string;
}

export function exportShareFile(payload: ExportShareFilePayload) {
  return trackedInvoke<void>("export_share_file", { payload });
}

export function exportSaveImage(payload: ExportSaveImagePayload) {
  return trackedInvoke<ExportSaveImageResult>("export_save_image", { payload });
}

export function resourceSyncStart(options?: import("../types").ResourceSyncStartOptions) {
  return options
    ? trackedInvoke<ResourceSyncActionResponse>("resource_sync_start", { options })
    : trackedInvoke<ResourceSyncActionResponse>("resource_sync_start");
}

export function resourceSyncRetryFailed() {
  return trackedInvoke<ResourceSyncActionResponse>("resource_sync_retry_failed");
}

export function resourceSyncCancel() {
  return trackedInvoke<ResourceSyncActionResponse>("resource_sync_cancel");
}

export function resourceSyncGetProgress() {
  return trackedInvoke<ResourceSyncProgress>("resource_sync_get_progress");
}

export function resourceSyncGetStatus() {
  return trackedInvoke<ResourceSyncStatusFile | null>("resource_sync_get_status");
}

export function resourceSyncScanLocalLarge(thresholdMb?: number) {
  return trackedInvoke<import("../types").LocalLargeScanResult>(
    "resource_sync_scan_local_large",
    thresholdMb !== undefined ? { thresholdMb } : undefined
  );
}

export function resourceSyncPlan(thresholdMb?: number) {
  return trackedInvoke<import("../types").ResourceSyncPlan>(
    "resource_sync_plan",
    thresholdMb !== undefined ? { thresholdMb } : undefined
  );
}

export function resourceSyncDownloadFile(fileName: string) {
  return trackedInvoke<ResourceSyncActionResponse>("resource_sync_download_file", { fileName });
}

export function resourceSyncBlacklistList() {
  return trackedInvoke<import("../types").ResourceSyncBlacklistItem[]>(
    "resource_sync_blacklist_list"
  );
}

export function resourceSyncBlacklistAdd(fileNames: string[]) {
  return trackedInvoke<import("../types").ResourceSyncBlacklistItem[]>(
    "resource_sync_blacklist_add",
    { fileNames }
  );
}

export function resourceSyncBlacklistRemove(fileNames: string[]) {
  return trackedInvoke<import("../types").ResourceSyncBlacklistItem[]>(
    "resource_sync_blacklist_remove",
    { fileNames }
  );
}

export function resourceSyncSkipDownloadsList() {
  return trackedInvoke<import("../types").LocalSkipDownloadItem[]>(
    "resource_sync_skip_downloads_list"
  );
}

export function resourceSyncSkipDownloadsAdd(
  items: Array<{ fileName: string; fileSize?: number | null }>
) {
  return trackedInvoke<import("../types").LocalSkipDownloadItem[]>(
    "resource_sync_skip_downloads_add",
    { items }
  );
}

export function resourceSyncSkipDownloadsRemove(fileNames: string[]) {
  return trackedInvoke<import("../types").LocalSkipDownloadItem[]>(
    "resource_sync_skip_downloads_remove",
    { fileNames }
  );
}

export function resourceSyncInspectFile(fileName: string) {
  return trackedInvoke<import("../types").MissingResourceInfo>("resource_sync_inspect_file", {
    fileName,
  });
}

// PDF 直接发送文件，避免在 WebView 里反复编码大块数据。
type PdfStream = { signal: AbortSignal; progress: (percent: number) => void };
function streamPdf(url: string, content: Blob, stream: PdfStream) {
  stream.signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const request = new XMLHttpRequest();
    const abort = () => request.abort();
    request.open("POST", url);
    request.upload.onprogress = event =>
      stream.progress(Math.floor((event.loaded * 100) / content.size));
    request.onload = () =>
      request.status === 204 ? resolve() : reject(Error("RESOURCE_UPLOAD_FAILED"));
    request.onerror = () => reject(Error("RESOURCE_UPLOAD_FAILED"));
    request.onabort = () => reject(stream.signal.reason);
    request.onloadend = () => stream.signal.removeEventListener("abort", abort);
    stream.signal.addEventListener("abort", abort, { once: true });
    request.send(content);
  });
}
type UploadInput = {
  pdfStream?: PdfStream;
  fileName: string;
  mimeType: string;
  content: Blob;
  database?: string;
  signal?: AbortSignal;
  transferId?: string;
  collaboration?: CollaborationResourceContext;
  whiteboardUpload?: "publication" | "room";
};

export function uploadResource(params: UploadInput) {
  return transferResource(params);
}

export function importMediaOriginal(
  content: File,
  context: ContentWriteContext,
  pdfStream?: PdfStream
) {
  return transferResource(
    {
      fileName: content.name,
      mimeType: content.type,
      content,
      database: context.database,
      pdfStream,
      signal: pdfStream?.signal,
    },
    context
  );
}

export function supplyCaptureOriginal(
  content: File,
  supply: import("./replica-capture-repair").CaptureSupply
) {
  return transferResource(
    { fileName: content.name, mimeType: content.type, content, database: supply.database },
    undefined,
    supply
  );
}

async function transferResource(
  params: UploadInput,
  original?: ContentWriteContext,
  captureRepair?: import("./replica-capture-repair").CaptureSupply
) {
  if (original) assertContentWriteContext(original);
  params.signal?.throwIfAborted();
  const id = await trackedInvoke<string>("resource_upload_begin", {
    fileName: params.fileName,
    mimeType: params.mimeType,
    database: params.database,
    originalGeneration: original?.generation,
    ...(params.whiteboardUpload ? { whiteboardUpload: params.whiteboardUpload } : {}),
    ...(captureRepair ? { captureRepair } : {}),
    ...(params.collaboration ? { collaboration: params.collaboration } : {}),
  });
  try {
    if (params.pdfStream) {
      const url = await trackedInvoke<string>("pdf_upload_url", { id, size: params.content.size });
      await streamPdf(url, params.content, params.pdfStream);
      params.pdfStream.progress(100);
    } else {
      const chunkSize = 256 * 1024;
      for (let offset = 0; offset < params.content.size; offset += chunkSize) {
        params.signal?.throwIfAborted();
        const bytes = new Uint8Array(
          await params.content.slice(offset, offset + chunkSize).arrayBuffer()
        );
        params.signal?.throwIfAborted();
        let binary = "";
        for (let index = 0; index < bytes.length; index += 32768)
          binary += String.fromCharCode(...bytes.subarray(index, index + 32768));
        await trackedInvoke("resource_upload_write", { id, offset, chunk: btoa(binary) });
      }
    }
    params.signal?.throwIfAborted();
    const url = await trackedInvoke<string>("upload_resource", {
      id,
      size: params.content.size,
      transferId: params.transferId,
    });
    params.signal?.throwIfAborted();
    if (original) {
      assertContentWriteContext(original);
      if (!url.startsWith("tau-resource:")) throw new Error("RESOURCE_INVALID");
    }
    return url;
  } finally {
    await trackedInvoke("resource_upload_cancel", { id }).catch(() => undefined);
  }
}

/** 用指定上传服务传一张固定名测试图并回读，不改变当前上传位置 */
export function resourceUploadTest(provider: string) {
  return trackedInvoke<UploadTestResponse>("resource_upload_test", { provider });
}

// 读取 .editor 内资源文件，返回 base64 字符串（Android asset protocol 缺陷 tauri#12364 的替代通道）
export function readResourceBytes(path: string) {
  return trackedInvoke<string>("read_resource_bytes", { path });
}

/** 按当前数据库租约读取 .editor 内图片资源为 base64（供 AI 视觉读图与图片编辑复用） */
export function readImageResource(database: string, path: string, maxBytes?: number) {
  return trackedInvoke<string>("read_image_resource", { database, path, maxBytes });
}

// 读取资源缩略图（后端按需生成并缓存 <stem>_thumb.webp，最长边 640px），列表等小图场景使用
export function readResourceThumb(path: string) {
  return trackedInvoke<string>("read_resource_thumb", { path });
}

export function remoteResourceToLocal(url: string, fileName?: string) {
  if (url.startsWith("tau-resource:")) return resolveLibraryResource(url);
  return trackedInvoke<string>("remote_resource_to_local", {
    url,
    fileName,
  });
}

/* ── 文章 ── */

export function articleList(
  params: { offset?: number; limit?: number; tag?: string; untagged?: boolean } = {}
) {
  return trackedInvoke<ArticleListResponse>("article_list", { payload: params });
}

export function articleListTags() {
  return trackedInvoke<TagListResponse>("article_list_tags");
}

export function articleGet(id: number, context?: ContentWriteContext) {
  return trackedInvoke<ArticleDetail>("article_get", {
    payload: { id },
    ...databaseContextArgs(context),
  });
}

export async function articleCreate(
  params: {
    title: string;
    author?: string;
    content?: unknown[];
    contracts?: ContentContractDictionary;
    count?: number;
    tags?: string[];
  },
  context?: ContentWriteContext
) {
  const document = await prepareCreatedContent(
    params.content ?? [{ type: "paragraph", children: [{ type: "formatted", text: "" }] }],
    params.contracts,
    context
  );
  const article = await trackedInvoke<ArticleDetail>("article_create", {
    payload: { ...params, ...document, count: mobileContentMetrics.count(document.content) },
  });
  requestContentPreparation(document.resourceScope.expectedDatabaseName, article.contentId);
  return article;
}

export async function articleUpdate(
  params: {
    id: number;
    title?: string;
    author?: string;
    tags?: string[];
    bannerBg?: string;
    bannerPosition?: string;
    isTop?: boolean;
  },
  expectedContext?: ContentWriteContext
) {
  const context = expectedContext ?? (await captureContentWriteContext());
  const bannerBg =
    params.bannerBg === undefined
      ? undefined
      : await prepareLibraryResource(context, undefined, params.bannerBg, "bannerBg");
  assertContentWriteContext(context);
  return trackedInvoke<ArticleDetail>("article_update", {
    payload: {
      ...params,
      resourceScope: {
        expectedDatabaseName: context.database,
        expectedGeneration: context.generation,
      },
      ...(bannerBg !== undefined ? { bannerBg } : {}),
    },
    ...databaseContextArgs(context),
  });
}

export function articleDelete(id: number, context?: ContentWriteContext) {
  return trackedInvoke<number>("article_delete", {
    payload: { id },
    ...databaseContextArgs(context),
  });
}

/* ── 项目 ── */

export function projectList(params: { offset?: number; limit?: number } = {}) {
  return trackedInvoke<ProjectListResponse>("project_list", { payload: params });
}

export function projectGet(id: number, context?: ContentWriteContext) {
  return trackedInvoke<Project>("project_get", {
    payload: { id },
    ...databaseContextArgs(context),
  });
}

export function projectItemList(context?: ContentWriteContext) {
  return trackedInvoke<ProjectItem[]>("project_item_list", databaseContextArgs(context));
}

export async function projectCreate(
  params: { title: string; desc?: string },
  context?: ContentWriteContext
) {
  const prepared = await prepareCreatedContent(
    [{ type: "paragraph", children: [{ text: params.desc ?? "" }] }],
    undefined,
    context
  );
  return trackedInvoke<Project>("project_create", {
    payload: {
      ...params,
      descNodes: prepared.content,
      descContracts: prepared.contracts,
      resourceScope: prepared.resourceScope,
    },
  });
}

export async function projectUpdate(
  params: {
    id: number;
    title?: string;
    desc?: string;
    pinned?: boolean;
    archived?: boolean;
  },
  context?: ContentWriteContext
) {
  const prepared =
    params.desc === undefined
      ? undefined
      : await prepareCreatedContent(
          [{ type: "paragraph", children: [{ text: params.desc }] }],
          undefined,
          context
        );
  return trackedInvoke<Project>("project_update", {
    ...databaseContextArgs(context),
    payload: {
      ...params,
      ...(prepared
        ? {
            descNodes: prepared.content,
            descContracts: prepared.contracts,
            resourceScope: prepared.resourceScope,
          }
        : {}),
    },
  });
}

export function projectDelete(id: number, context?: ContentWriteContext) {
  return trackedInvoke<number>("project_delete", {
    payload: { id },
    ...databaseContextArgs(context),
  });
}

export async function projectItemCreate(
  params: {
    projectId: number;
    parentId?: number;
    title: string;
    tags?: string[];
    itemType?: string;
    refType?: string;
    refId?: number;
    content?: unknown[];
    contracts?: ContentContractDictionary;
    count?: number;
  },
  context?: ContentWriteContext
) {
  const document =
    (params.itemType ?? "document") === "document" && !params.refType
      ? await prepareCreatedContent(
          params.content ?? [{ type: "paragraph", children: [{ type: "formatted", text: "" }] }],
          params.contracts,
          context
        )
      : { content: params.content, contracts: params.contracts };
  return trackedInvoke<ProjectItem>("project_item_create", {
    payload: { ...params, ...document, count: mobileContentMetrics.count(document.content ?? []) },
  });
}

export function projectItemUpdate(
  params: { id: number; title?: string; tags?: string[] },
  context?: ContentWriteContext
) {
  return trackedInvoke<number>("project_item_update", {
    payload: params,
    ...databaseContextArgs(context),
  });
}

export function projectItemDelete(id: number) {
  return trackedInvoke<number>("project_item_delete", { payload: { id } });
}

export interface ProjectDocumentMutationResult {
  projectId: number;
  parentId: number;
  documentId: number;
  contentId: number;
  index: number;
  stillMounted: boolean;
  changed?: boolean;
}

export function projectItemLink(
  payload: {
    projectId: number;
    parentId: number;
    sourceType: "card" | "article" | "document";
    sourceId: number;
  },
  context?: ContentWriteContext
) {
  return trackedInvoke<ProjectDocumentMutationResult>("project_item_link", {
    payload,
    ...databaseContextArgs(context),
  });
}

export function projectItemRemoveAt(
  payload: {
    projectId: number;
    parentId: number;
    documentId: number;
  },
  context?: ContentWriteContext
) {
  return trackedInvoke<ProjectDocumentMutationResult>("project_item_remove_at", {
    payload,
    ...databaseContextArgs(context),
  });
}

export function projectItemMove(
  payload: {
    projectId: number;
    parentId: number;
    documentId: number;
    documentTitle: string;
    targetProjectId: number;
    targetDocumentId: number;
    placement: "before" | "after" | "inside";
    targetParentId?: number;
  },
  context?: ContentWriteContext
) {
  return trackedInvoke<ProjectDocumentMutationResult>("project_item_move", {
    payload,
    ...databaseContextArgs(context),
  });
}

/* ── 外部打开的文件 ── */

/** 取走外部应用「用其他应用打开」交给 Tau 的 Markdown；无待处理文件返回 null，取走即删 */
export function takeIncomingFile() {
  return trackedInvoke<IncomingMarkdownFile | null>("incoming_file_take");
}

/** 领取或重投未确认批次；claimId 标识当前消费者，旧消费者不能确认新领取。 */
export function takeIncomingShare(claimId: string) {
  return trackedInvoke<IncomingShareTakeResult>("incoming_share_take", { claimId });
}

/** 将暂存的分享附件写入当前资料库资源目录，返回可直接落库的地址 */
export function commitIncomingShareAttachment(batchId: string, attachmentId: string) {
  return trackedInvoke<CommittedShareAttachment>("incoming_share_commit_attachment", {
    batchId,
    attachmentId,
  });
}

/** 读取暂存分享图片的压缩 data URL，供满血版转交 AI 识图 */
export function readIncomingShareImageDataUrl(batchId: string, attachmentId: string) {
  return trackedInvoke<string>("incoming_share_read_image_data_url", {
    batchId,
    attachmentId,
  });
}

/** 用户保存或取消后确认当前领取，最后一个读取者结束后清理暂存。 */
export function acknowledgeIncomingShare(batchId: string, claimId: string) {
  return trackedInvoke<void>("incoming_share_acknowledge", { batchId, claimId });
}

/** 消费者卸载时退回领取；内容和已提交附件缓存仍可重投。 */
export function releaseIncomingShare(claimId: string) {
  return trackedInvoke<void>("incoming_share_release", { claimId });
}

/* ── 桌面小组件与系统快捷入口 ── */

/** 取出一条待处理的系统快捷入口动作（小组件 / 锁屏微件 / 长按图标 / 快捷磁贴） */
export function takeQuickAction() {
  return trackedInvoke<QuickActionPayload | null>("quick_action_take");
}

/** 将最新只读小组件快照同步到共享目录并刷新系统小组件 */
export function updateWidgetSnapshot(snapshot: WidgetSnapshot, context: ContentWriteContext) {
  assertContentWriteContext(context);
  return trackedInvoke<void>("widget_snapshot_update", {
    snapshot,
    database: context.database,
    generation: context.generation,
  });
}

/* ── 首页汇总统计 ── */

export function getHomeStats() {
  return trackedInvoke<HomeStats>("get_home_stats");
}

/* ── 协作 ── */

export interface CollaborationResourceContext {
  serverUrl: string;
  documentId: string;
}

export async function collabResource<T>(
  context: CollaborationResourceContext,
  action:
    | "prepare"
    | "resolve"
    | "describe"
    | "cached"
    | "localize"
    | "flush"
    | "pending"
    | "release",
  references: string[] = [],
  required = false,
  activeTransferId?: string
): Promise<T> {
  const writeContext =
    action === "prepare" && references.some(reference => reference.startsWith("tau-resource:"))
      ? await captureContentWriteContext()
      : undefined;
  if (writeContext) assertContentWriteContext(writeContext);
  const run = (transferId?: string) =>
    trackedInvoke<T>("collab_resource", {
      payload: {
        transferId,
        ...context,
        action,
        references,
        required,
        ...(writeContext
          ? {
              resourceScope: {
                expectedDatabaseName: writeContext.database,
                expectedGeneration: writeContext.generation,
              },
            }
          : {}),
      },
    });
  const result =
    action === "pending" || action === "release"
      ? await run()
      : activeTransferId
        ? await run(activeTransferId)
        : await withCollaborationTransfer(context.documentId, run);
  if (writeContext) assertContentWriteContext(writeContext);
  return result;
}

export function collabBindContent(params: {
  contentId: number;
  expectedDocumentId: string;
  expectedSourceId: string;
  expectedRevision: string;
  serverUrl: string;
  documentId: string;
  sourceType?: string;
  sourceId?: number;
  sourceTitle?: string;
}) {
  return trackedInvoke<CollaborationBinding>("collab_bind_content", { payload: params });
}

export type CachedContentSession = import("@tau/collaboration").CollaborationSession & {
  sourceVersion?: string;
  close?: { revision: string; confirmed: boolean };
  baselineId: string;
  epoch: number;
  resourcePaths?: Record<string, string>;
  resources?: string[];
};
export type CachedInputDraft = import("@tau/collaboration").ContentInputDraft & { viewId: string };

export interface LocalCachePreparationEntry {
  cacheId: string;
  contentId: number;
  librarySourceId: string;
  documentId: string;
  createdAt: number;
}

export async function readLocalCachePreparationPage(
  context: import("./content-write-context").ContentWriteContext,
  options: { after?: string; limit?: number } = {}
) {
  assertContentWriteContext(context);
  const page = await trackedInvoke<{
    entries: LocalCachePreparationEntry[];
    after: string;
    hasMore: boolean;
  }>("collab_local_cache_preparation_page", {
    payload: {
      expectedDatabaseName: context.database,
      expectedGeneration: context.generation,
      after: options.after ?? "",
      limit: options.limit ?? 4,
    },
  });
  assertContentWriteContext(context);
  return page;
}

export async function readLocalRecoveryPreparationPage(
  context: import("./content-write-context").ContentWriteContext,
  options: { after?: string; limit?: number } = {}
) {
  assertContentWriteContext(context);
  const page = await trackedInvoke<{
    entries: LocalCachePreparationEntry[];
    after: string;
    hasMore: boolean;
  }>("collab_local_recovery_preparation_page", {
    payload: {
      expectedDatabaseName: context.database,
      expectedGeneration: context.generation,
      after: options.after ?? "",
      limit: options.limit ?? 4,
    },
  });
  assertContentWriteContext(context);
  return page;
}
export function collabCacheRecoveryIndex(payload: {
  batchId: string;
  recordId: string;
  source: import("@tau/collaboration").CacheRecoverySource;
}) {
  return trackedInvoke<void>("collab_cache_recovery_index", { payload });
}

export async function confirmPreparedContentCache(
  context: import("./content-write-context").ContentWriteContext,
  detail: ContentDetailResponse,
  receipt: ContentCacheReceipt
) {
  assertContentWriteContext(context);
  if (!detail.documentId || !detail.librarySourceId || !detail.revision || !detail.stateHash)
    throw new Error("CONTENT_STATE_CONFLICT: 缓存前缀缺少已提交的正文状态");
  const confirmed = await trackedInvoke<boolean>("collab_cache_confirm_prepared", {
    payload: {
      expectedDatabaseName: context.database,
      expectedGeneration: context.generation,
      contentId: detail.contentId,
      expectedCreatedAt: detail.createTime,
      expectedSourceId: detail.librarySourceId,
      expectedDocumentId: detail.documentId,
      expectedRevision: detail.revision,
      expectedStateHash: detail.stateHash,
      ...receipt,
    },
  });
  assertContentWriteContext(context);
  return confirmed;
}

export function collabReadCache(documentId: string, options?: { preserveCorrupt?: boolean }) {
  return trackedInvoke<{
    metadata: CachedContentSession;
    state: string;
    updates: string[];
    revision: string;
    inputDrafts: CachedInputDraft[];
    draftRevision?: string;
    pendingDrafts?: boolean;
  } | null>("collab_cache_read", {
    documentId,
    ...(options?.preserveCorrupt ? { preserveCorrupt: true } : {}),
  });
}
/** 活动缓存释放前保存完整原行；提供修订时拒绝越过后到输入。 */
export function collabDiscardCache(
  documentId: string,
  reason: string,
  expectedRevision?: string,
  expectedDraftRevision?: string
) {
  return trackedInvoke<void>("collab_cache_discard", {
    documentId,
    reason,
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
    ...(expectedDraftRevision === undefined ? {} : { expectedDraftRevision }),
  });
}
export function collabRecovery(
  documentId: string,
  action: "read" | "resolve-source" | "confirm-close" | "clear-close" | "release" = "read"
) {
  return trackedInvoke<CachedContentSession | null>("collab_recovery", { documentId, action });
}
export function collabCacheRecoveryRead<T>(payload: Record<string, unknown>) {
  return trackedInvoke<T>("collab_cache_recovery_read", { payload });
}
export function collabAdoptCache(
  write: Parameters<typeof collabWriteCache>[0],
  adoption?: import("@tau/collaboration").CacheRecoveryAdoptionWrite & { recoveredInput: boolean },
  draftRevision?: string
) {
  return trackedInvoke<string>("collab_cache_adopt", {
    payload: { write, adoption, draftRevision },
  });
}
export function collabPromoteCache(
  metadata: CachedContentSession,
  expectedRevision: string,
  draftRevision: string
) {
  return trackedInvoke<string | null>("collab_cache_promote", {
    payload: { metadata, expectedRevision, draftRevision },
  });
}
export function collabWriteCache(
  payload: {
    documentId: string;
    metadata: CachedContentSession;
    resources: string[];
    references: import("@tau/db-schema/content-identities").ContentEntityReference[];
    state: string;
    expectedRevision?: string;
    confirmedDrafts?: CachedInputDraft[];
    replicaBaseline?: string;
    history?: {
      operationId: string;
      checkpoint?: string;
      kind?: "edit" | "undo" | "restore";
      target?: number;
      targetVersion?: string;
      targetOperationId?: string;
      /** 并入的最新记录操作 ID，配合合并后的完整增量 */
      mergeInto?: string;
      strictGroup?: boolean;
      mergedState?: string;
      resourceProofs?: import("./content-history-resources").ScopedHistoryResourceCommit[];
    };
  },
  snapshot = false
) {
  return trackedInvoke<string>(snapshot ? "collab_cache_snapshot" : "collab_cache_append", {
    payload,
  });
}
export function collabLocalHistoryList(documentId: string, before?: number) {
  return trackedInvoke<import("@tau/collaboration").DocumentHistoryEntry[]>(
    "collab_local_history",
    { documentId, before }
  );
}
export function collabLocalHistoryVersion(
  documentId: string,
  sequence: number,
  dependencyOf?: number,
  includeBaseline = false
) {
  return trackedInvoke<import("./content-history-resources").LocalHistoryResourceVersion>(
    "collab_local_history",
    {
      documentId,
      sequence,
      includeBaseline,
      ...(dependencyOf === undefined ? {} : { dependencyOf }),
    }
  );
}
export function collabNodeViews(documentId: string) {
  return trackedInvoke<Record<string, Record<string, unknown>>>("collab_node_views", {
    documentId,
  });
}
export function collabUpdateNodeView(
  documentId: string,
  nodeId: string,
  owner: string,
  patch: Record<string, unknown>
) {
  return trackedInvoke<Record<string, unknown>>("collab_update_node_view", {
    payload: { documentId, nodeId, owner, patch },
  });
}
export function collabListCache() {
  return trackedInvoke<CachedContentSession[]>("collab_cache_list");
}

export function collabGetBinding(contentId: number) {
  return trackedInvoke<CollaborationBinding | null>("collab_get_binding", { contentId });
}

export function collabListBindings() {
  return trackedInvoke<CollaborationBinding[]>("collab_list_bindings");
}

export function collabUnbindContent(
  contentId: number,
  expected?: { documentId: string; sourceId?: string; sourceVersion?: string }
) {
  return trackedInvoke<void>("collab_unbind_content", {
    contentId,
    expectedDocumentId: expected?.documentId,
    expectedSourceId: expected?.sourceId,
    expectedSourceVersion: expected?.sourceVersion,
  });
}

/** 协作投影专用写通道：绑定漂移时服务端侧自动解绑并返回 reason=drift */
export async function collabProjectContent(input: {
  plugin?: {
    token: string;
    database: string;
    pluginId: string;
    taskOperationId?: number;
    taskRestoreId?: number;
    timeZone?: string;
  };
  documentId: string;
  contracts?: ContentContractDictionary;
  expectedRevision?: string;
  expectedDocumentId?: string;
  expectedSourceId?: string;
  expectedSourceVersion?: string;
  expectedCreatedAt?: number;
  contentId: number;
  content: unknown[];
  count: number;
}) {
  const { expectedCreatedAt, ...params } = input;
  const plugin = params.plugin && { ...params.plugin };
  const context = plugin ? undefined : await captureContentWriteContext();
  const version = plugin ? databaseReplacementState(plugin.database).version : undefined;
  const check = () => {
    if (context) assertContentWriteContext(context);
    if (plugin) {
      const state = databaseReplacementState(plugin.database);
      if (state.active || state.version !== version)
        throw new Error("DATABASE_REPLACED: 共享投影资料库已变化");
    }
  };
  if (!params.contracts && (plugin || params.expectedSourceId))
    throw new Error("共享投影缺少正文契约，原会话保留");
  let prepared: {
    content: readonly unknown[];
    contracts: ContentContractDictionary;
    resourceScope?: {
      expectedDatabaseName: string;
      expectedGeneration: string;
      expectedSourceId?: string;
    };
  };
  if (params.contracts) {
    const { prepareLibraryContentResources } = await import("./library-content-resources");
    prepared = await prepareLibraryContentResources(
      params.content as import("@tau/collaboration").ContentNode[],
      params.contracts,
      {
        prepare: (reference, field) =>
          plugin
            ? trackedInvoke<string>("plugin_library_resource", {
                token: plugin.token,
                database: plugin.database,
                pluginId: plugin.pluginId,
                reference,
              })
            : prepareLibraryResource(context!, params.expectedSourceId, reference, field),
        check,
        previous: async () => {
          check();
          if (expectedCreatedAt === undefined)
            throw new Error("CONTENT_SOURCE_CONFLICT: 无法确认共享原文，原会话保留");
          let current: ContentDetailResponse;
          if (plugin) {
            const old = await trackedInvoke<{
              document: ContentDetailResponse;
              binding: string | null;
              addressable?: boolean;
              own: boolean;
              owners: string[];
            } | null>("plugin_data_read", {
              database: plugin.database,
              pluginId: plugin.pluginId,
              token: plugin.token,
              request: { method: "content", ref: `${params.contentId}:${expectedCreatedAt}` },
            });
            if (
              !old ||
              old.binding !== params.documentId ||
              !(old.own || old.addressable || old.owners.length)
            )
              throw new Error("CONTENT_SOURCE_CONFLICT: 共享正文关联已变化，原会话保留");
            current = old.document;
          } else current = await getContentDetail(params.contentId, context);
          check();
          if (current.createTime !== expectedCreatedAt)
            throw new Error("CONTENT_SOURCE_CONFLICT: 共享原文已变化，原会话保留");
          return existingResourceDocument(current, params);
        },
      }
    );
  } else prepared = await prepareCreatedContent(params.content, undefined, context);
  check();
  const payload = {
    ...params,
    ...prepared,
    ...(plugin ? { plugin } : {}),
    ...(context
      ? {
          resourceScope: {
            expectedDatabaseName: context.database,
            expectedGeneration: context.generation,
            expectedSourceId: params.expectedSourceId,
          },
        }
      : {}),
    count: mobileContentMetrics.count(prepared.content),
  };
  const result = await trackedInvoke<{
    projected: boolean;
    changed?: boolean;
    reason?: string;
    revision?: string;
  }>("collab_project_content", {
    payload,
  });
  check();
  if (result.projected && result.changed) publishReminderChange();
  return result;
}

/* ── 闪卡 ── */

export function flashcardListDecks(context?: ContentWriteContext) {
  return trackedInvoke<FlashcardDeck[]>("flashcard_list_decks", context ? { context } : undefined);
}

export function flashcardCreateDeck(
  payload: {
    name: string;
    description?: string;
    coverColor?: string;
    emoji?: string;
    meta?: Record<string, unknown> | null;
  },
  context?: ContentWriteContext
) {
  return trackedInvoke<FlashcardDeck>("flashcard_create_deck", {
    payload,
    ...(context ? { context } : {}),
  });
}

export function flashcardUpdateDeck(
  id: number,
  payload: {
    name?: string;
    description?: string;
    coverColor?: string;
    emoji?: string;
    meta?: unknown;
  }
) {
  return trackedInvoke<FlashcardDeck>("flashcard_update_deck", {
    payload: { id, ...payload },
  });
}

export function flashcardDeleteDeck(id: number) {
  return trackedInvoke<number>("flashcard_delete_deck", { payload: { id } });
}

export function flashcardListCards(
  params: { deckId?: number; deckIds?: number[] },
  context?: ContentWriteContext
) {
  return trackedInvoke<Flashcard[]>("flashcard_list_cards", {
    payload: params,
    ...(context ? { context } : {}),
  });
}

export function flashcardGetCard(id: number, context?: ContentWriteContext) {
  return trackedInvoke<Flashcard | null>("flashcard_get_card", {
    payload: { id },
    ...(context ? { context } : {}),
  });
}

async function prepareFlashcardWrite<
  T extends {
    prompt?: unknown[];
    detail?: unknown[];
    promptContracts?: ContentContractDictionary;
    detailContracts?: ContentContractDictionary;
    data?: Record<string, unknown>;
  },
>(input: T) {
  const context = await captureContentWriteContext();
  const { getMobileFlashcardKit } = await import("./editorKit");
  input = await prepareQuestionResources(input);
  const prepared = { ...input };
  for (const field of ["prompt", "detail"] as const) {
    const content = input[field];
    if (content === undefined) continue;
    const property = field === "prompt" ? "promptContracts" : "detailContracts";
    const document = await prepareCreatedContent(
      content,
      input[property],
      context,
      getMobileFlashcardKit().extensions
    );
    Object.assign(prepared, { [field]: document.content, [property]: document.contracts });
  }
  if (input.data) {
    const data = { ...input.data };
    for (const field of ["answerRich", "explanationRich"] as const) {
      const nodes = data[field];
      if (nodes === undefined) continue;
      if (!Array.isArray(nodes)) throw new Error("闪卡富文本答案不是数组");
      const property = field + "Contracts";
      const document = await prepareCreatedContent(
        nodes,
        data[property] as ContentContractDictionary | undefined,
        context,
        getMobileFlashcardKit().extensions
      );
      Object.assign(data, { [field]: document.content, [property]: document.contracts });
    }
    Object.assign(prepared, { data });
  }
  assertContentWriteContext(context);
  return {
    ...prepared,
    resourceScope: {
      expectedDatabaseName: context.database,
      expectedGeneration: context.generation,
    },
  };
}

export async function flashcardCreateCard(payload: {
  deckId: number;
  type: FlashcardType;
  prompt: unknown[];
  promptContracts?: ContentContractDictionary;
  detail?: unknown[];
  detailContracts?: ContentContractDictionary;
  data: Record<string, unknown>;
  tags?: string[];
  difficulty?: FlashcardDifficulty;
  /** 从内容创建时携带的参考资料（content 类型指向已有 contents 行） */
  references?: Array<{ refType: "content"; contentId: number; title: string }>;
}) {
  const prepared = await prepareFlashcardWrite({ ...payload, detail: payload.detail ?? [] });
  return trackedInvoke<Flashcard>("flashcard_create_card", { payload: prepared });
}

export async function flashcardCreateCards(
  cards: Parameters<typeof flashcardCreateCard>[0][],
  context?: ContentWriteContext
) {
  return trackedInvoke<Flashcard[]>("flashcard_create_cards", {
    cards: await Promise.all(
      cards.map(card => prepareFlashcardWrite({ ...card, detail: card.detail ?? [] }))
    ),
    ...(context ? { context } : {}),
  });
}

export async function flashcardUpdateCard(
  id: number,
  payload: {
    deckId?: number;
    type?: FlashcardType;
    prompt?: unknown[];
    promptContracts?: ContentContractDictionary;
    detail?: unknown[];
    detailContracts?: ContentContractDictionary;
    data?: Record<string, unknown>;
    tags?: string[];
    difficulty?: FlashcardDifficulty;
    status?: FlashcardStatus;
    suspensionToken?: string;
  },
  context?: ContentWriteContext
) {
  return trackedInvoke<Flashcard>("flashcard_update_card", {
    payload: { id, ...(await prepareFlashcardWrite(payload)) },
    ...(context ? { context } : {}),
  });
}

export function flashcardDeleteCard(id: number, context?: ContentWriteContext) {
  return trackedInvoke<number>("flashcard_delete_card", {
    payload: { id },
    ...(context ? { context } : {}),
  });
}

export function flashcardPlanCandidates(options?: { includeSuspended?: boolean }) {
  return trackedInvoke<FlashcardPlanCard[]>("flashcard_plan_candidates", options ?? {});
}

export function flashcardGetCards(cardIds: number[], context?: ContentWriteContext) {
  return trackedInvoke<Flashcard[]>("flashcard_get_cards", {
    payload: { cardIds },
    ...(context ? { context } : {}),
  });
}

export function flashcardListSiblings(siblingGroupId: string) {
  return trackedInvoke<Flashcard[]>("flashcard_list_siblings", {
    payload: { siblingGroupId },
  });
}

export function flashcardDiagnosis(
  params?: { deckId?: number; windowDays?: number },
  context?: ContentWriteContext
) {
  return trackedInvoke<FlashcardDiagnosisReport>("flashcard_diagnosis", {
    payload: params ?? {},
    ...(context ? { context } : {}),
  });
}

export function flashcardReviewStats(dayStarts: number[]) {
  return trackedInvoke<Array<FlashcardReviewDayStats>>("flashcard_review_stats", {
    payload: { dayStarts },
  });
}

export function flashcardSubmitReview(
  cardId: number,
  deckId: number,
  rating: FlashcardReviewRating
) {
  return trackedInvoke<FlashcardReviewResult>("flashcard_submit_review", {
    payload: { cardId, deckId, rating, notes: null },
  });
}

export function flashcardUndoReview(payload: FlashcardUndoReviewPayload) {
  return trackedInvoke<FlashcardUndoReviewResult>("flashcard_undo_review", { payload });
}

export function flashcardGetSchedule() {
  return trackedInvoke<FlashcardScheduleConfig>("flashcard_get_schedule");
}

export function flashcardSaveSchedule(patch: Partial<FlashcardScheduleConfig>) {
  return trackedInvoke<FlashcardScheduleConfig>("flashcard_save_schedule", { payload: patch });
}

export function flashcardTodayUsage(nowMs = Date.now()) {
  return trackedInvoke<FlashcardTodayUsage>("flashcard_today_usage", {
    payload: { nowMs },
  });
}

export function flashcardResetCardProgress(id: number) {
  return trackedInvoke<FlashcardResetProgressResult>("flashcard_reset_card_progress", {
    payload: { id },
  });
}

export function flashcardRestoreCardProgress(payload: FlashcardProgressSnapshot) {
  return trackedInvoke<Flashcard>("flashcard_restore_card_progress", { payload });
}

export function flashcardBuryCard(id: number, buriedUntil: number | null) {
  return trackedInvoke<FlashcardBuryResult>("flashcard_bury_card", {
    payload: { cardId: id, buriedUntil },
  });
}

export function flashcardUnburyCards(params?: { deckIds?: number[]; cardIds?: number[] }) {
  return trackedInvoke<number>("flashcard_unbury_cards", {
    payload: params ?? {},
  });
}

export function flashcardRescheduleCards(payload: {
  cardIds: number[];
  days: number;
  syncStability?: boolean;
}) {
  return trackedInvoke<FlashcardRescheduleResult>("flashcard_reschedule_cards", {
    payload,
  });
}

export function flashcardRestoreRescheduled(previous: FlashcardProgressSnapshot[]) {
  return trackedInvoke<Flashcard[]>("flashcard_restore_rescheduled", {
    payload: { snapshots: previous },
  });
}

export function flashcardRetentionStats(params?: { deckIds?: number[] }) {
  return trackedInvoke<FlashcardRetentionStats>("flashcard_retention_stats", {
    payload: params ?? {},
  });
}

/* ── 日历日程 ── */

export function calendarGetAll() {
  return trackedInvoke<Calendar[]>("calendar_get_all");
}

export function calendarCreate(payload: {
  title: string;
  color?: string;
  visible?: boolean;
  orderIndex?: number;
  groupId?: number | null;
  archived?: boolean;
  pinned?: boolean;
}) {
  return trackedInvoke<Calendar>("calendar_create", { payload });
}

export function calendarUpdate(payload: {
  id: number;
  title?: string;
  color?: string;
  archived?: boolean;
  pinned?: boolean;
  visible?: boolean;
  orderIndex?: number;
  groupId?: number | null;
}) {
  return trackedInvoke<Calendar>("calendar_update", { payload });
}

export function calendarDelete(id: number) {
  return trackedInvoke<number>("calendar_delete", { payload: { id } });
}

export function calendarEventGetById(id: number) {
  return trackedInvoke<CalendarEvent>("calendar_event_get_by_id", {
    payload: { id },
    timeZone: localTimeZone(),
  });
}

export function calendarEventGetByDateRange(payload: {
  startDate: number;
  endDate: number;
  calendarIds: number[];
  timeZone: string;
}) {
  return trackedInvoke<CalendarEvent[]>("calendar_event_get_by_date_range", { payload });
}

export async function calendarEventCreate(payload: CreateCalendarEventInput) {
  const timeZone = localTimeZone();
  const document = payload.detailContent
    ? await prepareCreatedContent(payload.detailContent, payload.contracts)
    : undefined;
  return trackedInvoke<CalendarEvent>("calendar_event_create", {
    timeZone,
    payload: {
      ...payload,
      ...(document
        ? {
            detailContent: document.content,
            resourceScope: document.resourceScope,
            contracts: document.contracts,
            detailContentCount: mobileContentMetrics.count(document.content),
          }
        : {}),
    },
  });
}

export async function calendarEventUpdate(payload: UpdateCalendarEventInput) {
  const timeZone = localTimeZone();
  const document = payload.detailContent
    ? await prepareCreatedContent(payload.detailContent, payload.contracts)
    : undefined;
  return trackedInvoke<CalendarEvent>("calendar_event_update", {
    timeZone,
    payload: {
      ...payload,
      ...(document
        ? {
            detailContent: document.content,
            resourceScope: document.resourceScope,
            contracts: document.contracts,
            detailContentCount: mobileContentMetrics.count(document.content),
          }
        : {}),
    },
  });
}

export function calendarEventDelete(id: number, expectedUpdateTime?: number) {
  return trackedInvoke<number>("calendar_event_delete", { payload: { id, expectedUpdateTime } });
}

export function calendarGetHolidaysByYear(year: number) {
  return trackedInvoke<Record<string, "off" | "work">>("calendar_get_holidays_by_year", { year });
}

export async function calendarUpdateRecurringEvent(payload: {
  masterId: number;
  occurrenceDate: number;
  scope: "this" | "following" | "all";
  event: UpdateCalendarEventInput;
  recurrence?: CalendarEvent["recurrence"];
  reminders?: number[];
}) {
  const timeZone = localTimeZone();
  const document = payload.event.detailContent
    ? await prepareCreatedContent(payload.event.detailContent, payload.event.contracts)
    : undefined;
  return trackedInvoke<CalendarEvent>("calendar_update_recurring_event", {
    timeZone,
    payload: {
      ...payload,
      event: {
        ...payload.event,
        ...(document
          ? {
              detailContent: document.content,
              resourceScope: document.resourceScope,
              contracts: document.contracts,
              detailContentCount: mobileContentMetrics.count(document.content),
            }
          : {}),
      },
    },
  });
}

export function calendarDeleteRecurringEvent(payload: {
  masterId: number;
  occurrenceDate: number;
  scope: "this" | "following" | "all";
  expectedUpdateTime?: number;
}) {
  return trackedInvoke<number>("calendar_delete_recurring_event", {
    timeZone: localTimeZone(),
    payload,
  });
}

export function collabInputDraft(payload: {
  documentId: string;
  localSource?: CachedContentSession["source"];
  baselineId: string;
  epoch: number;
  viewId: string;
  nodeId: string;
  field: string;
  value: string;
  revision: string;
  sequence: number;
  baseValue?: string;
}) {
  return trackedInvoke<void>("collab_input_draft", { payload });
}

// ==================== 提醒 ====================

export type ReminderOwnerKind = "todo" | "event";

export interface UpcomingReminder {
  key: string;
  /** `todo:<id>` / `event:<id>` / `doc:<内容 id>:<待办 id>` */
  owner: string;
  kind: ReminderOwnerKind | "doc";
  /** 待办 / 日程 id；文档待办为所在内容 id */
  ownerId: number;
  taskId: string | null;
  title: string;
  /** 截止 / 开始时间（全天为当天零点）；没有截止时间的文档待办为 null */
  anchor: number | null;
  remindAt: number;
  allDay: boolean;
  endAt: number | null;
  /** 周期实例：通知上不提供「完成」 */
  recurring: boolean;
}

export function documentReminderAccess(contentId: number) {
  return trackedInvoke<import("@tau/shared/reminders").DocumentReminderAccess>(
    "reminder_document_access",
    { contentId }
  );
}

/** 提醒列表（基准前毫秒数，升序）；待办首个提醒即 remindBefore */
export function reminderList(kind: ReminderOwnerKind, id: number) {
  return trackedInvoke<number[]>("reminder_list", { payload: { kind, id } });
}

export function reminderSet(
  kind: ReminderOwnerKind,
  id: number,
  offsets: number[],
  expectedOffsets?: number[],
  expectedAnchor?: TodoReminderAnchor
) {
  return trackedInvoke<number[]>("reminder_set", {
    payload: {
      kind,
      id,
      offsets,
      ...(expectedOffsets !== undefined ? { expectedOffsets } : {}),
      ...(expectedAnchor !== undefined ? { expectedAnchor } : {}),
    },
  });
}

/** (from, to] 内待送达的提醒，以及仍有效的提醒归属（`todo:<id>` / `event:<id>`） */
export function reminderUpcoming(from: number, to: number, limit: number) {
  return trackedInvoke<{ items: UpcomingReminder[]; owners: string[] }>("reminder_upcoming", {
    payload: { from, to, limit },
    timeZone: localTimeZone(),
  });
}

// ==================== 公开分享（share.taunote.app） ====================

export type PublicShareKind = "card" | "article" | "project-item";

export interface PublicShareSpaceUsage {
  quotaBytes: number;
  usedBytes: number;
  reservedBytes: number;
  reclaimingBytes: number;
  breakdown: { snapshots: number; images: number; customPlugins: number };
  overQuota: boolean;
}

export interface PublicShareExistingView {
  shareId: string;
  url: string;
  revision: number;
  publishedAt: number;
  publishedByDeviceName: string;
  moderationState: "allowed" | "disabled" | string;
  moderationReason?: string | null;
  exclusiveBytes: number;
}

export interface PublicSharePairingRecord {
  pairingId: string;
  code: string;
  expiresAt: number;
}

export interface PublicShareUnsupportedItem {
  label: string;
  kind: string;
  reason: string;
  size: number | null;
}

export interface PublicSharePluginUsage {
  id: string;
  name: string;
  version: string;
  source: "center" | "custom" | string;
  nodeCount: number;
  included: boolean;
  size: number;
}

export interface PublicSharePreviewSummary {
  title: string;
  contentType: "card" | "article" | "doc" | string;
  snapshotBytes: number;
  snapshotTooLarge: boolean;
  hostedImagesCount: number;
  hostedBytes: number;
  externalCount: number;
  externalHosts: string[];
  unsupported: PublicShareUnsupportedItem[];
  plugins: PublicSharePluginUsage[];
  missingTypes: string[];
  contentSha256: string;
  modified: boolean;
}

export interface PublicShareApiError {
  status: number;
  code: string;
  message: string;
  details?: unknown;
  network: boolean;
}

export interface PublicShareEditorContextPayload {
  builtinTypes?: string[];
  plugins?: Array<{
    id: string;
    version: string;
    mainHash: string;
    stylesHash?: string;
    nodeTypes: string[];
  }>;
  declarations?: Record<string, Array<{ path: string; kind: string; preview?: string }>>;
}

export interface PublicShareContentStatusResponse {
  share: PublicShareExistingView | null;
  modified: boolean;
  stale: boolean;
}

export interface PublicShareStateResponse {
  status: "unlinked" | "ready" | "needs-pairing" | "pairing" | "revoked" | "offline" | "error";
  sourceId: string;
  spaceId: string | null;
  usage: PublicShareSpaceUsage | null;
  existing: PublicShareExistingView | null;
  pairing: PublicSharePairingRecord | null;
  pendingOperationId: string | null;
  preview: PublicSharePreviewSummary;
  error?: PublicShareApiError | null;
}

export interface PublicShareReceipt {
  operationId: string;
  shareId: string;
  url: string;
  revision: number;
  publishedAt: number;
  usage: PublicShareSpaceUsage;
}

export type PublicSharePublishResponse =
  | { status: "published"; receipt: PublicShareReceipt }
  | { status: "needs-pairing"; error?: PublicShareApiError }
  | { status: "quota"; error: PublicShareApiError }
  | { status: "conflict"; error: PublicShareApiError }
  | {
      status: "plugins-unresolved";
      unresolvedPlugins: Array<{ id: string; version: string; reason: string }>;
      usage: PublicShareSpaceUsage;
    }
  | { status: "disabled"; reason?: string | null; error?: PublicShareApiError }
  | { status: "banned"; error?: PublicShareApiError }
  | { status: "revoked"; error?: PublicShareApiError }
  | { status: "unknown"; operationId: string; error: PublicShareApiError }
  | { status: "error"; error: PublicShareApiError };

export interface PublicSharePollPairingResponse {
  pairingId: string;
  state: "pending" | "approved" | "rejected" | "expired";
  spaceId?: string | null;
}

export interface PublicShareOperationStatusResponse {
  operationId: string;
  state: "pending" | "committed" | "failed" | "expired" | "cancelled";
  receipt?: PublicShareReceipt | null;
  error?: { code: string; message: string } | null;
}

type ShareEditorContextInput =
  | PublicShareEditorContextPayload
  | Promise<PublicShareEditorContextPayload>;

async function invokePublicShare<T>(
  command: string,
  payload: {
    editorContext?: ShareEditorContextInput;
    [key: string]: unknown;
  } = {}
): Promise<T> {
  const [scope, editorContext] = await Promise.all([
    captureContentWriteContext(),
    payload.editorContext,
  ]);
  assertContentWriteContext(scope);
  const result = await trackedInvoke<T>(command, {
    payload: { ...payload, editorContext, scope },
  });
  assertContentWriteContext(scope);
  return result;
}

export function publicShareContentStatus(payload: {
  kind: PublicShareKind;
  id: number;
  editorContext?: ShareEditorContextInput;
}) {
  return invokePublicShare<PublicShareContentStatusResponse>(
    "public_share_content_status",
    payload
  );
}

export function publicShareGetState(payload: {
  kind: PublicShareKind;
  id: number;
  refresh?: boolean;
  editorContext?: ShareEditorContextInput;
  uploadPlugins?: string[];
}) {
  return invokePublicShare<PublicShareStateResponse>("public_share_get_state", payload);
}

export function publicShareStartPairing(sourceId: string) {
  return invokePublicShare<PublicSharePairingRecord>("public_share_start_pairing", { sourceId });
}

export function publicSharePollPairing(pairingId: string, sourceId: string) {
  return invokePublicShare<PublicSharePollPairingResponse>("public_share_poll_pairing", {
    pairingId,
    sourceId,
  });
}

export function publicShareCancelPairing(pairingId: string, sourceId: string) {
  return invokePublicShare<void>("public_share_cancel_pairing", { pairingId, sourceId });
}

export function publicSharePublish(payload: {
  kind: PublicShareKind;
  id: number;
  editorContext?: ShareEditorContextInput;
  uploadPlugins?: string[];
  forceCustom?: string[];
}) {
  return invokePublicShare<PublicSharePublishResponse>("public_share_publish", payload);
}

export function publicShareCheckOperation(operationId: string, sourceId: string) {
  return invokePublicShare<PublicShareOperationStatusResponse>("public_share_check_operation", {
    operationId,
    sourceId,
  });
}

export function publicShareCancel(payload: {
  shareId: string;
  observedRevision: number;
  sourceId: string;
}) {
  return invokePublicShare<{
    shareId: string;
    authorState: string;
    usage: PublicShareSpaceUsage;
  }>("public_share_cancel", payload);
}

export interface PublicSharePendingPairing {
  pairingId: string;
  deviceName: string;
  code: string;
  createdAt: number;
  expiresAt: number;
}

export interface PublicShareSpaceDevice {
  deviceId: string;
  name: string;
  grantedAt: number;
  lastUsedAt?: number | null;
  current: boolean;
}

export interface PublicShareManageItem {
  shareId: string;
  url: string;
  contentType: "doc" | "article" | "card";
  title: string;
  source: {
    kind: PublicShareKind;
    sourceId: string;
    entityId: string;
  };
  revision: number;
  authorState: "active" | "cancelled";
  moderation: {
    state: "allowed" | "disabled";
    reason?: string | null;
    at?: number | null;
  };
  reclaiming: boolean;
  createdAt: number;
  publishedAt: number;
  publishedByDevice: { deviceId: string; name: string };
  exclusiveBytes: number;
  sharedResourceCount: number;
  localId?: number | null;
}

export interface PublicShareOverviewResponse {
  status: "unlinked" | "ready" | "needs-pairing" | "pairing" | "revoked" | "offline" | "error";
  sourceId: string;
  spaceId: string | null;
  usage: PublicShareSpaceUsage | null;
  shares: PublicShareManageItem[];
  pendingPairings: PublicSharePendingPairing[];
  deviceCount: number | null;
  pairing: PublicSharePairingRecord | null;
  updatedAt: number;
  error?: PublicShareApiError | null;
}

export function publicShareOverview(payload: { refresh?: boolean } = {}) {
  return invokePublicShare<PublicShareOverviewResponse>("public_share_overview", payload);
}

export function publicShareDecidePairing(payload: {
  sourceId: string;
  spaceId: string;
  pairingId: string;
  approve: boolean;
  code: string;
}) {
  return invokePublicShare<PublicSharePollPairingResponse>("public_share_decide_pairing", payload);
}

export function publicShareListDevices(payload: { sourceId: string; spaceId: string }) {
  return invokePublicShare<PublicShareSpaceDevice[]>("public_share_list_devices", payload);
}

export function publicShareRevokeDevice(payload: {
  sourceId: string;
  spaceId: string;
  deviceId: string;
}) {
  return invokePublicShare<PublicShareSpaceDevice[]>("public_share_revoke_device", payload);
}

export type WalkRefKind = "card" | "article" | "project-item" | "diary-moment" | "pdf-annotation";

export type WalkBias = "stale" | "on-this-day" | "random";

export interface WalkRef {
  kind: WalkRefKind;
  id: number;
}

export type WalkReason =
  | { type: "random" }
  | { type: "stale"; days: number }
  | { type: "on-this-day"; years: number };

export interface WalkItem {
  ref: WalkRef;
  title: string;
  pageNumber?: number;
  annotationType?: string;
  createTime: number;
  updateTime: number;
  lastSeenTime: number | null;
  reason: WalkReason;
  contentId: number | null;
  words: number;
  isTop: boolean;
  firstLine: string;
  paragraphs: string[];
  content?: import("slate").Descendant[] | null;
  truncated?: boolean;
  excerpt: string | null;
  note: string | null;
  source: string | null;
  diaryDate: string | null;
  diaryType: string | null;
  tags: string[];
}

export interface WalkDailyDeck {
  date: string;
  items: WalkItem[];
  cursor: number;
}

export interface WalkNeighbor {
  ref: WalkRef;
  title: string;
  pageNumber?: number;
  annotationType?: string;
  relation: "link" | "tag";
  sharedTag?: string;
}

async function invokeWalk<T>(database: string, command: string, payload: object): Promise<T> {
  const context = await captureContentWriteContext(database);
  const result = await trackedInvoke<T>(command, { payload, ...databaseContextArgs(context) });
  assertContentWriteContext(context);
  return result;
}

export function randomWalkDailyDeck(database: string, date: string, kinds: WalkRefKind[]) {
  return invokeWalk<WalkDailyDeck>(database, "random_walk_daily_deck", { date, kinds });
}

export function randomWalkDailyAdvance(
  database: string,
  date: string,
  cursor: number,
  expected: WalkRef,
  kinds: WalkRefKind[]
) {
  return invokeWalk<void>(database, "random_walk_daily_advance", { date, cursor, expected, kinds });
}

export function randomWalkDailyReroll(database: string, date: string, kinds: WalkRefKind[]) {
  return invokeWalk<WalkDailyDeck>(database, "random_walk_daily_reroll", { date, kinds });
}

export function randomWalkPick(
  database: string,
  payload: { bias: WalkBias; kinds: WalkRefKind[]; exclude: WalkRef[] }
) {
  return invokeWalk<WalkItem | null>(database, "random_walk_pick", payload);
}

export function randomWalkGet(database: string, ref: WalkRef, full = false) {
  return invokeWalk<WalkItem | null>(database, "random_walk_get", { ...ref, full });
}

export function randomWalkNeighbors(database: string, ref: WalkRef, limit = 3) {
  return invokeWalk<WalkNeighbor[]>(database, "random_walk_neighbors", { ...ref, limit });
}

export function randomWalkMarkSeen(database: string, ref: WalkRef, date: string) {
  return invokeWalk<void>(database, "random_walk_mark_seen", { ...ref, date });
}

export function randomWalkMute(database: string, ref: WalkRef) {
  return invokeWalk<void>(database, "random_walk_mute", ref);
}

export interface AiHttpFetchRequest {
  url: string;
  method?: string;
  headers?: Array<[string, string]>;
  body?: string;
  timeoutMs?: number;
  maxBytes?: number;
  responseMode?: "text" | "base64";
}

export interface AiHttpFetchResponse {
  status: number;
  statusText: string;
  headers: Array<[string, string]>;
  body: string;
  bodyBase64?: string;
  byteLength: number;
  truncated: boolean;
  elapsedMs: number;
  finalUrl: string;
}

export function aiHttpFetch(request: AiHttpFetchRequest) {
  return trackedInvoke<AiHttpFetchResponse>("ai_http_fetch", { request });
}

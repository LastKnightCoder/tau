import {
  discardPreparations,
  prepareLocalSchema,
  hasPendingUpgrade,
  checkUpgrade,
  type DesktopSyncUpgrade,
} from "./pending-upgrade";
import { drainBeforeUpgrade } from "./local-capture";
import { activationDiagnostics, traceActivation } from "./activation-diagnostics";
import { runActivationWorker } from "./activation-worker";
import type { ReplicaProgressListener } from "@tau/database-replication/progress";
import { settleOperationDailyCounts } from "@tau/database-replication/main/operation-counts";
import { replicaActorRetirement } from "@tau/database-replication/actor-replacement";
import { resumeRejoinDocuments } from "./rejoin-documents";
import { finishRejoinSessions } from "./rejoin-sessions";
import { installedRejoin, type RejoinDownload } from "./rejoin";
import {
  runReplicaUpgrade,
  verifiedUpgradeOpening,
  type UpgradeJob,
  type UpgradeStep,
} from "./upgrade";
import { prepareLegacySchema } from "@tau/database-replication/main/legacy-schema";
import { mainReplicaBootstrapPreparation } from "@tau/database-replication/main/preparation";
import {
  describeMainReplicaSchemaHistory,
  initializeMainReplicaProfileHistory,
  readMainReplicaProfilePath,
  rememberCapturePolicies,
  recoverMainReplicaProfilePath,
  rememberMainReplicaProfile,
} from "@tau/database-replication/main/profile-material";
import {
  assertMainReplicaRegistration,
  inspectMainReplicaRegistration,
  observeMainReplicaRegistration,
  requestMainReplicaRegistrationObservation,
  type MainReplicaEnrollment,
} from "@tau/database-replication/main/registration";
import {
  packReplicaMetadata,
  replicaMetadataStorageReady,
} from "@tau/database-replication/metadata-maintenance";
import {
  requireCurrentReplicaRegistration,
  type ReplicaRegistration,
  type ReplicaRegistrations,
} from "@tau/database-replication/registration";
import { ReplicaStore } from "@tau/database-replication/store";
import {
  mainReplicaStorageTypes,
  requireMainReplicationPolicies,
} from "@tau/db-schema/main-replication";
import { type TableDefinition, type TablePolicy } from "@tau/db-schema/replication";
import replicaSchema from "@tau/db-schema/schema/main-replica.sql?raw";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  prepareLegacyFileSources,
  replicaFilePreparation,
} from "../content-runtime/file-source-input";
import {
  inlineDocumentPreparation,
  prepareLegacyDescriptions,
} from "../content-runtime/inline-input";
import { prepareLegacyLearningResources } from "../content-runtime/learning-resource-input";
import { backupIdentity, withLegacyResourcePreparation } from "../content-runtime/legacy-resources";
import { prepareLegacyQuestionText } from "../content-runtime/question-input";
import { prepareLegacyEbookAnnotations } from "../content-runtime/annotation-input";
import { prepareLegacyTableResources } from "../content-runtime/table-input";
import { prepareAssistantOrigin } from "../task-assistant/ownership";
import { desktopReplicaCodecs } from "./codecs";
import { ReplicaDriver } from "./driver";
import type { DesktopReplicaHost, DesktopReplicaRegistration } from "./host";
import { prepareReplicaDatabaseConnection, replicaDatabasePhysicalConnection } from "./managed";
import {
  prepareLegacyMediaSessionLogs,
  prepareLegacyPdfAnnotations,
  prepareLegacyPdfBookmarks,
  prepareLegacyPdfSources,
} from "./prepare-pdf-sources";

export async function confirmDesktopReplicaActor(input: {
  database: Database.Database;
  generation: string;
  registrations: ReplicaRegistrations;
}): Promise<void> {
  const saved = await input.registrations.readGeneration(input.generation);
  if (!saved) return;
  const intent = await input.registrations.actorReplacement(saved);
  if (!intent) return;
  const database = replicaDatabasePhysicalConnection(input.database);
  const state = database
    .prepare("SELECT source_id,epoch,actor_id,profile_hash FROM replica_state WHERE id='main'")
    .get() as
    | { source_id: string; epoch: string; actor_id: string; profile_hash: string }
    | undefined;
  if (!state || state.actor_id !== intent.actor) return;
  if (state.source_id !== intent.sourceId || state.epoch !== intent.epoch)
    throw new Error("REPLICA_ACTOR_REPLACEMENT_INVALID");
  if (installedRejoin(database, intent)) {
    await resumeRejoinDocuments(database);
    finishRejoinSessions(database);
    await input.registrations.completeActorReplacement(intent, state.actor_id);
    return;
  }
  // 旧版可能仅换了身份。对齐本地登记以便开库，保留未完成状态，禁止发送原队列。
  await input.registrations.alignPendingActor(intent, state.actor_id);
}

export async function rejoinDesktopReplicaActor(
  input: { registrations: ReplicaRegistrations; generation: string },
  registration: ReplicaRegistration,
  store: ReplicaStore,
  check: () => void,
  download: RejoinDownload
): Promise<ReplicaRegistration> {
  check();
  const pending = await input.registrations.actorReplacement(registration, true);
  check();
  const db = store.driver.db;
  if (
    pending &&
    installedRejoin(db, pending) &&
    (pending.phase === "pending" || !store.retirement())
  ) {
    await resumeRejoinDocuments(db);
    finishRejoinSessions(db);
    return input.registrations.completeActorReplacement(pending, pending.actor);
  }
  const previousActor = pending?.phase === "pending" ? pending.previousActor : registration.actor;
  const digest = replicaActorRetirement(db, { ...store.configuration, actor: previousActor });
  if (
    !digest ||
    registration.generation !== input.generation ||
    store.configuration.actor !== registration.actor
  )
    throw new Error("REPLICA_ACTOR_REPLACEMENT_WAITING");
  const intent =
    pending?.phase === "pending"
      ? pending
      : await input.registrations.requestActorReplacement(
          await requireCurrentReplicaRegistration(input.registrations, registration),
          digest
        );
  if (
    intent.phase !== "pending" ||
    intent.epoch !== registration.epoch ||
    ![intent.actor, intent.previousActor].includes(registration.actor)
  )
    throw new Error("REPLICA_ACTOR_REPLACEMENT_INVALID");
  check();
  await download(registration, intent, async () => {
    const current = await requireCurrentReplicaRegistration(input.registrations, registration);
    const known = await input.registrations.actorReplacement(current);
    check();
    if (!current.enabled || current.intentId !== registration.intentId || known?.id !== intent.id)
      throw new Error("REPLICA_REGISTRATION_CONFLICT");
  });
  if (!installedRejoin(db, intent)) throw new Error("REPLICA_ACTOR_REPLACEMENT_WAITING");
  return input.registrations.completeActorReplacement(intent, intent.actor);
}

type RegistrationInput = {
  readonly database: Database.Database;
  readonly generation: string;
  readonly locationId: string;
  readonly enrollment: MainReplicaEnrollment;
  readonly activation?: AbortSignal;
  readonly onProgress?: ReplicaProgressListener;
  readonly onMissingSession?: () => void;
  readonly initialBackup?: { path: string; identity: string };
  readonly registrations: Pick<ReplicaRegistrations, "request">;
  readonly check: () => void;
  readonly policies?: (
    catalog: readonly TableDefinition[]
  ) => Readonly<Record<string, TablePolicy>>;
};
export async function requestDesktopReplicaRegistration(
  input: RegistrationInput
): Promise<ReplicaRegistration> {
  if (activationDiagnostics()) return register(input);
  return traceActivation(
    input.generation,
    input.enrollment.initialization,
    () => register(input),
    input.activation
  );
}
async function register(input: RegistrationInput): Promise<ReplicaRegistration> {
  const trace = activationDiagnostics();
  trace?.phase("catalog");
  const database = replicaDatabasePhysicalConnection(input.database);
  input.check();
  const initial = observeMainReplicaRegistration(database, input.generation);
  if (
    input.enrollment.initialization === "create" &&
    !initial.hasReplicaMaterial &&
    initial.sourceId
  ) {
    trace?.phase("legacy-schema");
    if (initial.schemaRevision !== undefined && initial.schemaRevision !== SCHEMA_REVISION)
      throw new Error(
        "REPLICA_REGISTRATION_MIGRATION_REQUIRED: 首次准备前须完成当前结构升级，原材料保留"
      );
    const policies = (input.policies ?? requireMainReplicationPolicies)(initial.catalog);
    const driver = new ReplicaDriver({}, database);
    try {
      prepareLegacySchema(driver, {
        source: initial.sourceId,
        schema: replicaSchema,
        tables: Object.entries(policies)
          .filter(([, policy]) => (policy.scope ?? "fact") === "fact")
          .map(([name]) => name),
        check: input.check,
      });
    } finally {
      driver.stop();
      database.defaultSafeIntegers(false);
    }
  }
  const schemaVersion = database.prepare("PRAGMA main.schema_version").safeIntegers(true).pluck();
  const cookie = schemaVersion.get();
  const check = () => {
    input.check();
    if (schemaVersion.get() !== cookie)
      throw new Error("REPLICA_PROFILE_CHANGED: 登记期间资料库结构已变化，原材料保留");
  };
  // 结构准备和规则编译都是同步工作，事务结束后先让窗口处理进度与取消。
  if (input.activation) {
    await setImmediate();
    check();
  }
  trace?.phase("policies");
  const observation = observeMainReplicaRegistration(database, input.generation);
  const sourceId = observation.sourceId;
  const policies = (input.policies ?? requireMainReplicationPolicies)(observation.catalog);
  if (
    input.enrollment.initialization === "create" &&
    !observation.hasReplicaMaterial &&
    policies.task_assistant_operation &&
    (policies.task_assistant_operation.scope ?? "fact") === "fact"
  )
    prepareAssistantOrigin(database, input.locationId);

  if (input.enrollment.initialization === "create" && !observation.hasReplicaMaterial && sourceId)
    await withLegacyResourcePreparation(database, async () => {
      trace?.phase("learning");
      if (
        policies.vibe_learning_resources &&
        (policies.vibe_learning_resources.scope ?? "fact") === "fact"
      )
        await prepareLegacyLearningResources(input.database, sourceId, check);
      trace?.phase("question-text");
      for (const table of ["flashcards", "vl_quiz_item"] as const)
        if (policies[table] && (policies[table].scope ?? "fact") === "fact") {
          trace?.at(table);
          await prepareLegacyQuestionText(input.database, table, sourceId, check);
        }
      trace?.phase("descriptions");
      for (const table of ["project", "database_item", "vibe_learning_project"] as const)
        if (policies[table] && (policies[table].scope ?? "fact") === "fact") {
          trace?.at(table);
          await prepareLegacyDescriptions(input.database, table, sourceId, check);
        }
      trace?.phase("data-tables");
      if (
        policies.data_tables &&
        (policies.data_tables.scope ?? "fact") === "fact" &&
        policies.resource_blobs
      )
        await prepareLegacyTableResources(input.database, sourceId, check);
      trace?.phase("file-sources");
      for (const table of [
        "diary_entries",
        "articles",
        "video_notes",
        "audio_note_sources",
        "web_link",
        "transcriptions",
        "resource_sync_blacklist",
      ] as const)
        if (policies[table] && (policies[table].scope ?? "fact") === "fact") {
          trace?.at(table);
          await prepareLegacyFileSources(input.database, table, sourceId, check);
        }
      if (
        policies.whiteboard_documents &&
        (policies.whiteboard_documents.scope ?? "fact") === "fact" &&
        policies.resource_blobs &&
        (policies.resource_blobs.scope ?? "fact") === "fact"
      ) {
        trace?.phase("whiteboards");
        const { default: databaseModule } = await import("../database");
        const name = [...databaseModule.databases].find(
          ([, connection]) => replicaDatabasePhysicalConnection(connection) === database
        )?.[0];
        if (!name) throw new Error("白板旧资源所属资料库未连接");
        const { default: whiteboards } = await import("../whiteboard-documents");
        const service = await whiteboards.forLibrary(name);
        const { historicalBoardGuard, prepareHistoricalBoards } =
          await import("../whiteboard-documents/resource-references");
        const prepare = async (
          board: import("../whiteboard-documents/resource-references").HistoricalBoard
        ) => {
          const current = historicalBoardGuard(database, board, check);
          current();
          await service.prepareResources(input.database, board.documentId, board, {
            force: true,
            historical: true,
            check: current,
          });
          await setImmediate();
          current();
        };
        if (database.prepare("SELECT 1 FROM whiteboard_documents LIMIT 1").get()) {
          if (process.type === "browser" && !database.memory && database.name)
            await runActivationWorker(
              { kind: "whiteboards", file: database.name },
              input.activation,
              undefined,
              undefined,
              undefined,
              { board: prepare }
            );
          else await prepareHistoricalBoards(database, check, prepare);
        }
      }
      for (const table of ["pdfs", "ebooks"] as const)
        if (
          policies[table] &&
          (policies[table].scope ?? "fact") === "fact" &&
          database.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()
        ) {
          trace?.phase("pdf-and-ebooks");
          trace?.at(table);
          const preparation = replicaFilePreparation(input.database, check);
          let after: string | undefined;
          while (true) {
            const page = await prepareLegacyPdfSources(database, {
              ...preparation,
              table,
              source: sourceId,
              after,
            });
            if (!page.hasMore) break;
            after = page.after;
            await setImmediate();
          }
        }
      if (policies.pdf_bookmarks && (policies.pdf_bookmarks.scope ?? "fact") === "fact") {
        trace?.phase("pdf-bookmarks");
        while (prepareLegacyPdfBookmarks(database, { source: sourceId, check }).hasMore) {
          await setImmediate();
          check();
        }
      }
      trace?.phase("pdf-annotations");
      if (policies.pdf_annotations && (policies.pdf_annotations.scope ?? "fact") === "fact")
        await prepareLegacyPdfAnnotations(database, {
          source: sourceId,
          access: inlineDocumentPreparation(input.database, check),
        });
      trace?.phase("ebook-annotations");
      if (policies.ebook_annotations && (policies.ebook_annotations.scope ?? "fact") === "fact")
        await prepareLegacyEbookAnnotations(input.database, sourceId, check);
      // 拥有者范围扫描会读取结构化字段，须先完成这些字段的旧声明与资源准备。
      trace?.phase("bootstrap");
      const preparation = mainReplicaBootstrapPreparation(sourceId, policies);
      if (
        preparation &&
        input.activation &&
        process.type === "browser" &&
        database.name &&
        database.name !== ":memory:"
      ) {
        check();
        await runActivationWorker(
          {
            kind: "prepare",
            file: database.name,
            source: sourceId,
            schemaVersion: Number(cookie),
            policies,
          },
          input.activation
        );
        check();
      } else if (preparation) {
        const driver = new ReplicaDriver({}, database);
        try {
          await preparation.run(database, check, driver, desktopReplicaCodecs);
        } finally {
          driver.stop();
          database.defaultSafeIntegers(false);
        }
      }
      trace?.phase("session-logs");
      if (
        policies.chat_session_records &&
        policies.chat_session &&
        (policies.chat_session_records.scope ?? "fact") === "fact" &&
        (policies.chat_session.scope ?? "fact") === "fact" &&
        database
          .prepare(
            "SELECT 1 FROM chat_session WHERE scope IN ('pdf-chat','audio-note-chat','video-note-chat','main-chat','vibe-learning-chat','content-chat') LIMIT 1"
          )
          .get()
      )
        await prepareLegacyMediaSessionLogs(database, {
          onMissingSession: input.onMissingSession,
          ...replicaFilePreparation(input.database, check),
          source: sourceId,
        });
      if (
        mainReplicaStorageTypes(policies).includes("content") &&
        database.prepare("SELECT 1 FROM contents LIMIT 1").get()
      ) {
        const { default: databaseModule } = await import("../database");
        const name = [...databaseModule.databases].find(
          ([, connection]) => replicaDatabasePhysicalConnection(connection) === database
        )?.[0];
        if (!name) throw new Error("正文准备所属资料库未连接，原材料保留");
        const prepare = () =>
          prepareRegistrationContent(name, input.database, policies, check, input.onProgress);
        const snapshot = input.initialBackup;
        if (!snapshot) return prepare();
        if (backupIdentity(snapshot.path) !== snapshot.identity)
          throw new Error("REPLICA_BACKUP_FAILED");
        const backup = new Database(snapshot.path, { readonly: true, fileMustExist: true });
        try {
          await withLegacyResourcePreparation(database, prepare, backup, snapshot.identity);
        } finally {
          backup.close();
        }
      }
    });
  trace?.phase("operation-counts");
  if (input.enrollment.initialization === "create" && !observation.hasReplicaMaterial)
    settleOperationDailyCounts(input.database, { prune: true });
  if (input.activation) {
    await setImmediate();
    check();
  }
  trace?.phase("register");
  input.onProgress?.({ stage: "registering" });
  const registration = await requestMainReplicaRegistrationObservation(
    observeMainReplicaRegistration(database, input.generation),
    input.registrations,
    input.enrollment,
    () => policies,
    check
  );
  check();
  assertMainReplicaRegistration(database, registration);
  trace?.registered(registration.sourceId, registration.epoch);
  return registration;
}

async function prepareRegistrationContent(
  name: string,
  database: Database.Database,
  policies: ReturnType<NonNullable<DesktopReplicaRegistration["policies"]>>,
  check: () => void,
  onProgress?: RegistrationInput["onProgress"]
) {
  const trace = activationDiagnostics();
  trace?.phase("content");
  const { getLocalContentRuntime } = await import("../content-runtime/composition");
  const runtime = getLocalContentRuntime(name);
  const total = Number(database.prepare("SELECT count(*) FROM contents WHERE id>0").pluck().get());
  let after = 0,
    completed = 0;
  trace?.progress(completed, total);
  onProgress?.({ stage: "preparing-content", completed, total });
  while (true) {
    const page = await runtime.prepareContentPage(
      { db: database, name },
      {
        after,
        limit: 16,
        check,
        prepareResources: Boolean(
          policies.resource_blobs && (policies.resource_blobs.scope ?? "fact") === "fact"
        ),
      }
    );
    check();
    const unresolved = page.results.find(
      result =>
        result.status === "failed" ||
        result.status === "pending" ||
        (result.status === "prepared" && result.pending)
    );
    if (unresolved) {
      trace?.pageBlocked(unresolved.contentId);
      throw new Error(
        `REPLICA_BASELINE_NOT_READY: 正文 ${unresolved.contentId} 尚未完成准备，原材料保留${unresolved.status === "failed" ? `：${unresolved.error}` : ""}`
      );
    }
    completed += page.results.length;
    trace?.progress(completed, total);
    onProgress?.({
      stage: "preparing-content",
      completed,
      total: !page.hasMore ? completed : completed < total ? total : undefined,
    });
    if (!page.hasMore) break;
    after = page.after;
    await setImmediate();
  }
}

async function upgradeDesktopReplicaRegistration(
  input: Parameters<typeof restoreDesktopReplicaRegistration>[0]
) {
  if (!input.migrateSchema) return;
  const database = replicaDatabasePhysicalConnection(input.database);
  const observation = observeMainReplicaRegistration(database, input.generation);
  const sourceId = observation.sourceId;
  const registration = sourceId
    ? await input.registrations.read({
        sourceId: sourceId,
        generation: input.generation,
      })
    : await input.registrations.readGeneration(input.generation);
  if (!registration) return;
  const state = observation.state;
  if (!state) {
    input.assertCurrentSchema();
    return;
  }
  const path = readMainReplicaProfilePath(database, registration);
  if (
    sourceId !== registration.sourceId ||
    state.sourceId !== registration.sourceId ||
    state.actor !== registration.actor ||
    state.epoch !== registration.epoch ||
    registration.schemaRevision > SCHEMA_REVISION ||
    !path.steps.some(step => step.profile === state.profileHash)
  )
    throw new Error(
      "REPLICA_REGISTRATION_MIGRATION_REQUIRED: 升级前原身份或规则路径不符，原材料保留"
    );
  let currentSchema = false;
  try {
    input.assertCurrentSchema();
    currentSchema = true;
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !error.message.startsWith("REPLICA_REGISTRATION_MIGRATION_REQUIRED:")
    )
      throw error;
  }
  if (
    currentSchema &&
    state.profileHash === path.steps.at(-1)?.profile &&
    replicaMetadataStorageReady(database) &&
    !hasPendingUpgrade(database)
  ) {
    if (input.backgroundUpgradeDirectory && !input.policies && !database.memory)
      void discardPreparations(
        database,
        input.backgroundUpgradeDirectory,
        input.generation,
        () => {
          input.signal?.throwIfAborted();
          input.checkCurrent?.();
        },
        input.historicalFiles
      ).catch(() => undefined);
    return;
  }
  const capture = prepareReplicaDatabaseConnection(database);
  let directory: string | undefined;
  let completed = false;
  try {
    if (input.backgroundUpgradeDirectory && !input.policies && !database.memory) {
      const check = () => {
        input.signal?.throwIfAborted();
        input.checkCurrent?.();
      };
      const pending = await prepareLocalSchema(
        database,
        registration,
        state.profileHash,
        input.backgroundUpgradeDirectory,
        input.migrateSchema,
        check,
        input.historicalFiles
      );
      input.assertCurrentSchema();
      completed = true;
      return pending;
    }
    const driver = new ReplicaDriver({}, database);
    if (
      database
        .prepare(
          "SELECT 1 FROM replica_capture_batches UNION ALL SELECT 1 FROM replica_capture_parts LIMIT 1"
        )
        .get()
    ) {
      input.checkCurrent?.();
      await drainBeforeUpgrade(
        driver,
        registration,
        state.profileHash,
        input.signal ?? new AbortController().signal,
        input.diagnostics
      );
      input.checkCurrent?.();
    }
    const stamp = driver.stamp();
    directory = await mkdtemp(join(tmpdir(), "tau-replica-upgrade-"));
    const file = join(directory, "planning.db");
    const job = {
      kind: "upgrade" as const,
      file: database.name,
      snapshot: file,
      registration,
      originalProfile: state.profileHash,
      verification: await input.upgradeVerification?.(),
    };
    const check = () => {
      input.signal?.throwIfAborted();
      input.checkCurrent?.();
    };
    let verifiedOpening: DesktopReplicaRegistration["verifiedUpgrade"];
    const confirm = async (step: UpgradeStep) => {
      const saved = await requireCurrentReplicaRegistration(input.registrations, registration);
      if (
        saved.intentId !== registration.intentId ||
        saved.generation !== registration.generation ||
        saved.sourceId !== registration.sourceId
      )
        throw new Error("REPLICA_UPGRADE_STALE: 升级期间登记已变化");
      if (typeof step === "object") verifiedOpening = verifiedUpgradeOpening(driver, step.verified);
      check();
      if (step === "migrate" && driver.stamp() !== stamp)
        throw new Error("REPLICA_UPGRADE_STALE: 升级预检期间原库变化，原资料保留，可重试");
    };
    check();
    if (input.policies) {
      await runReplicaUpgrade(database, job, {
        check,
        confirm,
        migrate: input.migrateSchema,
        assertSchema: input.assertCurrentSchema,
        policies: input.policies,
        progress: input.onUpgradeProgress,
      });
    } else {
      await runActivationWorker(
        job,
        input.signal,
        input.onUpgradeProgress,
        input.diagnostics,
        confirm
      );
    }
    await confirm("commit");
    input.assertCurrentSchema();
    completed = true;
    return verifiedOpening;
  } finally {
    capture.finish(!completed);
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}

export async function restoreDesktopReplicaRegistration(input: {
  readonly name: string;
  readonly database: Database.Database;
  readonly generation: string;
  readonly registrations: ReplicaRegistrations;
  readonly host: DesktopReplicaHost;
  readonly provider: (
    registration: ReplicaRegistration,
    signal: AbortSignal
  ) => ReturnType<DesktopReplicaRegistration["provider"]>;
  readonly resourceDirectory: string;
  readonly assertCurrentSchema: () => void;
  readonly signal?: AbortSignal;
  readonly checkCurrent?: () => void;
  readonly onUpgradeProgress?: ReplicaProgressListener;
  readonly diagnostics?: Parameters<typeof runActivationWorker>[3];
  readonly backgroundUpgradeDirectory?: string;
  readonly historicalFiles?: readonly string[];
  readonly migrateSchema?: typeof import("../main-schema").ensureMainSchema;
  readonly upgradeVerification?: () => Promise<UpgradeJob["verification"]>;
  readonly policies?: DesktopReplicaRegistration["policies"];
}): Promise<boolean> {
  const database = replicaDatabasePhysicalConnection(input.database);
  if (
    database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_meta'").get()
  ) {
    const receipt = database
      .prepare("SELECT value FROM schema_meta WHERE key='replica:exit'")
      .pluck()
      .get();
    if (typeof receipt === "string")
      await input.registrations.completeExit(input.generation, receipt);
  }
  packReplicaMetadata(database);
  await confirmDesktopReplicaActor(input);
  const upgrade = await upgradeDesktopReplicaRegistration(input);
  const verifiedUpgrade = typeof upgrade === "function" ? upgrade : undefined;
  const pending = typeof upgrade === "object" ? upgrade : undefined;
  const inspected = await inspectMainReplicaRegistration(
    database,
    input.generation,
    input.registrations,
    input.policies,
    pending?.boundary.from
  );
  if (!inspected) return false;
  // 没有基线的创建意图可在设置里重新准备，普通开库不重试上次失败的启用。
  if (
    input.migrateSchema &&
    !inspected.initialized &&
    inspected.registration.initialization === "create"
  )
    return false;
  input.assertCurrentSchema();
  rememberMainReplicaProfile(database, inspected.profile);
  if (!input.policies && !pending)
    rememberCapturePolicies(database, inspected.profile, SCHEMA_REVISION);
  let registration = inspected.registration;
  const current = async () => {
    const saved = await requireCurrentReplicaRegistration(input.registrations, registration);
    registration = saved;
    return saved;
  };
  if (!inspected.initialized && registration.initialization === "join" && !registration.enabled)
    throw new Error("REPLICA_REGISTRATION_PAUSED: 首次加入已暂停，原资料与登记保留");
  if (pending && pending.target !== inspected.profile.hash)
    throw new Error("REPLICA_PROFILE_CHANGED");
  const syncUpgrade: DesktopSyncUpgrade | undefined = pending && {
    ...pending,
    historicalFiles: input.historicalFiles,
    async current() {
      const expected = registration.intentId;
      const saved = await current();
      if (saved.generation !== pending.boundary.generation || saved.intentId !== expected)
        throw new Error("REPLICA_PLAN_STALE");
      checkUpgrade(database, pending.boundary);
    },
  };
  const validate = (db: Database.Database) => {
    if (pending && hasPendingUpgrade(db)) {
      checkUpgrade(db, pending.boundary);
      return assertMainReplicaRegistration(db, registration, pending.boundary.from);
    }
    return assertMainReplicaRegistration(db, registration, inspected.profile.hash);
  };
  const retention = mainReplicaStorageTypes(inspected.policies).includes("content")
    ? await import("../content-runtime/replica-retention")
    : undefined;
  const { default: collaboration } = await import("../collaboration");
  input.host.register(input.name, {
    verifiedUpgrade,
    syncUpgrade,
    uploadPolicy: input.registrations.uploadPolicy(registration),
    schedule: {
      read: () => input.registrations.readSyncConfiguration(registration.generation),
      write: value => input.registrations.writeSyncConfiguration(registration.generation, value),
    },
    configuration: {
      source: registration.sourceId,
      epoch: registration.epoch,
      actor: registration.actor,
    },
    schemaRevision: inspected.library.schemaRevision,
    dataScope: inspected.dataScope,
    join: registration.initialization === "join",
    joinOrigin: registration,
    joinGeneration: registration.generation,
    policies: () => inspected.policies,
    resourceDirectory: input.resourceDirectory,
    ...(retention
      ? {
          retentionContent: retention.desktopContentRetention(input.name),
          prepareRetention: () => retention.prepareDesktopContentRetention(input.name),
        }
      : {}),
    storeOptions: {
      getDeviceName: () => collaboration.documentClient().nickname,
      initialization: inspected.initialized ? "resume" : "create",
      resolvePreviousProfiles: async (database, profile, checkpoint) =>
        checkpoint?.profileHistory
          ? initializeMainReplicaProfileHistory(
              database,
              registration,
              profile,
              SCHEMA_REVISION,
              checkpoint
            )
          : (await recoverMainReplicaProfilePath(database, registration, profile, SCHEMA_REVISION))
              .previousProfiles,
      schemaHistory: async (database, profile) =>
        (await describeMainReplicaSchemaHistory(database, registration, profile, SCHEMA_REVISION))
          ?.bytes,
    },
    validateConnection: database => {
      validate(database);
    },
    repairContent: (db, check) =>
      prepareRegistrationContent(input.name, db, inspected.policies, check),
    async ready() {
      if (!validate(database))
        throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 登记基线未就绪，禁止发布");
      registration = await input.registrations.update(registration, { phase: "active" });
    },
    enabled: async () => (await current()).enabled,
    pairingRequired: Boolean(await input.registrations.actorReplacement(registration)),
    async rejoin(store, check, download) {
      registration = await rejoinDesktopReplicaActor(
        input,
        registration,
        store,
        check,
        async (saved, intent, authorize) => {
          try {
            await download(saved, intent, authorize);
          } finally {
            if (store.driver.db.open && installedRejoin(store.driver.db, intent))
              registration = { ...registration, actor: intent.actor };
          }
        }
      );
      check();
    },
    async provider(signal) {
      const saved = await current();
      signal.throwIfAborted();
      if (!saved.enabled) throw new Error("REPLICA_REGISTRATION_PAUSED: 同步已暂停");
      return input.provider(saved, signal);
    },
  });
  return true;
}

import { mobileArchivePairing } from "./replica-background";
import { createReplicaList } from "@tau/database-replication/object-listing";
import type { ReplicaProgressListener } from "@tau/database-replication/progress";
import { canKeepTableResource } from "@tau/collaboration";
import { isResourceAppearanceLiteral, mediaSourceLocation } from "@tau/collaboration/replication";
import type { CapturedSourceConfiguration } from "@tau/database-replication/captured-source";
import {
  resolveReplicationCatalog,
  type ReplicationCatalogTable,
} from "@tau/database-replication/catalog";
import {
  prepareInlineDocumentMaterial,
  readLegacyInlineDocument,
} from "@tau/database-replication/main/inline-documents";
import { prepareLearningResourceSource } from "@tau/database-replication/main/learning-resources";
import {
  prepareLegacyPdfAnnotation,
  preparePdfAnnotationMaterial,
  type LegacyPdfAnnotation,
} from "@tau/database-replication/main/pdf-annotations";
import {
  assembleMainReplicaSchemaHistory,
  decodeMainReplicaProfileMaterial,
  parseMainReplicaProfilePath,
  type StoredReplicaProfileMaterial,
} from "@tau/database-replication/main/profile-material";
import {
  assertObservedMainReplicaRegistration,
  inspectMainReplicaRegistrationObservation,
  mainReplicaLibraryRequest,
  requestMainReplicaRegistrationObservation,
  type MainReplicaEnrollment,
  type MainReplicaRegistrationObservation,
  type ReplicaLibraryRequest,
} from "@tau/database-replication/main/registration";
import { mainReplicaCaptureTables } from "@tau/database-replication/main/storage";
import {
  replicaPairing,
  requireCurrentReplicaRegistration,
  type ReplicaRegistration,
  type ReplicaRegistrations,
} from "@tau/database-replication/registration";
import { pullReplicaRejoin, type ReplicaObjectProvider } from "@tau/database-replication/transport";
import { mapTableResources, storedFieldModels } from "@tau/database/model";
import {
  mainReplicaStorageTypes,
  requireMainReplicationPolicies,
} from "@tau/db-schema/main-replication";
import type { ReplicationProfile, TableDefinition, TablePolicy } from "@tau/db-schema/replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { invoke } from "@tauri-apps/api/core";
import type { PreparationTrace } from "./content-history-preparation";
import { assertContentWriteContext, type ContentWriteContext } from "./content-write-context";
import { notifyReplicaIntent } from "./database-runtime";
import { trackLibraryRequest } from "./ipc-requests";
import { confirmMobileReplicaActor, rejoinMobileReplicaActor } from "./replica-actor-replacement";
import type { ReplicaInvoke } from "./replica-capture";
import { MobileReplicaHost, type MobileReplicaRegistration } from "./replica-host";
import { mobileReplicaRegistrations } from "./replica-registration-storage";
import { archiveMobileReplicaResource } from "./replica-resources";
import { prepareMobilePdfSessions } from "./replica-session-preparation";
import { bootstrapMobileReplicaWorker, createMobileReplicaWorker } from "./replica-worker/endpoint";

export type NativeRegistrationObservation = Omit<MainReplicaRegistrationObservation, "catalog"> & {
  readonly exitIntent?: string;
  readonly actorRetired: boolean;
  readonly catalog: readonly ReplicationCatalogTable[];
  readonly capture?: CapturedSourceConfiguration;
};
interface ObservationInput {
  readonly backupBeforeCreate?: boolean;
  readonly localReadOnlyPlugins?: readonly string[];
  readonly schemaTables?: readonly string[];
  readonly context: ContentWriteContext;
  readonly check: () => void;
  readonly transport?: ReplicaInvoke;
}

function captureConfiguration(
  registration: ReplicaRegistration,
  policies: Readonly<Record<string, TablePolicy>>,
  retained?: CapturedSourceConfiguration,
  profileHash = registration.profileHash
): CapturedSourceConfiguration {
  return {
    sourceId: registration.sourceId,
    generation: registration.generation,
    epoch: registration.epoch,
    actor: registration.actor,
    profileHash,
    tables: [
      ...new Set([...mainReplicaCaptureTables(policies), ...(retained?.tables ?? [])]),
    ].sort(),
  };
}
export async function observeMobileReplicaRegistration(
  input: ObservationInput,
  command:
    | "replica_registration_observe"
    | "replica_registration_prepare" = "replica_registration_observe"
) {
  input.check();
  assertContentWriteContext(input.context);
  const observation = await trackLibraryRequest(
    (input.transport ?? invoke)<NativeRegistrationObservation>(command, {
      payload: {
        database: input.context.database,
        generation: input.context.generation,
        ...(input.backupBeforeCreate ? { backupBeforeCreate: true } : {}),
        ...(command === "replica_registration_prepare" && input.localReadOnlyPlugins !== undefined
          ? { localReadOnlyPlugins: input.localReadOnlyPlugins }
          : {}),
        ...(command === "replica_registration_prepare" && input.schemaTables
          ? { schemaTables: input.schemaTables }
          : {}),
      },
    }),
    command
  );
  input.check();
  assertContentWriteContext(input.context);
  if (observation.generation !== input.context.generation)
    throw new Error("DATABASE_REPLACED: 同步登记观察已失效");
  return { ...observation, catalog: resolveReplicationCatalog(observation.catalog) };
}
export const prepareMobileReplicaRegistration = (input: ObservationInput) =>
  observeMobileReplicaRegistration(input, "replica_registration_prepare");

function observedProfileHistory(observation: MainReplicaRegistrationObservation) {
  return async (registration: ReplicaRegistration, profile: ReplicationProfile) => {
    const dataScope = registration.dataScope ?? {
      schemaRevision: registration.schemaRevision,
      profile: registration.profileHash,
    };
    if (
      !observation.state &&
      !observation.hasReplicaMaterial &&
      registration.phase === "requested" &&
      registration.initialization === "join"
    )
      return { dataScope };
    const path = parseMainReplicaProfilePath(observation.profilePath, registration);
    const last = path.steps.at(-1);
    if (!last || last.profile !== profile.hash || last.schemaRevision > SCHEMA_REVISION)
      throw new Error("REPLICA_PROFILE_PATH_INVALID: 当前结构与原登记路径不符，原材料保留");
    return { dataScope };
  };
}

export function inspectMobileReplicaRegistration(
  observation: MainReplicaRegistrationObservation,
  registrations: ReplicaRegistrations,
  policies?: (catalog: readonly TableDefinition[]) => Readonly<Record<string, TablePolicy>>
) {
  return inspectMainReplicaRegistrationObservation(
    observation,
    registrations,
    policies,
    observedProfileHistory(observation)
  );
}

export async function describeMobileReplicaLibrary(input: ObservationInput) {
  const observation = await observeMobileReplicaRegistration(input);
  const inspected = await inspectMobileReplicaRegistration(observation, mobileReplicaRegistrations);
  input.check();
  assertContentWriteContext(input.context);
  if (!inspected?.initialized || inspected.registration.phase !== "active")
    throw new Error("REPLICA_PAIRING_NOT_READY: 当前资料库的自动同步尚未就绪");
  const registration = inspected.registration;
  const path = parseMainReplicaProfilePath(observation.profilePath, registration);
  const profiles: Awaited<ReturnType<typeof decodeMainReplicaProfileMaterial>>[] = [];
  if (path.steps.length > 1) {
    const material = await trackLibraryRequest(
      (input.transport ?? invoke)<Record<string, StoredReplicaProfileMaterial>>("replica_upgrade", {
        payload: {
          command: "materials",
          scope: {
            database: input.context.database,
            configuration: captureConfiguration(
              registration,
              inspected.policies,
              observation.capture,
              inspected.profile.hash
            ),
          },
          profiles: path.steps.slice(0, -1).map(step => step.profile),
        },
      }),
      "replica_upgrade"
    );
    input.check();
    assertContentWriteContext(input.context);
    let remaining = 64 * 1024 * 1024;
    for (const step of path.steps.slice(0, -1)) {
      if (!material[step.profile])
        throw new Error("REPLICA_PROFILE_MATERIAL_MISSING: 原规则见证缺失，原材料保留");
      const decoded = await decodeMainReplicaProfileMaterial(
        step.profile,
        material[step.profile],
        remaining
      );
      remaining -= decoded.byteLength;
      profiles.push(decoded);
    }
  }
  const history = await assembleMainReplicaSchemaHistory(
    registration,
    inspected.profile,
    SCHEMA_REVISION,
    path,
    profiles
  );
  input.check();
  assertContentWriteContext(input.context);
  const original = inspected.dataScope;
  const archive = await mobileArchivePairing(input.context);
  input.check();
  if (
    registration.archive &&
    (!archive ||
      registration.archive.target !== archive.target ||
      registration.archive.checkpoint !== archive.checkpoint)
  )
    throw new Error("REPLICA_PAIRING_NOT_READY");
  return replicaPairing(registration, {
    archive,
    profileHash: inspected.profile.hash,
    schemaRevision: SCHEMA_REVISION,
    ...(original &&
    (original.profile !== inspected.profile.hash || original.schemaRevision !== SCHEMA_REVISION)
      ? { dataScope: original }
      : {}),
    ...(history ? { schemaHistory: history.hash } : {}),
  });
}

interface ActivationLocation {
  table: string;
  step?: string;
  field?: string;
  rowId?: string;
  noteIndex?: number;
  content?: PreparationTrace;
}

export interface ActivationTrace {
  stage: string;
  location?: ActivationLocation;
}

export async function requestMobileReplicaRegistration(
  input: ObservationInput & {
    readonly trace?: ActivationTrace;
    readonly enrollment: MainReplicaEnrollment;
    readonly onProgress?: ReplicaProgressListener;
    readonly onMissingSession?: () => void;
    readonly registrations?: ReplicaRegistrations;
    readonly policies?: (
      catalog: readonly TableDefinition[]
    ) => Readonly<Record<string, TablePolicy>>;
  }
): Promise<ReplicaRegistration> {
  const check = () => {
    input.check();
    assertContentWriteContext(input.context);
  };
  const trace: ActivationTrace = input.trace ?? { stage: "preparing" };
  if (input.enrollment.initialization === "create") {
    trace.stage = "backing-up";
    input.onProgress?.({ stage: "backing-up" });
  }
  const observed = await observeMobileReplicaRegistration({
    ...input,
    backupBeforeCreate: input.enrollment.initialization === "create",
  });
  trace.stage = "preparing";
  input.onProgress?.({ stage: "preparing" });
  const policies = (input.policies ?? requireMainReplicationPolicies)(observed.catalog);
  const requestPdf = async <T>(
    command:
      | "replica_pdf_sources"
      | "replica_pdf_annotations"
      | "replica_pdf_sessions"
      | "replica_file_sources",
    data: object
  ) => {
    check();
    const result = await trackLibraryRequest(
      (input.transport ?? invoke)<T>(command, {
        payload: {
          scope: { database: input.context.database, generation: input.context.generation },
          ...data,
        },
      }),
      command
    );
    check();
    return result;
  };
  if (
    input.enrollment.initialization === "create" &&
    !observed.hasReplicaMaterial &&
    observed.sourceId
  ) {
    for (const { table, column } of [
      "diary_entries",
      "articles",
      "video_notes",
      "audio_note_sources",
      "web_link",
      "transcriptions",
      "resource_sync_blacklist",
      "data_tables",
      "project",
      "database_item",
      "vibe_learning_project",
      "flashcards",
      "vl_quiz_item",
      "vibe_learning_resources",
      "ebook_annotations",
    ].flatMap<{ table: string; column?: string }>(table =>
      table === "diary_entries"
        ? ["weather", "mood"].map(column => ({ table, column }))
        : ["flashcards", "vl_quiz_item"].includes(table)
          ? ["prompt", "detail", "answerRich", "explanationRich"].map(column => ({ table, column }))
          : [{ table, column: undefined }]
    )) {
      if (!policies[table] || (policies[table].scope ?? "fact") !== "fact") continue;
      const field =
        column === "answerRich" || column === "explanationRich"
          ? `data.${column}`
          : (column ??
            (["project", "database_item", "vibe_learning_project"].includes(table)
              ? "desc"
              : table === "ebook_annotations"
                ? "notes"
                : undefined));
      let after: string | null = null;
      while (true) {
        trace.location = { table, field };
        const page: {
          source: string;
          rows: {
            id: string;
            metadata: string;
            speakers: string | null;
            fingerprint: string;
            coverPath?: string;
          }[];
        } = await requestPdf("replica_file_sources", { table, column, after });
        if (page.source !== observed.sourceId) throw new Error("媒体来源已变化，原行保留");
        if (!page.rows.length) break;
        const archive = (reference: string) =>
          archiveMobileReplicaResource(
            {
              database: input.context.database,
              generation: input.context.generation,
              sourceId: page.source,
            },
            reference,
            check,
            input.transport,
            true
          );
        for (const row of page.rows) {
          const locationTrace: ActivationLocation = {
            table,
            field,
            rowId: row.id,
          };
          trace.location = locationTrace;
          const meta = JSON.parse(row.metadata);
          if (table === "vibe_learning_resources") {
            const prepared = await prepareLearningResourceSource(meta, archive);
            if (!prepared.markdownResource && prepared.markdownPath)
              prepared.markdownResource = await archive(
                prepared.markdownPath.startsWith("tau-resource:")
                  ? prepared.markdownPath
                  : `~/.editor/${prepared.markdownPath}`
              );
            check();
            if (JSON.stringify(prepared) !== JSON.stringify(meta))
              await requestPdf("replica_file_sources", {
                table,
                after,
                commit: {
                  id: row.id,
                  source: page.source,
                  fingerprint: row.fingerprint,
                  metadata: JSON.stringify(prepared),
                },
              });
            after = row.id;
            continue;
          }
          if (
            [
              "project",
              "database_item",
              "vibe_learning_project",
              "flashcards",
              "vl_quiz_item",
              "ebook_annotations",
            ].includes(table)
          ) {
            const { mobileInlineContractExtensions, mobileFlashcardContractGroups } =
              await import("./editor-base-extensions");
            const { mobileContentPlugins } = await import("../app/plugins/content");
            const catalog = ["flashcards", "vl_quiz_item"].includes(table)
              ? await mobileContentPlugins.prepareElementContracts(mobileFlashcardContractGroups)
              : await mobileContentPlugins.prepareEditorContracts(mobileInlineContractExtensions);
            check();
            const access = {
              check,
              onNote: (index: number | undefined) => {
                locationTrace.noteIndex = index;
              },
              content: (
                nodes: readonly unknown[],
                contracts?: import("@tau/db-schema/content-contracts").ContentContractDictionary
              ) => catalog.createDocument(nodes as import("slate").Descendant[], contracts),
              resource: archive,
            };
            let metadata: string;
            if (table === "ebook_annotations") {
              const prepared = await preparePdfAnnotationMaterial({ notes: meta.notes }, access);
              metadata = JSON.stringify({ ...meta, notes: prepared.notes });
            } else {
              const prepared = await prepareInlineDocumentMaterial(
                {
                  content: ["flashcards", "vl_quiz_item"].includes(table)
                    ? readLegacyInlineDocument(meta.raw)
                    : meta.content,
                  contracts: meta.contracts,
                },
                access
              );
              metadata = JSON.stringify({
                ...meta,
                content: prepared.content,
                contracts: prepared.contracts,
              });
              if (
                ["flashcards", "vl_quiz_item"].includes(table) &&
                JSON.stringify(prepared.content) === meta.raw &&
                JSON.stringify(prepared.contracts) === JSON.stringify(meta.contracts)
              ) {
                after = row.id;
                continue;
              }
            }
            if (metadata !== row.metadata)
              await requestPdf("replica_file_sources", {
                table,
                column,
                after,
                commit: { id: row.id, source: page.source, fingerprint: row.fingerprint, metadata },
              });
            after = row.id;
            continue;
          }
          if (table === "data_tables") {
            const rows = await mapTableResources(
              meta.columns,
              meta.rows,
              storedFieldModels,
              async (reference, field, local) => {
                check();
                if (canKeepTableResource(reference, field, local)) return reference;
                return archive(reference);
              }
            );
            check();
            if (JSON.stringify(rows) !== JSON.stringify(meta.rows)) {
              if (JSON.stringify(meta) !== row.metadata)
                throw new Error("旧表格 JSON 无法无损改写，原行保留");
              await requestPdf("replica_file_sources", {
                table,
                after,
                commit: {
                  id: row.id,
                  source: page.source,
                  fingerprint: row.fingerprint,
                  metadata: JSON.stringify({ ...meta, rows }),
                },
              });
            }
            after = row.id;
            continue;
          }
          const location = mediaSourceLocation(meta);
          let reference: string | undefined;
          try {
            reference =
              location?.reference &&
              !(table === "articles" && isResourceAppearanceLiteral(location.reference)) &&
              !(
                ["url", "value"].includes(location.field) &&
                /^https?:\/\//i.test(location.reference)
              )
                ? await archive(location.reference)
                : location?.reference;
          } catch (error) {
            check();
            if (table !== "resource_sync_blacklist") throw error;
            after = row.id;
            continue;
          }
          const coverPath =
            row.coverPath && !isResourceAppearanceLiteral(row.coverPath)
              ? await archive(row.coverPath)
              : row.coverPath;
          if (
            coverPath !== row.coverPath ||
            (location && reference !== location.reference) ||
            row.speakers === "" ||
            row.speakers === null
          )
            await requestPdf("replica_file_sources", {
              table,
              column,
              commit: {
                id: row.id,
                source: page.source,
                fingerprint: row.fingerprint,
                coverPath: coverPath !== row.coverPath ? coverPath : undefined,
                metadata: location
                  ? JSON.stringify({ ...meta, [location.field]: reference })
                  : row.metadata,
              },
            });
          after = row.id;
        }
      }
    }
  }
  for (const table of ["pdfs", "ebooks"] as const)
    if (
      input.enrollment.initialization === "create" &&
      !observed.hasReplicaMaterial &&
      observed.sourceId &&
      policies[table] &&
      (policies[table].scope ?? "fact") === "fact"
    ) {
      let after: string | null = null;
      while (true) {
        trace.location = { table };
        const page: {
          source: string;
          rows: {
            id: string;
            reference: string;
            fingerprint: string;
            originalUnavailable?: boolean;
          }[];
        } = await requestPdf("replica_pdf_sources", { table, after });
        if (page.source !== observed.sourceId)
          throw new Error("PDF 原件来源已变化，原行和文件保留");
        if (!page.rows.length) break;
        for (const row of page.rows) {
          trace.location = { table, rowId: row.id };
          if (!row.originalUnavailable && !row.reference.startsWith("tau-resource:")) {
            const reference = await archiveMobileReplicaResource(
              {
                database: input.context.database,
                generation: input.context.generation,
                sourceId: page.source,
              },
              row.reference,
              check,
              input.transport,
              true
            );
            await requestPdf("replica_pdf_sources", {
              table,
              commit: { id: row.id, source: page.source, fingerprint: row.fingerprint, reference },
            });
          }
          after = row.id;
        }
      }
    }
  if (
    input.enrollment.initialization === "create" &&
    !observed.hasReplicaMaterial &&
    observed.sourceId &&
    policies.pdf_annotations &&
    (policies.pdf_annotations.scope ?? "fact") === "fact"
  ) {
    let after: string | null = null;
    while (true) {
      trace.location = { table: "pdf_annotations" };
      const page: { source: string; rows: LegacyPdfAnnotation[] } = await requestPdf(
        "replica_pdf_annotations",
        { after }
      );
      if (page.source !== observed.sourceId) throw new Error("PDF 批注原来源已变化，原材料保留");
      if (!page.rows.length) break;
      const { mobileInlineContractExtensions } = await import("./editor-base-extensions");
      const { mobileContentPlugins } = await import("../app/plugins/content");
      const catalog = await mobileContentPlugins.prepareEditorContracts(
        mobileInlineContractExtensions
      );
      check();
      for (const row of page.rows) {
        const location: ActivationLocation = {
          table: "pdf_annotations",
          rowId: row.id,
        };
        trace.location = location;
        const prepared = await prepareLegacyPdfAnnotation(row, page.source, {
          onNote: index => {
            location.noteIndex = index;
            location.field = index === undefined ? undefined : "notes";
          },
          check,
          content: (nodes, contracts) =>
            catalog.createDocument(nodes as import("slate").Descendant[], contracts),
          resource: reference =>
            archiveMobileReplicaResource(
              {
                database: input.context.database,
                generation: input.context.generation,
                sourceId: page.source,
              },
              reference,
              check,
              input.transport,
              true
            ),
        });
        await requestPdf("replica_pdf_annotations", {
          commit: { id: row.id, source: page.source, fingerprint: row.fingerprint, ...prepared },
        });
        after = row.id;
      }
    }
  }
  if (
    input.enrollment.initialization === "create" &&
    !observed.hasReplicaMaterial &&
    observed.sourceId &&
    policies.chat_session &&
    (policies.chat_session.scope ?? "fact") === "fact" &&
    policies.chat_session_records &&
    (policies.chat_session_records.scope ?? "fact") === "fact"
  ) {
    const sourceId = observed.sourceId;
    trace.location = undefined;
    trace.stage = "preparing-sessions";
    await prepareMobilePdfSessions({
      onStep: step => {
        trace.location = { table: "chat_session_records", step };
      },
      onMissingSession: input.onMissingSession,
      check,
      request: request => requestPdf("replica_pdf_sessions", { source: sourceId, request }),
      resource: reference =>
        archiveMobileReplicaResource(
          {
            database: input.context.database,
            generation: input.context.generation,
            sourceId,
          },
          reference,
          check,
          input.transport,
          true
        ),
    });
  }
  trace.location = undefined;
  trace.stage = "preparing-registration";
  if (input.enrollment.initialization === "create")
    await prepareMobileReplicaRegistration({
      ...input,
      schemaTables: Object.entries(policies)
        .filter(([, policy]) => (policy.scope ?? "fact") === "fact")
        .map(([name]) => name),
    });
  if (
    input.enrollment.initialization === "create" &&
    !observed.hasReplicaMaterial &&
    mainReplicaStorageTypes(policies).includes("content")
  ) {
    const tauri = await import("./tauri");
    const { prepareLocalContent } = await import("./content-preparation");
    let after = 0,
      completed = 0,
      total: number | undefined;
    while (true) {
      check();
      trace.stage = "preparing-content";
      trace.location = { table: "contents" };
      const page = await tauri.readContentPreparationPage(
        input.context,
        {
          after,
          limit: 16,
          pendingOnly: false,
        },
        input.transport
      );
      check();
      if (!after) {
        total = page.total;
        input.onProgress?.({ stage: "preparing-content", completed, total });
      }
      for (const id of page.contentIds) {
        const content: PreparationTrace = { step: "read" };
        trace.location = { table: "contents", field: "content", rowId: String(id), content };
        const result = await prepareLocalContent(
          id,
          input.context,
          check,
          undefined,
          true,
          content
        );
        check();
        if (
          result.status === "failed" ||
          result.status === "pending" ||
          ("pending" in result && result.pending)
        )
          throw new Error(`REPLICA_BASELINE_NOT_READY: 正文 ${id} 尚未完成准备，原材料保留`);
      }
      completed += page.contentIds.length;
      input.onProgress?.({
        stage: "preparing-content",
        completed,
        total: !page.hasMore ? completed : total && completed < total ? total : undefined,
      });
      if (!page.hasMore) break;
      after = page.after;
    }
  }
  trace.location = undefined;
  trace.stage = "registering";
  input.onProgress?.({ stage: "registering" });
  const registration = await requestMainReplicaRegistrationObservation(
    await observeMobileReplicaRegistration(input),
    input.registrations ?? mobileReplicaRegistrations,
    input.enrollment,
    input.policies,
    check
  );
  check();
  notifyReplicaIntent(input.context.database);
  return registration;
}

async function observeReplicaCandidate(
  candidate: ReplicaLibraryRequest,
  input: Pick<ObservationInput, "check" | "transport">,
  command: "replica_library_prepare" | "replica_library_observe"
) {
  input.check();
  const value = await trackLibraryRequest(
    (input.transport ?? invoke)<NativeRegistrationObservation>(command, { payload: candidate }),
    command
  );
  input.check();
  if (value.generation !== candidate.id) throw new Error("DATABASE_REPLACED: 配对候选代次已变化");
  return { ...value, catalog: resolveReplicationCatalog(value.catalog) };
}

export async function prepareMobileReplicaLibrary(input: {
  readonly id: string;
  readonly name: string;
  readonly enrollment: Extract<MainReplicaEnrollment, { initialization: "join" }>;
  readonly check: () => void;
  readonly transport?: ReplicaInvoke;
  readonly registrations?: ReplicaRegistrations;
  readonly policies?: (
    catalog: readonly TableDefinition[]
  ) => Readonly<Record<string, TablePolicy>>;
}) {
  const candidate = mainReplicaLibraryRequest(input.id, input.name, input.enrollment);
  const observe = () => observeReplicaCandidate(candidate, input, "replica_library_prepare");
  const registration = await requestMainReplicaRegistrationObservation(
    await observe(),
    input.registrations ?? mobileReplicaRegistrations,
    input.enrollment,
    input.policies,
    input.check
  );
  const observation = await observe();
  await inspectMobileReplicaRegistration(
    observation,
    input.registrations ?? mobileReplicaRegistrations,
    input.policies
  );
  return { candidate, registration };
}

export async function installMobileReplicaLibrary(
  input: Parameters<typeof prepareMobileReplicaLibrary>[0] & {
    readonly onProgress?: ReplicaProgressListener;
    readonly rejoin?: {
      provider: ReplicaObjectProvider;
      retired: { actor: string; digest: string };
    };
    readonly checkpointProvider: Pick<
      ReplicaObjectProvider,
      "get" | "archive" | "guardArchiveJoin" | "targetIdentity" | "isCurrent"
    > &
      Partial<Pick<ReplicaObjectProvider, "list">> & { ensureConnected?(): Promise<void> };
    readonly signal?: AbortSignal;
  }
) {
  const check = () => {
    input.check();
    input.signal?.throwIfAborted();
  };
  check();
  const prepared = await prepareMobileReplicaLibrary({ ...input, check });
  const registrations = input.registrations ?? mobileReplicaRegistrations;
  let registration = prepared.registration;
  const current = async () => {
    check();
    registration = await requireCurrentReplicaRegistration(registrations, registration);
    check();
    if (!registration.enabled)
      throw new Error("REPLICA_REGISTRATION_PAUSED: 首次加入已暂停，原候选保留");
    return registration;
  };
  const observe = () =>
    observeReplicaCandidate(prepared.candidate, { ...input, check }, "replica_library_observe");
  const observed = await observe();
  const inspected = await inspectMobileReplicaRegistration(observed, registrations, input.policies);
  if (!inspected) throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 候选缺少原登记");
  await current();
  const configuration = captureConfiguration(
    registration,
    inspected.policies,
    observed.capture,
    inspected.profile.hash
  );
  const scope = { candidate: prepared.candidate, configuration };
  const invokeCandidate = input.transport ?? invoke;
  const lease = await trackLibraryRequest(
    invokeCandidate<string>("replica_library_bootstrap_open", { payload: scope }),
    "replica_library_bootstrap_open"
  );
  if (typeof lease !== "string" || !lease || lease.length > 256)
    throw new Error("REPLICA_REPLY_INVALID: 候选租约回执无效");
  let guardRejoin: (() => Promise<void>) | undefined;
  let result:
    | {
        ok: true;
        value: typeof prepared & {
          configuration: CapturedSourceConfiguration;
          guardRejoin?: () => Promise<void>;
        };
      }
    | { ok: false; error: unknown };
  const listCheckpointObjects =
    input.checkpointProvider.list && createReplicaList(input.checkpointProvider);
  try {
    check();
    const transport: ReplicaInvoke = async <T>(
      command: string,
      args: { payload: unknown }
    ): Promise<T> => {
      const cleanup =
        (command === "replica_storage" &&
          !!args.payload &&
          typeof args.payload === "object" &&
          Reflect.get(args.payload, "command") === "close") ||
        command === "replica_snapshot_release" ||
        (command === "replica_changeset_transfer" &&
          args.payload &&
          typeof args.payload === "object" &&
          Reflect.get(args.payload, "command") === "release");
      if (!cleanup) await current();
      let target: string, payload: unknown;
      if (command === "replica_bootstrap_observe") {
        target = "replica_library_bootstrap_observe";
        payload = { lease };
      } else if (command === "replica_bootstrap_commit") {
        const proposal = args.payload as {
          expected: unknown;
          bytes: unknown;
          join: unknown;
          metadataStorage?: 2;
        };
        target = "replica_library_bootstrap_commit";
        payload = {
          lease,
          expected: proposal.expected,
          bytes: proposal.bytes,
          join: proposal.join,
          metadataStorage: proposal.metadataStorage,
        };
      } else if (
        [
          "replica_storage",
          ...(input.rejoin
            ? ["replica_capture_registration", "replica_capture_observe", "replica_endpoint"]
            : []),
          "replica_snapshot_open",
          "replica_snapshot_read",
          "replica_snapshot_release",
          "replica_changeset_transfer",
        ].includes(command)
      ) {
        target = "replica_library_bootstrap_planning";
        payload = { lease, command, payload: args.payload };
      } else throw new Error("REPLICA_REQUEST_INVALID: 独立候选只允许基线观察与提交");
      const value = await invokeCandidate<T>(target, { payload });
      if (!cleanup) await current();
      return value;
    };
    await input.checkpointProvider.ensureConnected?.();
    await bootstrapMobileReplicaWorker(
      { database: prepared.candidate.name, configuration },
      {
        policies: inspected.policies,
        bootstrap: "join",
        schemaRevision: SCHEMA_REVISION,
        profileAnchor: registration,
      },
      check,
      transport,
      {
        async guardArchiveJoin() {
          await current();
          await input.checkpointProvider.guardArchiveJoin?.();
          await current();
        },
        ...(input.checkpointProvider.archive
          ? {
              get targetIdentity() {
                return input.checkpointProvider.targetIdentity;
              },
              isCurrent: () => input.checkpointProvider.isCurrent?.() !== false,
              archive: async (
                command: import("@tau/database-replication/archive-coordinator").ReplicaArchiveCommand
              ) => {
                await current();
                const result = await input.checkpointProvider.archive?.(command);
                await current();
                return result;
              },
            }
          : {}),
        ...(listCheckpointObjects
          ? {
              async list(prefix: string, after?: string) {
                await current();
                const value = await listCheckpointObjects(prefix, after);
                await current();
                return value;
              },
            }
          : {}),
        async get(name) {
          await current();
          const value = await input.checkpointProvider.get(name);
          await current();
          return value;
        },
      },
      input.signal,
      input.onProgress
    );
    await current();
    if (
      !assertObservedMainReplicaRegistration(await observe(), {
        ...registration,
        profileHash: inspected.profile.hash,
      })
    )
      throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 候选基线未就绪，禁止发布");
    if (input.rejoin) {
      const worker = await createMobileReplicaWorker(
        { database: prepared.candidate.name, configuration },
        { policies: inspected.policies, profile: inspected.profile, profileAnchor: registration },
        check,
        transport,
        input.signal
      );
      try {
        guardRejoin = await pullReplicaRejoin(
          worker.endpoint,
          input.rejoin.provider,
          SCHEMA_REVISION,
          inspected.dataScope,
          check,
          input.rejoin.retired
        );
      } finally {
        await worker.close();
      }
    }
    input.onProgress?.({ stage: "registering" });
    registration = await registrations.update(await current(), { phase: "active" });
    check();
    result = { ok: true, value: { ...prepared, registration, configuration, guardRejoin } };
  } catch (error) {
    result = { ok: false, error };
  }
  try {
    await trackLibraryRequest(
      invokeCandidate<void>("replica_library_bootstrap_close", { payload: { lease } }),
      "replica_library_bootstrap_close"
    );
  } catch (cleanup) {
    result = {
      ok: false,
      error: result.ok
        ? cleanup
        : new AggregateError(
            [result.error, cleanup],
            `候选安装与租约释放失败：${result.error instanceof Error ? result.error.message : String(result.error)}`
          ),
    };
  }
  if (!result.ok) throw result.error;
  return result.value;
}

export async function publishMobileReplicaLibrary(
  input: Parameters<typeof prepareMobileReplicaLibrary>[0] & { readonly signal?: AbortSignal }
) {
  const check = () => {
    input.check();
    input.signal?.throwIfAborted();
  };
  const candidate = mainReplicaLibraryRequest(input.id, input.name, input.enrollment);
  const registrations = input.registrations ?? mobileReplicaRegistrations;
  const observe = async () => {
    check();
    const value = await trackLibraryRequest(
      (input.transport ?? invoke)<NativeRegistrationObservation & { published: boolean }>(
        "replica_library_publication_observe",
        { payload: candidate }
      ),
      "replica_library_publication_observe"
    );
    check();
    if (value.generation !== candidate.id || typeof value.published !== "boolean")
      throw new Error("REPLICA_REPLY_INVALID: 发布观察回执无效");
    return { ...value, catalog: resolveReplicationCatalog(value.catalog) };
  };
  // 发布重试只观察原目标，不能重新准备或安装已迁出的候选。
  const observed = await observe();
  const inspected = await inspectMobileReplicaRegistration(observed, registrations, input.policies);
  if (!inspected || !inspected.initialized)
    throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 候选基线未就绪，禁止发布");
  let registration = inspected.registration;
  const current = async () => {
    check();
    registration = await requireCurrentReplicaRegistration(registrations, registration);
    check();
    if (!registration.enabled || registration.phase !== "active")
      throw new Error("REPLICA_REGISTRATION_PAUSED: 发布须有原活动登记，原材料保留");
  };
  await current();
  const configuration = captureConfiguration(
    registration,
    inspected.policies,
    observed.capture,
    inspected.profile.hash
  );
  const published = await trackLibraryRequest(
    (input.transport ?? invoke)<{ database: string; generation: string }>(
      "replica_library_publish",
      { payload: { candidate, configuration } }
    ),
    "replica_library_publish"
  );
  await current();
  if (published.database !== candidate.name || published.generation !== candidate.id)
    throw new Error("REPLICA_REPLY_INVALID: 正式资料库发布回执无效");
  const confirmed = await observe();
  const verified = await inspectMobileReplicaRegistration(confirmed, registrations, input.policies);
  if (!confirmed.published || !verified?.initialized)
    throw new Error("REPLICA_PUBLICATION_PENDING: 正式资料库尚未确认，固定目标保留");
  assertObservedMainReplicaRegistration(confirmed, {
    ...registration,
    profileHash: inspected.profile.hash,
  });
  await current();
  return { candidate, registration, database: published.database };
}

export async function restoreMobileReplicaRegistration(input: {
  readonly preparation?: MobileReplicaRegistration["preparation"];
  readonly context: ContentWriteContext;
  readonly registrations: ReplicaRegistrations;
  readonly supportsBackground?: (providerId: string) => boolean;
  readonly provider: (
    registration: ReplicaRegistration,
    signal: AbortSignal,
    checkSession: () => void,
    task: Parameters<MobileReplicaRegistration["provider"]>[2]
  ) => ReturnType<MobileReplicaRegistration["provider"]>;
  readonly check: () => void;
  readonly transport?: ReplicaInvoke;
  readonly policies?: (
    catalog: readonly TableDefinition[]
  ) => Readonly<Record<string, TablePolicy>>;
}): Promise<MobileReplicaHost | undefined> {
  const check = () => {
    input.check();
    assertContentWriteContext(input.context);
  };
  const observe = () => observeMobileReplicaRegistration(input);
  const observation = await observe();
  if (observation.exitIntent && !observation.hasReplicaMaterial)
    await input.registrations.completeExit(observation.generation, observation.exitIntent);
  const pending = await confirmMobileReplicaActor({
    database: input.context.database,
    observation,
    registrations: input.registrations,
    transport: input.transport,
    check,
  });
  const inspected = await inspectMobileReplicaRegistration(
    observation,
    input.registrations,
    input.policies
  );
  check();
  if (!inspected) return;
  let registration = inspected.registration;
  const captured = observation.capture;
  if (
    captured &&
    (captured.sourceId !== registration.sourceId ||
      captured.generation !== registration.generation ||
      captured.epoch !== registration.epoch ||
      captured.actor !== registration.actor ||
      captured.profileHash !== inspected.profile.hash)
  )
    throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 原捕获配置身份不匹配，原材料保留");
  const current = async () => {
    check();
    const saved = await requireCurrentReplicaRegistration(input.registrations, registration);
    check();
    registration = saved;
    return saved;
  };
  return new MobileReplicaHost(
    {
      pairingRequired: observation.actorRetired || !!pending,
      preparation: input.preparation,
      async pendingLocal(scope) {
        const result = await (input.transport ?? invoke)<{ pendingLocal: boolean }>(
          "replica_capture_observe",
          { payload: scope }
        );
        check();
        if (typeof result.pendingLocal !== "boolean")
          throw new Error("REPLICA_REPLY_INVALID: 本机待同步回执无效");
        return result.pendingLocal;
      },
      uploadPolicy: input.registrations.uploadPolicy(registration),
      schedule: {
        read: () => input.registrations.readSyncConfiguration(registration.generation),
        write: value =>
          input.registrations.writeSyncConfiguration(registration.generation, value, check),
      },
      scope: {
        database: input.context.database,
        configuration: captureConfiguration(
          registration,
          inspected.policies,
          captured,
          inspected.profile.hash
        ),
      },
      options: {
        policies: inspected.policies,
        profile: inspected.profile,
        profileAnchor: {
          sourceId: registration.sourceId,
          generation: registration.generation,
          epoch: registration.epoch,
          actor: registration.actor,
          profileHash: registration.profileHash,
          schemaRevision: registration.schemaRevision,
          dataScope: registration.dataScope,
          schemaHistory: registration.schemaHistory,
          archive: registration.archive,
        },
        ...(!inspected.initialized
          ? registration.initialization === "join"
            ? { bootstrap: "join" as const, schemaRevision: SCHEMA_REVISION }
            : { bootstrap: "create" as const }
          : {}),
      },
      schemaRevision: inspected.library.schemaRevision,
      dataScope: inspected.dataScope,
      enabled: async () => (await current()).enabled,
      async rejoin(pairing, signal, active) {
        return rejoinMobileReplicaActor({
          registration,
          registrations: input.registrations,
          scope: {
            database: input.context.database,
            configuration: captureConfiguration(
              registration,
              inspected.policies,
              captured,
              inspected.profile.hash
            ),
          },
          pairing,
          provider: () => input.provider(registration, signal, active, {}),
          check: active,
          transport: input.transport,
          policies: input.policies,
        });
      },
      async ready() {
        if (
          !assertObservedMainReplicaRegistration(await observe(), {
            ...registration,
            profileHash: inspected.profile.hash,
          })
        )
          throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 登记基线未就绪，禁止发布");
        registration = await input.registrations.update(await current(), { phase: "active" });
        check();
      },
      supportsBackground: () => input.supportsBackground?.(registration.providerId) ?? false,
      async provider(signal, checkSession, task) {
        const saved = await current();
        signal.throwIfAborted();
        if (!saved.enabled) throw new Error("REPLICA_REGISTRATION_PAUSED: 同步已暂停");
        return input.provider(saved, signal, checkSession, task);
      },
    },
    check,
    input.transport
  );
}

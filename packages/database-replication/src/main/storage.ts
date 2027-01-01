import { pdfInkValidator, validateIncomingPdfInk } from "./pdf-ink";
import { localDate } from "./task-time";
import { taskRecurrenceProjection } from "./task-recurrence-projection";
import { entityRetentionProjection } from "./retained-references";
import { tableReplicaProjection } from "./table-projection";
import { replayWhiteboardEdits } from "./whiteboard-replay";
import { whiteboardReplicaProjection } from "./whiteboard-projection";
import {
  mainReplicaStorageTypes,
  mainReplicaLocalScope,
  type MainReplicaStorage,
} from "@tau/db-schema/main-replication";
import { REPLICA_METADATA, type TablePolicy } from "@tau/db-schema/replication";
import type { ReplicaProjectorFactory } from "../projections";
import type { ReplicaStoreOptions } from "../store";
import { calendarRecordProjection } from "./calendar-record-projection";
import { flashcardReplicaProjection } from "./flashcard-projection";
import {
  contentCaptureGroupEnds,
  contentObservationTables,
  createContentPublicationPolicy,
} from "./content-publication";
import { chatSessionReplicaProjection } from "./chat-session-projection";
import replicaVersion from "@tau/db-schema/schema/replication-version.json";
import { mainReplicaRootContributor, type MainReplicaRootPorts } from "./retention-roots";
import {
  admitReplicaHistoryGcPublication,
  planHistoryGcRecovery,
  prepareReplicaHistoryGcApply,
  deferReplicaHistoryGcApply,
  readReplicaHistoryGcAdmission,
} from "./history-gc-exchange";

export interface MainReplicaStoragePorts {
  readonly taskDay?: () => string;
  readonly content?: ReplicaProjectorFactory;
  readonly localWhiteboard?: Parameters<typeof whiteboardReplicaProjection>[3];
  readonly readContentCheckpoint?: Parameters<typeof createContentPublicationPolicy>[0];
  readonly retention?: MainReplicaRootPorts;
}

export function mainReplicaProtocolOptions() {
  return {
    protocolEpoch: replicaVersion.protocolEpoch,
    compatibleReadEpochs: [...replicaVersion.compatibleReadEpochs],
  };
}

/** 同一存储类型的投影与发布屏障必须配套，提供方只负责字节。 */
export function mainReplicaStoreOptions(
  policies: Readonly<Record<string, TablePolicy>>,
  ports: MainReplicaStoragePorts
): Pick<
  ReplicaStoreOptions,
  | "projector"
  | "publicationPolicy"
  | "captureGroupEnds"
  | "localScope"
  | "protocolEpoch"
  | "compatibleReadEpochs"
  | "localRoots"
  | "admitMaintenancePublication"
  | "planMaintenanceRecovery"
  | "validateIncoming"
  | "prepareApply"
  | "deferApply"
  | "readAdmission"
  | "lateEventPolicy"
  | "replayByRow"
  | "replayDisjoint"
  | "metadataStorage"
  | "verificationScope"
  | "verificationScopeKind"
> {
  const types = mainReplicaStorageTypes(policies),
    localScope = mainReplicaLocalScope(policies);
  const handlers: Record<MainReplicaStorage, ReplicaProjectorFactory | undefined> = {
    content: ports.content,
    whiteboard: (db, profile, scope) =>
      whiteboardReplicaProjection(db, profile, scope, ports.localWhiteboard),
    flashcards: flashcardReplicaProjection,
    "calendar-records": calendarRecordProjection,
    "chat-sessions": chatSessionReplicaProjection,
    tables: tableReplicaProjection,
    "task-recurrence": (database, profile) =>
      taskRecurrenceProjection(database, profile, ports.taskDay),
  };
  const factories = types.map(type => {
    const factory = handlers[type];
    if (!factory) throw new Error(`REPLICA_STORAGE_UNAVAILABLE: 当前宿主尚未接入 ${type}`);
    return factory;
  });
  return {
    metadataStorage: 2,
    validateIncoming:
      policies.pdf_ink_strokes || policies.pdf_ink_erasures ? validateIncomingPdfInk : undefined,
    replayDisjoint: replayWhiteboardEdits,
    replayByRow(event) {
      return event.mutations.every(m => {
        if (m.kind !== "update" && !(m.kind === "create" && m.row.birth === "keyed")) return false;
        switch (m.row.table) {
          case "walk_daily_decks":
          case "walk_visits":
            return true;
          case "plugin_kv":
            return (
              m.kind === "update" &&
              Object.keys(m.fields).every(name => name === "update_time" || name === "value")
            );
          case "contents":
          case "cards":
          case "content_ai_meta":
            return (
              m.kind === "update" && Object.keys(m.fields).every(name => name === "update_time")
            );
          case "content_document_states":
            return m.kind === "update" && Object.keys(m.fields).every(name => name === "state");
          case "content_history_versions":
          case "content_history_resources":
            return m.kind === "create";
          default:
            return false;
        }
      });
    },
    lateEventPolicy(event) {
      const mutations = event.mutations;
      if (mutations.every(m => m.row.table === "knowledge_ai_insights")) return "independent";
      if (
        mutations.every(
          m =>
            m.kind === "update" &&
            Object.keys(m.fields).every(field => {
              switch (m.row.table) {
                case "plugin_kv":
                  return field === "update_time" || field === "value";
                case "content_ai_meta":
                  return field === "update_time";
                case "walk_visits":
                  return ["last_seen_time", "seen_count", "update_time"].includes(field);
                default:
                  return false;
              }
            })
        )
      )
        return "update";
      const addsHistory = mutations.some(
        item => item.row.table === "content_history_versions" && item.kind === "create"
      );
      if (
        mutations.every(m => {
          switch (m.row.table) {
            case "cards":
            case "contents":
              return (
                m.kind === "update" && Object.keys(m.fields).every(field => field === "update_time")
              );
            case "content_document_states":
              return m.kind === "update" && Object.keys(m.fields).every(field => field === "state");
            case "content_history_retirements":
              // 自动归档会与新版本一起追加退役标记。单独退役和改写旧版本仍走完整裁决。
              return m.kind === "create" && addsHistory;
            case "content_history_versions":
            case "content_history_resources":
              return m.kind === "create";
            default:
              return false;
          }
        })
      )
        return "edit";
      return undefined;
    },
    verificationScope: () => ports.taskDay?.() ?? localDate(Date.now()),
    verificationScopeKind: "business-day",
    localRoots: mainReplicaRootContributor(types, ports.retention ?? {}),
    ...mainReplicaProtocolOptions(),
    localScope,
    ...(factories.length
      ? {
          projector(database, profile, scope) {
            // 两类文档可能同时转移同一个目标，全部边落库后再核对一次。
            const entities =
              types.includes("content") && types.includes("whiteboard")
                ? entityRetentionProjection(database, profile, scope)
                : undefined;
            const shared = entities ? { isLocal: () => false, ...scope, entities } : scope;
            const validateInk = pdfInkValidator(database, profile);
            if (validateInk) scope?.onAudit?.(validateInk);
            const projections = factories.map(create => create(database, profile, shared));
            const recurrence = projections[types.indexOf("task-recurrence")];
            return {
              // 消息数量随会话文件直接落库，文件名仍由会话投影按身份补齐。
              ignoredUpdateColumns: types.includes("chat-sessions")
                ? { chat_session: ["message_count"] }
                : undefined,
              refreshDay: previous => recurrence?.refreshDay?.(previous) ?? [],
              localInputs: projections.every(projection => projection.localInputs !== undefined)
                ? [...new Set(projections.flatMap(projection => projection.localInputs ?? []))]
                : undefined,
              canProjectLocalChange: change =>
                projections.every(
                  projection =>
                    !projection.localInputs?.includes(change.table) ||
                    projection.canProjectLocalChange?.(change) === true
                ),
              tables: [...new Set(projections.flatMap(projection => projection.tables))],
              validateQueued(changes) {
                validateInk?.(changes);
                for (const projection of projections) projection.validateQueued?.(changes);
              },
              apply(changes, source, logicalTables) {
                validateInk?.(changes);
                entities?.begin();
                const changed = new Set(
                  projections.flatMap(projection =>
                    projection.apply(changes, source, logicalTables)
                  )
                );
                if (entities?.apply(changes, source, logicalTables))
                  for (const table of entities.tables) changed.add(table);
                return [...changed];
              },
            };
          },
        }
      : {}),
    ...(types.includes("content")
      ? {
          admitMaintenancePublication: admitReplicaHistoryGcPublication,
          planMaintenanceRecovery: planHistoryGcRecovery,
          prepareApply: prepareReplicaHistoryGcApply,
          deferApply: deferReplicaHistoryGcApply,
          readAdmission: readReplicaHistoryGcAdmission,
          captureGroupEnds: contentCaptureGroupEnds,
          publicationPolicy: createContentPublicationPolicy(
            ports.readContentCheckpoint,
            localScope
          ),
        }
      : {}),
  };
}

/** 本机准备回执也会改变发布资格，必须与事实一起进入原生观察。 */
export function mainReplicaCaptureTables(
  policies: Readonly<Record<string, TablePolicy>>
): readonly string[] {
  const metadata = new Set<string>(REPLICA_METADATA);
  const tables = new Set(
    Object.entries(policies)
      .filter(([name, policy]) => !metadata.has(name) && (policy.scope ?? "fact") !== "local")
      .map(([name]) => name)
  );
  if (policies.resource_blobs && (policies.resource_blobs.scope ?? "fact") === "fact")
    tables.add("resource_local_files");
  if (mainReplicaStorageTypes(policies).includes("content"))
    for (const name of contentObservationTables) tables.add(name);
  return [...tables].sort();
}

export function assertMainReplicaCaptureTables(
  policies: Readonly<Record<string, TablePolicy>>,
  tables: readonly string[]
): void {
  const captured = new Set(tables);
  const missing = mainReplicaCaptureTables(policies).filter(name => !captured.has(name));
  if (missing.length)
    throw new Error(
      `REPLICA_CAPTURE_MIGRATION_REQUIRED: 捕获缺少存储依赖 ${missing.join(",")}，原配置和队列保留`
    );
}

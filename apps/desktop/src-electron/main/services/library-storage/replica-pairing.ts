import { throttleReplicaProgress } from "@tau/database-replication/progress";
import { app, BrowserWindow, type WebContents } from "electron";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { describeMainReplicaSchemaHistory } from "@tau/database-replication/main/profile-material";
import { canonicalJson } from "@tau/db-schema/replication";
import { readReplicaPairing, replicaPairing } from "@tau/database-replication/registration";
import { inspectMainReplicaRegistration } from "@tau/database-replication/main/registration";
import { ReplicaProviderSession } from "@tau/database-replication/provider-session";
import {
  publishReplicaLibraryPairing,
  type ReplicaLibraryPairingRequest,
} from "@tau/database-replication/main/library-pairing";
import {
  activationDiagnostics,
  traceActivation,
} from "../../modules/database-replication/activation-diagnostics";
import {
  desktopReplicaPairings,
  desktopReplicaRegistrations,
} from "../../modules/database-replication/registration-storage";
import { PAIRING_WORKSPACE_PREFIX } from "../../../../shared/sync-renderer";
import { getLibraryCatalog, libraryRegistry } from "./host";
import { normalizeLibraryName } from "./files";
import { recoveryOwners } from "./recovery-owner";
import { libraryNameForRequest } from "./request";
import database from "../../modules/database";
import settings from "../../modules/user-setting";
import { pluginSyncSessions, syncRendererWorkspace } from "../plugin-sync";
import { installDesktopReplicaLibrary } from "./replica-installation";
import { publishDesktopReplicaLibrary } from "./replica-publication";

type PairingEvent = { readonly sender: unknown; readonly senderFrame?: unknown };

function pairingOwner(event: PairingEvent) {
  const sender = event.sender as WebContents;
  const window = BrowserWindow.fromWebContents(sender);
  const workspace = syncRendererWorkspace(sender.id);
  if (!window || !workspace || event.senderFrame !== sender.mainFrame)
    throw new Error("REPLICA_PROVIDER_UNAVAILABLE: 同步服务尚未就绪");
  const owner = recoveryOwners.get(sender);
  const recovery =
    workspace.startsWith(PAIRING_WORKSPACE_PREFIX) && owner?.pairing ? owner : undefined;
  const pairing = recovery?.pairing;
  const name =
    !recovery && database.windowToDatabase.has(window.id)
      ? libraryNameForRequest(event)
      : undefined;
  const checkPairing = (request: ReplicaLibraryPairingRequest) => {
    if (!pairing) return;
    const remote = readReplicaPairing(request.pairing);
    if (remote.sourceId !== pairing.sourceId || remote.epoch !== pairing.epoch)
      throw new Error("REPLICA_PAIRING_CONFLICT: 请使用原资料库的配对码");
  };
  const connection = name ? database.commandConnection(name) : undefined;
  // 同步桥只接受主窗口登记，首次配对还没有可绑定的数据库连接。
  if (
    name
      ? database.formatDatabaseName(workspace) !== database.formatDatabaseName(name)
      : !workspace.startsWith(PAIRING_WORKSPACE_PREFIX)
  )
    throw new Error("DATABASE_REPLACED: 配对所属资料库已断开");
  const check = () => {
    recovery?.check();
    if (
      recovery?.pairing !== pairing ||
      window.isDestroyed() ||
      event.senderFrame !== sender.mainFrame ||
      syncRendererWorkspace(sender.id) !== workspace ||
      (name
        ? libraryNameForRequest(event) !== name ||
          database.commandConnection(name).connectionId !== connection?.connectionId
        : !recovery && database.windowToDatabase.has(window.id))
    )
      throw new Error("DATABASE_REPLACED: 配对所属窗口或原资料库已变化");
  };
  check();
  return { name: name ?? recovery?.name, sender, check, checkPairing };
}

export async function beginDesktopReplicaPairing(
  event: PairingEvent,
  input: ReplicaLibraryPairingRequest
) {
  const owner = pairingOwner(event);
  owner.checkPairing(input);
  const name = normalizeLibraryName(input.name);
  const catalog = await getLibraryCatalog();
  const parent = await catalog.pairingParent(owner.name, name, input.parent);
  owner.check();
  return desktopReplicaPairings.begin({ ...input, name, parent });
}

export async function describeDesktopReplicaLibrary(event: PairingEvent) {
  const name = libraryNameForRequest(event),
    location = libraryRegistry.location(name),
    db = database.getDatabase(name);
  if (!db?.open) throw new Error("DATABASE_REPLACED: 当前资料库尚未连接");
  const inspected = await inspectMainReplicaRegistration(
    db,
    location.id,
    desktopReplicaRegistrations
  );
  if (libraryNameForRequest(event) !== name || database.getDatabase(name) !== db)
    throw new Error("DATABASE_REPLACED: 原资料库已变化");
  if (!inspected?.initialized || inspected.registration.phase !== "active")
    throw new Error("REPLICA_PAIRING_NOT_READY: 当前资料库的自动同步尚未就绪");
  const history = await describeMainReplicaSchemaHistory(
    db,
    inspected.registration,
    inspected.profile,
    SCHEMA_REVISION
  );
  if (libraryNameForRequest(event) !== name || database.getDatabase(name) !== db)
    throw new Error("DATABASE_REPLACED: 原资料库已变化");
  const archive = await database.replicaArchivePin(name);
  if (libraryNameForRequest(event) !== name || database.getDatabase(name) !== db)
    throw new Error("DATABASE_REPLACED: 原资料库已变化");
  const original = inspected.dataScope;
  return replicaPairing(inspected.registration, {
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
export async function continueDesktopReplicaPairing(event: PairingEvent, id: string) {
  const { name, sender, check, checkPairing } = pairingOwner(event);
  if (!name) {
    const { libraries } = await (await getLibraryCatalog()).read();
    if (libraries.some(item => item.id !== id))
      throw new Error("DATABASE_REPLACED: 请先打开已有数据库再配对");
    check();
  }
  const options = (request: ReplicaLibraryPairingRequest) => ({
    profileDirectory: app.getPath("userData"),
    id: request.id,
    name: request.name,
    enrollment: {
      initialization: "join" as const,
      providerId: request.providerId,
      pairing: request.pairing,
    },
    registrations: desktopReplicaRegistrations,
    check,
  });
  const onProgress = throttleReplicaProgress(progress => {
    if (!sender.isDestroyed()) sender.send("database:pair-progress", { id, progress });
  });
  onProgress({ stage: "reading-manifest" });
  const result = await publishReplicaLibraryPairing({
    pairings: desktopReplicaPairings,
    id,
    check,
    async install(request) {
      checkPairing(request);
      const pairing = readReplicaPairing(request.pairing);
      const snapshot = await settings.getSettingSnapshot();
      const config = snapshot.sync?.plugin?.configurations?.[request.providerId];
      if (config === undefined)
        throw new Error("REPLICA_PROVIDER_UNAVAILABLE: 原同步服务配置不可用");
      const expected = canonicalJson(config);
      const provider = new ReplicaProviderSession(async signal => {
        check();
        signal.throwIfAborted();
        if (
          canonicalJson(
            (await settings.getSettingSnapshot()).sync.plugin?.configurations?.[request.providerId]
          ) !== expected
        )
          throw new Error("REPLICA_PROVIDER_CHANGED: 原同步服务配置已变化");
        return pluginSyncSessions.openReplica(
          sender.id,
          request.providerId,
          config,
          { source: pairing.sourceId, epoch: pairing.epoch },
          () => {
            try {
              check();
              return !signal.aborted;
            } catch {
              return false;
            }
          }
        );
      });
      let failure: unknown;
      try {
        await traceActivation(request.id, "join", async () => {
          const trace = activationDiagnostics();
          trace?.registered(pairing.sourceId, pairing.epoch);
          trace?.at("pairing-schema", {
            localRevision: SCHEMA_REVISION,
            pairingRevision: pairing.schemaRevision,
            hasSchemaHistory: !!pairing.schemaHistory,
          });
          await installDesktopReplicaLibrary({
            ...options(request),
            checkpointProvider: provider,
            onProgress(progress) {
              trace?.worker(progress);
              onProgress(progress);
            },
          });
        });
      } catch (error) {
        failure = error;
      }
      try {
        await provider.close();
      } catch (error) {
        failure =
          failure === undefined
            ? error
            : new AggregateError([failure, error], "配对与提供方关闭失败，原材料保留");
      }
      if (failure !== undefined) throw failure;
    },
    async publish(request) {
      checkPairing(request);
      onProgress({ stage: "registering" });
      if (!request.parent) throw new Error("REPLICA_PAIRING_TARGET_INVALID: 原配对目标位置缺失");
      return publishDesktopReplicaLibrary({
        ...options(request),
        parent: request.parent,
        registry: libraryRegistry,
      });
    },
  });
  return {
    operation: result.operation,
    ...(result.published ? { location: result.published.location } : {}),
  };
}

export async function finishDesktopReplicaPairing(event: PairingEvent, id: string) {
  const operation = await desktopReplicaPairings.read();
  if (!operation || operation.request.id !== id)
    throw new Error("REPLICA_PAIRING_CONFLICT: 原配对请求已变化");
  const name = libraryNameForRequest(event);
  const check = () => {
    if (
      libraryNameForRequest(event) !== name ||
      libraryRegistry.location(name).id !== id ||
      !database.getDatabase(name)?.open
    )
      throw new Error("REPLICA_PAIRING_PENDING: 原配对目标尚未在此窗口打开");
  };
  check();
  if (operation.phase === "complete") return operation;
  // 切库会卸载发起配对的页面，不能仅依赖渲染端异步保存的设置快照。
  await settings.updateSetting(current => {
    check();
    return { ...current, database: { ...current.database, active: name } };
  });
  check();
  return desktopReplicaPairings.advance(operation, "complete");
}

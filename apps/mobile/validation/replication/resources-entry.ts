import { MobileReplicaHost, type MobileReplicaRegistration } from "../../src/services/replica-host";
import {
  requestMobileReplicaRegistration,
  restoreMobileReplicaRegistration,
} from "../../src/services/replica-registration";
import { setActiveDatabase, databaseReplacementState } from "../../src/services/database-runtime";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import { ReplicaRegistrations } from "@tau/database-replication/registration";
import { HttpReplicaProvider } from "@tau/database-replication/http-provider";
import type { MobileCaptureScope, ReplicaInvoke } from "../../src/services/replica-capture";
import type { WorkerReplicaOptions } from "../../src/services/replica-worker/protocol";
import { settleLibraryRequests } from "../../src/services/ipc-requests";
import type { ReplicaResourceDownloadMode } from "@tau/database-replication/schedule";

let host: MobileReplicaHost | undefined;
let registrations: ReplicaRegistrations | undefined;
let generation = "";
let downloadMode: ReplicaResourceDownloadMode | undefined;
let ordinaryRegistrationRestored = false;
let ordinaryRegistrationEnrolled = false;
let contentPreparation:
  | import("../../src/services/content-preparation").LocalContentPreparation
  | undefined;
let mode: "normal" | "missing" | "corrupt" | "offline" | "lost-upload" = "normal";
let crash: { action: "installChunk" | "resolve"; reference?: string } | undefined;
let closed = false;
let reads = 0,
  uploadedBytes = 0,
  downloadedBytes = 0,
  faults = 0,
  nativeCalls = 0;
let missingParts = 0,
  corruptParts = 0,
  lostUploads = 0;
let nativeChunkReads = 0;
let publishedObjects = 0;
let barrier: { reached(): void; wait: Promise<void> } | undefined;
let barrierReached: Promise<void> | undefined;
let releaseBarrier: (() => void) | undefined;
function registrationStore() {
  return (registrations ??= new ReplicaRegistrations({
    read: async key => localStorage.getItem(key) ?? undefined,
    async compare(key, expected, value) {
      if ((localStorage.getItem(key) ?? undefined) !== expected) return false;
      localStorage.setItem(key, value);
      return true;
    },
  }));
}
// 完整主库可以正常登记。负例在声明缺表时仍须拒绝，不能写入意图或主库。
const incompleteProfile: typeof requireMainReplicationPolicies = catalog =>
  requireMainReplicationPolicies(catalog.filter(table => table.name !== "library_identity"));
async function expectFullGate(run: () => Promise<unknown>) {
  const before = await native<{ stamp: string }>({ action: "snapshot" });
  const registration = await registrationStore().readGeneration(generation);
  let refused = false;
  try {
    await run();
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "MainReplicationNotReady") throw error;
    refused = true;
  }
  if (!refused) throw new Error("ordinary full-library gate did not reject enrollment");
  if (
    JSON.stringify(await registrationStore().readGeneration(generation)) !==
    JSON.stringify(registration)
  )
    throw new Error("incompatible catalog changed registration");
  if ((await native<{ stamp: string }>({ action: "snapshot" })).stamp !== before.stamp)
    throw new Error("ordinary full-library gate changed the original database");
}
async function native<T>(input: unknown): Promise<T> {
  const response = await fetch("/replica-native", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const reply = (await response.json()) as { result?: T; error?: string };
  if (!response.ok || reply.error)
    throw new Error(reply.error ?? `native failure ${response.status}`);
  return reply.result as T;
}
const transport: ReplicaInvoke = async <T>(
  command: string,
  args: { payload: unknown }
): Promise<T> => {
  nativeCalls++;
  const snapshots: Record<string, string> = {
    replica_storage: "storage",
    replica_snapshot_open: "snapshotOpen",
    replica_snapshot_receipt: "snapshotReceipt",
    replica_snapshot_read: "snapshotRead",
    replica_snapshot_release: "snapshotRelease",
    replica_snapshot_check: "snapshotCheck",
  };
  if (snapshots[command]) return native<T>({ action: snapshots[command], payload: args.payload });
  if (command === "replica_changeset_transfer")
    return native<T>({ action: "bootstrapStream", payload: args.payload });
  if (command === "replica_registration_observe")
    return native<T>({
      action: "registrationObserve",
      generation: (args.payload as { generation: string }).generation,
    });
  if (command === "replica_pdf_sessions")
    return native<T>({ action: "pdfSessions", request: args.payload });
  if (command === "read_content_preparation_page")
    return native<T>({ action: "preparationPage", payload: args.payload });
  const preparation: Record<string, string> = {
    replica_registration_prepare: "registrationPrepare",
    replica_file_sources: "fileSources",
    replica_pdf_sources: "pdfSources",
    replica_pdf_annotations: "pdfAnnotations",
  };
  if (preparation[command])
    return native<T>({ action: preparation[command], request: args.payload });
  if (command === "library_resource") {
    const request = args.payload as { action: string; reference: string };
    const exiting =
      request.action === crash?.action &&
      (!crash.reference || crash.reference === request.reference);
    let result: T;
    try {
      result = await native<T>({
        action: "libraryResource",
        payload: args.payload,
        crashAfter: exiting,
      });
    } catch (error) {
      if (exiting) crash = undefined;
      throw error;
    }
    if (exiting && result !== null) crash = undefined;
    if (
      request.action === "readChunk" ||
      (request.action === "readSyncInput" &&
        result &&
        typeof result === "object" &&
        typeof Reflect.get(result, "chunk") === "string")
    )
      nativeChunkReads++;
    if ((request.action === "readChunk" || request.action === "readSyncInput") && barrier) {
      const blocked = barrier;
      barrier = undefined;
      blocked.reached();
      await blocked.wait;
    }
    return result;
  }
  if (command === "replica_endpoint")
    return native<T>({ action: "endpoint", payload: args.payload });
  if (command === "replica_resource_gc")
    return native<T>({ action: "resourceGc", payload: args.payload });
  const names: Record<string, string> = {
    replica_bootstrap_observe: "bootstrapObserve",
    replica_bootstrap_commit: "bootstrapCommit",
    replica_capture_registration: "registration",
    replica_capture_extend: "extendCapture",
    replica_capture_observe: "observe",
    replica_capture_snapshot: "snapshot",
    replica_capture_inverse: "inverse",
    replica_capture_tail: "tail",
    replica_capture_commit: "convert",
  };
  const action = names[command],
    value = args.payload as Record<string, unknown>;
  if (!action) throw new Error(`unexpected resource native command: ${command}`);
  return native<T>(
    action === "tail"
      ? { action, request: value }
      : action === "snapshot"
        ? { action }
        : {
            action,
            ...(action === "observe" || action === "registration" || action === "bootstrapObserve"
              ? { scope: value }
              : value),
          }
  );
};

const bridge = {
  __TAURI_INTERNALS__: {
    async invoke(command: string, args: Record<string, unknown>) {
      if (command === "database_generation") {
        if (args.name !== "library") throw new Error("resource browser database changed");
        return (await native<{ generation: string }>({ action: "registrationObserve", generation }))
          .generation;
      }
      if (command === "create_quick_card")
        return native({ action: "business", kind: "quickCard", request: args.payload });
      if (
        command === "collab_local_cache_preparation_page" ||
        command === "collab_local_recovery_preparation_page"
      )
        return native({
          action: "readLocalPreparation",
          payload: args.payload,
          recovery: command === "collab_local_recovery_preparation_page",
        });
      if (command === "get_content_detail")
        return (await native<{ detail: unknown }>({ action: "readContent", id: args.contentId }))
          .detail;
      if (command === "read_content_state")
        return (
          await native<{ state: unknown }>({
            action: "readContent",
            id: (args.payload as { contentId: number }).contentId,
          })
        ).state;
      if (command === "collab_cache_read")
        return native({ action: "readHistoryCache", id: args.documentId });
      if (command === "collab_cache_snapshot" || command === "collab_cache_append")
        return native({
          action: "writeHistoryCache",
          payload: args.payload,
          snapshot: command === "collab_cache_snapshot",
        });
      if (command === "collab_cache_confirm_prepared")
        return native({ action: "confirmHistoryCache", payload: args.payload });
      if (command === "update_content") {
        const payload = args.payload as { contentId: number };
        await native({ action: "updateContent", payload });
        return (await native<{ detail: unknown }>({ action: "readContent", id: payload.contentId }))
          .detail;
      }
      const preparation: Record<string, string> = {
        read_content_preparation_page: "preparationPage",
        collab_cache_recovery_read: "readCacheRecovery",
        prepare_content_history: "prepareHistory",
        read_content_history_resources: "readHistoryResources",
        commit_content_history_resources: "commitHistoryResources",
      };
      if (preparation[command])
        return native({
          action: preparation[command],
          [command === "read_content_history_resources"
            ? "scope"
            : command === "commit_content_history_resources"
              ? "request"
              : "payload"]: args.payload,
        });
      return transport(command, args as { payload: unknown });
    },
  },
};
const internals = Reflect.get(window, "__TAURI_INTERNALS__");
if (internals) Object.assign(internals, bridge.__TAURI_INTERNALS__);
else Object.assign(window, bridge);

const resourceBrowser = {
  async editContent(contentId: number, text: string, reference: string) {
    const tauri = await import("../../src/services/tauri");
    const { captureContentWriteContext, assertContentWriteContext } =
      await import("../../src/services/content-write-context");
    const { loadLocalContent, localContentCacheId, projectLocalContent } =
      await import("../../src/services/load-local-content");
    const { ContentSaveSnapshot } = await import("../../src/services/content-document-state");
    const { nodeRetentions } = await import("../../src/features/collaboration/core/retention");
    const { prepareContentContract } = await import("@tau/db-schema/content-contracts");
    const { NodeTree, bytesToBase64, readNodeDocument } = await import("@tau/collaboration");
    const Y = await import("yjs");
    const context = await captureContentWriteContext("library");
    const source = await tauri.getContentDetail(contentId);
    const cacheId = localContentCacheId(source, context);
    const loaded = await loadLocalContent({
      source,
      context,
      cacheId,
      cacheMode: "read-only",
      check: () => assertContentWriteContext(context),
      load: () => tauri.getContentDetail(contentId),
      project: projectLocalContent,
    });
    const tree = new NodeTree(loaded.doc);
    try {
      if (!loaded.cached)
        await tauri.collabWriteCache(
          {
            documentId: cacheId,
            ...nodeRetentions(loaded.doc),
            metadata: loaded.metadata,
            state: bytesToBase64(Y.encodeStateAsUpdate(loaded.doc)),
          },
          true
        );
      const before = Y.encodeStateVector(loaded.doc);
      const paragraph = tree.snapshot().find(node => node.type === "paragraph");
      if (!paragraph?.collabId) throw new Error("editable paragraph absent");
      tree.insertText(String(paragraph.collabId), 0, text, "resource-history-input");
      const image = await prepareContentContract("tau.image", {
        type: "image",
        dataVersion: 1,
        kind: "block",
        isVoid: true,
        resources: [{ path: "url", kind: "image", preview: "previewUrl" }],
      });
      await tree.installContracts({ [image.id]: image.contract }, "resource-history-contract");
      tree.insertNode(
        { type: "image", tauContract: image.id, url: reference, children: [{ text: "" }] },
        null,
        tree.snapshot().length,
        "resource-history-input",
        true
      );
      const operationId = crypto.randomUUID();
      const cacheRevision = await tauri.collabWriteCache({
        documentId: cacheId,
        ...nodeRetentions(loaded.doc),
        metadata: { ...loaded.metadata, pending: true },
        state: bytesToBase64(Y.encodeStateAsUpdate(loaded.doc, before)),
        history: { operationId, checkpoint: bytesToBase64(Y.encodeStateAsUpdate(loaded.doc)) },
      });
      const snapshot = ContentSaveSnapshot.capture(loaded.doc, loaded.source, context, {
        base: loaded.base ?? undefined,
        initialMetadata: loaded.metadata,
        paths: loaded.paths,
      });
      const value = readNodeDocument(loaded.doc);
      const receipt = { cacheId, cacheRevision };
      const saved = await tauri.updateContent({
        contentId,
        content: value.content,
        count: 0,
        snapshot,
        cacheReceipt: receipt,
      });
      const history = await tauri.prepareContentHistory(context, saved);
      if (!history.prepared || !(await tauri.confirmPreparedContentCache(context, saved, receipt)))
        throw new Error("native edit history or cache receipt remained pending");
      if (!saved.documentId || !saved.stateHash) throw new Error("saved edit has no stable state");
      return {
        contentId,
        documentId: saved.documentId,
        operationId,
        stateHash: saved.stateHash,
        text,
        reference,
      };
    } finally {
      tree.dispose();
      loaded.doc.destroy();
    }
  },
  async createClosedCard(text: string) {
    const tauri = await import("../../src/services/tauri");
    return tauri.createQuickCard({
      content: [{ type: "paragraph", children: [{ type: "formatted", text }] }],
      count: text.length,
    });
  },
  async prepareClosedContents(scope?: MobileCaptureScope) {
    if (scope) {
      setActiveDatabase(scope.database);
      generation = scope.configuration.generation;
    }
    const { LocalContentPreparation } = await import("../../src/services/content-preparation");
    contentPreparation ??= new LocalContentPreparation();
    return contentPreparation.flush(
      {
        database: "library",
        generation,
        version: databaseReplacementState("library").version,
      },
      () => {
        if (closed) throw new Error("resource browser scope closed");
      }
    );
  },
  async enroll(input: { scope: MobileCaptureScope; options: WorkerReplicaOptions }) {
    setActiveDatabase(input.scope.database);
    generation = input.scope.configuration.generation;
    const request = (policies?: typeof requireMainReplicationPolicies) =>
      requestMobileReplicaRegistration({
        context: {
          database: input.scope.database,
          generation,
          version: databaseReplacementState(input.scope.database).version,
        },
        registrations: registrationStore(),
        enrollment: { initialization: "create", providerId: "resource-browser.http" },
        check: () => {
          if (closed) throw new Error("resource browser scope closed");
        },
        transport,
        policies,
      });
    await expectFullGate(() => request(incompleteProfile));
    const saved = await request();
    ordinaryRegistrationEnrolled = true;
    return saved;
  },
  async open(input: {
    scope: MobileCaptureScope;
    options: WorkerReplicaOptions;
    relayToken: string;
    schemaRevision?: number;
    ordinaryRegistration?: boolean;
    resourceDownloadMode?: ReplicaResourceDownloadMode;
  }) {
    downloadMode = input.resourceDownloadMode;
    const registration: MobileReplicaRegistration = {
      scope: input.scope,
      options: input.options,
      schemaRevision: input.schemaRevision ?? 1,
      pollMilliseconds: 60000,
      supportsBackground: () => true,
      provider: async signal => {
        const actual = new HttpReplicaProvider(location.origin, input.relayToken);
        const check = () => {
          if (signal.aborted) throw new Error("resource provider closed");
          if (mode === "offline") throw new Error("resource provider offline");
        };
        return {
          get: async name => {
            check();
            const resource = name.includes("/resources/chunks/");
            if (resource && mode === "missing") {
              faults++;
              missingParts++;
              return;
            }
            const value = await actual.get(name);
            check();
            if (value && resource) {
              reads++;
              downloadedBytes += value.length;
              if (mode === "corrupt") {
                const bytes = Uint8Array.from(value);
                bytes[0] = (bytes[0] ?? 0) ^ 255;
                faults++;
                corruptParts++;
                return bytes;
              }
            }
            return value;
          },
          putImmutable: async (name, bytes) => {
            check();
            await actual.putImmutable(name, bytes);
            publishedObjects++;
            check();
            if (name.includes("/resources/chunks/")) {
              uploadedBytes += bytes.length;
              if (mode === "lost-upload") {
                mode = "normal";
                faults++;
                lostUploads++;
                throw new Error("resource upload acknowledgement lost");
              }
            }
          },
          list: async (prefix, after) => {
            check();
            return actual.list(prefix, after);
          },
          changes: async (prefix, cursor) => {
            check();
            return actual.changes(prefix, cursor);
          },
        };
      },
    };
    const check = () => {
      if (closed) throw new Error("resource browser scope closed");
    };
    if (input.ordinaryRegistration) {
      setActiveDatabase(input.scope.database);
      generation = input.scope.configuration.generation;
      const restore = (policies?: typeof requireMainReplicationPolicies) =>
        restoreMobileReplicaRegistration({
          context: {
            database: input.scope.database,
            generation,
            version: databaseReplacementState(input.scope.database).version,
          },
          registrations: registrationStore(),
          supportsBackground: registration.supportsBackground,
          provider: (_saved, signal, checkSession, task) =>
            registration.provider(signal, checkSession, task),
          check,
          transport,
          policies,
        });
      await expectFullGate(() => restore(incompleteProfile));
      host = await restore();
      if (!host) throw new Error("ordinary mobile registration absent");
      ordinaryRegistrationRestored = true;
    } else host = new MobileReplicaHost(registration, check, transport);
    await host.resume();
    if (downloadMode)
      await host.writeSyncConfiguration({
        ...(await host.readSyncConfiguration()),
        resourceDownloadMode: downloadMode,
      });
  },
  setMode(value: typeof mode) {
    mode = value;
  },
  armCrash(action: "installChunk" | "resolve", reference?: string) {
    crash = { action, reference };
  },
  async flush() {
    if (!host) throw new Error("resource host absent");
    try {
      await host.resume();
      await host.syncNow();
      return { status: host.status };
    } catch (error) {
      return { status: host.status, error: error instanceof Error ? error.message : String(error) };
    }
  },
  status() {
    return host?.status;
  },
  async resolve(reference: string) {
    if (!host) throw new Error("resource host absent");
    await host.resume();
    return host.resolveResource(reference);
  },
  async pause() {
    await host?.pause();
  },
  armBarrier() {
    barrierReached = new Promise<void>(resolve => {
      const wait = new Promise<void>(done => {
        releaseBarrier = done;
      });
      barrier = { reached: resolve, wait };
    });
  },
  async waitBarrier() {
    await barrierReached;
  },
  async cancelBarrier() {
    let drained = false;
    const drain = settleLibraryRequests().then(() => {
      drained = true;
    });
    await Promise.resolve();
    if (drained) throw new Error("resource native request was not tracked");
    const pause = host?.pause();
    releaseBarrier?.();
    await Promise.all([pause, drain]);
    if (host?.status.phase !== "stopped") throw new Error("canceled resource host remained active");
  },
  async diagnostics() {
    return {
      reads,
      publishedObjects,
      uploadedBytes,
      downloadedBytes,
      faults,
      missingParts,
      corruptParts,
      lostUploads,
      nativeChunkReads,
      nativeCalls,
      status: host?.status,
      ordinaryRegistrationRestored,
      ordinaryRegistrationEnrolled,
      registration: await registrations?.readGeneration(generation),
    };
  },
  async close() {
    closed = true;
    await host?.close();
  },
};
declare global {
  interface Window {
    resourceBrowser: typeof resourceBrowser;
  }
}
window.resourceBrowser = resourceBrowser;

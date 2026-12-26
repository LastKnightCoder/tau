import type { ReplicaBootstrapCommit } from "@tau/database-replication/bootstrap";
import { Buffer } from "@tau/database-replication/bytes";
import type {
  ReplicaChangesetSource,
  ReplicaChangesetSpool,
  ReplicaDeltaSpool,
} from "@tau/database-replication/changeset";
import { createHash, randomUUID } from "@tau/database-replication/crypto";
import type { ReplicaUpgradeFacts } from "@tau/database-replication/store";
import type { MobileCaptureScope, ReplicaInvoke } from "./replica-capture";
import { replicaPlanningDirectory } from "./replica-file-snapshot";

export const replicaChangesDirectory = (scope: MobileCaptureScope, archiveOnly = false) =>
  `${replicaPlanningDirectory(scope, archiveOnly)}-changes`;
export interface SyncFile {
  seal?(size: number, hash: string): void;
  read(bytes: Uint8Array, options: { at: number }): number;
  write(bytes: Uint8Array, options: { at: number }): number;
  getSize(): number;
  flush(): void;
  close(): void;
}

/** SQLite回调保持同步，只在打开与回收私有OPFS文件时跨异步边界。 */
export async function createMobileChangesetSpools(scope: MobileCaptureScope, archiveOnly = false) {
  if (typeof document !== "undefined")
    throw new Error("REPLICA_WORKER_REQUIRED: 变化流要求专用工作线程");
  const root = await navigator.storage.getDirectory();
  const name = replicaChangesDirectory(scope, archiveOnly);
  const base = await root.getDirectoryHandle(name, { create: true });
  const owner = randomUUID();
  const directory = await base.getDirectoryHandle(owner, { create: true });
  return changesetGroup(
    async () => {
      const entry = await directory.getFileHandle(`changes-${randomUUID()}.bin`, { create: true });
      const handle = await (
        entry as FileSystemFileHandle & { createSyncAccessHandle(): Promise<SyncFile> }
      ).createSyncAccessHandle();
      return handle;
    },
    async () => {
      await base.removeEntry(owner, { recursive: true });
    }
  );
}

export function changesetGroup(open: () => Promise<SyncFile>, cleanup: () => Promise<void>) {
  const handles = new Set<SyncFile>();
  let closed = false;
  return {
    async create(): Promise<ReplicaChangesetSpool> {
      if (closed) throw new Error("REPLICA_CHANGESET_CLOSED: 变化流作用域已结束");
      const handle = await open();
      if (closed) {
        handle.close();
        throw new Error("REPLICA_CHANGESET_CLOSED: 变化流作用域已结束");
      }
      handles.add(handle);
      let length = 0,
        released = false,
        sealed: ReplicaChangesetSource | undefined;
      const hash = createHash("sha256");
      const active = () => {
        if (released || closed) throw new Error("REPLICA_CHANGESET_CLOSED: 变化流已关闭");
      };
      return {
        write(bytes) {
          active();
          if (sealed) throw new Error("REPLICA_CHANGESET_INVALID: 已封口变化流不能追加");
          if (
            !bytes.length ||
            bytes.length > 512 * 1024 ||
            !Number.isSafeInteger(length + bytes.length) ||
            handle.write(bytes, { at: length }) !== bytes.length
          )
            throw new Error("REPLICA_CHANGESET_FAILED: 变化流写入不完整");
          hash.update(bytes);
          length += bytes.length;
        },
        seal() {
          active();
          if (sealed) return sealed;
          handle.flush();
          if (handle.getSize() !== length)
            throw new Error("REPLICA_CHANGESET_DAMAGED: 变化流长度不符");
          const sha256 = hash.digest("hex");
          handle.seal?.(length, sha256);
          sealed = {
            byteLength: length,
            sha256,
            read(offset, capacity) {
              active();
              if (
                !Number.isSafeInteger(offset) ||
                offset < 0 ||
                offset > length ||
                !Number.isSafeInteger(capacity) ||
                capacity <= 0
              )
                throw new Error("REPLICA_CHANGESET_INVALID: 变化流读取越界");
              const bytes = new Uint8Array(Math.min(capacity, 512 * 1024, length - offset));
              if (handle.read(bytes, { at: offset }) !== bytes.length)
                throw new Error("REPLICA_CHANGESET_DAMAGED: 变化流读取不完整");
              return bytes;
            },
          };
          return sealed;
        },
        close() {
          if (!released) {
            released = true;
            handles.delete(handle);
            handle.close();
          }
        },
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const handle of handles) handle.close();
      handles.clear();
      await cleanup();
    },
  };
}

export async function createMobileDeltaSpool(
  open: () => ReturnType<typeof createMobileChangesetSpools>
): Promise<ReplicaDeltaSpool> {
  const group = await open();
  try {
    return { spool: await group.create(), release: group.close };
  } catch (error) {
    await group.close();
    throw error;
  }
}

export async function openMobileJoinPages(
  scope: MobileCaptureScope,
  purpose: "join" | "rollup" = "join"
) {
  const root = await navigator.storage.getDirectory();
  const generation = createHash("sha256")
    .update(
      JSON.stringify([
        scope.database,
        scope.configuration.generation,
        scope.configuration.sourceId,
        scope.configuration.epoch,
      ])
    )
    .digest("hex");
  const name = `tau-replica-${purpose}-pages-${generation}`;
  const directory = await root.getDirectoryHandle(name, { create: true });
  return {
    async read(hash: string, limit: number) {
      const file = await (await directory.getFileHandle(hash)).getFile();
      if (file.size > limit) return;
      return new Uint8Array(await file.arrayBuffer());
    },
    async write(hash: string, bytes: Uint8Array) {
      const file = await directory.getFileHandle(hash, { create: true });
      const handle = await (
        file as FileSystemFileHandle & {
          createSyncAccessHandle(): Promise<SyncFile & { truncate(size: number): void }>;
        }
      ).createSyncAccessHandle();
      let complete = false;
      try {
        handle.truncate(0);
        if (handle.write(bytes, { at: 0 }) !== bytes.length)
          throw new Error("REPLICA_JOIN_CACHE_INCOMPLETE");
        handle.flush();
        complete = true;
      } finally {
        try {
          // 配额不足可在抛错前写入前缀，仍持有独占句柄时收回空间。
          if (!complete) handle.truncate(0);
        } finally {
          handle.close();
        }
      }
    },
    clear: () => root.removeEntry(name, { recursive: true }),
  };
}

export async function commitMobileBootstrapChanges(
  scope: MobileCaptureScope,
  input: ReplicaBootstrapCommit & { changes: ReplicaChangesetSource },
  transport: ReplicaInvoke
): Promise<string | null> {
  const { changes, expected, ...target } = input;
  return transferMobileReplicaChanges(
    scope,
    { changes, expected, target: { kind: "bootstrap", ...target } },
    transport
  );
}

export type MobileChangesetTarget =
  | {
      kind: "capture";
      recovery?: string;
      isolation?: import("@tau/database-replication/captured-source").CaptureIsolation;
      witness?: string;
      receipts: readonly import("@tau/database-replication/captured-source").CapturedSourceReceipt[];
    }
  | { kind: "archive"; witness?: string }
  | { kind: "receive"; sequences: Readonly<Record<string, string>> }
  | ({ kind: "bootstrap" } & Pick<
      ReplicaBootstrapCommit,
      "join" | "preparation" | "metadataStorage"
    >)
  | {
      kind: "upgrade";
      proof?: ReplicaUpgradeFacts;
      plan: {
        next: MobileCaptureScope["configuration"];
        profile: import("@tau/db-schema/replication").ReplicationProfile;
        witness: string;
        protocolEpoch?: number;
        layout?: { writer: string; segment: string; through: string; revision: number };
      };
    };

export async function transferMobileReplicaChanges(
  scope: MobileCaptureScope,
  input: { expected: string; changes: ReplicaChangesetSource; target: MobileChangesetTarget },
  transport: ReplicaInvoke,
  onWrite?: (completed: number, total: number) => void
): Promise<string | null> {
  const { changes, ...proposal } = input;
  const opened = await transport<{ id: string }>("replica_changeset_transfer", {
    payload: {
      command: "open",
      scope,
      ...proposal,
      bytes: changes.byteLength,
      sha256: changes.sha256,
    },
  });
  if (!opened || typeof opened.id !== "string" || !/^[a-f0-9-]{36}$/.test(opened.id))
    throw new Error("REPLICA_REPLY_INVALID: 变化流暂存身份无效");
  try {
    const hash = createHash("sha256");
    onWrite?.(0, changes.byteLength);
    for (let offset = 0; offset < changes.byteLength;) {
      const bytes = changes.read(offset, Math.min(512 * 1024, changes.byteLength - offset));
      if (
        !(bytes instanceof Uint8Array) ||
        bytes.length <= 0 ||
        bytes.length > Math.min(512 * 1024, changes.byteLength - offset)
      )
        throw new Error("REPLICA_CHANGESET_DAMAGED: 变化流分片越界");
      hash.update(bytes);
      const reply = await transport<{ offset: number }>("replica_changeset_transfer", {
        payload: {
          command: "write",
          scope,
          id: opened.id,
          offset,
          bytes: Buffer.from(bytes).toString("base64"),
        },
      });
      offset += bytes.length;
      if (!reply || reply.offset !== offset)
        throw new Error("REPLICA_REPLY_INVALID: 变化流分片回执不符");
      onWrite?.(offset, changes.byteLength);
    }
    if (hash.digest("hex") !== changes.sha256)
      throw new Error("REPLICA_CHANGESET_DAMAGED: 变化流摘要不符");
    return await transport("replica_changeset_transfer", {
      payload: { command: "commit", scope, id: opened.id },
    });
  } finally {
    await transport("replica_changeset_transfer", {
      payload: { command: "release", scope, id: opened.id },
    });
  }
}

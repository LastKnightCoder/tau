import { replicaDeviceRetired, replicaDeviceUnregistered } from "./progress";
import { readReplicaArchiveState } from "./archive-coordinator";
import { canonicalJson } from "@tau/db-schema/replication";
import { createHash } from "./crypto";
import type { ReplicaIndex, ReplicaIndexCursor } from "./transfer-receipt";
import { isReplicaBytes } from "./bytes";
import { recordReplicaProviderFailure } from "./diagnostics";
import { libraryObjectRoot, bytesHash, ReplicaProviderCursorExpired } from "./transport";
import type { ReplicaObjectProvider } from "./transport";
import { replicaHttpFailure } from "./schedule";
import { replicaDeletionNames, deleteReplicaObjects } from "./object-deletion";

type Call = (
  method:
    | "archive"
    | "bindArchiveDevice"
    | "fileExists"
    | "downloadFile"
    | "proveObject"
    | "proveObjects"
    | "listFiles"
    | "createFileIfAbsent"
    | "deleteObjects"
    | "listChanges",
  args: unknown[]
) => Promise<unknown>;

export class PluginReplicaProvider implements ReplicaObjectProvider {
  #closed = false;
  #supportsArchive = false;
  #automatic = false;
  #actor?: string;
  #target?: string;
  #deviceBinding?: string;
  readonly #pluginId?: string;
  guardArchiveJoin?: ReplicaObjectProvider["guardArchiveJoin"];
  prepareArchiveActor?: ReplicaObjectProvider["prepareArchiveActor"];
  checkRound?: ReplicaObjectProvider["checkRound"];
  enrollArchive?: ReplicaObjectProvider["enrollArchive"];
  archive?: ReplicaObjectProvider["archive"];
  acknowledgeArchive?: ReplicaObjectProvider["acknowledgeArchive"];
  #closing: Promise<void> | undefined;
  readonly targetIdentity?: string;
  readonly index?: NonNullable<ReplicaObjectProvider["index"]>;
  readonly pruneCursor?: ReplicaObjectProvider["pruneCursor"];
  readonly proveObject?: ReplicaObjectProvider["proveObject"];
  readonly proveObjects?: ReplicaObjectProvider["proveObjects"];
  readonly deleteObjects?: NonNullable<ReplicaObjectProvider["deleteObjects"]>;
  readonly changes?: NonNullable<ReplicaObjectProvider["changes"]>;
  readonly watch?: NonNullable<ReplicaObjectProvider["watch"]>;
  constructor(
    readonly root: string,
    private readonly call: Call,
    private readonly release: () => Promise<void>,
    readonly maxObjectBytes = 128 * 1024 * 1024,
    private readonly current: () => boolean = () => true,
    capabilities?: unknown,
    watcher?: ReplicaObjectProvider["watch"],
    target?: { pluginId: string; config: unknown },
    private readonly credential?: (target: string, actor: string) => Promise<string>
  ) {
    if (!/^tau-replica-v1\/[a-f0-9]{64}\/$/.test(root)) throw new Error("插件复制资料库范围无效");
    if (!Number.isSafeInteger(maxObjectBytes) || maxObjectBytes < 1)
      throw new Error("插件复制对象预算无效");
    if (
      capabilities &&
      typeof capabilities === "object" &&
      Reflect.get(capabilities, "deleteObjects") === true
    )
      this.deleteObjects = names => this.remove(names);
    this.#pluginId = target?.pluginId;
    if (target)
      this.targetIdentity = createHash("sha256")
        .update(canonicalJson([root, target.pluginId, target.config]))
        .digest("hex");
    if (capabilities && typeof capabilities === "object") {
      this.#supportsArchive = Reflect.get(capabilities, "archive") === true;
      this.#automatic =
        !!credential &&
        !!this.targetIdentity &&
        Reflect.get(capabilities, "archiveDevice") === true;
      if (Reflect.get(capabilities, "proveObject") === true)
        this.proveObject = async (name, nonce) => {
          this.name(name);
          if (!/^[a-f0-9]{64}$/.test(nonce)) throw new Error("同步对象挑战无效");
          const proof = await this.request("proveObject", [name, nonce]);
          return typeof proof === "string" && /^[a-f0-9]{64}$/.test(proof) ? proof : null;
        };
      if (Reflect.get(capabilities, "proveObjects") === true)
        this.proveObjects = async challenges => {
          if (!challenges.length || challenges.length > 16) throw new Error("同步对象挑战批次无效");
          for (const { name, nonce } of challenges) {
            this.name(name);
            if (!/^[a-f0-9]{64}$/.test(nonce)) throw new Error("同步对象挑战无效");
          }
          const proofs = await this.request("proveObjects", [challenges]);
          if (
            !Array.isArray(proofs) ||
            proofs.length !== challenges.length ||
            proofs.some(
              value =>
                value !== null && (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
            )
          )
            return null;
          return proofs;
        };
      if (Reflect.get(capabilities, "listChanges") === true) {
        this.changes = (prefix, cursor) => this.changedObjects(prefix, cursor);
        const identity = this.targetIdentity;
        if (identity) {
          this.index = (scope, receipt, prefixes, archivedDeletes) =>
            this.readIndex(this.indexBinding(scope), receipt, prefixes, archivedDeletes);
          if (this.deleteObjects)
            this.pruneCursor = async (scope, receipt, names) => {
              if (receipt.binding !== this.indexBinding(scope)) return;
              return this.matchPrune(receipt.cursor, names);
            };
        }
      }
      if (Reflect.get(capabilities, "watch") === true && watcher)
        this.watch = (prefix, changed, state) => {
          this.name(prefix, true);
          return watcher(
            prefix,
            () => {
              if (this.isCurrent()) changed();
            },
            value => {
              if (this.isCurrent()) state?.(value);
            }
          );
        };
    }
  }
  private indexBinding(scope: string) {
    if (!this.targetIdentity) throw new Error("REPLICA_SCOPE_INVALID");
    return createHash("sha256").update(this.targetIdentity).update(scope).digest("hex");
  }
  private async bindDevice(actor: string) {
    if (this.#actor === actor) return;
    if (!this.#deviceBinding || !this.credential || !actor)
      throw new Error("REPLICA_SCOPE_INVALID");
    try {
      const value = await this.credential(this.#deviceBinding, actor);
      if ((await this.request("bindArchiveDevice", [value])) !== true) throw new Error();
      this.#actor = actor;
    } catch {
      throw new Error("REPLICA_DEVICE_CREDENTIAL_UNAVAILABLE");
    }
  }
  private enableArchive() {
    this.enrollArchive = undefined;
    this.archive = async input => {
      if (libraryObjectRoot(input.scope.source, input.scope.epoch) !== this.root)
        throw new Error("REPLICA_SCOPE_INVALID");
      if (this.#target && input.command === "register") {
        if (!input.actor) throw new Error("REPLICA_SCOPE_INVALID");
        await this.bindDevice(input.actor);
      }
      return this.request("archive", [input]);
    };
  }
  private async deviceStatus(input: object) {
    const state = await this.request("archive", [input]).catch(error => {
      if (String(error).includes("REPLICA_ARCHIVE_DEVICE_UNREGISTERED"))
        throw new Error(replicaDeviceUnregistered);
      throw error;
    });
    if (!state || typeof state !== "object" || Array.isArray(state))
      throw new Error("REPLICA_ARCHIVE_INVALID");
    if (Reflect.get(state, "unsupported") === true && Object.keys(state).length === 1) return state;
    const active = Reflect.get(state, "active");
    const retired = Reflect.get(state, "retired");
    if (
      typeof active !== "boolean" ||
      (retired !== undefined && typeof retired !== "boolean") ||
      (retired && !active) ||
      Reflect.has(state, "unsupported")
    )
      throw new Error("REPLICA_ARCHIVE_INVALID");
    if (retired) throw new Error(replicaDeviceRetired);
    return state;
  }
  private automaticArchive(target: unknown, deviceScope: unknown, roundCheck: boolean) {
    if (!this.#automatic || typeof target !== "string" || !/^[a-f0-9]{64}$/.test(target))
      throw new Error("REPLICA_ARCHIVE_INVALID");
    if (!this.#pluginId || typeof deviceScope !== "string" || !deviceScope)
      throw new Error("REPLICA_ARCHIVE_INVALID");
    this.#target = target;
    // 传输缓存跟随完整配置失效，轮换共享令牌时应继续使用原设备凭据。
    this.#deviceBinding = createHash("sha256")
      .update(canonicalJson([this.#pluginId, deviceScope, this.root, target]))
      .digest("hex");
    this.guardArchiveJoin = async () => {
      const result = await this.request("archive", [
        { command: "joining", root: this.root, target },
      ]);
      if (!result || typeof result !== "object" || Reflect.get(result, "accepted") !== true)
        throw new Error("REPLICA_ARCHIVE_INVALID: 同步期间资料库已切换，请重新获取配对码");
    };
    this.prepareArchiveActor = async actor => {
      try {
        await this.bindDevice(actor);
      } catch (error) {
        if (this.archive) throw error;
        return;
      }
      const state = await this.deviceStatus({ command: "status", root: this.root, target, actor });
      if (typeof Reflect.get(state, "active") !== "boolean")
        throw new Error("REPLICA_ARCHIVE_INVALID");
      if (Reflect.get(state, "active")) this.enableArchive();
      else if (this.archive) throw new Error("REPLICA_ARCHIVE_INVALID");
    };
    if (roundCheck && this.index && this.watch)
      this.checkRound = async ({ actor, scope, indexScope, receipt }) => {
        if (
          !this.archive ||
          actor !== this.#actor ||
          receipt.binding !== this.indexBinding(indexScope)
        )
          return;
        if (libraryObjectRoot(scope.source, scope.epoch) !== this.root)
          throw new Error("REPLICA_SCOPE_INVALID");
        const result = await this.deviceStatus({
          command: "check",
          actor,
          target,
          scope,
          cursor: receipt.cursor,
        });
        if (Reflect.get(result, "unsupported") === true) {
          this.checkRound = undefined;
          return;
        }
        if (Reflect.get(result, "active") !== true) throw new Error("REPLICA_ARCHIVE_INVALID");
        const head = readReplicaArchiveState(Reflect.get(result, "head"), scope);
        if (head.target !== target || !head.members.includes(actor))
          throw new Error("REPLICA_ARCHIVE_INVALID");
        const batch = this.parseChangeBatch(Reflect.get(result, "batch"));
        if (
          batch.resetRequired ||
          batch.hasMore ||
          batch.entries.some(entry => entry.type === "delete")
        )
          return;
        const index = await this.readIndex(receipt.binding, receipt, undefined, undefined, batch);
        return { head, cursor: index.cursor, names: index.names };
      };
    this.enrollArchive = async input => {
      if (libraryObjectRoot(input.scope.source, input.scope.epoch) !== this.root)
        throw new Error("REPLICA_SCOPE_INVALID");
      if (input.actor !== this.#actor) return { active: false };
      const reply = await this.request("archive", [{ ...input, command: "enroll", target }]);
      if (
        !reply ||
        typeof reply !== "object" ||
        typeof Reflect.get(reply, "active") !== "boolean" ||
        typeof Reflect.get(reply, "accepted") !== "boolean"
      )
        throw new Error("REPLICA_ARCHIVE_INVALID");
      if (!Reflect.get(reply, "accepted")) return { active: false };
      // 登记可与普通收发并行，只有下一轮设备状态检查可以切换归档能力。
      if (Reflect.get(reply, "active")) return { active: true };
      if (Reflect.get(reply, "repair") !== true) return { active: false };
      const rollup = Reflect.get(reply, "rollup");
      if (rollup !== undefined && (typeof rollup !== "string" || !/^[a-f0-9]{64}$/.test(rollup)))
        throw new Error("REPLICA_ARCHIVE_INVALID");
      return { active: false, repair: true, rollup };
    };
  }
  async negotiateArchive(): Promise<this> {
    if (!this.#supportsArchive || this.archive) return this;
    try {
      const reply = await this.request("archive", [
        {
          command: "capability",
          root: this.root,
          ...(this.#automatic ? { auto: 1 } : {}),
          ...(this.#automatic && this.watch && this.index ? { roundCheck: 1 } : {}),
        },
      ]);
      if (!reply || typeof reply !== "object") throw new Error("REPLICA_ARCHIVE_INVALID");
      const supported = Reflect.get(reply, "archive");
      if (Reflect.get(reply, "automatic") === true)
        this.automaticArchive(
          Reflect.get(reply, "target"),
          Reflect.get(reply, "deviceScope"),
          Reflect.get(reply, "roundCheck") === 1
        );
      else if (supported === 0 && this.#automatic) {
        // 服务可以在客户端保持打开时升级，旧服务无需每轮探测。
        const retryAt = Date.now() + 5 * 60_000;
        this.prepareArchiveActor = async actor => {
          if (Date.now() < retryAt) return;
          await this.negotiateArchive();
          if (this.#target) await this.prepareArchiveActor?.(actor);
        };
      }
      if (supported === 0) return this;
      if (supported !== 1) throw new Error("REPLICA_ARCHIVE_INVALID");
      this.enableArchive();
      if (Reflect.get(reply, "requiresAck") === true)
        this.acknowledgeArchive = async input => {
          if (libraryObjectRoot(input.scope.source, input.scope.epoch) !== this.root)
            throw new Error("REPLICA_SCOPE_INVALID");
          const result = await this.request("archive", [input]);
          if (!result || typeof result !== "object" || Reflect.get(result, "accepted") !== true)
            throw new Error("REPLICA_ARCHIVE_INVALID");
          this.acknowledgeArchive = undefined;
        };
      return this;
    } catch (error) {
      await this.close().catch(() => undefined);
      throw error;
    }
  }
  isCurrent(): boolean {
    return !this.#closed && this.current();
  }
  private name(name: string, prefix = false): void {
    const tail = name.slice(this.root.length);
    if (
      !name.startsWith(this.root) ||
      name.length > 4096 ||
      !/^[a-zA-Z0-9._/-]*$/.test(tail) ||
      (!prefix && (!tail || tail.endsWith("/"))) ||
      tail
        .split("/")
        .some(
          (part, index, parts) =>
            part === "." || part === ".." || (!part && !(prefix && index === parts.length - 1))
        )
    )
      throw new Error("同步对象越出插件资料库范围或名称无效");
  }
  private async request(method: Parameters<Call>[0], args: unknown[]): Promise<unknown> {
    if (!this.isCurrent()) throw new DOMException("插件复制会话已结束", "AbortError");
    try {
      const value = await this.call(method, args);
      if (!this.isCurrent()) throw new DOMException("插件复制会话已结束", "AbortError");
      return value;
    } catch (error) {
      recordReplicaProviderFailure(error, method);
      throw error;
    }
  }
  async get(name: string): Promise<Uint8Array | undefined> {
    this.name(name);
    const exists = await this.request("fileExists", [name]);
    if (typeof exists !== "boolean")
      throw new Error("REPLICA_REPLY_INVALID: 同步插件必须返回布尔状态");
    if (!exists) return;
    return this.download(name);
  }
  async getListed(name: string): Promise<Uint8Array | undefined> {
    this.name(name);
    try {
      return await this.download(name);
    } catch (error) {
      if (replicaHttpFailure(error)?.backoff) throw error;
      if ((await this.request("fileExists", [name])) === false) return;
      throw error;
    }
  }
  private async download(name: string) {
    const value = await this.request("downloadFile", [name]);
    if (!isReplicaBytes(value)) throw new Error("REPLICA_REPLY_INVALID: 同步插件必须返回文件字节");
    if (value.byteLength > this.maxObjectBytes)
      throw new Error("REPLICA_CAPACITY: 同步对象超过接纳预算");
    return new Uint8Array(value);
  }
  async putImmutable(name: string, bytes: Uint8Array): Promise<void> {
    this.name(name);
    if (bytes.byteLength > this.maxObjectBytes)
      throw new Error("REPLICA_CAPACITY: 同步对象超过接纳预算");
    const expected = bytesHash(bytes);
    let result: unknown, writeError: unknown;
    let completed = false;
    try {
      result = await this.request("createFileIfAbsent", [name, new Uint8Array(bytes)]);
      completed = true;
    } catch (error) {
      // 暂停后仍按原身份条件创建，未确认的写入不能推进回执。
      if (
        error instanceof Error &&
        error.message.startsWith("REPLICA_CONDITIONAL_WRITE_UNAVAILABLE:")
      )
        throw error;
      if (replicaHttpFailure(error)?.backoff) throw error;
      writeError = error;
    }
    if (completed && typeof result !== "boolean")
      throw new Error("REPLICA_REPLY_INVALID: 同步插件必须返回布尔状态");
    if (result === true) return;
    // false 也可能表示网络失败；只有回读相同字节才能确认原上传。
    const stored = await this.get(name);
    if (!stored) {
      if (replicaHttpFailure(writeError)) throw writeError;
      throw new Error("同步提供方未能确认对象已保存", { cause: writeError });
    }
    if (bytesHash(stored) !== expected) {
      if (replicaHttpFailure(writeError)?.status === 409) throw writeError;
      throw new Error("REPLICA_OBJECT_HASH_MISMATCH: 不可变同步对象内容冲突");
    }
  }
  async listAll(prefix: string) {
    return (await this.files(prefix)).sort();
  }
  async list(prefix: string, after?: string): Promise<{ names: string[]; next?: string }> {
    this.name(prefix, true);
    if (after !== undefined) {
      this.name(after);
      if (!after.startsWith(prefix)) throw new Error("同步对象游标越出列举范围");
    }
    const remaining = (await this.listAll(prefix)).filter(
      name => after === undefined || name > after
    );
    const names = remaining.slice(0, 256);
    return remaining.length > names.length ? { names, next: names.at(-1) } : { names };
  }
  private async files(prefix: string) {
    this.name(prefix, true);
    const files = await this.request("listFiles", [prefix]);
    if (!Array.isArray(files)) throw new Error("REPLICA_REPLY_INVALID: 同步插件必须返回文件列表");
    const entries: readonly unknown[] = files;
    const seen = new Set<string>();
    for (const file of entries) {
      if (!file || typeof file !== "object" || !("path" in file) || typeof file.path !== "string")
        throw new Error("REPLICA_REPLY_INVALID: 同步插件返回的对象描述无效");
      this.name(file.path);
      if (!file.path.startsWith(prefix)) throw new Error("同步对象越出列举范围");
      if (seen.has(file.path)) throw new Error("REPLICA_REPLY_INVALID: 同步插件返回重复对象");
      seen.add(file.path);
    }
    return [...seen];
  }
  private async remove(input: readonly string[]) {
    const names = replicaDeletionNames(input);
    names.forEach(name => this.name(name));
    if (!names.length) return { deleted: [] };
    return deleteReplicaObjects(batch => this.request("deleteObjects", [batch]), names);
  }
  private async changeBatch(cursor?: string) {
    const raw = await this.request("listChanges", [cursor]);
    return this.parseChangeBatch(raw);
  }
  private parseChangeBatch(raw: unknown) {
    if (!raw || typeof raw !== "object") throw new Error("REPLICA_REPLY_INVALID: 同步变更回执无效");
    const changes: unknown = Reflect.get(raw, "changes"),
      next: unknown = Reflect.get(raw, "cursor");
    if (
      !Array.isArray(changes) ||
      changes.length > 256 ||
      typeof next !== "string" ||
      !next ||
      next.length > 4096 ||
      (Reflect.get(raw, "hasMore") !== undefined &&
        typeof Reflect.get(raw, "hasMore") !== "boolean") ||
      (Reflect.get(raw, "resetRequired") !== undefined &&
        typeof Reflect.get(raw, "resetRequired") !== "boolean")
    )
      throw new Error("REPLICA_REPLY_INVALID: 同步变更回执无效");
    const entries = changes.map((item: unknown) => {
      if (!item || typeof item !== "object")
        throw new Error("REPLICA_REPLY_INVALID: 同步变更对象无效");
      const path: unknown = Reflect.get(item, "path"),
        type: unknown = Reflect.get(item, "type");
      if (
        typeof path !== "string" ||
        !path ||
        path.length > 4096 ||
        path.includes("\0") ||
        path.split("/").some(part => !part || part === "." || part === "..") ||
        (type !== "put" && type !== "delete")
      )
        throw new Error("REPLICA_REPLY_INVALID: 同步变更对象无效");
      return { path, type };
    });
    return {
      entries,
      cursor: next,
      hasMore: Reflect.get(raw, "hasMore") === true,
      resetRequired: Reflect.get(raw, "resetRequired") === true,
    };
  }
  // 推送本身没有对象名。只有从原游标到末页恰好是本批删除，才能保留本轮恢复核验。
  private async matchPrune(cursor: string, names: readonly string[]) {
    const remaining = new Set(replicaDeletionNames(names));
    const seen = new Set([cursor]);
    while (remaining.size) {
      const page = await this.changeBatch(cursor);
      if (page.resetRequired || !page.entries.length || seen.has(page.cursor)) return;
      for (const { path, type } of page.entries) {
        if (type !== "delete" || !path.startsWith(this.root) || !remaining.delete(path)) return;
      }
      if (!page.hasMore) return remaining.size === 0 ? page.cursor : undefined;
      cursor = page.cursor;
      seen.add(cursor);
    }
  }

  private async readIndex(
    binding: string,
    receipt?: ReplicaIndexCursor,
    prefixes?: readonly string[],
    archivedDeletes?: (names: readonly string[]) => Promise<boolean>,
    firstPage?: ReturnType<PluginReplicaProvider["parseChangeBatch"]>
  ): Promise<ReplicaIndex> {
    const started = Date.now();
    let pages = 0;
    let rebuild: ReplicaIndex["rebuild"] = receipt ? "binding" : "initial";
    if (receipt?.binding === binding) {
      let cursor = receipt.cursor;
      const seen = new Set([cursor]);
      const names = new Set<string>();
      const deleted = new Set<string>();
      for (;;) {
        const page = !pages && firstPage ? firstPage : await this.changeBatch(cursor);
        pages++;
        if (page.resetRequired) {
          rebuild = "expired";
          break;
        }
        if (
          (page.hasMore && !page.entries.length) ||
          (seen.has(page.cursor) && (page.entries.length || page.cursor !== cursor))
        )
          throw new Error("同步变更游标没有前进");
        for (const item of page.entries) {
          if (!item.path.startsWith(this.root)) continue;
          this.name(item.path);
          if (item.type === "delete") deleted.add(item.path);
          else names.add(item.path);
        }
        // 只在完整连续的变化页内核对旧包。其他写入可能改变归档依据，仍须重列。
        if (
          deleted.size &&
          (!archivedDeletes ||
            deleted.size > 2048 ||
            [...names].some(name => !name.startsWith(this.root + "peers/")) ||
            (!page.hasMore && !(await archivedDeletes([...deleted]))))
        ) {
          rebuild = "deleted";
          break;
        }
        cursor = page.cursor;
        if (!page.hasMore)
          return {
            binding,
            cursor,
            names: [...names],
            baseline: false,
            pages,
            changesMs: Date.now() - started,
          };
        seen.add(cursor);
      }
    }
    const head = await this.changeBatch();
    if (head.resetRequired || head.hasMore) throw new Error("同步变更基线无效");
    const changesMs = Date.now() - started;
    // 先取游标再列所需目录，列举期间的并发提交由下一轮按游标追平。
    const roots = prefixes?.length ? prefixes : [this.root];
    const names: string[] = [];
    for (let offset = 0; offset < roots.length; offset += 4) {
      const results = await Promise.allSettled(
        roots.slice(offset, offset + 4).map(root => this.files(root))
      );
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
        for (const name of result.value) names.push(name);
      }
    }
    return {
      binding,
      cursor: head.cursor,
      names,
      baseline: true,
      rebuild,
      pages: pages + 1,
      changesMs,
    };
  }
  private async changedObjects(prefix: string, cursor?: string) {
    this.name(prefix, true);
    if (cursor === undefined) {
      const head = await this.changeBatch();
      if (head.resetRequired) throw new Error("同步变更基线无效");
      const names = await this.listAll(prefix);
      return { names, cursor: head.cursor, hasMore: false };
    }
    const seen = new Set([cursor]);
    for (;;) {
      const page = await this.changeBatch(cursor);
      if (page.resetRequired) throw new ReplicaProviderCursorExpired("同步变更游标已失效");
      if (
        (page.hasMore && (seen.has(page.cursor) || !page.entries.length)) ||
        (page.entries.length > 0 && page.cursor === cursor)
      )
        throw new Error("同步变更游标没有前进");
      const latest = new Map(
        page.entries
          .filter(item => item.path.startsWith(prefix))
          .map(item => [item.path, item.type])
      );
      const names: string[] = [];
      for (const [name, type] of latest) {
        this.name(name);
        if (type !== "put") continue;
        const exists = await this.request("fileExists", [name]);
        if (typeof exists !== "boolean")
          throw new Error("REPLICA_REPLY_INVALID: 同步插件必须返回布尔状态");
        if (exists) names.push(name);
      }
      if (names.length || !page.hasMore)
        return { names, cursor: page.cursor, hasMore: page.hasMore };
      cursor = page.cursor;
      seen.add(cursor);
    }
  }
  close(): Promise<void> {
    this.#closed = true;
    this.#closing ??= this.release();
    return this.#closing;
  }
}

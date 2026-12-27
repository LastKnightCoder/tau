import { replicaArchiveScope } from "./archive-coordinator";
import { replicaDeviceRetired } from "./progress";
import { canonicalJson, decodeReplicaPeerRecord } from "@tau/db-schema/replication";
import { PeerBundle, peerBundleName } from "./peer-bundle";
import { classifyPeer } from "./peer-evidence";
import { Buffer } from "./bytes";
import { bytesHash } from "./objects";
import {
  receiveWindow,
  peerIntakeLimit,
  smallPeerIntakeLimit,
  smallPeerBytes,
} from "./receive-window";
import type { ReplicaPeerEndpoint, ReplicaPeerView } from "./peers";
import {
  ReplicaProviderSessionChanged,
  type ReplicaEndpoint,
  type ReplicaObjectProvider,
} from "./transport";

export function supportsReplicaPeers(
  endpoint: ReplicaEndpoint
): endpoint is ReplicaEndpoint & ReplicaPeerEndpoint {
  return [
    "peerPosition",
    "preparePeerWatermark",
    "peerView",
    "peerRecords",
    "knownPeerRecords",
    "receivePeer",
    "confirmPeer",
    "retirePeer",
  ].every(key => typeof Reflect.get(endpoint, key) === "function");
}

const peerReadLimit = 16;

// 预读和正式核验共用在途请求。先返回的小声明逐个交接，接纳顺序仍由接收端决定。
class PeerReads {
  readonly records = new Map<string, Uint8Array>();
  private readonly active = new Map<string, Promise<Uint8Array | undefined>>();
  private remaining = 4 * 1024 * 1024;

  constructor(readonly target: string) {}

  consume(name: string) {
    const bytes = this.records.get(name);
    if (bytes) {
      this.remaining += bytes.byteLength;
      this.records.delete(name);
    }
  }

  async read(
    { name, digest }: { name: string; digest: string },
    provider: ReplicaObjectProvider,
    check: () => void
  ): Promise<Uint8Array | undefined> {
    for (;;) {
      check();
      const existing = this.records.get(name) ?? this.active.get(name);
      if (existing) return existing;
      if (this.active.size < peerReadLimit) break;
      // 某条请求的错误由它自己的接收方处理，不影响其他声明腾出空位。
      await Promise.race(this.active.values()).catch(() => undefined);
    }
    const task = (provider.getListed?.(name) ?? provider.get(name))
      .then(bytes => {
        if (
          bytes &&
          bytes.byteLength <= smallPeerBytes &&
          bytes.byteLength <= this.remaining &&
          this.records.size < 2048 &&
          bytesHash(bytes) === digest
        ) {
          this.remaining -= bytes.byteLength;
          this.records.set(name, bytes);
        }
        return bytes;
      })
      .finally(() => this.active.delete(name));
    this.active.set(name, task);
    return task;
  }
}

/** 控制记录也走不可变字节端口；其失败不会授权任何删除。 */
export class ReplicaPeerChannel {
  private readonly root: string;
  private readonly actorHash: string;
  private healthy = true;
  private readonly malformedDirectories = new Set<string>();
  private ownUnconfirmed = false;
  private currentDigest?: string;
  private inspectedNames?: Set<string>;
  private reads?: PeerReads;
  resetReads(): void {
    this.reads = undefined;
  }
  constructor(
    private readonly endpoint: ReplicaEndpoint & ReplicaPeerEndpoint,
    private readonly provider: ReplicaObjectProvider,
    private readonly libraryRoot: string,
    private readonly names: (prefix: string) => Promise<readonly string[]>,
    private readonly schemaRevision: number,
    private readonly joining = false
  ) {
    this.root = `${libraryRoot}peers/`;
    this.actorHash = bytesHash(Buffer.from(endpoint.configuration.actor));
  }

  private name(bytes: Uint8Array): string {
    const record = decodeReplicaPeerRecord(bytes);
    return `${this.root}${bytesHash(Buffer.from(record.actor))}/${bytesHash(bytes)}.json`;
  }

  private async publish(bytes: Uint8Array, fresh = false, listed = false): Promise<void> {
    const name = this.name(bytes),
      hash = bytesHash(bytes);
    let saved = fresh
      ? undefined
      : await (listed && this.provider.getListed
          ? this.provider.getListed(name)
          : this.provider.get(name));
    if (!saved) {
      await this.provider.putImmutable(name, bytes);
      saved = await (this.provider.getListed?.(name) ?? this.provider.get(name));
    }
    if (!saved || bytesHash(saved) !== hash)
      throw new Error("REPLICA_PEER_INVALID: 设备声明尚未确认");
    await this.endpoint.confirmPeer(hash);
    this.inspectedNames?.add(name);
  }

  async view(mode?: "maintenance"): Promise<ReplicaPeerView> {
    await this.endpoint.preparePeerHorizon?.("records");
    const view = await this.endpoint.peerView(mode);
    if (view.localPending) this.ownUnconfirmed = true;
    if (this.malformedDirectories.size) {
      const known = new Set(
        view.devices
          .filter(device => device.watermark || device.state === "retired")
          .map(device => bytesHash(Buffer.from(device.actor)))
      );
      for (const actor of this.malformedDirectories) if (!known.has(actor)) this.reject(actor);
    }
    return this.healthy ? view : { ...view, verified: false, issue: "unreadable" };
  }

  async inspect(names: readonly string[], check: () => void): Promise<ReplicaPeerView> {
    // 前台收发和并发试算不能重置本次核验的失败标记或借用预读缓存。
    const round = new ReplicaPeerChannel(
      this.endpoint,
      this.provider,
      this.libraryRoot,
      this.names,
      this.schemaRevision
    );
    check();
    const target = this.provider.targetIdentity;
    const expected = new Set(names);
    round.inspectedNames = expected;
    await round.before(undefined, undefined, { names, check });
    check();
    if (round.ownUnconfirmed) this.ownUnconfirmed = true;
    const view = await round.view("maintenance");
    if (view.verified) {
      // 补传只覆盖最新水位，已列出的旧分叉也须按各自的名字回读。
      if (view.forkDigests) {
        const forks = new Set(view.forkDigests);
        for (const name of names) {
          const digest = round.parts(name)?.[2];
          if (!digest || !forks.has(digest)) continue;
          check();
          const bytes = await (this.provider.getListed?.(name) ?? this.provider.get(name));
          if (!bytes || bytesHash(bytes) !== digest) {
            round.healthy = false;
            break;
          }
        }
      }
      // 只允许本轮亲自补传并回读成功的原件新增，其他变化和迟到声明均须重新核验。
      const current = await this.names(this.root);
      check();
      if (
        current.length !== expected.size ||
        current.some(name => !expected.has(name)) ||
        canonicalJson(await round.view("maintenance")) !== canonicalJson(view)
      )
        round.healthy = false;
    }
    check();
    if (target !== this.provider.targetIdentity || this.provider.isCurrent?.() === false)
      throw new ReplicaProviderSessionChanged("设备核验期间目标已改变");
    return round.healthy ? view : { ...view, verified: false, issue: "unreadable" };
  }

  private parts(name: string) {
    return name.startsWith(this.root)
      ? /^([a-f0-9]{64})\/([a-f0-9]{64})\.json$/.exec(name.slice(this.root.length))
      : null;
  }

  // 大批正文在工作线程合并时，网络可以先取其他设备的小声明。这里只缓存原件，不接纳或写回执。
  private async prefetch(
    names: readonly string[],
    target: string | undefined,
    interrupted: () => boolean,
    bundle?: PeerBundle
  ) {
    if (!target || !this.provider.getListed || this.reads || names.length < 128) return;
    const candidates = names.slice(0, 4096).flatMap(name => {
      const digest = this.parts(name)?.[2];
      return digest ? [{ name, digest }] : [];
    });
    const known = new Set<string>();
    for (let i = 0; i < candidates.length; i += 128) {
      if (
        interrupted() ||
        target !== this.provider.targetIdentity ||
        this.provider.isCurrent?.() === false
      )
        return;
      const batch = candidates.slice(i, i + 128);
      for (const row of await this.endpoint.knownPeerRecords(batch.map(item => item.digest)))
        known.add(row.digest);
    }
    const missing = candidates.filter(item => !known.has(item.digest)).slice(0, 2048);
    if (missing.length < 128 || interrupted()) return;
    const cache = new PeerReads(target);
    this.reads = cache;
    let stopped = false;
    const check = () => {
      if (
        stopped ||
        interrupted() ||
        this.reads !== cache ||
        this.provider.targetIdentity !== target ||
        this.provider.isCurrent?.() === false
      )
        throw new ReplicaProviderSessionChanged("设备预读已结束");
    };
    const load = async () => {
      if (await bundle?.load()) return;
      check();
      const reads = receiveWindow(
        missing,
        async item => {
          const bytes = await cache.read(item, this.provider, check);
          if (!bytes || bytes.byteLength > smallPeerBytes) throw new Error("设备声明须按原件核验");
          return bytes;
        },
        check,
        true
      );
      for await (const batch of reads) {
        if (batch.some(({ record }) => !cache.records.has(record.name))) return;
      }
    };
    // 中断、缺件或网络错误都留给正式读取处理，不能让预读阻塞已收到的正文。
    void load().catch(() => undefined);
    return () => {
      stopped = true;
    };
  }

  private async receive(
    names: readonly string[],
    interrupted?: () => boolean | void,
    wake?: Promise<void>,
    bundle?: PeerBundle
  ) {
    const identity = this.provider.targetIdentity;
    const checkTarget = () => {
      if (
        identity &&
        (identity !== this.provider.targetIdentity || this.provider.isCurrent?.() === false)
      ) {
        this.resetReads();
        this.healthy = false;
        throw new ReplicaProviderSessionChanged("设备声明所属的同步目标已变化");
      }
    };
    for (let offset = 0; offset < names.length; offset += 128) {
      if (interrupted?.()) return false;
      const batch = names.slice(offset, offset + 128).map(name => ({
        name,
        parts: this.parts(name),
      }));
      const known = new Map(
        (
          await this.endpoint.knownPeerRecords(
            batch.flatMap(item => (item.parts?.[2] ? [item.parts[2]] : []))
          )
        ).map(item => [item.digest, item])
      );
      const missing: { name: string; actor: string; digest: string }[] = [];
      for (const { name, parts } of batch) {
        if (!parts?.[1] || !parts[2]) {
          this.reject(name.slice(this.root.length).split("/")[0]);
          continue;
        }
        const actor = parts[1],
          digest = parts[2];
        const receipt = known.get(digest);
        if (!receipt || receipt.status === "invalid" || receipt.published === 0n)
          missing.push({ name, actor, digest });
        else if (!receipt.actor || bytesHash(Buffer.from(receipt.actor)) !== actor) {
          this.reject(actor);
          if (receipt.actor === this.endpoint.configuration.actor) this.ownUnconfirmed = true;
        }
      }
      if (!missing.length) continue;
      // 仅在同一目标、同一摘要再次列出时，才沿用被正文打断的只读请求。
      checkTarget();
      if (this.reads?.target !== identity) this.resetReads();
      if (wake && identity) this.reads ??= new PeerReads(identity);
      const cache = this.reads;
      let proven: Map<string, Uint8Array> | undefined;
      if (bundle && missing.length >= peerIntakeLimit) {
        let cancelled = false;
        const verifying = bundle.verify(missing, checkTarget, () => cancelled || !!interrupted?.());
        const result = await (wake ? Promise.race([verifying, wake]) : verifying);
        cancelled = true;
        if (!result || interrupted?.()) return false;
        checkTarget();
        proven = result;
      }
      const read = (item: (typeof missing)[number]) => {
        const verified = proven?.get(item.name);
        if (verified) return Promise.resolve(verified);
        return cache
          ? cache.read(item, this.provider, () => {
              if (stopped || this.reads !== cache)
                throw new ReplicaProviderSessionChanged("设备声明接收已结束");
              checkTarget();
            })
          : (this.provider.getListed?.(item.name) ?? this.provider.get(item.name));
      };
      const pending = new Map<number, ReturnType<typeof read>>();
      let next = 0,
        active = 0,
        stopped = false;
      let capacity = peerIntakeLimit;
      const backlog = identity && interrupted && missing.length >= 32;
      let small = true;
      // 小声明按请求完成顺序补位，落库仍按目录顺序。慢响应或大对象停止扩窗。
      const fill = (required = 0) => {
        while (
          !stopped &&
          next < missing.length &&
          (next < required || (active < capacity && pending.size < capacity + peerIntakeLimit))
        ) {
          const item = missing[next];
          if (!item) break;
          const task = read(item);
          pending.set(next++, task);
          active++;
          const started = Date.now();
          void task.then(
            bytes => {
              active--;
              if (!bytes || bytes.byteLength > smallPeerBytes || Date.now() - started >= 2000) {
                small = false;
                capacity = peerIntakeLimit;
              }
              if (
                capacity > peerIntakeLimit &&
                !stopped &&
                identity === this.provider.targetIdentity &&
                this.provider.isCurrent?.() !== false
              )
                fill();
            },
            () => {
              active--;
              capacity = peerIntakeLimit;
            }
          );
        }
      };
      try {
        for (let i = 0; i < missing.length;) {
          if (interrupted?.()) return false;
          checkTarget();
          // 只合并已在内存中的连续小声明，不能因扩大写入批次而额外发起并行读取。
          const cached = cache?.records;
          const ready =
            cached &&
            this.endpoint.receivePeerBatch &&
            missing.slice(i, i + smallPeerIntakeLimit).every(({ name }) => cached.has(name));
          const window = missing.slice(i, i + (ready ? smallPeerIntakeLimit : peerIntakeLimit));
          fill(i + window.length);
          const loading = Promise.allSettled(
            window.map((_, offset) => {
              const task = pending.get(i + offset);
              if (!task) throw new Error("设备声明接收窗口缺失对象");
              return task;
            })
          );
          const downloads = await (wake ? Promise.race([loading, wake]) : loading);
          if (!downloads) return false;
          checkTarget();
          for (const [offset, { name }] of window.entries()) {
            cache?.consume(name);
            pending.delete(i + offset);
          }
          const firstBatch = i === 0;
          i += window.length;
          const incoming = [];
          for (const [index, result] of downloads.entries()) {
            if (result.status === "rejected") throw result.reason;
            const item = window[index];
            if (!item) throw new Error("设备声明接收回执不匹配");
            const { actor, digest } = item;
            const bytes = result.value;
            if (!bytes || bytesHash(bytes) !== digest) {
              this.reject(actor);
              continue;
            }
            const evidence = classifyPeer(bytes, this.endpoint.configuration);
            if ("record" in evidence && bytesHash(Buffer.from(evidence.record.actor)) !== actor) {
              this.reject(actor);
              if (
                evidence.kind === "known" &&
                evidence.record.actor === this.endpoint.configuration.actor
              )
                this.ownUnconfirmed = true;
              continue;
            }
            if (evidence.kind === "unknown") this.reject(actor);
            if (evidence.kind === "malformed") this.malformedDirectories.add(actor);
            // 旧 invalid 命中也须重读远端核对当前路径。原件仍不可识别时不重复写库。
            if (known.has(digest) && evidence.kind !== "known") continue;
            incoming.push({
              actor,
              bytes,
              expected: evidence.kind === "known" ? "known" : "invalid",
            });
          }
          if (!this.healthy) capacity = peerIntakeLimit;
          if (!incoming.length) continue;
          if (backlog && firstBatch && small && this.healthy && !interrupted()) {
            capacity = peerReadLimit;
            fill();
          }
          if (this.endpoint.receivePeerBatch) {
            const statuses = await this.endpoint.receivePeerBatch(incoming.map(item => item.bytes));
            checkTarget();
            if (statuses.length !== incoming.length) throw new Error("设备声明接收回执不匹配");
            for (const [index, item] of incoming.entries())
              if (statuses[index] !== item.expected) this.reject(item.actor);
          } else {
            for (const item of incoming) {
              checkTarget();
              if ((await this.endpoint.receivePeer(item.bytes)) !== item.expected)
                this.reject(item.actor);
            }
          }
        }
      } catch (error) {
        this.resetReads();
        this.healthy = false;
        throw error;
      } finally {
        stopped = true;
      }
    }
    checkTarget();
    return true;
  }

  private reject(actor: string) {
    this.healthy = false;
    if (actor === this.actorHash) this.ownUnconfirmed = true;
  }

  // 归档服务可能在普通收件前报告退役。这里只取本机移除原件，不能走会补传缺件的确认流程。
  async receiveRetirement(check: () => void) {
    const target = this.provider.targetIdentity;
    const verify = () => {
      check();
      if (this.provider.targetIdentity !== target || this.provider.isCurrent?.() === false)
        throw new ReplicaProviderSessionChanged("退役核验期间目标已改变");
    };
    const prefix = this.root + this.actorHash + "/";
    const names = await this.names(prefix);
    verify();
    // 本机目录也包含所有历史水位，按摘要跳过已确认的原件，重试仍须回读移除记录。
    await this.endpoint.preparePeerHorizon?.("records");
    const retirements = new Set(
      (await this.endpoint.peerRecords()).flatMap(bytes => {
        const record = decodeReplicaPeerRecord(bytes);
        return record.kind === "retirement" && record.actor === this.endpoint.configuration.actor
          ? [bytesHash(bytes)]
          : [];
      })
    );
    for (let offset = 0; offset < names.length; offset += 128) {
      verify();
      const batch = names.slice(offset, offset + 128).flatMap(name => {
        const parts = this.parts(name);
        return parts?.[1] === this.actorHash && parts[2] ? [{ name, digest: parts[2] }] : [];
      });
      if (!batch.length) continue;
      const known = new Set(
        (await this.endpoint.knownPeerRecords(batch.map(item => item.digest)))
          .filter(row => row.status === "known" && row.published === 1n)
          .map(row => row.digest)
      );
      verify();
      for (const { name, digest } of batch) {
        if (known.has(digest) && !retirements.has(digest)) continue;
        const bytes = await (this.provider.getListed?.(name) ?? this.provider.get(name));
        verify();
        if (!bytes || bytesHash(bytes) !== digest) continue;
        const evidence = classifyPeer(bytes, this.endpoint.configuration);
        if (
          evidence.kind !== "known" ||
          evidence.record.kind !== "retirement" ||
          evidence.record.actor !== this.endpoint.configuration.actor ||
          evidence.record.issuer === evidence.record.actor
        )
          continue;
        const status = await this.endpoint.receivePeer(bytes);
        verify();
        if (status === "known") return;
      }
    }
    throw new Error("REPLICA_ACTOR_REPLACEMENT_WAITING: 尚未取得可核验的移除记录");
  }

  async before(
    changes?: readonly string[],
    deferOthers?: () => boolean,
    inspection?: { names: readonly string[]; check(): void }
  ): Promise<{
    publishedSequence: string;
    canPublish: boolean;
    complete: boolean;
    prefetch?: () => Promise<(() => void) | undefined>;
    finish?: (
      wake?: Promise<void>
    ) => Promise<{ complete: boolean; canPublish: boolean } | undefined>;
  }> {
    const target = this.provider.targetIdentity;
    const verifyBeforePublish = this.ownUnconfirmed;
    if (verifyBeforePublish) changes = undefined;
    this.healthy = true;
    this.malformedDirectories.clear();
    this.ownUnconfirmed = false;
    this.currentDigest = undefined;
    const names =
      changes?.filter(name => name.startsWith(this.root)) ??
      inspection?.names ??
      (await this.names(this.root));
    const listed = new Set(names);
    const name = peerBundleName(this.libraryRoot, names.length);
    const bundle =
      name && target && this.provider.proveObjects && !this.inspectedNames
        ? new PeerBundle(this.provider, name)
        : undefined;
    if (
      !verifyBeforePublish &&
      deferOthers &&
      names.some(name => !name.startsWith(this.root + this.actorHash + "/"))
    ) {
      // 退役记录按被退役设备归档。只有已确认的本机才能先传业务，完整目录到齐前不能签发水位或回收。
      const own = this.root + this.actorHash + "/";
      await this.receive(
        names.filter(name => name.startsWith(own)),
        undefined,
        undefined,
        bundle
      );
      const current = (await this.view()).devices.find(device => device.current);
      if (
        this.healthy &&
        !this.ownUnconfirmed &&
        current?.state === "active" &&
        current.watermark
      ) {
        const position = await this.position(current);
        const others = names.filter(name => !name.startsWith(own));
        this.healthy = false;
        return {
          ...position,
          complete: false,
          prefetch: () => this.prefetch(others, target, deferOthers, bundle).catch(() => undefined),
          finish: async wake => {
            if (target !== this.provider.targetIdentity || this.provider.isCurrent?.() === false) {
              this.resetReads();
              throw new ReplicaProviderSessionChanged("设备声明所属的同步目标已变化");
            }
            this.healthy = true;
            if (!(await this.receive(others, deferOthers, wake, bundle))) {
              this.healthy = false;
              return;
            }
            this.resetReads();
            const paused = new Error("设备核验等待下一轮");
            try {
              return await this.confirm(Boolean(changes), listed, () => {
                if (deferOthers()) throw paused;
              });
            } catch (error) {
              if (error !== paused) throw error;
              this.healthy = false;
              return;
            }
          },
        };
      }
      await this.receive(
        names.filter(name => !name.startsWith(own)),
        undefined,
        undefined,
        bundle
      );
    } else await this.receive(names, inspection?.check, undefined, bundle);
    return this.confirm(Boolean(changes), listed, inspection?.check);
  }

  private async confirm(changes: boolean, listed: ReadonlySet<string>, check?: () => void) {
    check?.();
    let retired = false;
    await this.endpoint.preparePeerHorizon?.("records");
    const records = await this.endpoint.peerRecords();
    const confirmed = new Set<string>();
    if (changes || records.length <= peerIntakeLimit) {
      for (const receipt of await this.endpoint.knownPeerRecords(records.map(bytesHash)))
        if (receipt.status === "known" && receipt.published === 1n) confirmed.add(receipt.digest);
    }
    // 只并行读取不可变声明。补传、回读确认和本机水位提交仍按原顺序执行。
    const target = this.provider.targetIdentity;
    for (let offset = 0; offset < records.length; offset += peerIntakeLimit) {
      check?.();
      const batch = records.slice(offset, offset + peerIntakeLimit);
      const reads = await Promise.allSettled(
        batch.map(async record => {
          const digest = bytesHash(record);
          if (changes && confirmed.has(digest)) return { digest, missing: false };
          const name = this.name(record);
          const saved = await (listed.has(name) && this.provider.getListed
            ? this.provider.getListed(name)
            : this.provider.get(name));
          if (saved && bytesHash(saved) !== digest)
            throw new Error("REPLICA_PEER_INVALID: 设备声明尚未确认");
          return { digest, missing: !saved };
        })
      );
      for (const [index, record] of batch.entries()) {
        check?.();
        if (target !== this.provider.targetIdentity || this.provider.isCurrent?.() === false)
          throw new ReplicaProviderSessionChanged("设备声明所属的同步目标已变化");
        const read = reads[index];
        if (!read) throw new Error("设备声明接收回执不匹配");
        if (read.status === "rejected") throw read.reason;
        const { digest, missing } = read.value;
        if (missing) await this.publish(record, true);
        else if (!confirmed.has(digest)) await this.endpoint.confirmPeer(digest);
        const value = decodeReplicaPeerRecord(record);
        if (value.kind === "watermark" && value.actor === this.endpoint.configuration.actor)
          this.currentDigest = digest;
        retired ||=
          value.kind === "retirement" && value.actor === this.endpoint.configuration.actor;
      }
    }
    check?.();
    let current = (await this.view()).devices.find(device => device.current);
    if (retired || current?.state === "retired") throw new Error(replicaDeviceRetired);
    if (!this.joining && !current?.watermark && !this.ownUnconfirmed) {
      await this.endpoint.preparePeerHorizon?.();
      await this.publish(
        await this.endpoint.preparePeerWatermark({
          schemaRevision: this.schemaRevision,
          now: Date.now(),
        })
      );
      current = (await this.view()).devices.find(device => device.current);
    }
    return this.position(current);
  }

  private async position(current: ReplicaPeerView["devices"][number] | undefined) {
    // 发送前只需要本机序号上限。发布水位仍由 preparePeerWatermark 核对连续接纳结果。
    const localSequence = this.endpoint.localSequence
      ? await this.endpoint.localSequence()
      : (await this.endpoint.peerPosition()).localSequence;
    // 旧快照可能在本轮接回自身后续事件；已确认的自身水位也证明这些序号早已发布。
    const confirmedSequence =
      current?.state === "active" && current.watermark?.settled
        ? (current.watermark.applied[this.endpoint.configuration.actor] ?? "0")
        : "0";
    return {
      publishedSequence:
        BigInt(confirmedSequence) > BigInt(localSequence) ? confirmedSequence : localSequence,
      complete: this.healthy,
      canPublish: !this.ownUnconfirmed && current?.state !== "retired",
    };
  }

  async after(publishedSequence: string | undefined, indexed = false): Promise<ReplicaPeerView> {
    if (!this.joining && publishedSequence !== undefined && !this.ownUnconfirmed) {
      await this.endpoint.preparePeerHorizon?.();
      const record = await this.endpoint.preparePeerWatermark({
        schemaRevision: this.schemaRevision,
        publishedSequence,
        coverageTarget: this.endpoint.rebuildRollupPage ? this.provider.targetIdentity : undefined,
        now: Date.now(),
      });
      const confirmed = this.currentDigest === bytesHash(record);
      // 本轮刚确认过旧水位。新水位按内容寻址，写后仍从目标读回并核对原件。
      if (!indexed || !confirmed)
        await this.publish(record, indexed || (!confirmed && !!this.currentDigest), confirmed);
      if (this.provider.acknowledgeArchive) {
        const watermark = decodeReplicaPeerRecord(record);
        if (watermark.kind === "watermark" && watermark.settled)
          await this.provider.acknowledgeArchive({
            command: "ack",
            scope: replicaArchiveScope(watermark),
            actor: watermark.actor,
            digest: bytesHash(record),
          });
      }
    }
    return this.view();
  }

  async retire(actor: string, check: () => void): Promise<ReplicaPeerView> {
    // 只接收设备声明，核对本机是否已退役及签发序号，不推进业务同步游标。
    const names = await this.names(this.root);
    check();
    this.malformedDirectories.clear();
    this.ownUnconfirmed = false;
    await this.receive(names, check);
    await this.view();
    if (this.ownUnconfirmed) throw new Error("REPLICA_PEER_INVALID: 本机设备声明尚未确认");
    await this.endpoint.preparePeerHorizon?.("records");
    check();
    await this.publish(await this.endpoint.retirePeer(actor));
    return this.view();
  }
}

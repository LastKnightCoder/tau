import type {
  ReplicaStore,
  ReplicaStoreOptions,
  ReplicaCommitted,
  ReplicaBackgroundPlan,
  ReplicaOpeningProof,
} from "@tau/database-replication/store";
import type { TablePolicy } from "@tau/db-schema/replication";
import Database from "better-sqlite3";
import { rm, stat } from "node:fs/promises";
import {
  prepareReplicaImage,
  replicaEventSchema,
  type ImageContinuation,
  type VerificationHost,
} from "./verified-image";
import { OpeningPages } from "./commit-pages";
import { nativeCommand } from "./native-connection";
import { ReplicaDriver, appendReplicaEvents, pendingReplicaPages } from "./driver";
import { backupDesktopRollup } from "./rollup-snapshot";
import {
  hasWideReplicaField,
  replicaWorkerHeap,
  runActivationWorker,
  type InstallationNotice,
} from "./activation-worker";
import { replicaMemoryAvailable, replicaPlanningBusy } from "./planning-load";

// 只接管工作线程生成的私有事实镜像，避免把整份资料库从线程消息复制回主进程。
export class PlanningMirror extends ReplicaDriver {
  constructor(
    file: string,
    private readonly release: () => Promise<void>
  ) {
    super({}, new Database(file, { fileMustExist: true }));
  }
  override close() {
    try {
      super.close();
    } finally {
      void this.release().catch(() => undefined);
    }
  }
}

const requestImage = new WeakMap<ReplicaStore, (reason: "received" | "renew") => void>();

// 合并连续写入。传输和空间维护期间不启动读库，关库先等已开始的核验结束。
export function desktopImageCheckpoints(
  store: ReplicaStore,
  signal: AbortSignal,
  busy: () => boolean
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let saving: Promise<void> | undefined;
  let warming: Promise<void> | undefined;
  let inbox = false;
  let urgent = false;
  let queued = false;
  const idleMs = 2500;
  function schedule(immediate = false) {
    if (signal.aborted) return;
    urgent ||= immediate;
    if (saving) {
      queued = true;
      return;
    }
    if (timer && urgent && !immediate) return;
    clearTimeout(timer);
    timer = setTimeout(run, urgent ? 0 : idleMs);
    timer.unref?.();
  }
  function warmWhenIdle() {
    timer = undefined;
    if (signal.aborted || !store.driver.db.open) return;
    if (busy() || warming || replicaPlanningBusy()) return deferWarmup();
    warming = store
      .warmAdmissionReads()
      .catch(error => {
        if (!signal.aborted)
          store.diagnostics.changed("plan", "skip", { step: "admission", role: "source" }, error);
      })
      .finally(() => {
        warming = undefined;
      });
  }
  function deferWarmup() {
    timer = setTimeout(warmWhenIdle, idleMs);
    timer.unref?.();
  }
  function run() {
    timer = undefined;
    const immediate = urgent;
    urgent = false;
    if (signal.aborted || !store.driver.db.open) return;
    if (busy()) {
      store.diagnostics.changed("plan", "skip", {
        step: "receipt-save",
        role: "source",
        reason: "receipt-busy",
      });
      return schedule();
    }
    const stamp = store.driver.stamp();
    inbox = false;
    saving = store.saveVerifiedImage().finally(() => {
      saving = undefined;
      if (signal.aborted || !store.driver.db.open) return;
      // 页摘要在独立连接读取，期间到达的收件或水位变化只补签一次。
      if (queued || store.driver.stamp() !== stamp) {
        queued = false;
        return schedule();
      }
      // 收件可立即补签，但依赖索引要等连续写入结束后再读库。
      if (immediate) deferWarmup();
      else warmWhenIdle();
    });
  }
  const release = store.onCommitted(change => {
    if (change.origin === "remote") inbox = true;
    schedule(change.origin === "remote" && !busy());
  });
  requestImage.set(store, reason => {
    if (reason === "renew") return schedule(true);
    // 收件还没产生业务变更，等待一轮结束，离线时也能由空闲定时器补签。
    if (inbox) return;
    inbox = true;
    schedule();
  });
  signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timer);
      requestImage.delete(store);
      release();
    },
    { once: true }
  );
  schedule();
  return {
    syncFinished: () => schedule(inbox),
    async drain() {
      await saving;
      await warming;
    },
  };
}

/** 离线或暂停时合并本机唤醒，规划碰撞后即使没有新写入也能重试。 */
export function desktopReconcileScheduler(
  signal: AbortSignal,
  current: () => { store: ReplicaStore; busy: boolean } | undefined
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let queuedAt: number | undefined;
  let collisions = 0;
  const delay = () => 1000 * 2 ** Math.min(collisions, 5);
  const schedule = () => {
    if (signal.aborted) return;
    queuedAt ??= Date.now();
    if (running) return;
    if (timer) {
      // 让连续输入合并成一轮，同时限制持续编辑时的最长延后。
      if (collisions || !current()?.store.prepareTransfer || Date.now() - queuedAt >= 15000) return;
      clearTimeout(timer);
    }
    timer = setTimeout(run, delay());
    timer.unref?.();
  };
  async function run() {
    timer = undefined;
    if (signal.aborted) return;
    const session = current();
    if (!session) return;
    if (session.busy) return schedule();
    const first = queuedAt ?? Date.now();
    queuedAt = undefined;
    running = true;
    try {
      if (session.store.prepareTransfer && !(await replicaMemoryAvailable())) {
        collisions++;
        queuedAt = first;
        return;
      }
      if (signal.aborted) return;
      await session.store.reconcileRemote({ retryStale: true });
      collisions = 0;
    } catch (error) {
      if (signal.aborted) return;
      const stale =
        error instanceof Error &&
        /^(REPLICA_PLAN_STALE|REPLICA_CAPTURE_PENDING|REPLICA_ROLLUP_SOURCE_CHANGED)/.test(
          error.message
        );
      if (stale) {
        collisions++;
        queuedAt = first;
      } else collisions = 0;
      session.store.diagnostics.changed(
        "plan",
        "stale",
        {
          role: "source",
          queueMs: Math.max(0, Date.now() - first),
          ...(stale ? { retryMs: delay(), count: collisions } : {}),
        },
        error
      );
    } finally {
      running = false;
      if (queuedAt !== undefined) schedule();
    }
  }
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  return schedule;
}

export function desktopBackgroundPlan(
  policies: Readonly<Record<string, TablePolicy>>,
  check: () => void,
  signal: AbortSignal,
  reportVerification?: (
    value: import("@tau/database-replication/progress").ReplicaSyncProgress | undefined
  ) => void,
  localReplay?: { read(): Promise<string | undefined> },
  verificationHost?: VerificationHost
): NonNullable<ReplicaStoreOptions["backgroundPlan"]> {
  return async function plan(source, verified, progress, request, retryStamp?: string) {
    const started = Date.now();
    const { db } = source.driver;
    const frozenStamp = retryStamp ?? source.driver.stamp();
    const append = request?.appendRevision !== undefined;
    const recheck = append || request?.windowRevision !== undefined;
    const localFirst = !!source.prepareTransfer;
    // 完整规划同时持有历史地址、裁决和引用，即使每个字段都很小也可能超过常规堆。
    const oldGenerationMb = localFirst
      ? retryStamp !== undefined || !append || hasWideReplicaField(db)
        ? replicaWorkerHeap.large
        : replicaWorkerHeap.standard
      : undefined;
    const eventSchema =
      request?.beforeInstall && request.workerMirror && !request.maintenance
        ? replicaEventSchema(db)
        : undefined;
    const file = db.name;
    const identity =
      eventSchema !== undefined && file && !db.memory
        ? await stat(file, { bigint: true })
        : undefined;
    const target =
      identity && eventSchema !== undefined
        ? { file, device: identity.dev, inode: identity.ino, eventSchema }
        : undefined;
    let receipt:
      | {
          installed: ReplicaCommitted;
          stamp: string;
          events: number;
          mode: ReplicaBackgroundPlan["mode"];
          reordered: boolean;
        }
      | undefined;
    let cached: string | undefined;
    let installing = false;
    let staged: InstallationNotice | undefined;
    const takeCommitted = () => {
      if (!staged || !Atomics.load(staged.committed, 0)) return;
      const { change } = staged;
      staged = undefined;
      request?.committed?.(change);
      return change;
    };
    const snapshot = await backupDesktopRollup(source, check);
    const mirrorFile = request?.workerMirror ? undefined : snapshot.file + ".facts";
    const workerStart = Date.now();
    const report = !progress && !verified ? reportVerification : undefined;
    source.diagnostics.emit("plan", "summary", {
      role: "source",
      step: "plan-snapshot",
      durationMs: workerStart - started,
    });
    try {
      if ((recheck || retryStamp !== undefined) && source.driver.stamp() !== frozenStamp)
        throw new Error("REPLICA_PLAN_STALE");
      if (
        localReplay &&
        source.protocolEpoch < 2 &&
        !request?.maintenance &&
        !recheck &&
        retryStamp === undefined &&
        db.prepare("SELECT 1 FROM replica_publications LIMIT 1").get()
      )
        cached = await localReplay.read().catch(() => undefined);
      check();
      const result = await runActivationWorker(
        {
          kind: "plan",
          verificationDirectory:
            verified || request?.maintenance !== undefined
              ? undefined
              : verificationHost?.getPath("userData"),
          localReplay: cached,
          localFirst,
          oldGenerationMb,
          appendRevision: request?.appendRevision,
          windowRevision: request?.windowRevision,
          file: snapshot.file,
          mirrorFile,
          verified,
          maintenance: request?.maintenance,
          target,
          configuration: source.configuration,
          profileHash: source.profile.hash,
          policies,
          previousProfiles: source.previousProfiles,
        },
        signal,
        progress ?? report,
        source.diagnostics,
        undefined,
        {
          installationNotice(notice) {
            staged = notice;
          },
          installation(step) {
            installing = true;
            check();
            if (!target || !request?.beforeInstall || replicaEventSchema(db) !== target.eventSchema)
              throw new Error("REPLICA_PLAN_STALE");
            if (step.phase === "before") request.beforeInstall();
            else if (step.phase === "events") appendReplicaEvents(db, step.rows);
            else {
              const installed = takeCommitted();
              if (!installed) throw new Error("REPLICA_PLAN_INVALID");
              receipt = {
                installed,
                stamp: source.driver.stamp(),
                events: step.events,
                mode: step.mode,
                reordered: step.reordered,
              };
            }
          },
        }
      );
      source.diagnostics.emit("plan", "summary", {
        role: "candidate",
        step: "plan-worker",
        oldGenerationMb,
        durationMs: Date.now() - workerStart,
      });
      check();
      if (receipt) {
        await snapshot.close();
        return receipt;
      }
      if (!result) throw new Error("REPLICA_PLAN_INVALID: 后台规划未返回核验结果");
      if (mirrorFile) await rm(snapshot.file);
      else await snapshot.close();
      check();
      source.diagnostics.emit("plan", "summary", {
        role: "candidate",
        mode: result.mode,
        count: result.events,
        durationMs: Date.now() - started,
      });
      return {
        result,
        mirror: mirrorFile ? new PlanningMirror(mirrorFile, snapshot.close) : undefined,
      };
    } catch (error) {
      await snapshot.close();
      if (error instanceof Error && "code" in error && error.code === "ERR_WORKER_OUT_OF_MEMORY") {
        source.diagnostics.emit(
          "plan",
          installing ? "unconfirmed" : "stop",
          {
            role: "candidate",
            step: "plan-worker",
            oldGenerationMb,
            count: retryStamp === undefined ? 1 : 2,
            durationMs: Date.now() - workerStart,
          },
          error
        );
        // 安装握手后可能已提交。只有去掉缓存或升档能改变结果时才重建一次私有副本。
        if (
          !installing &&
          retryStamp === undefined &&
          (cached || oldGenerationMb === replicaWorkerHeap.standard)
        ) {
          check();
          signal.throwIfAborted();
          if (db.open && !db.inTransaction && source.driver.stamp() === frozenStamp) {
            source.diagnostics.emit("plan", "start", {
              role: "source",
              step: "retry-scheduled",
              trigger: "retry",
            });
            return plan(source, verified, progress, request, frozenStamp);
          }
        }
      }
      throw error;
    } finally {
      // 线程退出时若最终确认丢失，仍须交付已提交的变化，不接续其核验水位。
      takeCommitted();
      report?.(undefined);
    }
  };
}

export function desktopBackgroundVerification(
  host: VerificationHost,
  policies: Readonly<Record<string, TablePolicy>>,
  signal: AbortSignal,
  check = () => signal.throwIfAborted(),
  hasMemory = replicaMemoryAvailable
): NonNullable<ReplicaStoreOptions["backgroundVerification"]> {
  let tracking:
    | {
        source: ReplicaStore;
        stamp: string;
        context: string;
        chain: ImageContinuation;
      }
    | undefined;
  async function readImage(
    source: ReplicaStore,
    plan: NonNullable<ReturnType<typeof prepareReplicaImage>>,
    read: boolean
  ) {
    const { header, pages, pageSize, hashes } = plan;
    let result: string | undefined;
    // 关库会先取消规划。签发只在原连接仍有效、原水位未变时进行。
    const active = read ? signal : undefined;
    await runActivationWorker(
      {
        kind: "image",
        ...plan.identity,
        file: source.driver.db.name,
        image: { header, pages, pageSize, hashes },
        read,
      },
      active,
      undefined,
      source.diagnostics,
      undefined,
      {
        imageDigest(digest, threadId) {
          result = digest;
          source.diagnostics.emit("plan", "prepared", {
            step: "fact-receipt",
            threadId,
            role: "candidate",
            count: pages,
            bytes: pages * pageSize,
          });
        },
      }
    );
    active?.throwIfAborted();
    const digest = result;
    if (!digest) throw new Error("REPLICA_PLAN_INVALID: 缺少映像摘要");
    return digest;
  }
  function opening(
    source: ReplicaStore,
    scope: string,
    context: string,
    prior?: OpeningPages
  ): ReplicaOpeningProof | undefined {
    const db = source.driver.db;
    if (!db.inTransaction || !db.name || db.memory || nativeCommand(db, "sameFile") !== true)
      return;
    const reader = new Database(db.name, { readonly: true, fileMustExist: true, timeout: 0 });
    try {
      const pages = reader.transaction(() =>
        OpeningPages.stage(
          db,
          reader,
          (buffer, size) => pendingReplicaPages(db, buffer, size),
          (buffer, page) => nativeCommand(reader, "imagePages", buffer, page),
          prior
        )
      )();
      if (
        !pages ||
        nativeCommand(db, "sameFile") !== true ||
        nativeCommand(reader, "sameFile") !== true
      )
        return;
      return {
        extend: () => opening(source, scope, context, pages),
        async verify() {
          const plan = prepareReplicaImage(host, db, scope, context, "read");
          if (!plan?.hashes) return false;
          const stamp = source.driver.stamp();
          await readImage(source, plan, true);
          check();
          return source.driver.stamp() === stamp && plan.matchesOpening(pages);
        },
      };
    } finally {
      reader.close();
    }
  }
  return {
    check,
    opening,
    async verifyPages(source, stamp, context, previous) {
      const db = source.driver.db;
      if (policies.schema_meta?.scope !== "local" || db.inTransaction) return false;
      const prior = tracking;
      if (previous !== undefined) {
        if (
          !prior ||
          prior.source !== source ||
          prior.stamp !== previous ||
          prior.context !== context ||
          !prior.chain.valid()
        )
          return false;
      } else if (prior?.source === source && prior.stamp === stamp && prior.context === context)
        return true;
      const plan = prepareReplicaImage(host, db, source.profile.hash, context, "save");
      const hashes = plan?.hashes;
      if (!plan || !hashes) return false;
      await readImage(source, plan, true);
      check();
      if (!db.open || db.inTransaction || tracking !== prior || source.driver.stamp() !== stamp)
        return false;
      // 只续接会话，不能为未观察的外部事务生成持久提交证明。
      const chain = db.transaction(() => {
        if (source.driver.stamp() !== stamp) return;
        if (previous !== undefined && (!prior?.chain.valid() || !prior.chain.matches(hashes)))
          return;
        return plan.track(true);
      })();
      if (!chain?.valid() || source.driver.stamp() !== stamp) return false;
      tracking = { source, stamp, context, chain };
      return true;
    },
    received(source) {
      requestImage.get(source)?.("received");
    },
    rolledBack(source, previous, stamp) {
      if (tracking?.source === source && tracking.stamp === previous) tracking.stamp = stamp;
    },
    stageCommit(source, previous, context) {
      const prior = tracking;
      if (
        !prior ||
        prior.source !== source ||
        prior.stamp !== previous ||
        context !== prior.context ||
        !prior.chain.valid() ||
        signal.aborted
      )
        return;
      const staged = prior.chain.commits.stage((target, size) =>
        pendingReplicaPages(source.driver.db, target, size)
      );
      if (!staged) return;
      return {
        pages: staged.pages,
        durable: staged.durable,
        confirm(stamp) {
          staged.confirm();
          if (staged.renew) requestImage.get(source)?.("renew");
          tracking = { ...prior, stamp };
        },
      };
    },
    async image(source, scope, context, operation, evidence, pendingScope) {
      const db = source.driver.db;
      const plan = prepareReplicaImage(host, db, scope, context, operation, evidence);
      if (!plan) return;
      const digest = await readImage(source, plan, operation === "read");
      return () => {
        const accepted = plan.finish(digest);
        if (operation === "save" && accepted === true && pendingScope && plan.hashes) {
          // 仅分页格式按作用域重算根摘要；不复制尾段、准入提示或正在推进的提交链。
          try {
            const pending = prepareReplicaImage(host, db, pendingScope, context, "save");
            if (
              pending?.hashes &&
              pending.pages === plan.pages &&
              pending.pageSize === plan.pageSize &&
              pending.identity.device === plan.identity.device &&
              pending.identity.inode === plan.identity.inode
            ) {
              pending.hashes.set(plan.hashes);
              pending.finish(digest);
            }
          } catch (error) {
            source.diagnostics.changed(
              "plan",
              "skip",
              { step: "receipt-save", role: "source", reason: "receipt-error" },
              error
            );
          }
        }
        tracking = undefined;
        if (accepted === true && !signal.aborted) {
          try {
            const chain = plan.track();
            if (chain) tracking = { source, stamp: source.driver.stamp(), context, chain };
          } catch {
            // 主库已通过核对，无法继续记录时沿用空闲签发。
          }
        }
        return accepted;
      };
    },
    async references(source, targetIndex, beforeInstall) {
      const file = source.driver.db.name;
      const info = await stat(file, { bigint: true });
      await runActivationWorker(
        {
          kind: "references",
          file,
          targetIndex,
          device: info.dev,
          inode: info.ino,
          configuration: source.configuration,
          profileHash: source.profile.hash,
          policies,
          previousProfiles: source.previousProfiles,
        },
        signal,
        undefined,
        source.diagnostics,
        undefined,
        { references: beforeInstall }
      );
      signal.throwIfAborted();
    },
    async admissions(source, owners) {
      const changed = new AbortController();
      const active = AbortSignal.any([signal, changed.signal]);
      const release = source.onCommitted(() => changed.abort());
      try {
        // 让出本轮，缺少的覆盖在下次空闲时仍可补建。
        if (!(await hasMemory())) return new Map();
        const file = source.driver.db.name;
        const info = await stat(file, { bigint: true });
        active.throwIfAborted();
        let result: ReturnType<ReplicaStore["collectAdmissionRanges"]> | undefined;
        await runActivationWorker(
          {
            kind: "admissions",
            owners,
            file,
            device: info.dev,
            inode: info.ino,
            configuration: source.configuration,
            profileHash: source.profile.hash,
            policies,
            previousProfiles: source.previousProfiles,
          },
          active,
          undefined,
          source.diagnostics,
          undefined,
          {
            admissions(ranges) {
              result = ranges;
            },
          }
        );
        active.throwIfAborted();
        if (!result) throw new Error("REPLICA_PLAN_INVALID");
        return result;
      } finally {
        release();
      }
    },
    async audit(source) {
      await runActivationWorker(
        {
          kind: "audit",
          file: source.driver.db.name,
          configuration: source.configuration,
          profileHash: source.profile.hash,
          policies,
          previousProfiles: source.previousProfiles,
        },
        signal,
        undefined,
        source.diagnostics
      );
      signal.throwIfAborted();
    },
  };
}

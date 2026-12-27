import { canonicalJson, replicaVectorCovers } from "@tau/db-schema/replication";
import { replicaDeletionUnavailable } from "./object-deletion";
import { bytesHash } from "./objects";
import {
  encodeReplicaFactGcMark,
  decodeReplicaFactGcMark,
  type ReplicaFactGcMark,
} from "./fact-gc-mark";
import {
  factGcControlRoot,
  factGcProbeName,
  readReplicaFactGcProbe,
  readReplicaFactGcControls,
  publishReplicaFactGcProbe,
  publishReplicaFactGcControl,
  publishReplicaFactGcPlan,
  replicaFactGcReplies,
  replicaFactGcMarkMatchesProbe,
  verifyReplicaFactGcAuthorization,
  type ReplicaFactGcAuthorization,
  type ReplicaFactGcProbe,
  type ReplicaFactGcControl,
} from "./fact-gc-control";
import { replicaResourceGcNames, replicaResourceGcMembership } from "./resource-gc-control";
import {
  matchesReplicaGcMembership,
  missingReplicaGcReplies,
  ReplicaGcCancellations,
  ReplicaGcExclusions,
  replicaGcMembersRetired,
  replicaGcNonce,
  type ReplicaGcMaterial,
} from "./gc-control";
import type { ReplicaPeerPosition } from "./peers";
import type { ReplicaLocalResourceGcPlan } from "./resource-gc-fence";
import type { ReplicaMaintenanceContext, ReplicaObjectProvider } from "./transport";

type Scope = ReplicaFactGcMark["scope"];
type Material = ReplicaGcMaterial<ReplicaFactGcControl>;
type Probe = ReplicaGcMaterial<ReplicaFactGcProbe>;
type Phase = "absent" | "observed" | "held" | "released";
interface Inspection {
  readonly id: string;
  readonly phase: Phase;
  readonly ready: boolean;
  readonly roots: string;
  readonly position: ReplicaPeerPosition;
  readonly protected: boolean;
  readonly payloadsDigest: string;
}
export interface ReplicaFactGcPorts {
  readonly scope: Scope;
  readonly handler: string;
  readonly actor: string;
  local(): Iterable<ReplicaLocalResourceGcPlan> | AsyncIterable<ReplicaLocalResourceGcPlan>;
  propose?(
    ids?: readonly string[],
    excluded?: ReadonlySet<string>
  ): Promise<{
    readonly scope: Scope;
    readonly complete: boolean;
    readonly position: ReplicaPeerPosition;
    readonly entries: ReplicaFactGcMark["entries"];
  }>;
  probe(bytes: Uint8Array): Promise<{
    readonly ready: boolean;
    readonly roots: string;
    readonly position: ReplicaPeerPosition;
  }>;
  participate(input: {
    readonly action: "inspect" | "remember" | "hold" | "release";
    readonly plan: Uint8Array;
    readonly verified?: { readonly roots: string; readonly payloads: string };
  }): Promise<{
    readonly inspection: Inspection;
    readonly valid: boolean;
    readonly transition: { readonly applied: boolean; readonly phase?: Exclude<Phase, "absent"> };
  }>;
  restore(input: { readonly plan: Uint8Array; readonly all?: boolean }): Promise<{
    readonly result: { readonly pending: readonly string[] };
    readonly inspection: Inspection;
  }>;
  committed(input: {
    readonly plan: Uint8Array;
    readonly issuer: string;
  }): Promise<Uint8Array | undefined>;
  execute(
    input: ReplicaFactGcAuthorization,
    check: () => void
  ): Promise<{ readonly frame: Uint8Array; readonly publication: unknown }>;
  publication(input: ReplicaFactGcAuthorization, frame: Uint8Array): unknown;
  accept(input: {
    readonly authorization: ReplicaFactGcAuthorization;
    readonly frame: Uint8Array;
  }): Promise<unknown>;
}
export interface ReplicaFactGcProgress {
  readonly id: string;
  readonly mode: "dry-run" | "execute";
  readonly phase: "waiting" | "dry-run" | "quarantine" | "done" | "aborted";
  readonly entries: number;
  readonly waitingActors?: readonly string[];
}
const header = { format: "tau-replica-fact-gc" as const, version: 1 as const };
const invalid = (): never => {
  throw new Error("REPLICA_FACT_GC_INVALID: 事实控制见证不一致，原件保留");
};
const aborted = (records: readonly Material[]) =>
  records.some(record => record.value.kind === "abort");
const equal = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

/** 声明处理器决定候选及原件；共同轮次只协调全员见证与核准事实字节。 */
export class ReplicaFactGcChannel {
  private generation?: number;
  private next = 0;
  private running = false;
  private held = false;
  private requests: Promise<unknown> = Promise.resolve();
  private readonly progress = new Map<string, ReplicaFactGcProgress>();
  private readonly settled = new Map<string, "dry-run" | "done" | "aborted">();
  private readonly cancellations = new ReplicaGcCancellations();
  private readonly acceptedReleasedSweeps = new Set<string>();
  constructor(
    private readonly provider: ReplicaObjectProvider,
    private readonly ports: ReplicaFactGcPorts,
    private readonly intervalMs = 15000
  ) {}
  get status() {
    return [...this.progress.values()];
  }
  get canPlan() {
    return Boolean(this.ports.propose);
  }
  private report(
    probe: { id: string; value: Pick<ReplicaFactGcProbe, "mode" | "entries"> },
    phase: ReplicaFactGcProgress["phase"],
    waitingActors?: readonly string[]
  ) {
    if (
      phase === "waiting" &&
      ["done", "aborted", "dry-run"].includes(this.progress.get(probe.id)?.phase ?? "")
    )
      return;
    if (phase === "done" || phase === "aborted" || phase === "dry-run")
      this.settled.set(probe.id, phase);
    this.progress.set(probe.id, {
      id: probe.id,
      mode: probe.value.mode,
      phase,
      entries: probe.value.entries.length,
      ...(waitingActors?.length ? { waitingActors } : {}),
    });
    const terminal = [...this.progress.values()].filter(
      item => !["waiting", "quarantine"].includes(item.phase)
    );
    for (const item of terminal.slice(0, -20)) this.progress.delete(item.id);
  }
  private records(subject: string, context: ReplicaMaintenanceContext) {
    return readReplicaFactGcControls(this.provider, this.ports.scope, subject, context.check);
  }
  private publish(value: ReplicaFactGcControl, check: () => void) {
    return publishReplicaFactGcControl(this.provider, this.ports.scope, value, check);
  }
  private async member(context: ReplicaMaintenanceContext, probe: ReplicaFactGcProbe) {
    const peers = await context.peers();
    context.check();
    return matchesReplicaGcMembership("fact", probe, peers);
  }
  private abort(
    subject: string,
    reason: "reference" | "membership" | "cancelled" | "changed",
    check: () => void
  ) {
    return this.publish(
      { ...header, kind: "abort", subject, issuer: this.ports.actor, reason },
      check
    );
  }
  async cancel(id: string, check: () => void) {
    check();
    await this.cancellations.request(id, async () => {
      const bytes = await this.provider.get(factGcProbeName(this.ports.scope, id));
      check();
      if (!bytes) return invalid();
      const probe = readReplicaFactGcProbe(bytes, this.ports.scope, id);
      if (probe.value.handler !== this.ports.handler) return invalid();
      await this.abort(id, "cancelled", check);
      this.report(probe, "aborted");
      this.next = 0;
    });
  }
  begin(
    context: ReplicaMaintenanceContext,
    mode: "dry-run" | "execute" | "automatic",
    ids?: readonly string[],
    trial?: ReplicaFactGcProbe
  ) {
    const next = this.requests.then(() =>
      this.beginOnce(
        context,
        mode === "automatic" ? "execute" : mode,
        ids,
        trial,
        mode === "automatic"
      )
    );
    this.requests = next.catch(() => undefined);
    return next;
  }
  private async beginOnce(
    context: ReplicaMaintenanceContext,
    mode: "dry-run" | "execute",
    ids?: readonly string[],
    trial?: ReplicaFactGcProbe,
    automatic = false
  ) {
    if (!this.ports.propose) throw new Error("REPLICA_FACT_GC_UNAVAILABLE: 当前端口不发起事实整理");
    context.check();
    const prior = automatic ? new ReplicaGcExclusions(await context.peers()) : undefined;
    if (mode === "execute") {
      const released = new Set<string>();
      for await (const plan of this.ports.local()) {
        const { mark } = decodeReplicaFactGcMark(plan.bytes, { ...this.ports.scope, id: plan.id });
        if (plan.phase === "held")
          throw new Error("REPLICA_FACT_GC_WAITING: 仍有事实整理参与未释放");
        if (plan.phase === "released") released.add(mark.nonce);
      }
      let total = 0,
        count = 0;
      const prefix = `${factGcControlRoot(this.ports.scope)}probes/`;
      for await (const name of replicaResourceGcNames(this.provider, prefix, context.check)) {
        const id = /^([a-f0-9]{64})\.json$/.exec(name.slice(prefix.length))?.[1];
        const bytes = await this.provider.get(name);
        context.check();
        if (!bytes && !automatic) continue;
        if (!bytes || !id || ++count > 4096 || (total += bytes.length) > 16 * 1024 * 1024)
          return invalid();
        const previous = readReplicaFactGcProbe(bytes, this.ports.scope, id);
        if (prior) {
          if (!this.settled.has(id)) throw new Error("REPLICA_FACT_GC_WAITING: 上次探测尚未结清");
          if (previous.value.mode !== "execute") continue;
          const records = this.settled.get(id) === "aborted" ? await this.records(id, context) : [];
          prior.record(
            previous.value.entries.map(entry => entry.id),
            previous.value.horizon,
            records.flatMap(({ value }) => (value.kind === "abort" ? [value] : []))
          );
        }
        if (
          previous.value.mode !== "execute" ||
          previous.value.issuer !== this.ports.actor ||
          released.has(id)
        )
          continue;
        if (!aborted(await this.records(id, context)))
          throw new Error("REPLICA_FACT_GC_WAITING: 上一事实整理尚未终结");
      }
      if (automatic) {
        const plans = factGcControlRoot(this.ports.scope) + "plans/";
        let planCount = 0;
        for await (const name of replicaResourceGcNames(this.provider, plans, context.check)) {
          const bytes = await this.provider.get(name);
          context.check();
          if (!bytes) return invalid();
          total += bytes.length;
          planCount++;
        }
        // 旧端合计读取探测和计划，两者各预留一份最大原件。
        if (count >= 4095 || planCount >= 4095 || total > 14 * 1024 * 1024)
          throw new Error("REPLICA_FACT_GC_WAITING: 保留旧端控制目录的读取空间");
      }
    }
    const proposal = await this.ports.propose(ids, prior?.excluded);
    context.check();
    const peers = await context.peers();
    context.check();
    const membership = replicaResourceGcMembership(peers, proposal.scope);
    if (
      !proposal.complete ||
      !proposal.entries.length ||
      !membership ||
      (trial && !matchesReplicaGcMembership("fact", trial, peers)) ||
      !replicaVectorCovers(membership.horizon, proposal.position.applied) ||
      !equal(proposal.scope, this.ports.scope) ||
      (ids && proposal.entries.some(entry => !ids.includes(entry.id)))
    )
      throw new Error("REPLICA_FACT_GC_WAITING: 缺少候选或全设备见证，原件保留");
    const proposalProbe: ReplicaFactGcProbe = {
      ...header,
      kind: "probe",
      handler: this.ports.handler,
      scope: proposal.scope,
      nonce: replicaGcNonce("fact", proposal.scope, membership.actors, peers),
      mode,
      issuer: this.ports.actor,
      horizon: membership.horizon,
      actors: membership.actors,
      entries: proposal.entries,
    };
    if (prior && proposal.entries.some(entry => prior.excluded.has(entry.id)))
      throw new Error("REPLICA_FACT_GC_WAITING: 本批历史已探测");
    const probe = await publishReplicaFactGcProbe(this.provider, proposalProbe, context.check);
    this.report(probe, "waiting");
    this.next = 0;
    return probe;
  }
  async execute(context: ReplicaMaintenanceContext, id: string) {
    const bytes = await this.provider.get(factGcProbeName(this.ports.scope, id));
    context.check();
    if (!bytes) return invalid();
    const probe = readReplicaFactGcProbe(bytes, this.ports.scope, id),
      records = await this.records(id, context);
    if (
      probe.value.handler !== this.ports.handler ||
      probe.value.mode !== "dry-run" ||
      aborted(records) ||
      !records.some(
        record =>
          record.value.kind === "done" &&
          record.value.issuer === probe.value.issuer &&
          record.value.round === id
      ) ||
      !replicaFactGcReplies(records, "probe", probe.value.actors, probe.value.horizon)
    )
      return invalid();
    return this.begin(
      context,
      "execute",
      probe.value.entries.map(entry => entry.id),
      probe.value
    );
  }
  private async probe(context: ReplicaMaintenanceContext, probe: Probe, marked: boolean) {
    const value = probe.value,
      records = await this.records(probe.id, context);
    if (aborted(records)) {
      this.report(probe, "aborted");
      return;
    }
    if (records.some(record => record.value.kind === "done")) {
      if (
        value.mode !== "dry-run" ||
        records.some(
          record =>
            record.value.kind === "done" &&
            (record.value.issuer !== value.issuer || record.value.round !== probe.id)
        )
      )
        return invalid();
      if (!replicaFactGcReplies(records, "probe", value.actors, value.horizon)) return invalid();
      this.report(probe, "dry-run");
      return;
    }
    if (marked) return;
    if (!(await this.member(context, value))) {
      await this.abort(probe.id, "membership", context.check);
      return;
    }
    if (!value.actors.includes(this.ports.actor)) return;
    if (
      !records.some(
        record =>
          record.value.kind === "reply" &&
          record.value.phase === "probe" &&
          record.value.actor === this.ports.actor
      )
    ) {
      const inspection = await this.ports.probe(probe.bytes);
      context.check();
      if (!inspection.ready) {
        await this.abort(probe.id, "reference", context.check);
        return;
      }
      records.push(
        await this.publish(
          {
            ...header,
            kind: "reply",
            phase: "probe",
            subject: probe.id,
            actor: this.ports.actor,
            ready: true,
            roots: inspection.roots,
            position: inspection.position,
          },
          context.check
        )
      );
    }
    const replies = replicaFactGcReplies(records, "probe", value.actors, value.horizon);
    if (!replies)
      this.report(probe, "waiting", missingReplicaGcReplies(records, "probe", value.actors));
    if (!replies || value.issuer !== this.ports.actor) return;
    if (value.mode === "dry-run") {
      await this.publish(
        { ...header, kind: "done", subject: probe.id, issuer: value.issuer, round: probe.id },
        context.check
      );
      this.report(probe, "dry-run");
      return;
    }
    const { mode: _mode, issuer: _issuer, actors: _actors, ...content } = value;
    const plan = encodeReplicaFactGcMark({
      ...content,
      kind: "mark",
      nonce: probe.id,
      participants: replies.map(reply => ({ actor: reply.value.actor, roots: reply.value.roots })),
    });
    await publishReplicaFactGcPlan(this.provider, plan, this.ports.scope, context.check);
  }
  private async release(context: ReplicaMaintenanceContext, plan: Uint8Array, all: boolean) {
    const state = await this.ports.participate({ action: "inspect", plan });
    context.check();
    if (state.inspection.phase === "released") return true;
    if (!state.valid) return false;
    const restored = await this.ports.restore({ plan, all });
    context.check();
    const inspection = restored.inspection;
    if (restored.result.pending.length || !inspection.protected) return false;
    const released = await this.ports.participate({
      action: "release",
      plan,
      verified: { roots: inspection.roots, payloads: inspection.payloadsDigest },
    });
    context.check();
    return released.transition.applied && released.transition.phase === "released";
  }
  private async swept(
    context: ReplicaMaintenanceContext,
    authorization: ReplicaFactGcAuthorization,
    frame: Uint8Array,
    round: string,
    markId: string,
    issuer: string
  ) {
    if (!context.publishAdmitted) throw new Error("REPLICA_ADMISSION_UNAVAILABLE");
    const name = await context.publishAdmitted(this.ports.publication(authorization, frame));
    context.check();
    const eventHash = bytesHash(frame);
    if (!context.eventRoots.some(root => name === `${root}${eventHash}.bin`)) return invalid();
    return this.publish(
      { ...header, kind: "swept", subject: markId, issuer, round, eventHash },
      context.check
    );
  }
  private async mark(
    context: ReplicaMaintenanceContext,
    plan: ReplicaLocalResourceGcPlan,
    original: Probe | undefined
  ) {
    const { mark, id } = decodeReplicaFactGcMark(plan.bytes, { ...this.ports.scope, id: plan.id });
    const { participants } = mark;
    const actors = participants.map(member => member.actor);
    const initial = original ? await this.records(mark.nonce, context) : [];
    if (original) {
      const replies = replicaFactGcReplies(initial, "probe", actors, mark.horizon);
      if (
        !replicaFactGcMarkMatchesProbe(mark, original) ||
        !replies ||
        replies.some((reply, at) => reply.value.roots !== participants[at]!.roots)
      )
        return invalid();
    }
    const records = await this.records(id, context);
    const quarantine = records.find(record => record.value.kind === "quarantine")?.value;
    const issuer =
      original?.value.issuer ?? (quarantine?.kind === "quarantine" ? quarantine.issuer : undefined);
    const probe = { id: mark.nonce, value: { mode: "execute" as const, entries: mark.entries } };
    if (!original && !aborted(records))
      records.push(await this.abort(id, "changed", context.check));
    if (!issuer) {
      // 没有隔离回执不能开启清扫；按本地标记恢复全部原件再解除发布屏障。
      if (await this.release(context, plan.bytes, true)) this.report(probe, "aborted");
      return;
    }
    if (!actors.includes(issuer)) return invalid();
    const value = { issuer, actors, horizon: mark.horizon, scope: mark.scope };
    const stopped = records.filter(record => record.value.kind === "stopped"),
      swept = records.filter(record => record.value.kind === "swept");
    if (
      stopped.some(
        record => record.value.kind === "stopped" && record.value.issuer !== value.issuer
      ) ||
      swept.length > 1 ||
      swept.some(record => record.value.kind === "swept" && record.value.issuer !== value.issuer) ||
      (stopped.length && swept.length)
    )
      return invalid();
    let cancelled = aborted(initial) || aborted(records);
    if (
      plan.phase === "released" &&
      !(cancelled && swept.length && !this.acceptedReleasedSweeps.has(id))
    ) {
      this.report(probe, swept.length ? "done" : cancelled || stopped.length ? "aborted" : "done");
      return;
    }
    let committed = await this.ports.committed({ plan: plan.bytes, issuer: value.issuer });
    context.check();
    if (!actors.includes(this.ports.actor) && !swept.length && !stopped.length && !committed) {
      if (plan.phase === "held" || replicaGcMembersRetired(await context.peers(), actors)) {
        await this.abort(id, "membership", context.check);
        await this.release(context, plan.bytes, true);
        this.report(probe, "aborted");
      }
      return;
    }
    let state = await this.ports.participate({ action: "inspect", plan: plan.bytes });
    context.check();
    if (!state.valid) return;
    if (stopped.length) {
      this.report(probe, "aborted");
      await this.release(context, plan.bytes, true);
      return;
    }
    if (
      !cancelled &&
      !committed &&
      !swept.length &&
      (!original || !(await this.member(context, original.value)))
    ) {
      await this.abort(probe.id, "membership", context.check);
      cancelled = true;
    }
    if (cancelled && !committed && !swept.length) {
      this.report(probe, "aborted");
      if (value.issuer === this.ports.actor) {
        await this.publish(
          { ...header, kind: "stopped", subject: id, issuer: value.issuer },
          context.check
        );
      }
      await this.release(context, plan.bytes, true);
      return;
    }
    if (!cancelled && !committed && !swept.length) {
      if (!actors.includes(this.ports.actor) || !state.inspection.ready) {
        await this.abort(probe.id, "reference", context.check);
        return;
      }
      if (state.inspection.phase !== "held") {
        const held = await this.ports.participate({ action: "hold", plan: plan.bytes });
        context.check();
        if (!held.transition.applied || held.transition.phase !== "held") return;
        state = await this.ports.participate({ action: "inspect", plan: plan.bytes });
        context.check();
        if (!state.valid || !state.inspection.ready) return;
      }
      if (
        !records.some(
          record =>
            record.value.kind === "reply" &&
            record.value.phase === "held" &&
            record.value.actor === this.ports.actor
        )
      )
        records.push(
          await this.publish(
            {
              ...header,
              kind: "reply",
              phase: "held",
              subject: id,
              actor: this.ports.actor,
              roots: state.inspection.roots,
              position: state.inspection.position,
              ready: true,
            },
            context.check
          )
        );
    }
    const held = replicaFactGcReplies(records, "held", actors, mark.horizon);
    if (!held) {
      this.report(probe, "waiting", missingReplicaGcReplies(records, "held", actors));
      return;
    }
    if (held.some((reply, at) => reply.value.roots !== participants[at]!.roots)) return invalid();
    const expected = {
      ...header,
      kind: "quarantine" as const,
      subject: id,
      issuer: value.issuer,
      held: held.map(reply => ({ actor: reply.value.actor, receipt: reply.id })),
    };
    const rounds = records.filter(record => record.value.kind === "quarantine");
    if (rounds.length > 1 || rounds.some(record => !equal(record.value, expected)))
      return invalid();
    let round = rounds[0];
    if (!round && value.issuer === this.ports.actor && !cancelled)
      round = await this.publish(expected, context.check);
    if (!round) return;
    this.report(probe, "quarantine");
    const confirmed = await this.records(round.id, context);
    if (aborted(confirmed)) {
      await this.abort(probe.id, "changed", context.check);
      return;
    }
    if (
      !cancelled &&
      !committed &&
      !swept.length &&
      state.inspection.ready &&
      !confirmed.some(
        record =>
          record.value.kind === "reply" &&
          record.value.phase === "confirm" &&
          record.value.actor === this.ports.actor
      )
    )
      confirmed.push(
        await this.publish(
          {
            ...header,
            kind: "reply",
            phase: "confirm",
            subject: round.id,
            actor: this.ports.actor,
            roots: state.inspection.roots,
            position: state.inspection.position,
            ready: true,
          },
          context.check
        )
      );
    const confirmations = replicaFactGcReplies(confirmed, "confirm", actors, mark.horizon);
    if (!confirmations) {
      this.report(probe, "quarantine", missingReplicaGcReplies(confirmed, "confirm", actors));
      return;
    }
    const authorization = {
      plan: plan.bytes,
      quarantine: round.bytes,
      held: held.map(reply => reply.bytes),
      confirmed: confirmations.map(reply => reply.bytes),
    };
    verifyReplicaFactGcAuthorization(authorization, this.ports.scope);
    let result = swept[0];
    if (!result && (value.issuer === this.ports.actor || committed)) {
      if (!committed) {
        if (cancelled) return;
        const final = await this.ports.participate({ action: "inspect", plan: plan.bytes });
        context.check();
        if (!final.valid || final.inspection.phase !== "held" || !final.inspection.ready) {
          await this.abort(probe.id, "changed", context.check);
          return;
        }
        const revoked = new Error("REPLICA_FACT_GC_CANCELLED");
        const check = () => {
          context.check();
          if (this.cancellations.has(probe.id)) throw revoked;
        };
        try {
          if (!original || !(await this.member(context, original.value))) {
            await this.abort(probe.id, "membership", context.check);
            return;
          }
          const fresh = await this.records(round.id, context);
          if (
            aborted(fresh) ||
            !replicaFactGcReplies(fresh, "confirm", actors, mark.horizon)?.every(
              (reply, at) => reply.id === confirmations[at]?.id
            )
          )
            return;
          const terminal = await this.records(id, context);
          if (
            aborted(terminal) ||
            terminal.some(({ value }) => value.kind === "swept" || value.kind === "stopped") ||
            aborted(await this.records(probe.id, context))
          )
            return;
          check();
          committed = (await this.ports.execute({ ...authorization, probe: original.bytes }, check))
            .frame;
          context.check();
        } catch (error) {
          context.check();
          if (error === revoked) return;
          if (replicaDeletionUnavailable(error)) {
            // 丢失提交回执时仍须续传原事件，不能对已提交的计划发布 stopped。
            committed = await this.ports.committed({ plan: plan.bytes, issuer: value.issuer });
            context.check();
            if (!committed) {
              await this.abort(probe.id, "changed", context.check);
              await this.publish(
                { ...header, kind: "stopped", subject: id, issuer: value.issuer },
                context.check
              );
              await this.release(context, plan.bytes, true);
              this.report(probe, "aborted");
              if (error.message === "REPLICA_DELETE_FORBIDDEN") context.onDeletePermission?.(true);
              return;
            }
          } else {
            const changed = await this.ports.participate({ action: "inspect", plan: plan.bytes });
            context.check();
            if (
              changed.valid &&
              (!changed.inspection.ready ||
                !replicaVectorCovers(mark.horizon, changed.inspection.position.applied))
            )
              await this.abort(probe.id, "changed", context.check);
            throw error;
          }
        }
      }
      result = await this.swept(context, authorization, committed, round.id, id, value.issuer);
    }
    if (!result || result.value.kind !== "swept" || result.value.round !== round.id) return;
    let frame: Uint8Array | undefined;
    for (const root of context.eventRoots) {
      frame = await this.provider.get(`${root}${result.value.eventHash}.bin`);
      context.check();
      if (frame) break;
    }
    if (!frame || bytesHash(frame) !== result.value.eventHash) return invalid();
    await this.ports.accept({ authorization, frame });
    context.check();
    if (value.issuer === this.ports.actor || committed)
      await this.publish(
        { ...header, kind: "done", subject: id, issuer: value.issuer, round: result.id },
        context.check
      );
    if (await this.release(context, plan.bytes, false)) {
      this.acceptedReleasedSweeps.add(id);
      this.report(probe, "done");
    }
  }
  async run(context: ReplicaMaintenanceContext): Promise<"idle" | void> {
    context.check();
    if (this.running) return;
    if (this.generation !== context.generation) {
      if (this.generation !== undefined) this.cancellations.clear();
      this.generation = context.generation;
      this.next = 0;
      this.progress.clear();
      this.settled.clear();
      this.acceptedReleasedSweeps.clear();
    }
    const throttled = !this.held && Date.now() < this.next;
    if (throttled && !context.noRemoteCollection) return;
    this.running = true;
    try {
      const local = new Map<string, ReplicaLocalResourceGcPlan>();
      let bytesRead = 0;
      for await (const plan of this.ports.local()) {
        const { mark } = decodeReplicaFactGcMark(plan.bytes, { ...this.ports.scope, id: plan.id });
        if (mark.handler === this.ports.handler) local.set(plan.id, plan);
      }
      this.held = [...local.values()].some(plan => plan.phase === "held");
      if (context.noRemoteCollection && !local.size) return "idle";
      if (throttled && !this.held) return;
      this.next = Date.now() + this.intervalMs;
      for (const [id, { waitingActors, ...progress }] of this.progress)
        if (waitingActors) this.progress.set(id, progress);
      let idle = !local.size;
      const root = factGcControlRoot(this.ports.scope),
        probes = new Map<string, Probe>();
      for await (const name of replicaResourceGcNames(
        this.provider,
        `${root}probes/`,
        context.check
      )) {
        const id = /^([a-f0-9]{64})\.json$/.exec(name.slice(`${root}probes/`.length))?.[1];
        if (!id || probes.size >= 4096) return invalid();
        const bytes = await this.provider.get(name);
        context.check();
        if (!bytes) {
          idle = false;
          continue;
        }
        if ((bytesRead += bytes.length) > 16 * 1024 * 1024) return invalid();
        const probe = readReplicaFactGcProbe(bytes, this.ports.scope, id);
        if (probe.value.handler === this.ports.handler) probes.set(id, probe);
        else idle = false;
      }
      for await (const name of replicaResourceGcNames(
        this.provider,
        `${root}plans/`,
        context.check
      )) {
        const id = /^([a-f0-9]{64})\.json$/.exec(name.slice(`${root}plans/`.length))?.[1];
        idle = false;
        if (!id || local.size >= 4096) return invalid();
        const bytes = await this.provider.get(name);
        context.check();
        if (!bytes || (bytesRead += bytes.length) > 16 * 1024 * 1024) return invalid();
        const { mark } = decodeReplicaFactGcMark(bytes, { ...this.ports.scope, id });
        if (mark.handler !== this.ports.handler || local.has(id)) continue;
        const remembered = await this.ports.participate({ action: "remember", plan: bytes });
        context.check();
        if (!remembered.transition.applied) return;
        local.set(id, { id, bytes, phase: remembered.transition.phase });
      }
      const marked = new Set(
        [...local.values()].map(
          plan =>
            decodeReplicaFactGcMark(plan.bytes, { ...this.ports.scope, id: plan.id }).mark.nonce
        )
      );
      for (const probe of probes.values()) {
        this.report(probe, "waiting");
        await this.probe(context, probe, marked.has(probe.id));
        if (!this.settled.has(probe.id)) idle = false;
      }
      for (const plan of local.values()) {
        const { mark } = decodeReplicaFactGcMark(plan.bytes, { ...this.ports.scope, id: plan.id });
        let probe = probes.get(mark.nonce);
        if (!probe) {
          const bytes = await this.provider.get(factGcProbeName(this.ports.scope, mark.nonce));
          context.check();
          if (bytes) probe = readReplicaFactGcProbe(bytes, this.ports.scope, mark.nonce);
        }
        await this.mark(context, plan, probe);
      }
      this.held = false;
      for await (const plan of this.ports.local()) {
        this.held ||= plan.phase === "held";
        idle = false;
      }
      if (idle) return "idle";
    } catch (error) {
      if (
        error instanceof Error &&
        /^REPLICA_(FACT|RESOURCE)_GC_(INVALID|CAPACITY):/.test(error.message)
      ) {
        context.check();
        // 目录中其他轮次的残损材料不能困住已持有的本机队列。缺少探测的路径只允许恢复。
        for await (const plan of this.ports.local()) {
          if (plan.phase !== "held") continue;
          const { mark } = decodeReplicaFactGcMark(plan.bytes, {
            ...this.ports.scope,
            id: plan.id,
          });
          if (mark.handler === this.ports.handler) await this.mark(context, plan, undefined);
        }
      }
      throw error;
    } finally {
      this.running = false;
    }
  }
}

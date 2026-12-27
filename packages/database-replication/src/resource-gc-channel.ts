import { canonicalJson } from "@tau/db-schema/replication";
import { encodeUtf8 } from "./bytes";
import {
  matchesReplicaGcMembership,
  missingReplicaGcReplies,
  ReplicaGcCancellations,
  ReplicaGcExclusions,
  replicaGcMembersRetired,
  replicaGcNonce,
} from "./gc-control";
import { bytesHash, libraryObjectRoot } from "./objects";
import { deleteReplicaObjects, replicaDeletionUnavailable } from "./object-deletion";
import {
  loadReplicaResourceLifecycle,
  publishReplicaResourceGcMark,
  replicaResourceIncarnation,
  type ReplicaResourceLifecycle,
  type VerifiedReplicaResourceGcMark,
} from "./resource-gc-lifecycle";
import type { ReplicaLocalResourceGcPlan } from "./resource-gc-fence";
import type { ReplicaResourceGcScope } from "./resource-gc";
import type {
  ReplicaResourceGcInspection,
  ReplicaResourceGcParticipation,
  ReplicaResourceGcProbeInspection,
  ReplicaResourceGcRequest,
  inspectReplicaResourceGcCandidates,
} from "./resource-gc-participant";
import {
  publishReplicaResourceGcControl,
  readReplicaResourceGcControls,
  readReplicaResourceGcProbe,
  replicaResourceGcNames,
  replicaResourceGcProbeName,
  replicaResourceGcMembership,
  replicaResourceGcReplies,
  replicaResourceGcMarkMatchesProbe,
  type ReplicaResourceGcProbe,
  type ReplicaResourceGcControl,
  type ReplicaResourceGcMaterial,
  type ReplicaResourceGcQuarantine,
} from "./resource-gc-control";
import type { ReplicaMaintenanceContext, ReplicaObjectProvider } from "./transport";

const header = { format: "tau-replica-resource-gc" as const, version: 1 as const };
type Records = readonly ReplicaResourceGcMaterial<ReplicaResourceGcControl>[];
const invalid = (): never => {
  throw new Error("REPLICA_RESOURCE_GC_INVALID: 全设备回收见证不一致，原件保留");
};
export interface ReplicaResourceGcPorts {
  readonly scope: ReplicaResourceGcScope;
  readonly actor: string;
  local(): Iterable<ReplicaLocalResourceGcPlan> | AsyncIterable<ReplicaLocalResourceGcPlan>;
  probe(bytes: Uint8Array): Promise<ReplicaResourceGcProbeInspection>;
  participate(request: ReplicaResourceGcRequest): Promise<ReplicaResourceGcParticipation>;
  quarantineBytes(mark: VerifiedReplicaResourceGcMark, check: () => void): Promise<void>;
  prepareRelease(inspection: ReplicaResourceGcInspection, check: () => void): Promise<boolean>;
  candidates?(
    names: readonly string[],
    lifecycle: ReplicaResourceLifecycle
  ): Promise<ReturnType<typeof inspectReplicaResourceGcCandidates>>;
}
export interface ReplicaResourceGcProgress {
  readonly id: string;
  readonly mode: ReplicaResourceGcProbe["mode"];
  readonly phase: "waiting" | "dry-run" | "quarantine" | "done" | "aborted";
  readonly objects: number;
  readonly declaredBytes: number;
  readonly waitingActors?: readonly string[];
}

/** 各端共同参与，原件删除只由该请求来源执行。 */
export class ReplicaResourceGcChannel {
  private generation: number | undefined;
  private next = 0;
  private active = false;
  private readonly progress = new Map<string, ReplicaResourceGcProgress>();
  private readonly settled = new Map<string, "dry-run" | "done" | "aborted">();
  private readonly cancellations = new ReplicaGcCancellations();
  constructor(
    private readonly provider: ReplicaObjectProvider,
    private readonly ports: ReplicaResourceGcPorts,
    private readonly intervalMs = 15000
  ) {}
  get status(): readonly ReplicaResourceGcProgress[] {
    const plans = [...this.progress.values()];
    const recent = new Set(plans.slice(-20).map(plan => plan.id));
    return plans.filter(
      plan => recent.has(plan.id) || ["waiting", "quarantine"].includes(plan.phase)
    );
  }
  get canPlan(): boolean {
    return Boolean(this.ports.candidates);
  }
  get canExecute(): boolean {
    return this.canPlan && Boolean(this.provider.deleteObjects);
  }
  private report(
    probe: ReplicaResourceGcMaterial<ReplicaResourceGcProbe>,
    phase: ReplicaResourceGcProgress["phase"],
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
      objects: probe.value.objects.length,
      declaredBytes: probe.value.objects.reduce((sum, item) => sum + item.declaredBytes, 0),
      ...(waitingActors?.length ? { waitingActors } : {}),
    });
  }
  private async member(context: ReplicaMaintenanceContext, probe: ReplicaResourceGcProbe) {
    const peers = await context.peers();
    context.check();
    return matchesReplicaGcMembership("resource", probe, peers);
  }
  private aborted(records: Records): boolean {
    // 中止不授予删除，身份更换后仍可否决旧计划。
    for (const { value } of records)
      if (value.kind === "abort") {
        return true;
      }
    return false;
  }
  private async abort(
    subject: string,
    reason: "reference" | "membership" | "cancelled" | "changed",
    check: () => void
  ) {
    await publishReplicaResourceGcControl(
      this.provider,
      this.ports.scope,
      { ...header, kind: "abort", subject, issuer: this.ports.actor, reason },
      check
    );
  }
  async cancel(id: string, check: () => void): Promise<void> {
    check();
    await this.cancellations.request(id, async () => {
      const bytes = await this.provider.get(replicaResourceGcProbeName(this.ports.scope, id));
      check();
      if (!bytes) return invalid();
      const probe = readReplicaResourceGcProbe(bytes, this.ports.scope, id);
      await this.abort(id, "cancelled", check);
      this.report(probe, "aborted");
      this.next = 0;
    });
  }
  async execute(context: ReplicaMaintenanceContext, id: string) {
    const bytes = await this.provider.get(replicaResourceGcProbeName(this.ports.scope, id));
    context.check();
    if (!bytes) return invalid();
    const probe = readReplicaResourceGcProbe(bytes, this.ports.scope, id),
      records = await readReplicaResourceGcControls(
        this.provider,
        this.ports.scope,
        id,
        context.check
      );
    if (
      probe.value.mode !== "dry-run" ||
      this.aborted(records) ||
      !records.some(
        ({ value }) =>
          value.kind === "done" && value.issuer === probe.value.issuer && value.round === id
      ) ||
      !replicaResourceGcReplies(records, "probe", probe.value.actors, probe.value.horizon)
    )
      return invalid();
    return this.begin(
      context,
      "execute",
      probe.value.objects.map(object => object.name),
      probe.value
    );
  }
  async begin(
    context: ReplicaMaintenanceContext,
    request: ReplicaResourceGcProbe["mode"] | "automatic",
    names?: readonly string[],
    trial?: ReplicaResourceGcProbe
  ): Promise<ReplicaResourceGcMaterial<ReplicaResourceGcProbe>> {
    const mode = request === "automatic" ? "execute" : request;
    if (!this.ports.candidates || (mode === "execute" && !this.provider.deleteObjects))
      throw new Error("REPLICA_RESOURCE_GC_UNAVAILABLE: 当前端口不执行远端整理");
    context.check();
    const prior =
      request === "automatic" ? new ReplicaGcExclusions(await context.peers()) : undefined;
    if (prior) {
      // 控制轮次可能刚刚节流，未处理过的远端探测必须先交回常规轮次。
      const prefix =
        libraryObjectRoot(this.ports.scope.source, this.ports.scope.epoch) + "resources/gc/probes/";
      for await (const name of replicaResourceGcNames(this.provider, prefix, context.check)) {
        const id = /^([a-f0-9]{64})\.json$/.exec(name.slice(prefix.length))?.[1];
        if (!id || !this.settled.has(id))
          throw new Error("REPLICA_RESOURCE_GC_WAITING: 上次探测尚未结清");
        const bytes = await this.provider.get(name);
        context.check();
        if (!bytes) return invalid();
        const { value } = readReplicaResourceGcProbe(bytes, this.ports.scope, id);
        if (value.mode !== "execute") continue;
        const records =
          this.settled.get(id) === "aborted"
            ? await readReplicaResourceGcControls(
                this.provider,
                this.ports.scope,
                id,
                context.check
              )
            : [];
        prior.record(
          value.objects.map(object => object.name),
          value.horizon,
          records.flatMap(({ value }) => (value.kind === "abort" ? [value] : []))
        );
      }
    }
    const lifecycle = await loadReplicaResourceLifecycle(
      this.provider,
      this.ports.scope,
      context.check,
      this.ports.local()
    );
    let inventory:
      | Awaited<ReturnType<NonNullable<ReplicaResourceGcPorts["candidates"]>>>
      | undefined;
    if (names) inventory = await this.ports.candidates(names, lifecycle);
    else {
      const root = `${libraryObjectRoot(this.ports.scope.source, this.ports.scope.epoch)}resources/`;
      for (const prefix of [`${root}chunks/`, `${root}incarnations/`]) {
        let batch: string[] = [];
        for await (const name of replicaResourceGcNames(this.provider, prefix, context.check)) {
          if (prior?.excluded.has(name)) continue;
          batch.push(name);
          if (batch.length < 256) continue;
          inventory = await this.ports.candidates(batch, lifecycle);
          batch = [];
          if (!inventory.complete || inventory.candidates.length) break;
        }
        if ((!inventory || (inventory.complete && !inventory.candidates.length)) && batch.length)
          inventory = await this.ports.candidates(batch, lifecycle);
        if (inventory && (!inventory.complete || inventory.candidates.length)) break;
      }
    }
    const peers = await context.peers();
    context.check();
    if (!inventory) throw new Error("REPLICA_RESOURCE_GC_WAITING: 尚无可回收原件");
    const membership = replicaResourceGcMembership(peers, inventory.scope);
    if (
      !inventory.complete ||
      !membership ||
      !inventory.candidates.length ||
      (trial && !matchesReplicaGcMembership("resource", trial, peers))
    )
      throw new Error("REPLICA_RESOURCE_GC_WAITING: 尚无全成员见证或可回收候选，原件保留");
    const probe: ReplicaResourceGcProbe = {
      ...header,
      kind: "probe",
      scope: inventory.scope,
      nonce: replicaGcNonce("resource", inventory.scope, membership.actors, peers),
      issuer: this.ports.actor,
      mode,
      horizon: membership.horizon,
      actors: membership.actors,
      objects: inventory.candidates,
    };
    const material = await publishReplicaResourceGcControl(
      this.provider,
      this.ports.scope,
      probe,
      context.check
    );
    this.report(material, "waiting");
    this.next = 0;
    return material;
  }
  private async probe(
    context: ReplicaMaintenanceContext,
    probe: ReplicaResourceGcMaterial<ReplicaResourceGcProbe>,
    marked: boolean
  ) {
    if (["done", "aborted", "dry-run"].includes(this.progress.get(probe.id)?.phase ?? "")) return;
    const { value } = probe,
      records = await readReplicaResourceGcControls(
        this.provider,
        this.ports.scope,
        probe.id,
        context.check
      );
    if (this.aborted(records)) {
      this.report(probe, "aborted");
      return;
    }
    if (
      value.mode === "dry-run" &&
      records.some(
        ({ value: record }) =>
          record.kind === "done" && record.issuer === value.issuer && record.round === probe.id
      )
    ) {
      this.report(probe, "dry-run");
      return;
    }
    if (!marked && value.mode === "execute" && !value.nonce.startsWith("q1-")) {
      await this.abort(probe.id, "changed", context.check);
      return;
    }
    if (marked) return;
    if (
      value.mode === "execute" &&
      value.issuer === this.ports.actor &&
      !this.provider.deleteObjects
    ) {
      await this.abort(probe.id, "changed", context.check);
      this.report(probe, "aborted");
      return;
    }
    if (!(await this.member(context, value))) {
      await this.abort(probe.id, "membership", context.check);
      return;
    }
    if (!value.actors.includes(this.ports.actor)) return;
    const inspected = await this.ports.probe(probe.bytes);
    context.check();
    const own = records.filter(
      ({ value: record }) =>
        record.kind === "reply" && record.phase === "probe" && record.actor === this.ports.actor
    );
    if (
      !inspected.ready ||
      own.some(({ value: record }) => record.kind === "reply" && record.roots !== inspected.roots)
    ) {
      await this.abort(probe.id, inspected.ready ? "changed" : "reference", context.check);
      return;
    }
    if (!own.length)
      records.push(
        await publishReplicaResourceGcControl(
          this.provider,
          this.ports.scope,
          {
            ...header,
            kind: "reply",
            phase: "probe",
            subject: probe.id,
            actor: this.ports.actor,
            roots: inspected.roots,
            ready: true,
            position: inspected.position,
          },
          context.check
        )
      );
    const replies = replicaResourceGcReplies(records, "probe", value.actors, value.horizon);
    if (!replies)
      this.report(probe, "waiting", missingReplicaGcReplies(records, "probe", value.actors));
    if (!replies || value.issuer !== this.ports.actor) return;
    if (value.mode === "dry-run") {
      await publishReplicaResourceGcControl(
        this.provider,
        this.ports.scope,
        { ...header, kind: "done", subject: probe.id, issuer: value.issuer, round: probe.id },
        context.check
      );
      this.report(probe, "dry-run");
      return;
    }
    const bytes = encodeUtf8(
      canonicalJson({
        ...header,
        kind: "mark",
        scope: value.scope,
        nonce: probe.id,
        horizon: value.horizon,
        participants: replies.map(({ value: reply }) => ({
          actor: reply.actor,
          roots: reply.roots,
        })),
        objects: value.objects,
      })
    );
    await publishReplicaResourceGcMark(this.provider, this.ports.scope, bytes, context.check);
  }
  private async release(context: ReplicaMaintenanceContext, bytes: Uint8Array) {
    const result = await this.ports.participate({ action: "inspect", plan: bytes });
    context.check();
    if (result.inspection.phase === "released" || !result.valid) return;
    if (!(await this.ports.prepareRelease(result.inspection, context.check))) return;
    context.check();
    await this.ports.participate({
      action: "release",
      plan: bytes,
      verified: { roots: result.inspection.roots, resources: result.inspection.resourcesDigest },
    });
    context.check();
  }
  private async quarantine(
    context: ReplicaMaintenanceContext,
    probe: ReplicaResourceGcMaterial<ReplicaResourceGcProbe>,
    mark: VerifiedReplicaResourceGcMark,
    records: Records
  ) {
    const value = probe.value,
      actors = value.actors,
      held = replicaResourceGcReplies(records, "held", actors, value.horizon);
    const rounds = records.filter(
      (record): record is ReplicaResourceGcMaterial<ReplicaResourceGcQuarantine> =>
        record.value.kind === "quarantine"
    );
    if (rounds.some(record => record.value.issuer !== value.issuer) || rounds.length > 1)
      return invalid();
    if (!held) return;
    if (held.some((receipt, index) => receipt.value.roots !== mark.mark.participants[index]?.roots))
      return invalid();
    const expected = {
      ...header,
      kind: "quarantine" as const,
      subject: mark.id,
      issuer: value.issuer,
      held: held.map(receipt => ({ actor: receipt.value.actor, receipt: receipt.id })),
    };
    let round = rounds[0];
    if (round && canonicalJson(round.value) !== canonicalJson(expected)) return invalid();
    if (!round && value.issuer === this.ports.actor)
      round = await publishReplicaResourceGcControl(
        this.provider,
        this.ports.scope,
        expected,
        context.check
      );
    return round;
  }
  // 旧客户端会拒绝未知的 abort 字段，提示独立保存，不参与授权和释放。
  private denialName(probe: string) {
    const { source, epoch } = this.ports.scope;
    return `${libraryObjectRoot(source, epoch)}resources/gc/delete-forbidden/${probe}.bin`;
  }
  private async mark(
    context: ReplicaMaintenanceContext,
    verified: VerifiedReplicaResourceGcMark,
    bytes: Uint8Array,
    phase: ReplicaLocalResourceGcPlan["phase"]
  ) {
    if (
      phase === "released" &&
      ["done", "aborted"].includes(this.progress.get(verified.mark.nonce)?.phase ?? "")
    )
      return;
    const { mark, id } = verified,
      actors = mark.participants.map(item => item.actor),
      direct = await readReplicaResourceGcControls(
        this.provider,
        this.ports.scope,
        id,
        context.check
      );
    const probeBytes = /^[a-f0-9]{64}$/.test(mark.nonce)
      ? await this.provider.get(replicaResourceGcProbeName(this.ports.scope, mark.nonce))
      : undefined;
    context.check();
    if (!probeBytes) {
      if (phase === "held" && !this.aborted(direct)) await this.abort(id, "changed", context.check);
      if (phase === "held") {
        await this.release(context, bytes);
        return;
      }
      if (this.aborted(direct)) await this.release(context, bytes);
      return;
    }
    const probe = readReplicaResourceGcProbe(probeBytes, this.ports.scope, mark.nonce),
      value = probe.value;
    if (value.mode !== "execute" || !replicaResourceGcMarkMatchesProbe(mark, probe))
      return invalid();
    const initial = await readReplicaResourceGcControls(
        this.provider,
        this.ports.scope,
        probe.id,
        context.check
      ),
      replies = replicaResourceGcReplies(initial, "probe", actors, value.horizon);
    if (
      !replies ||
      replies.some((receipt, index) => receipt.value.roots !== mark.participants[index]?.roots)
    )
      return invalid();
    if (this.aborted(initial) || this.aborted(direct)) {
      this.report(probe, "aborted");
      if (phase !== "released") await this.release(context, bytes);
      if (phase === "held" && value.issuer !== this.ports.actor && context.onDeletePermission) {
        const notice = await this.provider.get(this.denialName(probe.id));
        context.check();
        if (notice && bytesHash(notice) === bytesHash(encodeUtf8(probe.id)))
          context.onDeletePermission(true);
      }
      return;
    }
    const done = direct.filter(record => record.value.kind === "done");
    if (done.some(record => record.value.kind === "done" && record.value.issuer !== value.issuer))
      return invalid();
    const round = await this.quarantine(context, probe, verified, direct);
    if (done.length) {
      if (
        !round ||
        done.some(record => record.value.kind === "done" && record.value.round !== round.id)
      )
        return invalid();
      const confirmations = await readReplicaResourceGcControls(
        this.provider,
        this.ports.scope,
        round.id,
        context.check
      );
      if (!replicaResourceGcReplies(confirmations, "confirm", actors, value.horizon))
        return invalid();
      for (const object of mark.objects) {
        if (await this.provider.get(object.name)) return;
        context.check();
      }
      if (phase === "held") context.onDeletePermission?.(false);
      this.report(probe, "done");
      if (phase !== "released") await this.release(context, bytes);
      return;
    }
    if (!actors.includes(this.ports.actor)) {
      if (phase === "held" || replicaGcMembersRetired(await context.peers(), actors)) {
        await this.abort(id, "membership", context.check);
        this.report(probe, "aborted");
        await this.release(context, bytes);
      }
      return;
    }
    if (phase === "released") return;
    if (
      !value.nonce.startsWith("q1-") ||
      (value.issuer === this.ports.actor && !this.provider.deleteObjects)
    ) {
      await this.abort(probe.id, "changed", context.check);
      await this.release(context, bytes);
      this.report(probe, "aborted");
      return;
    }
    if (!(await this.member(context, value))) {
      await this.abort(probe.id, "membership", context.check);
      return;
    }
    const inspected = await this.ports.participate({ action: "inspect", plan: bytes });
    context.check();
    if (!inspected.valid) return;
    if (
      !inspected.inspection.ready ||
      (inspected.inspection.phase !== "held" && !inspected.inspection.initial)
    ) {
      await this.abort(probe.id, "reference", context.check);
      return;
    }
    if (inspected.inspection.phase !== "held") {
      const held = await this.ports.participate({ action: "hold", plan: bytes });
      context.check();
      if (!held.transition.applied || held.transition.phase !== "held") return;
    }
    const origin = replies.find(receipt => receipt.value.actor === this.ports.actor);
    if (!origin) return invalid();
    await publishReplicaResourceGcControl(
      this.provider,
      this.ports.scope,
      { ...header, ...origin.value, phase: "held", subject: id },
      context.check
    );
    if (!round) {
      const pending = missingReplicaGcReplies(direct, "held", actors).filter(
        actor => actor !== this.ports.actor
      );
      this.report(probe, "waiting", pending);
      return;
    }
    this.report(probe, "quarantine");
    const confirmations = await readReplicaResourceGcControls(
      this.provider,
      this.ports.scope,
      round.id,
      context.check
    );
    if (this.aborted(confirmations)) {
      await this.abort(probe.id, "changed", context.check);
      return;
    }
    // 已耐久隔离的确认单独绑定轮次，旧客户端的空根回执不能授权删除。
    const confirmationRoots = new Map(
      mark.participants.map(({ actor, roots }) => [
        actor,
        bytesHash(encodeUtf8(canonicalJson(["local-quarantine-v1", round.id, actor, roots]))),
      ])
    );
    const ownConfirmation = confirmations.find(
      ({ value }) =>
        value.kind === "reply" && value.phase === "confirm" && value.actor === this.ports.actor
    );
    if (!ownConfirmation) {
      try {
        await this.ports.quarantineBytes(verified, context.check);
      } catch (error) {
        context.check();
        await this.abort(probe.id, "changed", context.check);
        throw error;
      }
      context.check();
      const fresh = await this.ports.participate({ action: "inspect", plan: bytes });
      if (
        !fresh.valid ||
        !fresh.inspection.ready ||
        !fresh.inspection.initial ||
        fresh.inspection.phase !== "held"
      ) {
        await this.abort(probe.id, "changed", context.check);
        return;
      }
      confirmations.push(
        await publishReplicaResourceGcControl(
          this.provider,
          this.ports.scope,
          {
            ...header,
            kind: "reply",
            phase: "confirm",
            subject: round.id,
            actor: this.ports.actor,
            roots: confirmationRoots.get(this.ports.actor)!,
            ready: true,
            position: fresh.inspection.position,
          },
          context.check
        )
      );
    }
    const receipts = replicaResourceGcReplies(confirmations, "confirm", actors, value.horizon);
    if (
      confirmations.some(
        ({ value }) =>
          value.kind === "reply" &&
          value.phase === "confirm" &&
          value.roots !== confirmationRoots.get(value.actor)
      )
    ) {
      await this.abort(probe.id, "changed", context.check);
      return;
    }
    if (!receipts)
      this.report(probe, "quarantine", missingReplicaGcReplies(confirmations, "confirm", actors));
    if (value.issuer !== this.ports.actor || !receipts || !this.provider.deleteObjects) return;
    const names = mark.objects.map(object => object.name);
    try {
      if (!(await this.member(context, value))) {
        await this.abort(probe.id, "membership", context.check);
        return;
      }
      const final = await this.ports.participate({ action: "inspect", plan: bytes });
      context.check();
      if (!final.valid || final.inspection.phase !== "held" || !final.inspection.ready) return;
      const controls = (subject: string) =>
        readReplicaResourceGcControls(this.provider, this.ports.scope, subject, context.check);
      const confirmed = await controls(round.id);
      if (
        this.aborted(confirmed) ||
        !replicaResourceGcReplies(confirmed, "confirm", actors, value.horizon)?.every(
          receipt => receipt.value.roots === confirmationRoots.get(receipt.value.actor)
        )
      )
        return;
      const fresh = await controls(id);
      if (
        this.aborted(fresh) ||
        fresh.some(record => record.value.kind === "done") ||
        this.aborted(await controls(probe.id)) ||
        this.cancellations.has(probe.id)
      )
        return;
      context.check();
      await deleteReplicaObjects(this.provider.deleteObjects.bind(this.provider), names);
    } catch (error) {
      context.check();
      if (!replicaDeletionUnavailable(error)) throw error;
      const forbidden = error.message === "REPLICA_DELETE_FORBIDDEN";
      try {
        if (forbidden) {
          context.onDeletePermission?.(true);
          await this.provider.putImmutable(this.denialName(probe.id), encodeUtf8(probe.id));
        }
      } finally {
        context.check();
        await this.abort(probe.id, "changed", context.check);
        await this.release(context, bytes);
        this.report(probe, "aborted");
      }
      return;
    }
    context.check();
    context.onDeletePermission?.(false);
    for (const name of names) {
      if (await this.provider.get(name)) return;
      context.check();
    }
    await publishReplicaResourceGcControl(
      this.provider,
      this.ports.scope,
      { ...header, kind: "done", subject: id, issuer: value.issuer, round: round.id },
      context.check
    );
    this.report(probe, "done");
    await this.release(context, bytes);
  }
  async run(context: ReplicaMaintenanceContext): Promise<"idle" | void> {
    if (this.generation !== context.generation) {
      if (this.generation !== undefined) this.cancellations.clear();
      this.generation = context.generation;
      this.next = 0;
      this.progress.clear();
      this.settled.clear();
    }
    const throttled = !this.active && Date.now() < this.next;
    if (throttled && !context.noRemoteCollection) return;
    context.check();
    const local = new Map<string, ReplicaLocalResourceGcPlan>();
    for await (const plan of this.ports.local()) local.set(plan.id, plan);
    this.active = [...local.values()].some(plan => plan.phase === "held");
    if (context.noRemoteCollection && !local.size) return "idle";
    if (throttled && !this.active) return;
    this.next = Date.now() + this.intervalMs;
    for (const [id, { waitingActors, ...progress }] of this.progress)
      if (waitingActors) this.progress.set(id, progress);
    const lifecycle = await loadReplicaResourceLifecycle(
      this.provider,
      this.ports.scope,
      context.check,
      local.values()
    );
    try {
      return await this.process(context, local, lifecycle);
    } catch (error) {
      context.check();
      if (
        error instanceof Error &&
        /^REPLICA_RESOURCE_GC_(INVALID|CAPACITY):/.test(error.message)
      ) {
        for await (const plan of this.ports.local()) {
          const verified = lifecycle.marks.find(mark => mark.id === plan.id);
          if (plan.phase !== "held" || !verified) continue;
          await this.abort(plan.id, "changed", context.check);
          await this.release(context, plan.bytes);
        }
      }
      throw error;
    }
  }
  private async process(
    context: ReplicaMaintenanceContext,
    local: Map<string, ReplicaLocalResourceGcPlan>,
    lifecycle: ReplicaResourceLifecycle
  ): Promise<"idle" | void> {
    const pending = lifecycle.marks.filter(mark => !local.has(mark.id));
    while (pending.length) {
      let progressed = false;
      for (let index = pending.length - 1; index >= 0; index--) {
        const item = pending[index]!;
        if (
          item.mark.objects.some(object => {
            const prior = replicaResourceIncarnation(this.ports.scope, object.name, object.sha256);
            return prior && !local.has(prior);
          })
        )
          continue;
        const bytes = encodeUtf8(canonicalJson(item.mark)),
          reply = await this.ports.participate({ action: "remember", plan: bytes });
        context.check();
        if (!reply.transition.applied) return;
        local.set(item.id, { id: item.id, bytes, phase: reply.transition.phase });
        pending.splice(index, 1);
        progressed = true;
      }
      if (!progressed) return invalid();
    }
    const marked = new Set(lifecycle.marks.map(mark => mark.mark.nonce)),
      prefix = `${libraryObjectRoot(this.ports.scope.source, this.ports.scope.epoch)}resources/gc/probes/`;
    let idle = !local.size && !lifecycle.marks.length;
    for await (const name of replicaResourceGcNames(this.provider, prefix, context.check)) {
      const id = /^([a-f0-9]{64})\.json$/.exec(name.slice(prefix.length))?.[1];
      if (!id) return invalid();
      const bytes = await this.provider.get(name);
      context.check();
      if (!bytes) return invalid();
      const probe = readReplicaResourceGcProbe(bytes, this.ports.scope, id);
      this.report(probe, "waiting");
      await this.probe(context, probe, marked.has(id));
      if (!this.settled.has(id)) idle = false;
    }
    for (const verified of lifecycle.marks) {
      const plan = local.get(verified.id);
      if (!plan) return invalid();
      await this.mark(context, verified, plan.bytes, plan.phase);
    }
    if (idle) return "idle";
  }
}

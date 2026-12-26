import {
  canonicalJson,
  readObject,
  readReplicaAppliedVector,
  readText,
  replicaVectorCovers,
} from "@tau/db-schema/replication";
import type { ReplicaObjectProvider } from "./transport";

type Vector = Readonly<Record<string, string>>;
export interface ReplicaArchiveScope {
  readonly source: string;
  readonly epoch: string;
  readonly protocolEpoch: number;
  readonly schemaRevision: number;
  readonly profile: string;
  readonly checkpoint: string;
}
interface ArchiveParent extends ReplicaArchiveScope {
  readonly target: string;
  readonly parent: string;
  readonly members: readonly string[];
  readonly revision: number;
  readonly covered: Vector;
}
export interface ReplicaArchiveTask extends ArchiveParent {
  readonly objects?: true;
  readonly compact?: true;
  readonly owner: string;
  readonly round: string;
  readonly candidate: Vector;
}
export interface ReplicaArchiveState extends ArchiveParent {
  readonly objects?: true;
  readonly reclaimed?: boolean;
  readonly since: number;
  readonly blocked?: boolean;
  readonly task?: ReplicaArchiveTask;
  readonly committed?: { readonly task: ReplicaArchiveTask; readonly root: string };
}
export type ReplicaArchiveCommand =
  | {
      command: "read" | "register";
      scope: ReplicaArchiveScope;
      actor?: string;
      pin?: { target: string; root: string };
    }
  | {
      command: "collect";
      scope: ReplicaArchiveScope;
      root: string;
      target: string;
      revision: number;
    }
  | {
      command: "stage";
      scope: ReplicaArchiveScope;
      frame: string;
      target: string;
      parent: string;
      revision: number;
      actor: string;
      sequence: string;
    }
  | { command: "claim"; scope: ReplicaArchiveScope; task: ReplicaArchiveTask }
  | { command: "commit"; scope: ReplicaArchiveScope; task: ReplicaArchiveTask; root: string };

export interface ReplicaArchiveInspection {
  readonly candidate: Vector;
  readonly members: readonly string[];
  readonly bytes: number;
}
export interface ReplicaArchiveRun {
  readonly provider: ReplicaObjectProvider;
  readonly scope: ReplicaArchiveScope;
  readonly actor: string;
  check(): void;
  inspect(state: ReplicaArchiveState): Promise<ReplicaArchiveInspection | undefined>;
  build(task: ReplicaArchiveTask, check: () => void): Promise<string | undefined>;
  now?(): number;
}

function valid(condition: unknown): asserts condition {
  if (!condition) throw new Error("REPLICA_ARCHIVE_INVALID: 归档范围或回执无效");
}
const same = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);
const digest = (input: unknown): input is string =>
  typeof input === "string" && /^[a-f0-9]{64}$/.test(input);
export function replicaArchiveScope(value: ReplicaArchiveScope): ReplicaArchiveScope {
  const { source, epoch, checkpoint, profile, protocolEpoch, schemaRevision } = value;
  valid(
    Number.isSafeInteger(protocolEpoch) &&
      protocolEpoch >= 1 &&
      Number.isSafeInteger(schemaRevision) &&
      schemaRevision > 0 &&
      digest(profile)
  );
  return {
    source: readText(source),
    epoch: readText(epoch),
    checkpoint: readText(checkpoint),
    profile,
    protocolEpoch,
    schemaRevision,
  };
}
function parent(value: ArchiveParent): ArchiveParent {
  const { target, parent, members, revision, covered } = value;
  valid(digest(target) && (parent === value.checkpoint || digest(parent)));
  valid(
    Number.isSafeInteger(revision) && revision >= 1 && Array.isArray(members) && members.length
  );
  valid(
    members.every(
      (actor, index) => !readText(actor).includes("#") && (!index || actor > members[index - 1])
    )
  );
  return {
    ...replicaArchiveScope(value),
    target,
    parent,
    members: [...members],
    revision,
    covered: readReplicaAppliedVector(covered),
  };
}
function advances(candidate: Vector, covered: Vector) {
  valid(replicaVectorCovers(candidate, covered));
  let count = 0n;
  for (const [actor, sequence] of Object.entries(candidate)) {
    count += BigInt(sequence) - (Object.hasOwn(covered, actor) ? BigInt(covered[actor]) : 0n);
  }
  return count;
}
function checkedTask(task: ReplicaArchiveTask) {
  const base = parent(task);
  const candidate = readReplicaAppliedVector(task.candidate);
  valid(
    base.members.includes(task.owner) &&
      typeof task.round === "string" &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(task.round)
  );
  valid(advances(candidate, base.covered) > 0n);
  valid(task.objects === undefined || task.objects === true);
  valid(task.compact === undefined || task.compact === true);
  return {
    ...base,
    owner: task.owner,
    round: task.round,
    candidate,
    ...(task.objects ? { objects: true as const } : {}),
    ...(task.compact ? { compact: true as const } : {}),
  };
}

export function readReplicaArchiveState(
  input: unknown,
  scope: ReplicaArchiveScope
): ReplicaArchiveState {
  const state = readObject(input) as unknown as ReplicaArchiveState;
  const base = parent(state);
  valid(state.objects === undefined || state.objects === true);
  valid(same(replicaArchiveScope(state), replicaArchiveScope(scope)));
  valid(
    Number.isSafeInteger(state.since) &&
      state.since >= 0 &&
      (state.blocked === undefined || typeof state.blocked === "boolean")
  );
  const task = state.task === undefined ? undefined : checkedTask(state.task);
  if (task) valid(same(parent(task), base));
  let committed: ReplicaArchiveState["committed"];
  if (state.committed !== undefined) {
    const prior = checkedTask(state.committed.task);
    const { root } = state.committed;
    valid(
      digest(root) &&
        root === base.parent &&
        root !== prior.parent &&
        prior.target === base.target &&
        prior.revision <= base.revision &&
        prior.source === base.source &&
        prior.epoch === base.epoch &&
        prior.checkpoint === base.checkpoint &&
        prior.protocolEpoch === base.protocolEpoch &&
        (state.objects || same(replicaArchiveScope(prior), replicaArchiveScope(base))) &&
        same(prior.candidate, base.covered)
    );
    committed = { task: prior, root };
  } else valid(base.parent === base.checkpoint && !Object.keys(base.covered).length);
  return {
    ...base,
    since: state.since,
    ...(state.objects ? { objects: true as const } : {}),
    ...(committed && typeof state.reclaimed === "boolean" ? { reclaimed: state.reclaimed } : {}),
    ...(state.blocked ? { blocked: true } : {}),
    ...(task ? { task } : {}),
    ...(committed ? { committed } : {}),
  };
}

export async function readReplicaArchive(
  provider: ReplicaObjectProvider,
  scope: ReplicaArchiveScope
): Promise<ReplicaArchiveState | undefined> {
  if (!provider.archive || provider.isCurrent?.() === false) return;
  const expected = replicaArchiveScope(scope);
  const result = await provider.archive({ command: "read", scope: expected });
  if (result === undefined || provider.isCurrent?.() === false) return;
  return readReplicaArchiveState(result, expected);
}

export function replicaArchiveDue(
  state: ReplicaArchiveState,
  candidate: Vector,
  bytes: () => number,
  now = Date.now()
) {
  if (!replicaVectorCovers(candidate, state.covered)) return false;
  if (state.task) return replicaVectorCovers(candidate, state.task.candidate);
  const count = advances(candidate, state.covered);
  return (
    count > 0n &&
    (count >= 5000n || now - state.since >= 30 * 86400000 || bytes() >= 32 * 1024 * 1024)
  );
}

const active = new Set<string>();
export async function runReplicaArchive(input: ReplicaArchiveRun): Promise<string | undefined> {
  const { provider, actor } = input;
  if (!provider.archive || provider.isCurrent?.() === false) return;
  const scope = replicaArchiveScope(input.scope);
  const binding = provider.targetIdentity;
  const check = () => {
    input.check();
    if (
      binding !== provider.targetIdentity ||
      provider.isCurrent?.() === false ||
      !provider.archive
    )
      throw new Error("REPLICA_ARCHIVE_CHANGED: 归档目标已更换");
  };
  const read = async () => {
    check();
    const state = await readReplicaArchive(provider, scope);
    check();
    return state;
  };
  // 写入可能已成功而响应丢失。只有独立读回的正式状态能作为下一步的凭据。
  const write = async (command: ReplicaArchiveCommand) => {
    check();
    try {
      await provider.archive?.(command);
    } catch {
      check();
    }
    return read();
  };
  const state = await read();
  if (
    !state ||
    state.blocked ||
    !state.members.includes(actor) ||
    (state.task && state.task.owner !== actor)
  )
    return;
  const key = canonicalJson([state.target, state.parent, actor]);
  if (active.has(key)) return;
  active.add(key);
  try {
    const inspection = await input.inspect(structuredClone(state));
    check();
    if (!inspection || !same([...inspection.members].sort(), state.members)) return;
    const candidate = readReplicaAppliedVector(inspection.candidate);
    let task = state.task;
    if (!task) {
      valid(Number.isSafeInteger(inspection.bytes) && inspection.bytes >= 0);
      if (!replicaArchiveDue(state, candidate, () => inspection.bytes, input.now?.())) return;
      task = {
        ...parent(state),
        owner: actor,
        round: crypto.randomUUID(),
        candidate,
        ...(state.objects ? { objects: true } : {}),
        ...(state.reclaimed ? { compact: true } : {}),
      };
      const claimed = await write({ command: "claim", scope, task });
      if (!claimed?.task || claimed.blocked || !same(claimed.task, task)) return;
    } else if (!replicaVectorCovers(candidate, task.candidate)) return;
    const root = await input.build(structuredClone(task), check);
    if (!root) return;
    valid(digest(root) && root !== task.parent);
    const current = await read();
    if (!current?.task || current.blocked || !same(current.task, task)) return;
    // 副本构建期间，迟到的旧输入可能改变原来的可封存边界。
    const latest = await input.inspect(structuredClone(current));
    if (
      !latest ||
      !same([...latest.members].sort(), task.members) ||
      !replicaVectorCovers(latest.candidate, task.candidate)
    )
      return;
    const saved = await write({ command: "commit", scope, task, root });
    if (saved?.committed?.root === root && same(saved.committed.task, task)) return root;
  } finally {
    active.delete(key);
  }
}

/** 只有配对时由正在同步的设备提供的最新承诺，才能选择独立归档。 */
export async function replicaArchivePin(
  provider: ReplicaObjectProvider,
  scope: ReplicaArchiveScope
) {
  if (!provider.archive) return;
  const state = await readReplicaArchive(provider, scope);
  if (!state) throw new Error("REPLICA_ARCHIVE_INVALID");
  if (!state.committed) return;
  return { checkpoint: scope.checkpoint, target: state.target, root: state.committed.root };
}

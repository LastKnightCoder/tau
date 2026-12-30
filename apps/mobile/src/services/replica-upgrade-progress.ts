import { createStore } from "zustand/vanilla";
import type { ReplicaDiagnosticSummary } from "@tau/database-replication/diagnostics";
import type { ReplicaSyncProgress } from "@tau/database-replication/progress";
import { recordReplicaStage } from "./replica-work";
import { observeMobileLifecycle } from "./mobile-lifecycle";

export const upgradeStages = [
  "checking",
  "copying",
  "verifying",
  "preparing",
  "installing",
] as const;
type Stage = (typeof upgradeStages)[number];

const stages: Record<string, Stage> = {
  "read-original-profile": "checking",
  "confirm-original-capture": "checking",
  "prepare-upgrade-file": "copying",
  "logical-storage-and-profile": "verifying",
  "complete-storage": "preparing",
  "export-upgrade-changes": "preparing",
  "commit-upgrade-changes": "installing",
};

const tasks = {
  "preparing-local": ["checking", "batches"],
  "backing-up": ["copying", "copy"],
  "verifying-facts": ["verifying", "records"],
  scanning: ["verifying", "read"],
  applying: ["verifying", "replay"],
  "writing-changes": ["verifying", "index"],
  building: ["preparing", "export"],
  installing: ["installing", "save"],
} as const satisfies Partial<Record<ReplicaSyncProgress["stage"], readonly [Stage, string]>>;

type Task = (typeof tasks)[keyof typeof tasks][1] | "rewind";
interface Upgrade {
  database?: string;
  visible: boolean;
  stage: Stage;
  since: number;
  durations: Partial<Record<Stage, number>>;
  detail?: { task: Task; completed: number; total?: number };
}

// 只在启动屏障内接收升级进度。重试不继承上次的计数或用时。
export const startupUpgrade = createStore<{ current: Upgrade | null }>(() => ({ current: null }));

export function beginStartupUpgrade(database?: string) {
  startupUpgrade.setState({
    current: {
      database,
      visible: false,
      stage: "checking",
      since: performance.now(),
      durations: {},
    },
  });
  const timer = setTimeout(() => {
    const { current } = startupUpgrade.getState();
    if (current && !current.visible)
      startupUpgrade.setState({ current: { ...current, visible: true } });
  }, 1000);
  return () => {
    clearTimeout(timer);
    startupUpgrade.setState({ current: null });
  };
}

export function reportUpgradeStep(reason: string | undefined) {
  const { current } = startupUpgrade.getState();
  if (!current || !reason || !Object.hasOwn(stages, reason)) return;
  const stage = stages[reason];
  if (stage === current.stage) return;
  const now = performance.now();
  startupUpgrade.setState({
    current: {
      database: current.database,
      visible: true,
      stage,
      since: now,
      durations: { ...current.durations, [current.stage]: now - current.since },
    },
  });
}

function upgradeDetail(
  ownerStage: Stage,
  { stage, completed, total, checked, checkedTotal }: ReplicaSyncProgress
): Upgrade["detail"] {
  if (!Object.hasOwn(tasks, stage)) return;
  if (ownerStage === "checking" && stage === "preparing-local" && checked !== undefined) {
    return { task: "rewind", completed: checked, total: checkedTotal };
  }
  if (completed === undefined) return;
  const [owner, task] = tasks[stage as keyof typeof tasks];
  if (
    owner !== ownerStage &&
    !(ownerStage === "checking" && (task === "copy" || task === "records"))
  )
    return;
  return { task, completed, total };
}

export function reportUpgradeProgress(progress: ReplicaSyncProgress) {
  const { current } = startupUpgrade.getState();
  if (!current) return;
  const detail = upgradeDetail(current.stage, progress);
  if (detail) startupUpgrade.setState({ current: { ...current, detail } });
}

type UpgradeContext = { database: string; generation: string };
interface BackgroundUpgrade {
  matches(context: UpgradeContext): boolean;
  snapshot(): NonNullable<ReplicaDiagnosticSummary["upgrade"]>;
  step(reason?: string, state?: string): void;
  progress(progress: ReplicaSyncProgress): void;
  finish(failed?: boolean): void;
}
let background: BackgroundUpgrade | undefined;

export function readUpgradeDiagnostics(context: UpgradeContext) {
  return backgroundUpgradeFor(context)?.snapshot();
}

export function backgroundUpgradeFor(context: UpgradeContext) {
  return background?.matches(context) ? background : undefined;
}

// 后台核对发生在同步宿主创建前，不能依赖宿主的事件环或占用启动遮罩。
export function beginBackgroundUpgrade(context: UpgradeContext) {
  background?.finish();
  let stage: Stage = "checking";
  let since = performance.now();
  let detail: Upgrade["detail"];
  const snapshot = () => ({ stage, elapsedMs: Math.round(performance.now() - since), ...detail });
  const sample = () => recordReplicaStage(`upgrade-${stage}`, "local", snapshot());
  const unsubscribe = observeMobileLifecycle(sample);
  let timer = setInterval(sample, 15000);
  const session: BackgroundUpgrade = {
    matches: (other: UpgradeContext) =>
      context.database === other.database && context.generation === other.generation,
    snapshot,
    step(reason, state = "requested") {
      if (background !== session || !reason || !Object.hasOwn(stages, reason)) return;
      // 副本就绪后仍须核对布局、逆放捕获队列，不能一直显示已复制的字节数。
      const checking = reason === "prepare-upgrade-file" && state === "complete";
      if (!checking && state !== "requested") return;
      const next = checking ? "checking" : stages[reason];
      if (next === stage) return;
      sample();
      stage = next;
      since = performance.now();
      detail = undefined;
      clearInterval(timer);
      timer = setInterval(sample, 15000);
      sample();
    },
    progress(progress: ReplicaSyncProgress) {
      if (background !== session) return;
      const next = upgradeDetail(stage, progress);
      if (!next) return;
      const changed = detail?.task !== next.task;
      detail = next;
      if (changed) sample();
    },
    finish(failed = false) {
      if (background !== session) return;
      clearInterval(timer);
      unsubscribe();
      sample();
      background = undefined;
      recordReplicaStage(failed ? "error" : "stopped");
    },
  };
  background = session;
  sample();
  return session;
}

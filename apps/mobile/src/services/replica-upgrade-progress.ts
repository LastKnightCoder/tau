import { createStore } from "zustand/vanilla";
import type { ReplicaSyncProgress } from "@tau/database-replication/progress";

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

export function reportUpgradeProgress({
  stage,
  completed,
  total,
  checked,
  checkedTotal,
}: ReplicaSyncProgress) {
  const { current } = startupUpgrade.getState();
  if (!current || !Object.hasOwn(tasks, stage)) return;
  if (current.stage === "checking" && stage === "preparing-local" && checked !== undefined) {
    startupUpgrade.setState({
      current: { ...current, detail: { task: "rewind", completed: checked, total: checkedTotal } },
    });
    return;
  }
  if (completed === undefined) return;
  const [owner, task] = tasks[stage as keyof typeof tasks];
  if (
    owner !== current.stage &&
    !(current.stage === "checking" && (task === "copy" || task === "records"))
  )
    return;
  startupUpgrade.setState({ current: { ...current, detail: { task, completed, total } } });
}

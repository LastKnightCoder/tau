import { execFile } from "node:child_process";
import { freemem } from "node:os";
import { promisify } from "node:util";

// 同一主进程内的资料库共享变化队列预算。整理只能占用空闲时段。
let tasks = 0;
let retained = 0;
const limit = 32 * 1024 * 1024;

export function beginReplicaPlanning() {
  tasks++;
  return () => {
    tasks--;
  };
}

export function retainReplicaChanges(bytes: number) {
  if (retained + bytes > limit) return false;
  retained += bytes;
  return true;
}

export function releaseReplicaChanges(bytes: number) {
  retained -= bytes;
}

// 队列可以在两轮同步之间保留，不能仅因未消费就一直阻止整理。
export const replicaPlanningBusy = () => tasks > 0;

const readSystem = promisify(execFile);
export async function replicaMemoryAvailable() {
  // macOS 会用空闲页缓存文件，按系统压力判断，不能仅看 free 页数。
  if (process.platform === "darwin") {
    try {
      const { stdout } = await readSystem(
        "/usr/sbin/sysctl",
        ["-n", "kern.memorystatus_vm_pressure_level"],
        { timeout: 2000 }
      );
      return stdout.trim() === "1";
    } catch {
      // 不支持该指标时使用下方的可用内存检查。
    }
  }
  return freemem() >= 1024 * 1024 * 1024;
}

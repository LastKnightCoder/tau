import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

type Status = { state: "saving"; percent: number } | { state: "done" | "failed" };
type Save = (signal: AbortSignal, progress: (percent: number) => void) => Promise<void>;

export class VideoDownloads {
  private tasks = new Map<string, { controller: AbortController; automatic: boolean }>();
  private status = new Map<string, Status>();
  private listeners = new Map<string, Set<() => void>>();
  private publish(key: string, status?: Status) {
    if (status) this.status.set(key, status);
    else this.status.delete(key);
    for (const listener of this.listeners.get(key) ?? []) listener();
  }
  subscribe = (key: string, listener: () => void) => {
    const listeners = this.listeners.get(key) ?? new Set<() => void>();
    this.listeners.set(key, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) {
        this.listeners.delete(key);
        if (!this.tasks.has(key)) this.status.delete(key);
      }
    };
  };
  get = (key: string) => this.status.get(key);
  start(key: string, automatic: boolean, save: Save) {
    const active = this.tasks.get(key);
    if (active) {
      if (!automatic) active.automatic = false;
      return;
    }
    const task = { controller: new AbortController(), automatic };
    this.tasks.set(key, task);
    const report = (percent: number) => {
      if (this.tasks.get(key) === task)
        this.publish(key, {
          state: "saving",
          percent: Math.max(0, Math.min(100, Math.floor(percent || 0))),
        });
    };
    report(0);
    const finish = (state: "done" | "failed") => {
      if (this.tasks.get(key) !== task) return;
      this.tasks.delete(key);
      this.publish(key, this.listeners.has(key) ? { state } : undefined);
    };
    void save(task.controller.signal, report).then(
      () => finish("done"),
      () => finish("failed")
    );
  }
  cancelAutomatic(key: string) {
    if (this.tasks.get(key)?.automatic) this.cancel(key);
  }
  cancel(key: string) {
    const task = this.tasks.get(key);
    this.tasks.delete(key);
    task?.controller.abort();
    this.publish(key);
  }
  stop(automaticOnly: boolean) {
    for (const [key, task] of this.tasks) if (!automaticOnly || task.automatic) this.cancel(key);
    if (!automaticOnly) for (const key of this.status.keys()) this.cancel(key);
  }
}
export function useVideoDownload(downloads: VideoDownloads, key: string) {
  const subscribe = useCallback((fn: () => void) => downloads.subscribe(key, fn), [downloads, key]);
  return useSyncExternalStore(subscribe, () => downloads.get(key));
}

/** 任务结束只能说明曾经写入成功。菜单每次打开都要核对磁盘，包含其他窗口清理和容量淘汰。 */
export function useVideoCachePresence(
  key: string,
  open: boolean,
  task: Status | undefined,
  lookup: (() => Promise<boolean>) | undefined
) {
  const read = useRef(lookup);
  read.current = lookup;
  const enabled = !!key && open && !!lookup && task?.state !== "saving";
  const [result, setResult] = useState<{ key: string; task?: Status; cached: boolean }>();
  useEffect(() => {
    setResult(undefined);
    if (!enabled) return;
    let sequence = 0;
    const check = () => {
      const request = ++sequence;
      void read
        .current?.()
        .then(cached => {
          if (sequence === request) setResult({ key, task, cached });
        })
        .catch(() => {
          if (sequence === request) setResult(undefined);
        });
    };
    check();
    window.addEventListener("focus", check);
    return () => {
      sequence++;
      window.removeEventListener("focus", check);
    };
  }, [key, enabled, task]);
  return enabled && result?.key === key && result.task === task ? result.cached : undefined;
}

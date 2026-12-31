import { useState, useLayoutEffect, useRef, useCallback } from "react";
import { createI18nRuntime, createLocaleStore, defineI18n } from "@tau/i18n";
import { useI18n, useI18nRuntime } from "@tau/i18n/react";
import zhCN from "./zh-CN.json";
import zhTW from "./zh-TW.json";
import enUS from "./en-US.json";

export const activationMessages = defineI18n({
  fallbackLocale: "zh-CN",
  resources: { "zh-CN": zhCN, "zh-TW": zhTW, "en-US": enUS },
});
const standalone = createI18nRuntime({ localeSource: createLocaleStore("zh-CN") });
export function useActivationI18n() {
  return useI18n(activationMessages, useI18nRuntime() ?? standalone);
}

type Phase = "running" | "stopping" | "stopped" | "failed" | "success";
interface Attempt {
  owner: string;
  id: string;
  phase: Phase;
  at: number;
  plugins?: readonly string[];
  error?: string;
  missingSessions?: number;
  leave?: () => void;
  confirming?: boolean;
}
interface ActivationActions {
  preflight: {
    scope: string;
    check(signal: AbortSignal): Promise<void>;
    failed(reason: string): void;
  };
  enable(
    id: string,
    plugins?: readonly string[]
  ): Promise<{ registration?: { enabled: boolean }; missingSessions?: number } | undefined>;
  stop(id: string): Promise<unknown>;
}

export function useSyncActivation(owner: string, actions: ActivationActions) {
  const [current, setCurrent] = useState<Attempt>();
  const live = useRef<Attempt | undefined>(undefined);
  const probe = useRef<AbortController | undefined>(undefined);
  const [checking, setChecking] = useState(false);
  const cancelCheck = useCallback(() => {
    probe.current?.abort();
    probe.current = undefined;
    setChecking(false);
  }, []);
  useLayoutEffect(() => cancelCheck, [owner, actions.preflight.scope, cancelCheck]);
  const attempt = current?.owner === owner ? current : undefined;
  useLayoutEffect(() => {
    setCurrent(undefined);
    return () => {
      live.current = undefined;
    };
  }, [owner]);
  const change = useCallback((next?: Attempt) => {
    live.current = next;
    setCurrent(next);
  }, []);
  const preflight = async (proceed: () => void | Promise<void>) => {
    if (probe.current || live.current?.phase === "running" || live.current?.phase === "stopping")
      return;
    const controller = new AbortController();
    probe.current = controller;
    setChecking(true);
    try {
      await actions.preflight.check(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted && !(error instanceof Error && error.name === "AbortError"))
        actions.preflight.failed(error instanceof Error ? error.message : String(error));
      return;
    } finally {
      if (probe.current === controller) {
        probe.current = undefined;
        setChecking(false);
      }
    }
    if (!controller.signal.aborted) await proceed();
  };
  const enable = async (plugins?: readonly string[]) => {
    const id = crypto.randomUUID();
    const base = { owner, id, plugins, at: Date.now() };
    change({ ...base, phase: "running" });
    try {
      const result = await actions.enable(id, plugins);
      const job = live.current;
      if (!job || job.id !== id) return;
      if (!result) {
        change();
        return;
      }
      if (result.registration?.enabled) {
        change({ ...base, phase: "success", missingSessions: result.missingSessions });
        return;
      }
      const leave = job.phase === "stopping" && job.leave;
      change(leave ? undefined : { ...base, phase: "stopped" });
      if (leave) leave();
    } catch (error) {
      if (live.current?.id === id)
        change({
          ...base,
          phase: "failed",
          error: error instanceof Error ? error.message : String(error),
        });
    }
  };
  const requestExit = useCallback(
    (leave?: () => void) => {
      cancelCheck();
      const job = live.current;
      if (!job || job.owner !== owner || (job.phase !== "running" && job.phase !== "stopping"))
        return false;
      if (job.phase === "running" && !job.confirming) change({ ...job, confirming: true, leave });
      return true;
    },
    [owner, change, cancelCheck]
  );
  const stay = () => {
    const job = live.current;
    if (job?.confirming) change({ ...job, confirming: false, leave: undefined });
  };
  const stop = async () => {
    const job = live.current;
    if (!job?.confirming || job.phase !== "running") return;
    change({ ...job, confirming: false, phase: "stopping" });
    try {
      await actions.stop(job.id);
    } catch (error) {
      if (live.current?.id === job.id && live.current.phase === "stopping")
        change({
          ...job,
          confirming: false,
          leave: undefined,
          error: error instanceof Error ? error.message : String(error),
        });
    }
  };
  return {
    attempt,
    checking,
    start: (plugins?: readonly string[]) => preflight(() => enable(plugins)),
    resume: preflight,
    stay,
    stop,
    requestExit,
    locked: attempt?.phase === "running" || attempt?.phase === "stopping",
    dismiss: () => {
      if (!requestExit()) change();
    },
  };
}
export type SyncActivation = ReturnType<typeof useSyncActivation>;

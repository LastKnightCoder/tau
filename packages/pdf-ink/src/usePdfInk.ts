import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { InkEngine } from "@tau/ink";
import type { PdfTools } from "./engine";
import type { PdfInkSession } from "./session";
import { InkSurface } from "./surface";
import { readTools, rememberTools } from "./tools";

export const noSubscription = () => () => undefined;
export function usePdfInk(
  session: PdfInkSession | null,
  active: boolean,
  unavailable = false,
  reloadSource?: () => void
) {
  const [tools, setTools] = useState(readTools);
  const [pointing, setPointing] = useState(false);
  const toggleLaser = useCallback(() => setPointing(value => !value), []);
  useEffect(() => {
    setPointing(false);
  }, [session, active]);
  const [retryKey, retry] = useState(0);
  const surface = useMemo(() => (session ? new InkSurface(session) : null), [session]);
  const [ready, setReady] = useState<{ surface: InkSurface; engine: InkEngine }>();
  const [failed, setFailed] = useState<InkSurface>();
  const error = useCallback(() => {
    if (surface) setFailed(surface);
  }, [surface]);
  const engine = surface && failed !== surface && ready?.surface === surface ? ready.engine : null;
  const issue = useSyncExternalStore(
    session?.subscribe ?? noSubscription,
    () => session?.getSnapshot().issue ?? null
  );
  const connected = useSyncExternalStore(
    session?.subscribe ?? noSubscription,
    () => session?.getSnapshot().ready ?? false
  );
  useEffect(() => session?.connect(), [session]);
  useEffect(() => {
    if (!surface) return;
    let current = true;
    void surface.prepare().then(
      engine => {
        if (current) setReady({ surface, engine });
      },
      () => {
        if (current) error();
      }
    );
    return () => {
      current = false;
    };
  }, [surface, error, retryKey]);
  const change = useCallback((next: PdfTools) => {
    setPointing(false);
    setTools(next);
    rememberTools(next);
  }, []);
  const tryAgain = useCallback(() => {
    if ((unavailable || issue === "source") && reloadSource) {
      reloadSource();
      return;
    }
    if (surface === failed) {
      setFailed(undefined);
      setReady(undefined);
      retry(n => n + 1);
    }
    if (session) void session.retry();
  }, [session, unavailable, issue, reloadSource, surface, failed]);
  const problem = unavailable ? "source" : (issue ?? (surface === failed ? "read" : null));
  return {
    session,
    surface,
    engine,
    tools,
    laser: active && pointing,
    toggleLaser,
    change,
    active,
    error,
    retry: tryAgain,
    issue: problem,
    ready: connected && !!engine && !problem,
  } as const;
}

export type PdfInkView = ReturnType<typeof usePdfInk>;

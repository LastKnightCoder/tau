import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";

type Choice<T> = { label: string; ref: T; current?: boolean };
type Position = { time: number; playing: boolean; rate: number; volume: number; muted: boolean };
type Target<T> = {
  choice?: Choice<T>;
  point?: Position;
  switching?: boolean;
  failed: readonly string[];
};

function position(
  video: HTMLVideoElement,
  fallback?: { time: number; playing: boolean }
): Position {
  return {
    time: video.currentTime || fallback?.time || 0,
    playing: (!video.paused || !!fallback?.playing) && !video.ended,
    rate: video.playbackRate,
    volume: video.volume,
    muted: video.muted,
  };
}
type State<T> = { items: readonly Choice<T>[]; target: Target<T>; pending: boolean };

export interface VideoQualityControl {
  labels: readonly string[];
  current: number;
  pending: boolean;
  restoring: boolean;
  select: (index: number, video?: HTMLVideoElement) => void;
  restore: (video: HTMLVideoElement) => boolean;
  ready: (video: HTMLVideoElement) => void;
  failed: (video: HTMLVideoElement) => void;
}

/** 每个播放器独立持有目标引用，迟到的事件不能提交后续切换。 */
export class VideoPlaybackSession<T> {
  constructor(readonly key?: string) {}
  private state: State<T> = { items: [], target: { failed: [] }, pending: false };
  private committed?: Choice<T>;
  private previousFailures: readonly string[] = [];
  private listeners = new Set<() => void>();
  get = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  private update(change: Partial<State<T>>) {
    this.state = { ...this.state, ...change };
    for (const fn of this.listeners) fn();
  }
  list(items: readonly Choice<T>[]) {
    this.update({ items });
  }
  private current() {
    return this.state.items.findIndex(item =>
      this.committed ? item === this.committed : item.current
    );
  }
  retry = () => {
    this.update({ target: { choice: this.committed, failed: [] }, pending: false });
  };
  select = (index: number, video?: HTMLVideoElement) => {
    const choice = this.state.items[index];
    if (!choice || index === this.current() || this.state.pending) return;
    this.previousFailures = this.state.target.failed;
    const point = video && position(video);
    video?.pause();
    this.update({ target: { choice, point, switching: !!video, failed: [] }, pending: true });
  };
  actions(target: Target<T>, notify: () => void, terminal?: () => void) {
    let restored: HTMLVideoElement | undefined;
    let resumed = false;
    let started = false;
    const current = () => this.state.target === target;
    const active = () => current() && this.state.pending;
    const failed = (
      video?: HTMLVideoElement,
      candidate?: string,
      fallback?: { time: number; playing: boolean }
    ) => {
      if (!current()) return true;
      if (video && candidate && !target.failed.includes(candidate) && target.failed.length < 8) {
        const point = active() && target.point ? target.point : position(video, fallback);
        this.update({
          target: {
            choice: target.choice,
            point,
            switching: active() && target.switching,
            failed: [...target.failed, candidate],
          },
          pending: true,
        });
        return true;
      }
      if (active() && target.switching) {
        this.update({
          target: { choice: this.committed, point: target.point, failed: this.previousFailures },
        });
        notify();
        return true;
      }
      if (active()) this.update({ pending: false });
      return false;
    };
    const expire = () => {
      if (active() && !failed()) terminal?.();
    };
    const ready = (video: HTMLVideoElement) => {
      if (!active() || restored !== video || video.readyState < 2 || video.seeking) return;
      if (target.point?.playing && (!resumed || video.paused)) return;
      if (target.point && Math.abs(video.currentTime - target.point.time) > 2) return;
      restored = undefined;
      this.committed = target.choice;
      this.update({ pending: false });
    };
    const restore = (video: HTMLVideoElement) => {
      if (!active()) return false;
      if (restored === video) return !!target.point;
      restored = video;
      resumed = false;
      if (!target.point) return false;
      const { time, rate, volume, muted, playing } = target.point;
      video.playbackRate = rate;
      video.muted = muted;
      video.volume = volume;
      video.currentTime = time;
      if (playing) {
        void video.play().then(
          () => {
            if (restored !== video) return;
            resumed = true;
            ready(video);
          },
          () => {
            if (restored === video && !video.error) expire();
          }
        );
      }
      return true;
    };
    const firstPlay = () => {
      if (!current() || started) return false;
      started = true;
      return true;
    };
    return { failed, restore, ready, expire, firstPlay };
  }
  menu() {
    const { items, pending } = this.state;
    return {
      labels: items.map(item => item.label),
      current: this.current(),
      pending,
      restoring: pending && !!this.state.target.point,
      select: this.select,
    };
  }
}

export function useVideoPlaybackSession<T>(
  key: string | undefined,
  load: (signal: AbortSignal) => Promise<readonly Choice<T>[]>,
  notify: () => void,
  terminal: () => void
) {
  const session = useMemo(() => new VideoPlaybackSession<T>(key), [key]);
  const state = useSyncExternalStore(session.subscribe, session.get);
  const callbacks = useRef({ session, load, notify, terminal });
  callbacks.current = { session, load, notify, terminal };
  useEffect(() => {
    if (!session.key) return;
    const controller = new AbortController();
    void callbacks.current
      .load(controller.signal)
      .then(items => {
        if (!controller.signal.aborted) session.list(items);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [session]);
  const actions = useMemo(
    () =>
      session.actions(
        state.target,
        () => {
          if (callbacks.current.session === session) callbacks.current.notify();
        },
        () => {
          if (callbacks.current.session === session) callbacks.current.terminal();
        }
      ),
    [session, state.target]
  );
  useEffect(() => {
    if (!state.pending) return;
    const timer = setTimeout(actions.expire, 30000);
    return () => clearTimeout(timer);
  }, [actions, state.pending]);
  return { target: state.target, menu: session.menu(), retry: session.retry, ...actions };
}

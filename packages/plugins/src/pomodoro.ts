import type { Disposable } from "./contract";
import type { PluginEntityRef } from "./app";
import type { PluginPermissionState } from "./permissions";

export type PluginPomodoroTarget = PluginEntityRef & { kind: "todo" | "event" };
export type PluginPomodoroPhase = "focus" | "break" | "long-break";
export interface PluginPomodoroPresetInput {
  name: string;
  mode: "countdown" | "countup";
  durationMin?: number;
  rounds?: number;
  breakMin?: number;
  longBreakMin?: number;
  autoAdvance?: boolean;
}
export interface PluginPomodoroIdentity<Kind extends "preset" | "session"> {
  readonly kind: Kind;
  id: string;
  revision: string;
}
export interface PluginPomodoroPreset
  extends PluginPomodoroIdentity<"preset">, Required<PluginPomodoroPresetInput> {
  archived: boolean;
}
export interface PluginPomodoroRun {
  runId: string;
  revision: string;
}
export interface PluginPomodoroSubscriptionOptions {
  /** 首次检查和权限变化时通知，不会弹出授权框。 */
  onPermissionChange?(state: PluginPermissionState): void;
  onError?(error: unknown): void;
}
export interface PluginPomodoroPresetList {
  items: PluginPomodoroPreset[];
  revision: string;
}
export interface PluginPomodoroTimer extends PluginPomodoroRun {
  sampledAt: number;
  mode: PluginPomodoroPresetInput["mode"];
  state: "running" | "paused" | "waiting";
  phase: PluginPomodoroPhase;
  nextPhase?: PluginPomodoroPhase;
  round: number;
  rounds: number;
  elapsedMs: number;
  remainingMs: number | null;
  endsAt: number | null;
  preset?: PluginPomodoroPreset;
  target?: PluginPomodoroTarget;
}
export interface PluginPomodoroSession extends PluginPomodoroIdentity<"session"> {
  presetId: string;
  startTime: number;
  endTime: number;
  expectedMs?: number;
  focusMs: number;
  status: "completed" | "stopped" | "aborted";
  pauseTotalMs: number;
  pauseCount: number;
  pauses: { start: number; end: number }[];
  cycleId?: string;
  cycleRound?: number;
  target?: PluginPomodoroTarget;
}
export interface PluginPomodoroFilter {
  basis?: "end" | "start";
  from?: number;
  to?: number;
  presetId?: string;
  cycleId?: string;
  status?: PluginPomodoroSession["status"];
  target?: PluginPomodoroTarget;
}
export interface PluginPomodoroPageOptions {
  limit?: number;
  cursor?: string;
}
export interface PluginPomodoroPage<T> {
  items: T[];
  nextCursor?: string;
}
export interface PluginPomodoroNote {
  id: string;
  startDate: number;
  startTime: number | null;
  endTime: number | null;
  hidden: boolean;
}
export interface PluginPomodoroSummary {
  count: number;
  focusMs: number;
}
export interface PluginPomodoroDays {
  fromDay: string;
  toDay: string;
}
export interface PluginPomodoroCue {
  sound: "woodblock" | "chime" | "bell" | "drop" | "tap" | null;
  volume: number;
}
export interface PluginPomodoroAudio {
  cue: PluginPomodoroCue;
  background?: {
    sound: "brook" | "birds" | "autumn" | "tide" | "summer" | "cafe" | "bonfire" | "rain" | null;
    volume: number;
  };
}
export type PluginPomodoroAudioPatch = {
  [K in keyof PluginPomodoroAudio]?: Partial<NonNullable<PluginPomodoroAudio[K]>>;
};
export type PluginPomodoroView = "focus" | "history" | "mini" | "immersive";
export interface PluginPomodoro {
  readonly capabilities: {
    readonly available: boolean;
    readonly backgroundAudio: boolean;
    readonly mini: boolean;
    readonly immersive: boolean;
  };
  readonly timer: {
    get(options?: {
      includePreset?: boolean;
      includeTarget?: boolean;
    }): Promise<PluginPomodoroTimer | null>;
    subscribe(
      listener: (snapshot: PluginPomodoroTimer | null) => void,
      options?: PluginPomodoroSubscriptionOptions
    ): Disposable;
    start(
      preset: PluginPomodoroIdentity<"preset">,
      options?: { target?: PluginPomodoroTarget }
    ): Promise<PluginPomodoroRun>;
    pause(run: PluginPomodoroRun): Promise<PluginPomodoroRun>;
    resume(run: PluginPomodoroRun): Promise<PluginPomodoroRun>;
    skipBreak(run: PluginPomodoroRun): Promise<PluginPomodoroRun | null>;
    advance(run: PluginPomodoroRun): Promise<PluginPomodoroRun>;
    setTarget(
      run: PluginPomodoroRun,
      target: PluginPomodoroTarget | null
    ): Promise<PluginPomodoroRun>;
    stop(run: PluginPomodoroRun): Promise<"saved" | "discarded" | "noFocus" | "cancelled">;
  };
  readonly presets: {
    list(options?: { archived?: boolean }): Promise<PluginPomodoroPresetList>;
    get(id: string): Promise<PluginPomodoroPreset | null>;
    create(input: PluginPomodoroPresetInput): Promise<PluginPomodoroIdentity<"preset">>;
    update(
      preset: PluginPomodoroIdentity<"preset">,
      patch: Partial<PluginPomodoroPresetInput>
    ): Promise<PluginPomodoroIdentity<"preset">>;
    setArchived(
      preset: PluginPomodoroIdentity<"preset">,
      archived: boolean
    ): Promise<PluginPomodoroIdentity<"preset">>;
    reorder(list: PluginPomodoroPresetList): Promise<void>;
    delete(preset: PluginPomodoroIdentity<"preset">): Promise<void>;
  };
  readonly sessions: {
    get(id: string, options?: { includeTarget?: boolean }): Promise<PluginPomodoroSession | null>;
    query(
      filter?: PluginPomodoroFilter & PluginPomodoroPageOptions & { includeTarget?: boolean }
    ): Promise<PluginPomodoroPage<PluginPomodoroSession>>;
    summary(
      filter?: PluginPomodoroFilter & { groupBy?: "day" | "preset" | "hour" }
    ): Promise<PluginPomodoroSummary & { groups?: Record<string, PluginPomodoroSummary> }>;
    updateDuration(
      session: PluginPomodoroIdentity<"session">,
      focusMs: number
    ): Promise<PluginPomodoroIdentity<"session">>;
    delete(session: PluginPomodoroIdentity<"session">): Promise<void>;
    listNotes(
      id: string,
      options?: PluginPomodoroPageOptions
    ): Promise<PluginPomodoroPage<PluginPomodoroNote>>;
    readNote(id: string, noteId: string): Promise<string>;
  };
  readonly stats: {
    today(): Promise<PluginPomodoroSummary>;
    summary(range: PluginPomodoroDays | { all: true }): Promise<PluginPomodoroSummary>;
    daily(range: PluginPomodoroDays): Promise<(PluginPomodoroSummary & { day: string })[]>;
  };
  readonly audio: {
    get(): Promise<PluginPomodoroAudio>;
    subscribe(
      listener: (value: PluginPomodoroAudio) => void,
      options?: PluginPomodoroSubscriptionOptions
    ): Disposable;
    update(patch: PluginPomodoroAudioPatch): Promise<void>;
    previewCue(input: PluginPomodoroCue): Promise<void>;
  };
}

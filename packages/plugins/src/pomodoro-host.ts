import type { Disposable, PluginContext } from "./contract";
import { PluginConflictError, PluginPomodoroError } from "./errors";
import { PluginPermissionError, type PluginPermission } from "./permissions";
import type {
  PluginPomodoro as API,
  PluginPomodoroAudio,
  PluginPomodoroAudioPatch,
  PluginPomodoroDays,
  PluginPomodoroFilter,
  PluginPomodoroIdentity,
  PluginPomodoroRun,
  PluginPomodoroPageOptions,
  PluginPomodoroPreset,
  PluginPomodoroPresetInput,
  PluginPomodoroSession,
  PluginPomodoroSummary,
  PluginPomodoroSubscriptionOptions,
  PluginPomodoroTarget,
  PluginPomodoroTimer,
  PluginPomodoroView,
} from "./pomodoro";
import { observePomodoro } from "./pomodoro-subscription";
import type { PomodoroNotePage } from "@tau/db-schema/pomodoro";

interface Row {
  id: number;
  createTime: number;
  updateTime: number;
}
export interface PomodoroPresetRow extends Row, Required<PluginPomodoroPresetInput> {
  archived: boolean;
}
export interface PomodoroSessionRow extends Row {
  presetId: number;
  status: "running" | "paused" | "completed" | "stopped" | "aborted";
  startTime: number;
  endTime?: number | null;
  expectedMs?: number | null;
  focusMs: number;
  pauseCount: number;
  pauseTotalMs: number;
  pauses: { start: number; end?: number | null }[];
  boundTodoId?: number | null;
  boundEventId?: number | null;
  cycleId?: number | null;
  cycleRound?: number | null;
  cycle?: {
    cycleId: number;
    round: number;
    rounds: number;
    phase: PluginPomodoroTimer["phase"];
    waiting?: { next: PluginPomodoroTimer["phase"] };
  } | null;
}
export type PomodoroTarget =
  | { kind: "todo"; todoId: number; createdAt: number }
  | { kind: "event"; eventId: number; createdAt: number };
export interface PomodoroTimerCheck {
  run: number;
  phaseId: number;
  updated: number;
}
export type PomodoroTimerCommand =
  | { action: "start"; presetId: number; expectedPresetRevision: string; target?: PomodoroTarget }
  | { action: "pause" | "resume" | "skipBreak" | "advance"; check: PomodoroTimerCheck }
  | { action: "stop"; check: PomodoroTimerCheck; discard?: boolean }
  | { action: "setTarget"; check: PomodoroTimerCheck; target: PomodoroTarget | null };
export type PomodoroWrite =
  | { action: "create"; input: PluginPomodoroPresetInput }
  | { action: "update"; id: number; patch: Partial<PluginPomodoroPresetInput>; revision: string }
  | { action: "archive"; id: number; archived: boolean; revision: string }
  | { action: "reorder"; ids: number[]; revision: string }
  | { action: "duration"; id: number; focusMs: number; revision: string }
  | { action: "deletePreset" | "deleteSession"; id: number; revision: string; confirmed?: boolean };
export interface PomodoroHistoryQuery {
  id?: number;
  basis: "start" | "end";
  from?: number;
  to?: number;
  presetId?: number;
  cycleId?: number;
  status?: PluginPomodoroSession["status"];
  target?: PomodoroTarget;
  includeLinkedTodo?: boolean;
  before?: number;
  beforeId?: number;
  limit: number;
}
export interface PomodoroPort {
  active(): Promise<PomodoroSessionRow | null>;
  control(request: PomodoroTimerCommand): Promise<PomodoroSessionRow | null>;
  presets(): Promise<PomodoroPresetRow[]>;
  write(request: PomodoroWrite): Promise<Row | null>;
  history(query: PomodoroHistoryQuery): Promise<PomodoroSessionRow[]>;
  totals(ranges: { from?: number; to?: number }[]): Promise<PluginPomodoroSummary[]>;
  notes(sessionId: number, after: number, limit: number): Promise<PomodoroNotePage>;
  readNote(sessionId: number, noteId: number): Promise<string>;
  target(ref: { todoId?: number; eventId?: number }): Promise<PluginPomodoroTarget | null>;
  audio(): Promise<PluginPomodoroAudio>;
  setAudio(patch: PluginPomodoroAudioPatch, preview: boolean): Promise<void>;
  subscribe(kind: "timer" | "audio", refresh: () => void): Disposable;
  confirm(reason: "discard" | "notes"): Promise<boolean>;
  choose(presets: PomodoroPresetRow[], title?: string): Promise<PomodoroPresetRow | null>;
  open(view: PluginPomodoroView): Promise<void>;
}
export interface PomodoroAdapter {
  capabilities: Omit<API["capabilities"], "available">;
  bind(context: PluginContext): PomodoroPort;
}
type Access = {
  context: PluginContext;
  register(resource: Disposable): Disposable;
  ensure(permissions: readonly PluginPermission[]): Promise<void>;
  declared(permissions: readonly PluginPermission[]): void;
  granted(permission: PluginPermission): Promise<boolean>;
  watchPermissions(notify: () => void): (() => void) | undefined;
};
function invalid(): never {
  throw new Error("番茄专注参数无效");
}
function idOf(id: string) {
  if (typeof id !== "string" || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))
    invalid();
  return Number(id);
}
const identity = (row: Row) => ({
  id: String(row.id),
  revision: `${row.createTime}:${row.updateTime}`,
});
export function pomodoroOrderRevision(rows: PomodoroPresetRow[]) {
  return rows
    .filter(x => !x.archived)
    .map(x => `${x.id}:${identity(x).revision}`)
    .join(",");
}
function reference(
  value: PluginPomodoroIdentity<"preset" | "session">,
  kind: "preset" | "session"
) {
  if (value?.kind !== kind || typeof value.revision !== "string" || !value.revision) invalid();
  return { id: idOf(value.id), revision: value.revision };
}
function preset(row: PomodoroPresetRow): PluginPomodoroPreset {
  const { name, mode, durationMin, rounds, breakMin, longBreakMin, autoAdvance, archived } = row;
  return {
    kind: "preset",
    ...identity(row),
    name,
    mode,
    durationMin,
    rounds,
    breakMin,
    longBreakMin,
    autoAdvance,
    archived,
  };
}
function presetInput(input: Partial<PluginPomodoroPresetInput>, create: boolean) {
  const { name, mode, durationMin, rounds, breakMin, longBreakMin, autoAdvance } = input;
  if ((create || name !== undefined) && (typeof name !== "string" || !name.trim())) invalid();
  if ((create || mode !== undefined) && mode !== "countup" && mode !== "countdown") invalid();
  for (const [value, min, max] of [
    [durationMin, 1, Math.floor(Number.MAX_SAFE_INTEGER / 60000)],
    [rounds, 1, 12],
    [breakMin, 1, 120],
    [longBreakMin, 0, 120],
  ] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < min || value > max))
      invalid();
  }
  if (autoAdvance !== undefined && typeof autoAdvance !== "boolean") invalid();
  const patch = {
    name: name?.trim(),
    mode,
    durationMin,
    rounds,
    breakMin,
    longBreakMin,
    autoAdvance,
  };
  if (Object.values(patch).every(v => v === undefined)) invalid();
  return patch;
}
function run(row: PomodoroSessionRow | null) {
  if (!row) throw new PluginConflictError();
  return { runId: String(row.createTime), revision: `${row.id}:${row.updateTime}` };
}
function check(guard: PluginPomodoroRun): PomodoroTimerCheck {
  if (!guard || typeof guard.revision !== "string") invalid();
  const [phase, updated, ...extra] = guard.revision.split(":");
  if (extra.length) invalid();
  return { run: idOf(guard.runId), phaseId: idOf(phase), updated: idOf(updated) };
}
function timerSnapshot(row: PomodoroSessionRow): PluginPomodoroTimer {
  const sampledAt = Date.now();
  const { cycle, expectedMs } = row;
  const state = cycle?.waiting ? "waiting" : row.status === "paused" ? "paused" : "running";
  const last = row.pauses.at(-1);
  const paused =
    state === "paused" && last && last.end == null ? Math.max(0, sampledAt - last.start) : 0;
  const elapsed = Math.max(0, sampledAt - row.startTime - row.pauseTotalMs - paused);
  const elapsedMs = expectedMs
    ? state === "waiting"
      ? expectedMs
      : Math.min(expectedMs, elapsed)
    : elapsed;
  const remainingMs = expectedMs ? expectedMs - elapsedMs : null;
  return {
    ...run(row),
    sampledAt,
    mode: expectedMs ? "countdown" : "countup",
    state,
    phase: cycle?.phase ?? "focus",
    round: cycle?.round ?? 1,
    rounds: cycle?.rounds ?? 1,
    nextPhase: cycle?.waiting?.next,
    elapsedMs,
    remainingMs,
    endsAt:
      state === "running" && expectedMs ? row.startTime + row.pauseTotalMs + expectedMs : null,
  };
}
function session(row: PomodoroSessionRow): PluginPomodoroSession {
  const { status, startTime, endTime, focusMs, pauseTotalMs, pauseCount } = row;
  if (status === "running" || status === "paused" || endTime == null)
    throw new Error("专注记录尚未结束");
  return {
    kind: "session",
    ...identity(row),
    presetId: String(row.presetId),
    status,
    startTime,
    endTime,
    expectedMs: row.expectedMs ?? undefined,
    focusMs,
    pauseTotalMs,
    pauseCount,
    pauses: row.pauses.map(({ start, end }) => {
      if (end == null) throw new Error("专注暂停区间无效");
      return { start, end };
    }),
    cycleId: row.cycleId == null ? undefined : String(row.cycleId),
    cycleRound: row.cycleRound ?? undefined,
  };
}
function dayKey(date: Date) {
  return [
    String(date.getFullYear()).padStart(4, "0"),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}
function days(range: PluginPomodoroDays) {
  function parse(day: string) {
    if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) invalid();
    const date = new Date(day + "T00:00:00");
    if (dayKey(date) !== day) invalid();
    return date;
  }
  const from = parse(range.fromDay),
    to = parse(range.toDay);
  if (from >= to) invalid();
  return { from: from.getTime(), to: to.getTime() };
}
function pageSize(options: PluginPomodoroPageOptions) {
  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) invalid();
  return limit;
}
async function resolveTarget(context: PluginContext, ref: PluginPomodoroTarget) {
  if (!ref || typeof ref.id !== "string" || !["todo", "event"].includes(ref.kind)) invalid();
  const match = (ref.kind === "todo" ? /^todo:(\d+):(\d+)$/ : /^(\d+):(\d+)$/).exec(ref.id);
  if (!match || !Number.isSafeInteger(+match[2])) invalid();
  const id = idOf(match[1]),
    createdAt = Number(match[2]);
  const [result] = await context.app.describe([{ kind: ref.kind, id: ref.id }]);
  if (result?.status !== "ok") throw new Error("专注目标不可用");
  const target: PomodoroTarget =
    ref.kind === "todo"
      ? { kind: "todo", todoId: id, createdAt }
      : { kind: "event", eventId: id, createdAt };
  return { target, title: result.title };
}
export async function runPomodoroAction(
  adapter: PomodoroAdapter | undefined,
  ctx: PluginContext,
  request:
    | { action: "pomodoro.start"; target?: PluginPomodoroTarget }
    | { action: "pomodoro.open"; view: PluginPomodoroView }
) {
  if (!adapter) throw new PluginPomodoroError("unsupported", "当前宿主不支持番茄专注");
  if (!globalThis.navigator?.userActivation?.isActive)
    throw new PluginPomodoroError("userActionRequired", "请通过点击或按键打开番茄专注");
  const port = adapter.bind(ctx);
  if (request.action === "pomodoro.open") {
    if (
      (request.view === "mini" || request.view === "immersive") &&
      !adapter.capabilities[request.view]
    )
      throw new PluginPomodoroError("unsupported", "当前平台不支持独立窗口");
    return port.open(request.view);
  }
  const ref = request.target;
  const selection = ref ? await resolveTarget(ctx, ref) : undefined;
  const selected = await port.choose(
    (await port.presets()).filter(p => !p.archived),
    selection?.title
  );
  if (!selected) return;
  const target = ref ? (await resolveTarget(ctx, ref)).target : undefined;
  ctx.signal.throwIfAborted();
  if (await port.active()) return port.open("focus");
  await port.control({
    action: "start",
    presetId: selected.id,
    expectedPresetRevision: identity(selected).revision,
    target,
  });
}
function audioPatch(input: PluginPomodoroAudioPatch, supported: boolean): PluginPomodoroAudioPatch {
  const { cue, background } = input;
  if (!cue && !background) invalid();
  if (background && !supported)
    throw new PluginPomodoroError("unsupported", "当前平台不支持专注背景音");
  for (const part of [cue, background]) {
    if (!part) continue;
    if (part.volume === undefined && part.sound === undefined) invalid();
    if (
      part.volume !== undefined &&
      (!Number.isInteger(part.volume) || part.volume < 0 || part.volume > 100)
    )
      invalid();
  }
  if (cue?.sound != null && !["woodblock", "chime", "bell", "drop", "tap"].includes(cue.sound))
    invalid();
  if (
    background?.sound != null &&
    !["brook", "birds", "autumn", "tide", "summer", "cafe", "bonfire", "rain"].includes(
      background.sound
    )
  )
    invalid();
  return {
    cue: cue ? { sound: cue.sound, volume: cue.volume } : undefined,
    background: background ? { sound: background.sound, volume: background.volume } : undefined,
  };
}

export function createPomodoroContext(adapter: PomodoroAdapter | undefined, access: Access): API {
  const { context } = access;
  const capabilities = Object.freeze({
    available: adapter !== undefined,
    backgroundAudio: adapter?.capabilities.backgroundAudio ?? false,
    mini: adapter?.capabilities.mini ?? false,
    immersive: adapter?.capabilities.immersive ?? false,
  });
  let bound: PomodoroPort | undefined;
  function port() {
    context.signal.throwIfAborted();
    if (!adapter) throw new PluginPomodoroError("unsupported", "当前宿主不支持番茄专注");
    return (bound ??= adapter.bind(context));
  }
  async function recheck(permissions: readonly PluginPermission[]) {
    for (const key of permissions)
      if (!(await access.granted(key))) throw new PluginPermissionError(key, "denied");
    context.signal.throwIfAborted();
  }
  function method<A extends unknown[], R>(
    permission: PluginPermission | PluginPermission[],
    fn: (...args: A) => Promise<R>
  ) {
    const keys = typeof permission === "string" ? [permission] : permission;
    const writes = keys.some(key => key.endsWith(":write") || key.endsWith(":delete"));
    return async (...args: A) => {
      const snapshot = structuredClone(args);
      await access.ensure(keys);
      try {
        const result = await fn(...snapshot);
        // 写入回执不含业务对象。返回身份前仍需复核，不能将已提交的操作报告为授权失败。
        if (writes && (result == null || typeof result === "string")) return result;
        try {
          await recheck(keys);
        } catch (error) {
          if (writes && !context.signal.aborted)
            throw new PluginPomodoroError(
              "committed",
              "操作已生效，无法返回最新身份，请刷新后再操作"
            );
          throw error;
        }
        return structuredClone(result);
      } catch (error) {
        if (
          /POMODORO_(CONFLICT|SESSION_CHANGED|PRESET_NOT_FOUND|PRESET_ARCHIVED)/.test(String(error))
        )
          throw new PluginConflictError();
        const reason = String(error);
        if (reason.includes("POMODORO_ACTIVE_EXISTS"))
          throw new PluginPomodoroError("alreadyRunning", "已有进行中的专注");
        if (/POMODORO_(INVALID_PHASE|NOT_RUNNING|NOT_PAUSED|NOT_IN_BREAK|NOT_WAITING)/.test(reason))
          throw new PluginPomodoroError("invalidPhase", "当前阶段不能执行此操作");
        if (/POMODORO_(SAVE_FAILED|STOP_FAILED|CALENDAR_FAILED)/.test(reason))
          throw new PluginPomodoroError("saveFailed", "专注未能保存，请刷新后重试");
        throw error;
      }
    };
  }
  function subscribe<T>(
    kind: "timer" | "audio",
    load: () => Promise<T>,
    listener: (value: T) => void,
    options?: PluginPomodoroSubscriptionOptions
  ) {
    const permission = `pomodoro-${kind}:read` as const;
    access.declared([permission]);
    if (typeof listener !== "function") invalid();
    return access.register(
      observePomodoro(
        {
          context,
          permission,
          watchPermissions: access.watchPermissions,
          watch: notify => port().subscribe(kind, notify),
          load,
        },
        listener,
        options
      )
    );
  }
  async function attachTarget(
    row: PomodoroSessionRow,
    value: PluginPomodoroTimer | PluginPomodoroSession
  ) {
    if (!row.boundTodoId && !row.boundEventId) return;
    const target = await port().target({
      todoId: row.boundTodoId ?? undefined,
      eventId: row.boundEventId ?? undefined,
    });
    if (target && (await context.app.describe([target]))[0]?.status === "ok") value.target = target;
    else if (row.boundTodoId && row.boundEventId) {
      const todo = await port().target({ todoId: row.boundTodoId });
      if (todo && (await context.app.describe([todo]))[0]?.status === "ok") value.target = todo;
    }
  }
  async function active(options?: { includePreset?: boolean; includeTarget?: boolean }) {
    if (options?.includePreset) await access.ensure(["pomodoro-presets:read"]);
    const row = await port().active();
    if (!row) return null;
    const value = timerSnapshot(row);
    if (options?.includeTarget) await attachTarget(row, value);
    if (options?.includePreset) {
      const found = (await port().presets()).find(p => p.id === row.presetId);
      if (found) value.preset = preset(found);
      await recheck(["pomodoro-presets:read"]);
    }
    return value;
  }
  const timerWrite = "pomodoro-timer:write";
  const control = (action: "pause" | "resume" | "advance") =>
    method(timerWrite, async (guard: PluginPomodoroRun) =>
      run(await port().control({ action, check: check(guard) }))
    );
  const timer: API["timer"] = {
    get: method("pomodoro-timer:read", active),
    subscribe: (listener, options) => subscribe("timer", () => active(), listener, options),
    start: method([timerWrite, "pomodoro-presets:read"], async (selected, { target } = {}) => {
      const { id, revision } = reference(selected, "preset");
      const binding =
        target === undefined ? undefined : (await resolveTarget(context, target)).target;
      await recheck([timerWrite, "pomodoro-presets:read"]);
      return run(
        await port().control({
          action: "start",
          presetId: id,
          expectedPresetRevision: revision,
          target: binding,
        })
      );
    }),
    pause: control("pause"),
    resume: control("resume"),
    advance: control("advance"),
    skipBreak: method(timerWrite, async guard => {
      const row = await port().control({ action: "skipBreak", check: check(guard) });
      return row ? run(row) : null;
    }),
    setTarget: method(timerWrite, async (guard, ref) => {
      const target = ref === null ? null : (await resolveTarget(context, ref)).target;
      await recheck([timerWrite]);
      return run(await port().control({ action: "setTarget", check: check(guard), target }));
    }),
    stop: method(timerWrite, async guard => {
      const expected = check(guard);
      const row = await port().active();
      if (!row || run(row).runId !== guard.runId || run(row).revision !== guard.revision)
        throw new PluginConflictError();
      const state = timerSnapshot(row);
      const focus = state.phase === "focus" && state.state !== "waiting";
      const discard = focus && state.elapsedMs < 300000;
      if (discard && !(await port().confirm("discard"))) return "cancelled" as const;
      await recheck([timerWrite]);
      const saved = await port().control({ action: "stop", check: expected, discard });
      return saved ? ("saved" as const) : focus ? ("discarded" as const) : ("noFocus" as const);
    }),
  };
  async function mutate<Kind extends "preset" | "session">(kind: Kind, request: PomodoroWrite) {
    const result = await port().write(request);
    if (!result) throw new PluginConflictError();
    return { kind, ...identity(result) };
  }
  const presets: API["presets"] = {
    list: method("pomodoro-presets:read", async options => {
      const rows = await port().presets();
      return {
        items: rows
          .filter(row => options?.archived === undefined || row.archived === options.archived)
          .map(preset),
        revision: pomodoroOrderRevision(rows),
      };
    }),
    get: method("pomodoro-presets:read", async id => {
      const key = idOf(id);
      const found = (await port().presets()).find(row => row.id === key);
      return found ? preset(found) : null;
    }),
    create: method("pomodoro-presets:write", async input => {
      const patch = presetInput(input, true);
      if (!patch.name || !patch.mode) invalid();
      return mutate("preset", {
        action: "create",
        input: { ...patch, name: patch.name, mode: patch.mode },
      });
    }),
    update: method("pomodoro-presets:write", async (selected, patch) =>
      mutate("preset", {
        action: "update",
        ...reference(selected, "preset"),
        patch: presetInput(patch, false),
      })
    ),
    setArchived: method("pomodoro-presets:write", async (selected, archived) => {
      if (typeof archived !== "boolean") invalid();
      return mutate("preset", { action: "archive", ...reference(selected, "preset"), archived });
    }),
    reorder: method("pomodoro-presets:write", async ({ items, revision }) => {
      if (!Array.isArray(items) || typeof revision !== "string") invalid();
      await port().write({
        action: "reorder",
        ids: items.map(item => reference(item, "preset").id),
        revision,
      });
    }),
    delete: method("pomodoro-presets:delete", async selected => {
      await port().write({ action: "deletePreset", ...reference(selected, "preset") });
    }),
  };
  async function filter(input: PluginPomodoroFilter): Promise<PomodoroHistoryQuery> {
    const { basis = "end", from, to, presetId, cycleId, status, target } = input;
    if (basis !== "end" && basis !== "start") invalid();
    if (status !== undefined && !["completed", "stopped", "aborted"].includes(status)) invalid();
    if (
      [from, to].some(t => t !== undefined && !Number.isSafeInteger(t)) ||
      (from !== undefined && to !== undefined && from >= to)
    )
      invalid();
    return {
      basis,
      from,
      to,
      status,
      presetId: presetId === undefined ? undefined : idOf(presetId),
      cycleId: cycleId === undefined ? undefined : idOf(cycleId),
      target: target === undefined ? undefined : (await resolveTarget(context, target)).target,
      limit: 100,
    };
  }
  function before(query: PomodoroHistoryQuery, row: PomodoroSessionRow) {
    query.before = query.basis === "start" ? row.startTime : (row.endTime ?? undefined);
    query.beforeId = row.id;
  }
  function cursorScope(key: unknown) {
    return JSON.stringify([context.workspaceId, context.pluginId, key]);
  }
  function cursor(value: string, scope: string) {
    if (typeof value !== "string" || value.length > 16384) invalid();
    const [binding, time, id] = JSON.parse(value);
    if (binding !== scope || !Number.isSafeInteger(time) || !Number.isSafeInteger(id)) invalid();
    return { before: time, beforeId: id };
  }
  const sessions: API["sessions"] = {
    get: method("pomodoro-sessions:read", async (id, options) => {
      const [row] = await port().history({ id: idOf(id), limit: 1, basis: "end" });
      if (!row) return null;
      const result = session(row);
      if (options?.includeTarget) await attachTarget(row, result);
      return result;
    }),
    query: method("pomodoro-sessions:read", async (options = {}) => {
      const query = await filter(options);
      const scope = cursorScope([query, Boolean(options.includeTarget)]);
      if (options.cursor !== undefined) Object.assign(query, cursor(options.cursor, scope));
      const limit = pageSize(options);
      const rows = await port().history({ ...query, limit: limit + 1 });
      const items = rows.slice(0, limit).map(session);
      if (options.includeTarget)
        for (const [i, value] of items.entries()) await attachTarget(rows[i], value);
      if (rows.length <= limit) return { items };
      before(query, rows[limit - 1]);
      return { items, nextCursor: JSON.stringify([scope, query.before, query.beforeId]) };
    }),
    summary: method("pomodoro-sessions:read", async (options = {}) => {
      const query = await filter(options);
      query.includeLinkedTodo =
        query.target?.kind === "event" && (await access.granted("todos:read"));
      const total: PluginPomodoroSummary = { count: 0, focusMs: 0 };
      const groups: Record<string, PluginPomodoroSummary> = {};
      const { groupBy } = options;
      if (groupBy !== undefined && !["day", "preset", "hour"].includes(groupBy)) invalid();
      for (;;) {
        await recheck(["pomodoro-sessions:read"]);
        const rows = await port().history(query);
        for (const row of rows) {
          total.count++;
          total.focusMs += row.focusMs;
          if (!groupBy) continue;
          const date = new Date(
            query.basis === "start" ? row.startTime : (row.endTime ?? row.startTime)
          );
          const key =
            groupBy === "day"
              ? dayKey(date)
              : groupBy === "hour"
                ? String(date.getHours())
                : String(row.presetId);
          const group = (groups[key] ??= { count: 0, focusMs: 0 });
          group.count++;
          group.focusMs += row.focusMs;
        }
        if (rows.length < query.limit) break;
        before(query, rows[rows.length - 1]);
      }
      if (query.includeLinkedTodo) await recheck(["todos:read"]);
      if (options.target) await resolveTarget(context, options.target);
      return groupBy ? { ...total, groups } : total;
    }),
    updateDuration: method("pomodoro-sessions:write", async (record, focusMs) => {
      if (!Number.isSafeInteger(focusMs) || focusMs < 0) invalid();
      return mutate("session", { action: "duration", ...reference(record, "session"), focusMs });
    }),
    delete: method("pomodoro-sessions:delete", async record => {
      const request = { action: "deleteSession" as const, ...reference(record, "session") };
      try {
        await port().write(request);
      } catch (error) {
        if (!String(error).includes("POMODORO_CONFIRM_NOTES")) throw error;
        if (!(await port().confirm("notes")))
          throw new PluginPomodoroError("cancelled", "已取消删除");
        await recheck(["pomodoro-sessions:delete"]);
        await port().write({ ...request, confirmed: true });
      }
    }),
    listNotes: method(["pomodoro-sessions:read", "calendar:read"], async (id, options = {}) => {
      const scope = cursorScope(["notes", id]);
      const after = options.cursor === undefined ? 0 : cursor(options.cursor, scope).beforeId;
      const page = await port().notes(idOf(id), after, pageSize(options));
      return {
        items: page.items.map(({ eventId, startDate, startTime, endTime, hidden }) => ({
          id: String(eventId),
          startDate,
          startTime,
          endTime,
          hidden,
        })),
        nextCursor: page.nextAfter == null ? undefined : JSON.stringify([scope, 0, page.nextAfter]),
      };
    }),
    readNote: method(["pomodoro-sessions:read", "calendar:read"], async (id, noteId) =>
      port().readNote(idOf(id), idOf(noteId))
    ),
  };
  const stats: API["stats"] = {
    today: method("pomodoro-stats:read", async () => {
      const date = new Date();
      const from = date.setHours(0, 0, 0, 0);
      date.setDate(date.getDate() + 1);
      const to = date.setHours(0, 0, 0, 0);
      return (await port().totals([{ from, to }]))[0];
    }),
    summary: method(
      "pomodoro-stats:read",
      async range =>
        (
          await port().totals([
            "all" in range && range.all === true ? {} : days(range as PluginPomodoroDays),
          ])
        )[0]
    ),
    daily: method("pomodoro-stats:read", async range => {
      const { from, to } = days(range);
      const dates = [];
      for (const date = new Date(from); date.getTime() < to;) {
        const start = date.getTime();
        const day = dayKey(date);
        date.setDate(date.getDate() + 1);
        date.setHours(0, 0, 0, 0);
        dates.push({ day, from: start, to: date.getTime() });
        if (dates.length > 366) throw new Error("请分年读取每日统计");
      }
      const totals = await port().totals(dates);
      return dates.map(({ day }, i) => ({ day, ...totals[i] }));
    }),
  };
  const audio: API["audio"] = {
    get: method("pomodoro-audio:read", () => port().audio()),
    subscribe: (listener, options) => subscribe("audio", () => port().audio(), listener, options),
    update: method("pomodoro-audio:write", async patch =>
      port().setAudio(audioPatch(patch, capabilities.backgroundAudio), false)
    ),
    previewCue: method("pomodoro-audio:write", async cue => {
      if (!cue || cue.sound === undefined || cue.volume === undefined) invalid();
      if (!globalThis.navigator?.userActivation?.isActive)
        throw new PluginPomodoroError("userActionRequired", "请点击试听");
      return port().setAudio(audioPatch({ cue }, false), true);
    }),
  };
  return Object.freeze({
    capabilities,
    timer: Object.freeze(timer),
    presets: Object.freeze(presets),
    sessions: Object.freeze(sessions),
    stats: Object.freeze(stats),
    audio: Object.freeze(audio),
  });
}

type Prompt = {
  reason: "discard" | "notes" | "choose";
  title?: string;
  presets: PomodoroPresetRow[];
  finish(value: boolean | PomodoroPresetRow): void;
};
export function createPomodoroPrompts() {
  let current: Prompt | null = null;
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach(notify => notify());
  function request(
    signal: AbortSignal,
    reason: Prompt["reason"],
    presets: PomodoroPresetRow[] = [],
    title?: string
  ) {
    signal.throwIfAborted();
    if (globalThis.document?.visibilityState === "hidden" || !globalThis.document?.hasFocus())
      throw new PluginPomodoroError("userActionRequired", "请在应用前台确认操作");
    if (current) throw new Error("请先完成当前专注操作");
    return new Promise<boolean | PomodoroPresetRow>(resolve => {
      const abort = () => finish(false);
      const finish: Prompt["finish"] = value => {
        if (current?.finish !== finish) return;
        signal.removeEventListener("abort", abort);
        current = null;
        emit();
        resolve(value);
      };
      current = { presets, title, reason, finish };
      signal.addEventListener("abort", abort, { once: true });
      emit();
    });
  }
  return {
    get: () => current,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    bind(signal: AbortSignal): Pick<PomodoroPort, "choose" | "confirm"> {
      return {
        choose: async (presets, title) => {
          const value = await request(signal, "choose", presets, title);
          return typeof value === "boolean" ? null : value;
        },
        confirm: async reason => (await request(signal, reason)) === true,
      };
    },
  };
}

import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import schema from "@tau/db-schema/schema/main.sql?raw";
import {
  RpcMessageType,
  type RpcRequestMessage,
  type RpcResponseMessage,
  type PluginPomodoroRequest,
} from "@/types";
import pomodoro from "../pomodoro";

const workspace = vi.hoisted(() => ({ db: undefined as Database.Database | undefined }));
vi.mock("electron", () => ({
  app: { getPath: () => "/tmp" },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
vi.mock("../video-note-index-queue");
vi.mock("../database", () => ({
  default: {
    getCurrentDatabase: () => workspace.db,
    commandConnection: () => ({ connectionId: "active" }),
    onDatabaseChange: vi.fn(),
  },
}));
vi.mock("../../windows", () => ({ routeNotification: vi.fn(), dismissNotification: vi.fn() }));
vi.mock("../../windows/pomodoro-audio", () => ({
  setPomodoroAudioState: vi.fn(),
  playPomodoroCue: vi.fn(),
}));
vi.mock("../../services/pomodoro-cue-preferences", () => ({
  loadPomodoroCue: async () => undefined,
  pomodoroCue: () => ({ sound: null, volume: 0 }),
}));

it("用户从内置入口开始后插件可暂停，下一阶段拒绝旧的结束请求，保存失败时仍能重试", async () => {
  const db = (workspace.db = new Database(":memory:"));
  vi.useFakeTimers();
  try {
    db.exec(schema);
    db.exec(
      "INSERT INTO pomodoro_presets(id,name,mode,duration_min,rounds,create_time,update_time)VALUES(1,'focus','countdown',5,2,1,1)"
    );
    const commands = new Map<string, (message: RpcRequestMessage) => Promise<RpcResponseMessage>>();
    await pomodoro.init({
      addMessageHandler: (name, handle) => {
        commands.set(name, handle);
      },
      sendNotification: vi.fn(),
    });
    const start = commands.get("pomodoro:start-session");
    if (!start) throw new Error("缺少内置专注入口");
    const initialized = await start({
      type: RpcMessageType.Request,
      id: "start",
      method: "pomodoro:start-session",
      params: JSON.parse('{"presetId":1}'),
    });
    expect(initialized.error).toBeNull();
    const invoke = (request: PluginPomodoroRequest["request"]) =>
      pomodoro.pluginCommand(db, {
        connectionId: "active",
        databaseName: db.name,
        pluginId: "test.pomodoro",
        request,
      });
    const guard = () => {
      const current = invoke({ action: "active" });
      if (
        !current ||
        typeof current !== "object" ||
        !("status" in current) ||
        !("createTime" in current) ||
        !("updateTime" in current) ||
        !("id" in current)
      )
        throw new Error("没有活动会话");
      return {
        run: Number(current.createTime),
        phaseId: Number(current.id),
        updated: Number(current.updateTime),
      };
    };
    const initial = guard();
    expect(invoke({ action: "pause", check: initial })).toMatchObject({ status: "paused" });
    expect(() => invoke({ action: "stop", check: initial })).toThrow("POMODORO_CONFLICT");
    invoke({ action: "resume", check: guard() });
    const focus = guard();
    await vi.advanceTimersByTimeAsync(300000);
    expect(invoke({ action: "active" })).toMatchObject({ cycle: { phase: "break", round: 1 } });
    expect(() => invoke({ action: "stop", check: focus })).toThrow("POMODORO_CONFLICT");
    invoke({ action: "skipBreak", check: guard() });
    const second = guard();
    db.exec(
      "CREATE TRIGGER refuse_save BEFORE INSERT ON pomodoro_sessions BEGIN SELECT RAISE(ABORT,'rollback');END"
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await vi.advanceTimersByTimeAsync(300000);
    log.mockRestore();
    expect(guard()).toEqual(second);
    db.exec("DROP TRIGGER refuse_save");
    await invoke({ action: "stop", check: second });
    expect(invoke({ action: "active" })).toBeNull();
    expect(
      db.prepare("SELECT cycle_round,focus_ms FROM pomodoro_sessions ORDER BY start_time").all()
    ).toEqual([
      { cycle_round: 1, focus_ms: 300000 },
      { cycle_round: 2, focus_ms: 300000 },
    ]);
    // 系统休眠跨过专注与休息阶段，结束时间和第二轮起点不能漂到唤醒时刻。
    await invoke({ action: "start", presetId: 1, expectedPresetRevision: "1:1" });
    const first = guard();
    vi.setSystemTime(first.run + 11 * 60000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(invoke({ action: "active" })).toMatchObject({
      startTime: first.run + 10 * 60000,
      cycle: { phase: "focus", round: 2 },
    });
    expect(
      db.prepare("SELECT end_time FROM pomodoro_sessions WHERE start_time=?").pluck().get(first.run)
    ).toBe(first.run + 300000);
    await invoke({ action: "stop", check: guard(), discard: true });
  } finally {
    vi.useRealTimers();
    db.close();
    workspace.db = undefined;
  }
});

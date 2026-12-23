// @vitest-environment node
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { PerfDiagnostics } from "../perf-diagnostics";
import { PerfIncidentStore } from "../perf-incident-store";
import { selectPerfIncidents } from "../perf-incident-selection";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "tau-perf-"));
});
afterEach(() => rm(directory, { recursive: true, force: true }));

function incident() {
  const recorder = new PerfDiagnostics("previous");
  recorder.record({ t: Date.now(), kind: "longtask", ms: 600 }, { pid: 1, type: "renderer" });
  return recorder.snapshot().incidents[0];
}

// 白屏后重启，启动卡顿和旧的超长任务曾挤掉退出前的堆样本。
it.each(["oom", "crashed"] as const)(
  "渲染进程 %s 后重启仍能定位对应窗口的最后一次采样",
  async reason => {
    const store = new PerfIncidentStore(directory);
    let now = 1000;
    const recorder = new PerfDiagnostics("previous", {
      now: () => now,
      onIncident: row => void store.save(row),
    });
    const source = { pid: 17, type: "renderer", webContentsId: 1 };
    recorder.record({ t: now, kind: "longtask", ms: 600 }, source);
    recorder.record(
      {
        t: now - 200,
        kind: "heap",
        label: "chat.settle-start",
        values: { usedMB: 3575, limitMB: 4096, messageCount: 1670 },
      },
      source
    );
    recorder.record(
      { t: now, kind: "heap", values: { usedMB: 40 } },
      { ...source, webContentsId: 2 }
    );
    now += 1500;
    recorder.recordRendererExit(source, reason, -1);
    await store.flush();
    const other = incident();
    await store.save({ ...other, reasons: [{ reason: "exception", pid: 2, count: 1 }] });
    const current = { ...other, sessionId: "restart" };
    const report = await store.readRecent("restart", undefined, [
      current,
      {
        ...current,
        id: "startup",
        startedAt: current.startedAt - 1,
        reasons: [{ reason: "window-unresponsive", pid: 3, count: 1 }],
      },
    ]);
    const crash = report.incidents.find(row => row.reasons.some(item => item.pid === source.pid));
    expect(crash?.events).toContainEqual(expect.objectContaining({ label: "chat.settle-start" }));
    expect(report.index.find(row => row.id === crash?.id)?.rendererExit).toMatchObject({
      reason: `renderer-${reason}`,
      pid: 17,
      exitCode: -1,
      sampleAgeMs: 1700,
      usedMB: 3575,
      limitMB: 4096,
      messageCount: 1670,
    });
  }
);

it("触发即落盘，重启后未完成片段被标为中断，完成后原子替换同一文件", async () => {
  const store = new PerfIncidentStore(directory);
  const value = incident();
  value.cpu = {
    buildId: "previous-build",
    pid: 1,
    type: "renderer",
    status: "recording",
    startedAt: value.startedAt,
    intervalUs: 10_000,
    durationMs: 5000,
  };
  await store.save(value);
  const interrupted = (await store.readRecent("new-session")).incidents[0];
  expect(interrupted.status).toBe("interrupted");
  expect(interrupted.cpu?.status).toBe("interrupted");
  expect(interrupted.cpu?.buildId).toBe("previous-build");
  value.status = "complete";
  value.cpu.status = "complete";
  await store.save(value);
  expect((await store.readRecent("new-session")).incidents[0].status).toBe("complete");
  expect((await readdir(directory)).filter(name => name.endsWith(".json.gz"))).toHaveLength(1);
  expect((await readdir(directory)).some(name => name.endsWith(".tmp"))).toBe(false);
});

it("轮转只处理诊断文件，坏片段与超出反馈预算的片段明确计入省略数", async () => {
  const store = new PerfIncidentStore(directory, { maxFiles: 1 });
  await writeFile(path.join(directory, "keep.txt"), "不可删除");
  const first = incident();
  await store.save(first);
  await store.save({ ...first, id: `${first.id}-second` });
  expect(await readdir(directory)).toContain("keep.txt");
  expect((await store.readRecent("new-session")).incidents).toHaveLength(1);
  expect(await store.readRecent("new-session", 1)).toMatchObject({ incidents: [], omitted: 1 });
  await writeFile(path.join(directory, "incident-broken.json.gz"), "broken");
  expect((await store.readRecent("new-session")).omitted).toBe(1);
});

it("最近片段均未采到调用栈时，反馈仍保留较早的有效证据及被省略片段目录", async () => {
  const store = new PerfIncidentStore(directory);
  const first = incident();
  first.cpu = {
    buildId: "build",
    pid: 1,
    type: "renderer",
    status: "complete",
    startedAt: first.startedAt,
    intervalUs: 10000,
    durationMs: 5000,
    profile: { nodes: [], startTime: 0, endTime: 5000, samples: [], timeDeltas: [] },
  };
  await store.save(first);
  await store.save({
    ...first,
    id: `${first.id}-graphics`,
    startedAt: first.startedAt + 1,
    cpu: undefined,
    graphics: {
      status: "complete",
      startedAt: first.startedAt,
      stages: [{ name: "RasterTask", pid: 1, threadId: 2, count: 1, totalMs: 10, maxMs: 10 }],
    },
  });
  for (let i = 1; i <= 4; i++)
    await store.save({
      ...first,
      id: `${first.id}-${i}`,
      startedAt: first.startedAt + i + 1,
      cpu: undefined,
    });
  const result = await store.readRecent("previous");
  expect(result.incidents.some(row => row.id === first.id && row.cpu?.profile)).toBe(true);
  expect(result.incidents.some(row => row.id === `${first.id}-4`)).toBe(true);
  expect(
    result.incidents.some(row => row.id === `${first.id}-graphics` && row.graphics?.stages?.length)
  ).toBe(true);
  expect(result.index.filter(row => !row.included).map(row => row.id)).toHaveLength(result.omitted);
  expect(result.index.some(row => row.id === first.id && row.hasCpuProfile && row.included)).toBe(
    true
  );
});

it("同一片段的密集更新合并写盘，最终状态不会被较早状态覆盖", async () => {
  const store = new PerfIncidentStore(directory);
  const value = incident();
  const writes = Array.from({ length: 12 }, (_, index) =>
    store.save({ ...value, status: index === 11 ? "complete" : "recording" })
  );
  await Promise.all(writes);
  expect(store.failures).toBe(0);
  expect((await store.readRecent("previous")).incidents[0].status).toBe("complete");
});

it("当前最新现场与历史无响应、异常一起导出，重复启动不挤掉全部历史证据", async () => {
  // 事故反馈曾只带回三次重启的短卡顿，较早的严重现场仅剩目录。
  const store = new PerfIncidentStore(directory);
  const first = incident();
  const unresponsive = {
    ...first,
    id: `${first.id}-unresponsive`,
    reasons: [{ reason: "window-unresponsive", pid: 1, count: 1 }],
  };
  const exception = {
    ...first,
    id: `${first.id}-exception`,
    startedAt: first.startedAt + 1,
    reasons: [{ reason: "exception", pid: 1, count: 1 }],
  };
  const blocked = {
    ...first,
    id: `${first.id}-blocked`,
    startedAt: first.startedAt + 2,
    events: [{ ...first.events[0], receivedAt: first.startedAt + 2, ms: 9000 }],
  };
  for (const value of [unresponsive, exception, blocked]) await store.save(value);
  for (let i = 0; i < 4; i++)
    await store.save({
      ...first,
      sessionId: "current",
      id: `${first.id}-startup-${i}`,
      startedAt: first.startedAt + 100 + i,
      events: [
        { ...first.events[0], t: first.startedAt + 100 + i, receivedAt: first.startedAt + 100 + i },
      ],
      cpu: {
        buildId: "build",
        pid: 1,
        type: "renderer",
        status: "complete",
        startedAt: first.startedAt + 100 + i,
        intervalUs: 10000,
        durationMs: 5000,
        profile: { nodes: [], startTime: 0, endTime: 5000 },
      },
    });

  const result = await store.readRecent("current");
  expect(result.incidents.map(row => row.id)).toEqual(
    expect.arrayContaining([unresponsive.id, exception.id, `${first.id}-startup-3`])
  );
  expect(result.index).toContainEqual(
    expect.objectContaining({ id: blocked.id, maxUiBlockedMs: 9000, included: false })
  );
  expect(result.index).toContainEqual(
    expect.objectContaining({ id: `${first.id}-startup-3`, maxUiBlockedMs: 600, included: true })
  );
});

it("最近的后台推理负载不会挤掉主进程阻塞，即使预算只够一个现场", () => {
  const base = incident();
  const blocked = {
    ...base,
    id: "blocked",
    events: [
      {
        ...base.events[0],
        kind: "event-loop" as const,
        ms: 1549,
        source: { pid: 1, type: "main" },
      },
    ],
  };
  const notification = {
    ...base,
    id: "notification",
    startedAt: base.startedAt + 1,
    events: [{ ...base.events[0], receivedAt: base.startedAt + 1, ms: 1056 }],
  };
  const busy = {
    ...base,
    id: "indexing",
    startedAt: base.startedAt + 2,
    reasons: [{ reason: "sustained-cpu", pid: 2, count: 1 }],
    events: [{ ...base.events[0], kind: "resource" as const, ms: undefined }],
  };
  const selected = selectPerfIncidents(
    [busy, notification, blocked],
    base.sessionId,
    Buffer.byteLength(JSON.stringify(blocked))
  );
  expect(selected.map(row => row.id)).toEqual(["blocked"]);
});

it("严重现场超出反馈字节预算时仍报告省略，并继续选择可容纳的严重现场", async () => {
  const store = new PerfIncidentStore(directory);
  const first = incident();
  const severe = {
    ...first,
    id: `${first.id}-severe`,
    status: "complete" as const,
    reasons: [{ reason: "window-unresponsive", pid: 1, count: 1 }],
  };
  const oversized = {
    ...first,
    id: `${first.id}-large`,
    startedAt: first.startedAt + 1,
    reasons: [{ reason: "exception", pid: 1, count: 1 }],
    events: Array.from({ length: 100 }, () => first.events[0]),
  };
  await store.save(severe);
  await store.save(oversized);
  const budget = Buffer.byteLength(JSON.stringify(severe));
  const selected = selectPerfIncidents([severe, oversized], "current", budget);
  expect(selected.map(row => row.id)).toEqual([severe.id]);
  expect(Buffer.byteLength(JSON.stringify(selected[0]))).toBeLessThanOrEqual(budget);

  const result = await store.readRecent("current", budget);
  expect(result.incidents.map(row => row.id)).toEqual([severe.id]);
  expect(result.omitted).toBe(1);
  expect(result.index).toContainEqual(
    expect.objectContaining({
      id: oversized.id,
      included: false,
      omissionReason: "selection-budget",
    })
  );
});

it("重启后保留最后的短卡顿，有新异常时合并内存现场并给当前严重故障留位", async () => {
  const store = new PerfIncidentStore(directory);
  const first = incident();
  const severe = { ...first, reasons: [{ reason: "exception", pid: 1, count: 1 }] };
  for (let i = 0; i < 3; i++)
    await store.save({ ...severe, id: `history-${i}`, startedAt: first.startedAt + i });
  const latest = { ...first, id: "latest", startedAt: first.startedAt + 3 };
  await store.save(latest);
  expect((await store.readRecent("restart")).incidents.map(row => row.id)).toContain("latest");

  const active = { ...severe, sessionId: "restart", id: "active", startedAt: first.startedAt + 4 };
  await store.save(active);
  const newest = { ...latest, sessionId: "restart", startedAt: first.startedAt + 5 };
  const report = await store.readRecent("restart", undefined, [
    { ...active, status: "complete" },
    newest,
  ]);
  expect(report.incidents.map(row => row.id)).toEqual(["latest", "active", "history-2"]);
  expect(report.incidents[1].status).toBe("complete");
  expect(report.index.filter(row => row.id === "active")).toHaveLength(1);
});

// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { describeMainCrash, recoverCrash } from "../crash-report";
import { encodeReply, validateReply } from "../app-feedback";

const session = {
  sessionId: randomUUID(),
  buildId: randomUUID(),
  pid: 1234,
  appVersion: "0.78.1",
  platform: "win32",
  arch: "x64",
  osVersion: "10.0.26300",
};

// 精简的 MINIDUMP 文件，异常地址无效，故障代码位置只能从异常线程的 RIP 恢复。
function dump(pid: number) {
  const data = Buffer.alloc(800);
  data.write("MDMP");
  data.writeUInt32LE(3, 8);
  data.writeUInt32LE(32, 12);
  data.writeUInt32LE(Math.floor(Date.now() / 1000), 20);
  const directory = [15, 24, 80, 6, 168, 104, 4, 112, 272];
  directory.forEach((word, index) => data.writeUInt32LE(word, 32 + 4 * index));
  data.writeUInt32LE(1, 84);
  data.writeUInt32LE(pid, 88);
  data.writeUInt32LE(0xc0000005, 112);
  data.writeUInt32LE(256, 264);
  data.writeUInt32LE(512, 268);
  data.writeUInt32LE(1, 272);
  data.writeBigUInt64LE(0x140000000n, 276);
  data.writeUInt32LE(0x1000, 284);
  data.writeUInt32LE(400, 296);
  const name = Buffer.from("C:\\private\\Tau.exe", "utf16le");
  data.writeUInt32LE(name.length, 400);
  name.copy(data, 404);
  data.writeBigUInt64LE(0x140000123n, 760);
  return data;
}

it("异常线程定位到模块内偏移，拒绝子进程及截断的流目录", () => {
  const bytes = dump(session.pid);
  expect(describeMainCrash(bytes, session)).toMatchObject({
    module: "Tau.exe",
    offset: "0x123",
    code: "0xc0000005",
  });
  expect(describeMainCrash(dump(4321), session)).toBeUndefined();
  expect(describeMainCrash(bytes.subarray(0, 65), session)).toBeUndefined();
});

it("重启保留未发送的主进程现场，只上传用户选中的原件，发送成功后不再出现", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "tau-crash-test-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, session.sessionId);
  await mkdir(path.join(dir, "reports"), { recursive: true });
  await writeFile(path.join(dir, "session.json"), JSON.stringify(session));
  const bytes = dump(session.pid);
  const file = path.join(dir, "reports", "main.dmp");
  await writeFile(file, bytes);
  await writeFile(path.join(dir, "reports", "child.dmp"), dump(42));
  expect(await recoverCrash(root, session.sessionId)).toBeUndefined();
  const report = await recoverCrash(root, randomUUID());
  if (!report) throw new Error("未找到上次的主进程转储");
  const crashId = report.info.id;
  expect(await report.read("other")).toBeUndefined();
  const crash = await report.read(crashId);
  const input = {
    feedbackId: "a",
    clientRequestId: randomUUID(),
    body: "",
    images: [],
    logs: { app: false, perf: false },
    crashId,
  };
  expect(() => validateReply(input)).not.toThrow();
  const encoded = await encodeReply({
    meta: { body: "", clientRequestId: input.clientRequestId },
    log: null,
    perf: null,
    images: [],
    crash,
  });
  const form = await new Response(encoded.body, {
    headers: { "content-type": encoded.contentType },
  }).formData();
  const part = form.get("crash");
  if (!part || typeof part === "string") throw new Error("回复未包含崩溃附件");
  expect(Buffer.from(await part.arrayBuffer())).toEqual(bytes);
  expect(JSON.parse(String(form.get("meta"))).crash.sessionId).toEqual(session.sessionId);
  const retry = await recoverCrash(root, randomUUID());
  expect(retry?.info.id).toBe(crashId);
  await writeFile(file, dump(5678));
  expect(await report.read(crashId)).toBeUndefined();
  await report.remove();
  expect(await recoverCrash(root, randomUUID())).toBeUndefined();
});

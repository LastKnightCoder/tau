import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

// 每次只在指定边界终止本脚本启动的子进程，父宿主保留浏览器、临时目录和验收样本。
export async function interruptions(dir, edits) {
  for (const [shared, steps] of [
    [true, ["staged", "committed", "installed", "resume"]],
    [false, ["advanced", "resume"]],
  ]) {
    const path = join(dir, shared ? "restart-room" : "restart-library");
    mkdirSync(path);
    let operationId;
    for (const step of steps) {
      const child = fork(import.meta.filename, [], {
        serialization: "advanced",
        timeout: 45000,
        killSignal: "SIGKILL",
      });
      const finished = once(child, "exit");
      let reached = false;
      child.on("message", event => {
        if (event.phase === step && step !== "resume") {
          if (step === "staged") operationId = event.operationId;
          reached = true;
          child.kill("SIGKILL");
        }
      });
      child.send({ path, shared, step, edits, operationId });
      const [code, signal] = await finished;
      if (step === "resume") assert.equal(code, 0);
      else assert.ok(reached && signal === "SIGKILL", "未命中中断点 " + step);
    }
  }
}

async function restart({ path, shared, step, edits, operationId }) {
  const { createHost, inspectBoard, missing } = await import(
    pathToFileURL(join(path, "../node/host.mjs")).href
  );
  const host = await createHost(path, shared, {
    seed: edits.seed,
    restart: step !== "staged" && step !== "advanced",
    boundary(phase, side, id) {
      if (step === "committed" && phase === "staged") {
        assert.ok(operationId);
        assert.equal(id, operationId);
      }
      if (step === "installed" && phase === "staged") throw Error("回执已存在，不应重新提交");
      if (phase === step && side === (step === "installed" ? 1 : 0)) {
        process.send({ phase, operationId: id });
        // 写入下一个持久边界前停在原处，等待父进程强制终止。
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        throw Error("未能中断");
      }
    },
  });
  const [a, b] = host.devices;
  const key = device => device.snapshot().leaseId;
  const open = (device, board = device.boards().find(b => b.primary)) =>
    device.open(crypto.randomUUID(), board.contentId);
  const compare = (device, state) =>
    assert.deepEqual(inspectBoard(device.snapshot().state).pages, inspectBoard(state).pages);
  async function append(device, before, after) {
    const update = missing(before, after);
    assert.ok(update);
    await device.append(key(device), crypto.randomUUID(), update);
    await device.flush();
    compare(device, after);
  }
  try {
    await open(a);
    await open(b);
    if (step === "staged" || step === "advanced") await append(a, edits.seed, edits.written);
    if (step === "resume") {
      if (shared) {
        assert.equal((await b.openRoom(key(b))).requiresRebind, false);
        assert.equal((await a.openRoom(key(a))).reason, "epoch");
        await a.checkpoint(key(a));
        await open(a);
      } else {
        assert.ok(host.differentEpochs());
        await host.rotateLibrary();
        await open(a);
        await open(b);
      }
      await host.sync();
      for (const device of host.devices) {
        assert.equal(device.primaryEpoch, 1);
        device.verifyCheckpoint();
        compare(device, edits.written);
      }
      const copies = b.boards().filter(board => !board.primary);
      assert.equal(copies.length, 1);
      await open(b, copies[0]);
      compare(b, edits.edited);
      b.verifyCheckpoint();
      console.log(
        shared
          ? "通过进程强停、提案续传、已提交回执找回与换代后恢复"
          : "通过个人库基线发布前强停与旧分支幂等恢复"
      );
      return;
    }
    await host.sync();
    compare(b, edits.written);
    await append(b, edits.written, edits.edited);
    if (shared) {
      await a.rollover(key(a));
      assert.equal((await b.openRoom(key(b))).reason, "epoch");
      await b.checkpoint(key(b));
    } else await host.rotateLibrary();
    throw Error("未触发 " + step);
  } finally {
    await host.close();
  }
}
if (process.send)
  process.once("message", async input => {
    try {
      await restart(input);
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    } finally {
      process.disconnect();
    }
  });

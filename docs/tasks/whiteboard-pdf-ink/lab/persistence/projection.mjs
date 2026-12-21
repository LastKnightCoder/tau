import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { on, once } from "node:events";
import { dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { deliver, withCopies } from "./replicas.mjs";
import { openTail, prepare, project, current } from "./tail.mjs";

const entry = fileURLToPath(import.meta.url);

async function runWorker(scope) {
  const dir = dirname(entry);
  assert.ok(basename(dir).startsWith("ink-m2-") && process.send);
  await withCopies(
    dir,
    async open => {
      const store = await open("writer");
      const tail = openTail(dir, scope);
      let task, confirmed;
      try {
        current(store, scope);
        process.send("ready");
        for await (const [request] of on(process, "message")) {
          const { action, frames, fail } = request;
          if (action === "close") break;
          if (action === "install") {
            await deliver(store, frames);
            process.send("installed");
          } else if (action === "prepare") {
            assert.ok(!task);
            task = await prepare(store, tail, scope, request.limit, confirmed);
            if (fail === "prepared") process.exit(80);
            const { from, through, last, prepareMs } = task;
            process.send({ from, through, last, prepareMs });
          } else if (action === "commit") {
            const cpu = process.cpuUsage();
            const result = project(store, scope, task, fail);
            const used = process.cpuUsage(cpu);
            const { through, from } = task;
            const begin = performance.now();
            if (result.status !== "changed" && through > from) {
              tail.acknowledge(task);
              confirmed = { owner: task.owner, through, state: task.state };
            }
            if (fail === "acknowledged") process.exit(83);
            task = null;
            process.send({
              ...result,
              captureCpuMs: (used.user + used.system) / 1000,
              through,
              last: tail.last(),
              ackMs: performance.now() - begin,
            });
          } else if (action === "inspect") {
            process.send({ state: current(store, scope), frames: store.frames() });
          } else throw Error("未知步骤");
        }
      } finally {
        tail.db.close();
      }
    },
    scope
  );
  process.disconnect();
}

if (process.argv[2] === "--project") await runWorker(JSON.parse(process.argv[3]));

// 进程只接受顺序命令。分离准备与提交，允许在两者之间确定性插入真实安装和新编辑。
export async function background(scope, run, limit = 256) {
  const child = fork(entry, ["--project", JSON.stringify(scope)], { serialization: "advanced" });
  const exit = once(child, "exit");
  function reply() {
    return new Promise((resolve, reject) => {
      const deadline = setTimeout(() => {
        child.kill();
      }, 60000);
      const cleanup = () => {
        clearTimeout(deadline);
        child.off("message", message);
        child.off("exit", stopped);
      };
      const message = value => {
        cleanup();
        resolve(value);
      };
      const stopped = code => {
        cleanup();
        reject(Error("后台进程退出 " + code));
      };
      child.once("message", message);
      child.once("exit", stopped);
    });
  }
  async function send(action, options = {}) {
    const result = reply();
    child.send({ action, limit, ...options });
    return result;
  }
  let active,
    requested = 0;
  function flush(through = 0) {
    requested = Math.max(requested, through);
    if (!active)
      active = drain().finally(() => {
        active = undefined;
      });
    return active;
  }
  async function drain() {
    const attempts = [];
    let stale = 0;
    do {
      const batch = await send("prepare");
      const result = await send("commit");
      attempts.push({ ...batch, ...result });
      if (
        result.status !== "changed" &&
        batch.through === result.last &&
        batch.through >= requested
      )
        return attempts;
      stale = result.status === "changed" ? stale + 1 : 0;
      if (batch.from === batch.through && result.last < requested)
        throw Error("要求保存的日志缺失");
    } while (stale < 3);
    throw Error("后台队列未收敛");
  }
  let result, code;
  try {
    assert.equal(await reply(), "ready");
    result = await run({ send, flush });
  } finally {
    if (child.connected) child.send({ action: "close" });
    [code] = await exit;
  }
  if (code !== 0 && !(code >= 80 && code <= 83)) throw Error("后台进程异常结束 " + code);
  return result;
}

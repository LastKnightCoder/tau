import { parentPort, workerData, MessageChannel } from "node:worker_threads";
import { installOwnedDesktopReplicaLibrary } from "../services/library-storage/replica-installation";
import type {
  JoinJob,
  JoinRequest,
  JoinMessage,
} from "../services/library-storage/replica-join-worker";

const job = workerData as JoinJob;
const port = parentPort;
if (!port) throw new Error("REPLICA_JOIN_WORKER_CLOSED");

// 安装事务内也须同步核验原窗口和锁，只有候选线程可以等待。
function check() {
  const state = new Int32Array(new SharedArrayBuffer(4));
  port?.postMessage({ check: state } satisfies JoinMessage);
  Atomics.wait(state, 0, 0);
  if (Atomics.load(state, 0) !== 1) throw new Error("DATABASE_REPLACED: 配对已失效");
}

function request<T>(request: JoinRequest) {
  return new Promise<T>((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const closed = () => reject(new Error("REPLICA_JOIN_WORKER_CLOSED"));
    port1.once("close", closed);
    port1.once("message", (reply: { value: T } | { error: string }) => {
      port1.off("close", closed);
      port1.close();
      if ("error" in reply) reject(new Error(reply.error));
      else resolve(reply.value);
    });
    port?.postMessage({ request, reply: port2 } satisfies JoinMessage, [port2]);
  });
}
void installOwnedDesktopReplicaLibrary({
  ...job,
  check,
  registrations: {
    request: (...args) => request({ kind: "request", args }),
    read: () => request({ kind: "read" }),
    readGeneration: () => request({ kind: "readGeneration" }),
    update: expected => request({ kind: "activate", expected }),
  },
  checkpointProvider: {
    guardArchiveJoin: () => request({ kind: "guardJoin" }),
    archive: job.archive
      ? async input => {
          if (input.command !== "read" && input.command !== "register")
            throw new Error("REPLICA_SCOPE_INVALID");
          return request({
            kind: "archive",
            command: input.command,
            checkpoint: input.scope.checkpoint,
          });
        }
      : undefined,
    get: name => request({ kind: "get", name }),
    list: job.canList ? (prefix, after) => request({ kind: "list", prefix, after }) : undefined,
  },
  onProgress: progress => port.postMessage({ progress } satisfies JoinMessage),
}).then(
  result => port.postMessage({ result } satisfies JoinMessage),
  error =>
    port.postMessage({
      error: error instanceof Error ? error.message : String(error),
    } satisfies JoinMessage)
);

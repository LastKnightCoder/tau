import { parentPort, workerData, type MessagePort } from "node:worker_threads";
import { statSync } from "node:fs";
import Database from "better-sqlite3";
import { optimizeSpace } from "../modules/database-replication/manual-space";
import { recoverSpace } from "../modules/database-replication/space-recovery";

const port = parentPort;
if (!port) throw Error("SPACE_WORKER_PORT_REQUIRED");

async function run(channel: MessagePort) {
  const { file, control, dev, ino, recover } = workerData;
  if (recover) return recoverSpace(file, control, { dev, ino });
  const db = new Database(file, { fileMustExist: true, timeout: 0 });
  try {
    const current = statSync(file, { bigint: true });
    if (current.dev !== dev || current.ino !== ino) throw Error("SPACE_REPLACED");
    return await optimizeSpace(db, control, progress => channel.postMessage({ progress }));
  } finally {
    db.close();
  }
}
run(port).then(
  result => port.postMessage({ result }),
  () => port.postMessage({ failed: true })
);

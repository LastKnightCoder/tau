import Database from "better-sqlite3";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deserialize } from "node:v8";
import type { CapturedSourceConfiguration } from "@tau/database-replication/captured-source";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import {
  installCapture,
  type DesktopCaptureCommit,
} from "../../main/modules/database-replication/local-capture";

// 只有专用测试进程接收父进程在临时库上生成的候选。
const [directory, stage] = process.argv.slice(2);
const driver = new ReplicaDriver(
  {},
  new Database(join(directory, "live.db"), { fileMustExist: true })
);
const { db } = driver;
const crash = () => {
  writeFileSync(join(directory, stage), "interrupted", { flag: "wx" });
  process.kill(process.pid, "SIGKILL");
  throw new Error("未能中断测试进程");
};
if (stage === "migration") {
  db.exec(
    "BEGIN IMMEDIATE; ALTER TABLE cards ADD COLUMN future TEXT; INSERT INTO layouts VALUES(99,15,'{}')"
  );
  crash();
}
if (stage === "scratch") {
  const work = join(directory, "work");
  mkdirSync(work);
  const file = join(work, "scratch.db");
  db.prepare("VACUUM INTO ?").run(file);
  const scratch = new Database(file);
  scratch.exec("BEGIN IMMEDIATE; UPDATE cards SET tag=NULL");
  crash();
}
if (stage === "confirm") {
  db.function("interrupt_fixture", crash);
  db.exec(
    "CREATE TEMP TRIGGER halt BEFORE DELETE ON main.replica_capture_batches WHEN OLD.id=2 BEGIN SELECT interrupt_fixture(); END"
  );
}
const candidate: { configuration: CapturedSourceConfiguration; input: DesktopCaptureCommit } =
  deserialize(readFileSync(0));
installCapture({ driver }, candidate.configuration, candidate.input, "", () => undefined);
if (stage === "committed") crash();
throw new Error("未到达强制退出点");

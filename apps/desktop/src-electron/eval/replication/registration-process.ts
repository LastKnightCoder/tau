import Database from "better-sqlite3";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ReplicaRegistrations,
  replicaRegistrationKey,
} from "@tau/database-replication/registration";
import { LocalSecrets } from "../../main/services/local-secrets";

// 标准输出只承载登记结果，诊断日志不能混入父进程读取的 JSON。
console.info = console.error;

// 独立进程故障夹具只替换系统密钥边界，登记状态机和SQLite事务均用生产实现。
const [directory, operation] = process.argv.slice(2);
if (!directory || !operation) throw new Error("missing registration fixture scope");
const key = readFileSync(join(directory, "fixture-key.bin"));
let db!: Database.Database;
const secrets = new LocalSecrets(
  () => {
    db = new Database(join(directory, "local.sqlite"));
    db.pragma("foreign_keys=ON");
    return db;
  },
  () => ({
    encrypt(value) {
      const iv = randomBytes(12),
        cipher = createCipheriv("aes-256-gcm", key, iv);
      const bytes = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
    },
    decrypt(value) {
      const cipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
      cipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]).toString("utf8");
    },
  })
);

async function run() {
  const registrations = new ReplicaRegistrations({
    read: async key => secrets.get("@tau/replica", "host", key),
    async compare(key, expected, value) {
      const applied = secrets.compare("@tau/replica", "host", key, expected, value);
      if (
        applied &&
        key === replicaRegistrationKey(library) &&
        ["create-lost-ack", "pause-lost-ack"].includes(operation)
      )
        process.exit(98);
      return applied;
    },
  });
  const library = {
    sourceId: "process-library",
    generation: "process-local",
    profileHash: "b".repeat(64),
    schemaRevision: 37,
    hasReplicaMaterial: false,
  };
  if (operation === "prepare") {
    secrets.set("data.db", "existing.plugin", "token", "fixture-only-value");
    return;
  }
  const record = await registrations.read(library);
  if (operation === "resume-crash") {
    if (!record) throw new Error("missing fixture registration");
    db.function("fixture_crash", () => process.exit(99));
    db.exec(
      "CREATE TEMP TRIGGER crash_registration AFTER INSERT ON main.secrets BEGIN SELECT fixture_crash();END"
    );
    await registrations.update(record, { enabled: true });
    throw new Error("fixture must exit inside transaction");
  }
  const result =
    operation === "activate" || operation === "pause-lost-ack"
      ? await registrations.update(
          record ??
            (() => {
              throw new Error("missing fixture registration");
            })(),
          operation === "activate" ? { phase: "active" } : { enabled: false }
        )
      : await registrations.request(
          { ...library, hasReplicaMaterial: record?.phase === "active" },
          { providerId: "fixture.bytes", initialization: "create" }
        );
  process.stdout.write(JSON.stringify(result));
}
run()
  .finally(() => secrets.close())
  .catch(error => {
    process.stderr.write(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });

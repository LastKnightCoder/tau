import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ReplicaRegistration } from "@tau/database-replication/registration";
import { ensureMainSchema } from "../../main/modules/main-schema";
import { upgradeKey } from "../../main/modules/database-replication/pending-upgrade";
import { openUpgradeFixture } from "./deferred-upgrade-fixture";

// 只在测试临时目录中的独立进程打断真实 SQLite 事务，不能借助关库清理。
async function run() {
  const stage = process.argv[2];
  const registration: ReplicaRegistration = JSON.parse(
    readFileSync(join(__dirname, "test-registration.json"), "utf8")
  );
  const crash = () => {
    writeFileSync(join(__dirname, "interrupted"), stage, { flag: "wx" });
    process.kill(process.pid, "SIGKILL");
    throw new Error("未能中断测试子进程");
  };
  const fixture = await openUpgradeFixture(
    join(__dirname, "source.db"),
    registration,
    __dirname,
    undefined,
    {},
    (db, options) => {
      ensureMainSchema(db, {
        ...options,
        beforeCommit() {
          options?.beforeCommit?.();
          if (stage === "schema-tx") crash();
        },
      });
      if (stage === "schema-saved") crash();
    }
  );
  const { db, store } = fixture;
  db.function("interrupt_fixture", crash);
  if (stage === "capture-tx")
    db.exec(
      "CREATE TEMP TRIGGER halt BEFORE INSERT ON main.replica_capture_parts BEGIN SELECT interrupt_fixture(); END"
    );
  store.write(db =>
    db.exec(
      "UPDATE home_panel_layout SET sort=700 WHERE panel_id='0';INSERT INTO home_panel_layout VALUES('saved',9,0,1)"
    )
  );
  if (stage === "capture-saved") crash();
  if (stage === "upgrade-tx")
    db.exec(
      `CREATE TEMP TRIGGER halt BEFORE DELETE ON main.schema_meta WHEN OLD.key='${upgradeKey}' BEGIN SELECT interrupt_fixture(); END`
    );
  if (stage === "confirm-tx")
    db.exec(
      "CREATE TEMP TRIGGER halt BEFORE DELETE ON main.replica_capture_batches BEGIN SELECT interrupt_fixture(); END"
    );
  await store.reconcileRemote();
  if (stage === "confirmed") crash();
  throw new Error("未到达目标事务");
}
run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

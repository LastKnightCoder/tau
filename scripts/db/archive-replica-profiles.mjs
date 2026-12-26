import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

// 只从正式发行的源文件生成缺失规则，不使用开发库或用户库的结构。
const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "apps/desktop/package.json"));
const { build } = require("esbuild");
const Database = require("better-sqlite3");
const archive = [];
const mobileUpgrade = "mobile-v0.13.3";
for (const tag of ["v0.77.0", "mobile-v0.12.10", mobileUpgrade]) {
  const directory = mkdtempSync(join(tmpdir(), "tau-archived-profile-"));
  const database = new Database(":memory:");
  try {
    const packed = execFileSync(
      "git",
      [
        "archive",
        tag,
        "packages/db-schema",
        "packages/database-replication",
        "scripts/db/replication-schema.ts",
      ],
      { cwd: root, maxBuffer: 64 * 1024 * 1024 }
    );
    execFileSync("tar", ["-xf", "-", "-C", directory], { input: packed });
    const file = join(directory, "compiler.cjs");
    await build({
      stdin: {
        contents:
          'export {compile} from "./scripts/db/replication-schema"; export {encodeReplicaProfileMaterial} from "./packages/database-replication/src/schema-history";',
        resolveDir: directory,
      },
      alias: { "@tau/db-schema": join(directory, "packages/db-schema") },
      nodePaths: ["packages/database-replication", "packages/db-schema", "apps/desktop"].map(p =>
        join(root, p, "node_modules")
      ),
      outfile: file,
      bundle: true,
      platform: "node",
      format: "cjs",
    });
    const { compile, encodeReplicaProfileMaterial } = require(file);
    const schema = join(directory, "packages/db-schema/schema");
    database.defaultSafeIntegers();
    database.exec(readFileSync(join(schema, "main-replica.sql"), "utf8"));
    const profile = await compile(database);
    const identity = {
      protocolEpoch: require(join(schema, "replication-version.json")).protocolEpoch,
      schemaRevision: require(join(schema, "main-version.json")),
      profileHash: profile.hash,
    };
    // 旧移动端标记缺写入规则。公开同步材料不含本机表，必须另存发行版声明。
    const material =
      tag === mobileUpgrade
        ? Buffer.from(JSON.stringify(profile.definition.policies))
        : await encodeReplicaProfileMaterial(profile);
    const entry = { ...identity, deflate: deflateSync(material, { level: 9 }).toString("base64") };
    if (tag === mobileUpgrade) {
      if (profile.hash !== require(join(schema, "replication-baseline.json")).profile.hash)
        throw new Error("REPLICA_PROFILE_CHANGED");
      writeFileSync(
        join(root, "packages/database-replication/src/main/legacy-upgrade-rules.json"),
        JSON.stringify(entry, null, 2) + "\n"
      );
    } else archive.push(entry);
    console.log(tag, profile.hash, material.length);
  } finally {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
}
writeFileSync(
  join(root, "packages/database-replication/src/archived-profiles.json"),
  JSON.stringify(archive, null, 2) + "\n"
);

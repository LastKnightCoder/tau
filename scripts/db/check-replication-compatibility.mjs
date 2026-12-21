import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { nullableColumns, nullableUpgrade, schemaSource } from "./nullable-upgrade.mjs";
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(join(root, "apps/desktop/package.json"));
const { build } = require("esbuild");
const Database = require("better-sqlite3");
const readJson = file => JSON.parse(readFileSync(file, "utf8"));

// 两份 SQL 与版本由加列计划单独核对。只对实际参与桌面迁移的本地代码及其他输入建立见证。
async function desktopMigrationDigest() {
  const { metafile } = await build({
    absWorkingDir: root,
    entryPoints: ["apps/desktop/src-electron/main/modules/main-schema.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    metafile: true,
    external: [
      "better-sqlite3",
      "electron",
      "electron-log",
      "@tau/db-schema/schema/nullable-upgrade.generated.json",
    ],
    loader: { ".sql": "text" },
  });
  const generated = new Set([
    "packages/db-schema/schema/main.sql",
    "packages/db-schema/schema/main-replica.sql",
    "packages/db-schema/schema/main-version.json",
    "packages/db-schema/schema/nullable-upgrade.generated.json",
  ]);
  const files = Object.entries(Object.values(metafile.outputs)[0].inputs)
    .filter(([, info]) => info.bytesInOutput > 0)
    .map(([file]) => file.replace(/\\/g, "/").replace(/\?raw$/, ""))
    .filter(file => !file.includes("node_modules/") && !generated.has(file))
    .sort();
  if (!files.includes("apps/desktop/src-electron/main/modules/main-schema.ts"))
    throw new Error("缺少桌面迁移入口");
  const hash = createHash("sha256");
  for (const file of files)
    hash.update(
      JSON.stringify([file, readFileSync(join(root, file), "utf8").replaceAll("\r\n", "\n")])
    );
  return hash.digest("hex");
}

export async function checkReplication(
  schema,
  migrations,
  { freeze = false, generate = false } = {}
) {
  const directory = mkdtempSync(join(tmpdir(), "tau-replica-schema-"));
  const database = new Database(":memory:");
  try {
    const file = join(directory, "compiler.cjs");
    await build({
      entryPoints: [join(root, "scripts/db/replication-schema.ts")],
      outfile: file,
      bundle: true,
      platform: "node",
      format: "cjs",
    });
    const compiler = require(file);
    const { compile, assertReplicaProtocolEpoch, replicaReadProtocolEpochs, canonicalJson } =
      compiler;
    const sources = {
      main: readFileSync(join(schema, "main.sql"), "utf8"),
      replica: readFileSync(join(schema, "main-replica.sql"), "utf8"),
      migrations,
    };
    database.defaultSafeIntegers();
    database.exec(sources.replica);
    const compiled = await compile(database);
    const profile = { version: compiled.version, hash: compiled.hash, tables: compiled.tables };
    const { protocolEpoch, compatibleReadEpochs } = readJson(
      join(schema, "replication-version.json")
    );
    replicaReadProtocolEpochs(protocolEpoch, compatibleReadEpochs);
    const schemaRevision = readJson(join(schema, "main-version.json"));
    const source = schemaSource(sources, compiled, canonicalJson);
    source.desktopMigrations = await desktopMigrationDigest();
    const current = { protocolEpoch, schemaRevision, profile, source };
    const baselineFile = join(schema, "replication-baseline.json");
    const baseline = freeze && !existsSync(baselineFile) ? current : readJson(baselineFile);
    const result = assertReplicaProtocolEpoch(baseline, current);
    // 已登记资料库只能按严格递增的主库版本追加同步规则。
    if (
      schemaRevision < baseline.schemaRevision ||
      (schemaRevision === baseline.schemaRevision && profile.hash !== baseline.profile.hash)
    )
      throw new Error(
        `REPLICA_SCHEMA_REVISION_REQUIRED: 同步规则版本冲突，请将 main-version.json 提升至大于 ${baseline.schemaRevision} 的整数`
      );
    const upgrade = await nullableUpgrade(baseline, current, sources, Database, compiler);
    const manifestFile = join(schema, "nullable-upgrade.generated.json");
    const { history, manifest } = nullableColumns(
      baseline,
      current,
      upgrade?.step,
      Database,
      compiler,
      compiled.definition.catalog
    );
    if (freeze) {
      const next = { ...current, previous: upgrade?.previous, nullableColumns: history };
      if (JSON.stringify(baseline) !== JSON.stringify(next) || !existsSync(baselineFile))
        writeFileSync(baselineFile, JSON.stringify(next) + "\n");
    }
    if (
      !existsSync(manifestFile) ||
      canonicalJson(readJson(manifestFile)) !== canonicalJson(manifest)
    ) {
      if (!generate && !freeze)
        throw new Error(
          "REPLICA_NULLABLE_UPGRADE_STALE: 请运行 pnpm db:schema:build 重新生成加列计划"
        );
      writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + "\n");
    }
    return { kind: result.kind, protocolEpoch, hash: compiled.hash, step: manifest.step };
  } finally {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const schema = join(root, "packages/db-schema/schema");
  const migrator = readFileSync(
    join(root, "apps/mobile/src-tauri/src/database/migrator.rs"),
    "utf8"
  );
  const result = await checkReplication(schema, migrator, {
    freeze: process.argv.includes("--baseline"),
    generate: process.argv.includes("--generate"),
  });
  const { kind, protocolEpoch, hash, step } = result;
  const upgrade = step ? ` addColumn=${step.table}.${step.column} desktop=${step.desktop}` : "";
  console.log(`[replica-compatibility] ${kind} protocolEpoch=${protocolEpoch} ${hash}${upgrade}`);
}

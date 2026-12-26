import Database from "better-sqlite3";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build, createServer } from "vite";
import { ensureMainSchema } from "../../main/modules/main-schema";
import { withLibraryDatabaseSnapshot } from "../../main/services/library-storage/database-files";
import { nativeResourcePort } from "./native-resource-port";

export const sourceFileHash = (file: string) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");

export async function openBusinessBrowserFixture(scenario: string) {
  const output = resolve("../../output/replica-business");
  const sourceFile =
    process.env.TAU_REPLICA_BUSINESS_SOURCE ??
    join(
      (
        JSON.parse(readFileSync(join(output, "mobile-resource-input-latest.json"), "utf8")) as {
          directory: string;
        }
      ).directory,
      "main.db"
    );
  const sourceHash = sourceFileHash(sourceFile);
  const directory = join(output, scenario, randomUUID());
  const file = join(directory, "main.db");
  mkdirSync(directory, { recursive: true });
  await withLibraryDatabaseSnapshot(sourceFile, original => original.backup(file));
  const db = new Database(file);
  try {
    ensureMainSchema(db);
    db.pragma("foreign_keys=ON");
    const { sourceId } = ContentIdentityTable.establishBaseline(db);
    db.prepare(
      "INSERT OR IGNORE INTO schema_meta(key,value,updated_at) VALUES('local_generation',?,0)"
    ).run(randomUUID());
    const generation = db
      .prepare("SELECT value FROM schema_meta WHERE key='local_generation'")
      .pluck()
      .get();
    if (typeof generation !== "string" || !generation)
      throw new Error("fixture generation missing");
    const documents = db
      .prepare("SELECT content_id,document_id FROM content_documents ORDER BY document_id LIMIT 2")
      .all() as { content_id: number; document_id: string }[];
    if (documents.length !== 2) throw new Error("two actual documents required");
    const openNative = () =>
      nativeResourcePort(directory, join(directory, "native.log"), {
        test: "database::capture::tests::native_capture_ports",
        environment: { TAU_NATIVE_CAPTURE_DB: file },
        marker: "TAU_NATIVE_CAPTURE_REPLY:",
      });
    return {
      sourceFile,
      sourceHash,
      directory,
      file,
      db,
      sourceId,
      generation,
      documents,
      openNative,
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function createBusinessBrowserServer(
  directory: string,
  relayUrl: string | undefined,
  nativeRequest: (input: unknown) => Promise<unknown>,
  entry: "business" | "index" = "business"
) {
  const site = join(directory, "site");
  await build({
    configFile: false,
    root: resolve("../mobile"),
    logLevel: "error",
    build: {
      outDir: site,
      rolldownOptions: { input: resolve("../mobile/validation/replication", entry + ".html") },
    },
  });
  return createServer({
    configFile: false,
    root: site,
    logLevel: "error",
    plugins: [
      {
        name: "native-business-verification",
        configureServer(current) {
          current.middlewares.use((request, response, next) => {
            if (request.url !== "/replica-native") {
              next();
              return;
            }
            void (async () => {
              try {
                let raw = "";
                for await (const chunk of request) raw += String(chunk);
                const result = await nativeRequest(JSON.parse(raw));
                response.setHeader("content-type", "application/json");
                response.end(JSON.stringify({ result }));
              } catch (error) {
                response.statusCode = 500;
                response.end(
                  JSON.stringify({
                    error: error instanceof Error ? error.message : String(error),
                  })
                );
              }
            })();
          });
        },
      },
    ],
    server: {
      hmr: false,
      host: "127.0.0.1",
      port: 0,
      proxy: relayUrl ? { "/objects": relayUrl, "/changes": relayUrl } : undefined,
    },
  });
}

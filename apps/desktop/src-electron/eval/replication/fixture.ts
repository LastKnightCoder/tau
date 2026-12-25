import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import type Database from "better-sqlite3";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import { readReplicaFramePage } from "@tau/database-replication/frame-pages";
import {
  bytesHash,
  libraryObjectRoot,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import { mainReplicaProtocolOptions } from "@tau/database-replication/main/storage";
import type {
  ReplicaCheckpoint,
  ReplicaCheckpointSource,
  TablePolicy,
} from "@tau/db-schema/replication";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");
const require = createRequire(resolve(root, "apps/desktop/package.json"));
export const binding = resolve(
  dirname(require.resolve("better-sqlite3/package.json")),
  "build/Release/better_sqlite3.node"
);
export const schema = `
CREATE TABLE folders(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL UNIQUE);
CREATE TABLE notes(id INTEGER PRIMARY KEY AUTOINCREMENT,folder_id INTEGER REFERENCES folders(id),title TEXT NOT NULL UNIQUE,body TEXT NOT NULL,done INTEGER NOT NULL DEFAULT 0 CHECK(done IN (0,1)),completed_at INTEGER,CHECK((done=0 AND completed_at IS NULL) OR (done=1 AND completed_at IS NOT NULL)));
CREATE TABLE links(note_id INTEGER NOT NULL REFERENCES notes(id),kind TEXT NOT NULL,position INTEGER NOT NULL,PRIMARY KEY(kind,note_id));
CREATE TABLE opaque(id INTEGER PRIMARY KEY AUTOINCREMENT,bits BLOB,wide INTEGER,real_value REAL,nullable TEXT);
`;
export const policies: Record<string, TablePolicy> = {
  notes: { atomicGroups: [["done", "completed_at"]] },
};
export const namespace = { source: randomUUID(), epoch: randomUUID() };
export async function peer(
  checkpoint?: ReplicaCheckpoint | ReplicaCheckpointSource,
  filename = ":memory:",
  actor: string = randomUUID(),
  options?: {
    driver?: import("@tau/database-replication/driver").ReplicaDriver;
    initialize?(db: Database.Database): void;
    policies?: Record<string, TablePolicy>;
    storeOptions?: ReplicaStoreOptions;
    codecs?: import("@tau/db-schema/replication").ReplicaCodecs;
  }
): Promise<ReplicaStore> {
  const driver = options?.driver ?? new ReplicaDriver({ nativeBinding: binding }, filename);
  driver.db.exec(schema.replaceAll("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS "));
  options?.initialize?.(driver.db);
  try {
    return await ReplicaStore.open(
      driver,
      { ...namespace, actor },
      options?.policies ?? policies,
      checkpoint,
      undefined,
      options?.codecs,
      options?.storeOptions
    );
  } catch (error) {
    driver.close();
    throw error;
  }
}
export async function exchange(
  source: ReplicaStore,
  target: ReplicaStore,
  reverse = false
): Promise<void> {
  const frames = source.frames();
  if (reverse) frames.reverse();
  for (const frame of frames) await target.receive(frame);
  target.reconcile();
}
export function mainPublishedEventRoots(
  configuration: { source: string; epoch: string },
  origin: { schemaRevision: number; profile: string }
): readonly string[] {
  const root = libraryObjectRoot(configuration.source, configuration.epoch),
    protocol = mainReplicaProtocolOptions(),
    epochs = [protocol.protocolEpoch, ...protocol.compatibleReadEpochs];
  return [
    ...epochs.map(epoch => `${root}data/epoch-${epoch}/events/`),
    ...(epochs.includes(1)
      ? [`${root}data/${origin.schemaRevision}/${origin.profile}/events/`]
      : []),
  ];
}
export async function verifyPublishedFrames(
  db: Database.Database,
  provider: ReplicaObjectProvider,
  eventsRoot: string | readonly string[]
): Promise<number> {
  if (Number(db.prepare("SELECT count(*) FROM replica_publication_pending").pluck().get()))
    throw new Error("source publication dependencies remain pending");
  let cursor: string | undefined,
    verified = 0;
  while (true) {
    const page = await readReplicaFramePage(
      async sql => db.prepare(sql).all() as Record<string, unknown>[],
      cursor
    );
    for (const frame of page.frames) {
      let found = false;
      for (const root of typeof eventsRoot === "string" ? [eventsRoot] : eventsRoot) {
        const actual = await provider.get(`${root}${bytesHash(frame)}.bin`);
        if (!actual) continue;
        if (!Buffer.from(actual).equals(Buffer.from(frame)))
          throw new Error("published source frame has different original bytes");
        found = true;
      }
      if (!found)
        throw new Error("published source frame is absent or has different original bytes");
      verified++;
    }
    if (!page.hasMore) break;
    if (!page.frames.length || page.cursor === cursor)
      throw new Error("source publication verification did not advance");
    cursor = page.cursor;
  }
  if (!verified) throw new Error("source publication verification is empty");
  return verified;
}
export const visible = (store: ReplicaStore) =>
  store
    .logicalRows()
    .filter(row => !row.deleted)
    .map(row => ({
      ref: row.ref,
      fields: Object.fromEntries(
        Object.entries(row.fields).map(([id, field]) => [id, field.value])
      ),
    }));

export async function buildIncrementalReader() {
  const root = join(__dirname, "../../../output");
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, "incremental-reader-"));
  try {
    const entry = join(directory, "reader.cjs");
    const { build } = await import("esbuild");
    await build({
      entryPoints: {
        reader: join(__dirname, "../../main/workers/replica-incremental.worker.ts"),
        backup: join(__dirname, "../../main/workers/replica-backup.worker.ts"),
      },
      outdir: directory,
      outExtension: { ".js": ".cjs" },
      bundle: true,
      platform: "node",
      format: "cjs",
      external: ["better-sqlite3", "electron"],
      loader: { ".sql": "text" },
      logOverride: { "empty-import-meta": "silent" },
    });
    return { directory, entry, backup: join(directory, "backup.cjs") };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

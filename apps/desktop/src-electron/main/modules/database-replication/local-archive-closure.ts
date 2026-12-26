import { decodeArchiveRoot } from "@tau/database-replication/archive-baseline";
import type { ReplicaArchiveTask } from "@tau/database-replication/archive-coordinator";
import { invalidArchive } from "@tau/database-replication/archive-pages";
import { archivePageReader, archiveRoot } from "@tau/database-replication/archive-transfer";
import { decodeUtf8, isReplicaBytes } from "@tau/database-replication/bytes";
import {
  assertReplicaFieldBudget,
  readReplicaFieldRoot,
  replicaFieldReferences,
} from "@tau/database-replication/large-field";
import { REPLICA_ROLLUP_METADATA } from "@tau/database-replication/rollup-state";
import { fieldPayload, REPLICA_ROLLUP_SECTIONS } from "@tau/database-replication/rollup-transfer";
import { decodeReplicaProfileMaterial } from "@tau/database-replication/schema-history";
import { decodeStoredNativeValues } from "@tau/database-replication/stored-values";
import { bytesHash, type ReplicaObjectProvider } from "@tau/database-replication/transport";
import {
  encodeReplicaCheckpoint,
  readObject,
  readReference,
  referenceKey,
} from "@tau/db-schema/replication";

/** 发布时已核对逻辑边界，回收前只信从本次目标重新读回的完整对象。 */
export async function verifyArchiveClosure(
  provider: Pick<ReplicaObjectProvider, "get">,
  task: ReplicaArchiveTask,
  root: string
): Promise<Set<string>> {
  if (!/^[a-f0-9]{64}$/.test(root)) invalidArchive();
  const prefix = archiveRoot(task);
  const names = new Set<string>();
  const reader = {
    async get(name: string) {
      const bytes = await provider.get(name);
      if (!bytes) invalidArchive();
      names.add(name);
      return bytes;
    },
  };
  const bytes = await reader.get(prefix + "roots/" + root + ".bin");
  if (bytesHash(bytes) !== root) invalidArchive();
  const { header, pages, basis } = decodeArchiveRoot(bytes, task);
  if (!basis) invalidArchive();
  const archive = archivePageReader(reader, prefix, pages);
  const fields = new Map<string, number>();
  // 共享读取器按页和分片校验完整大字段，内存只留下每个根的长度。
  await archive.fields({
    readFieldObject: () => undefined,
    writeFieldObject(kind, hash, bytes) {
      if (kind === "roots") fields.set(hash, readReplicaFieldRoot(bytes, hash).length);
    },
  });
  let frames = 0;
  const hashes = archive.frames();
  while (!(await hashes.next()).done) frames++;
  if (!frames || frames !== pages.frames.count) invalidArchive();

  const anchor = bytesHash(encodeReplicaCheckpoint(header.original));
  const addresses = new Set<string>();
  const tables = new Set<string>(REPLICA_ROLLUP_METADATA);
  let anchors = 0,
    profiles = 0,
    profileBytes = 0,
    current = 0,
    created = 0;
  for (const kind of REPLICA_ROLLUP_SECTIONS) {
    for await (const page of archive.pages(kind)) {
      for (const item of page) {
        const raw = fieldPayload(item, kind);
        if (raw) assertReplicaFieldBudget(raw.length, replicaFieldReferences(raw), fields);
        if (kind === "anchor") {
          if (++anchors !== 1 || bytesHash(item) !== anchor) invalidArchive();
        } else if (kind === "profiles") {
          const hash = header.profiles[profiles++];
          if (!hash || (profileBytes += item.length) > 64 * 1024 * 1024) invalidArchive();
          decodeReplicaProfileMaterial(item, hash);
        } else if (kind === "current" || kind === "origins") {
          const row = readObject(JSON.parse(decodeUtf8(item)));
          const address = referenceKey(readReference(row.ref));
          if (kind === "current") {
            if (addresses.has(address)) invalidArchive();
            addresses.add(address);
            current++;
          } else {
            if (!addresses.delete(address) || Object.keys(row).length !== 2) invalidArchive();
            if (row.baseline === null) created++;
            else if (referenceKey(readReference(readObject(row.baseline).ref)) !== address)
              invalidArchive();
          }
        } else if (kind === "metadata") {
          const pair = decodeStoredNativeValues(item);
          if (
            pair.length !== 2 ||
            typeof pair[0] !== "string" ||
            !tables.has(pair[0]) ||
            !isReplicaBytes(pair[1]) ||
            !decodeStoredNativeValues(pair[1]).length
          )
            invalidArchive();
        }
      }
    }
  }
  if (
    anchors !== 1 ||
    profiles !== header.profiles.length ||
    current !== header.currentRowCount ||
    current - created !== header.baselineRowCount
  )
    invalidArchive();
  return names;
}

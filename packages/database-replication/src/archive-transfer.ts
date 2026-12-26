import { canonicalJson, readObject } from "@tau/db-schema/replication";
import {
  archiveDirectory,
  ArchiveDirectoryWriter,
  invalidArchive,
  readArchiveDirectory,
  type ArchiveDirectory,
} from "./archive-pages";

import { replicaFieldReferences } from "./large-field";
import {
  publishReplicaFieldClosure,
  receiveReplicaFieldClosure,
  replicaTransferFieldRoots,
  type ReplicaFieldObjects,
} from "./large-field-transport";
import { bytesHash, libraryObjectRoot } from "./objects";
import type { PlannedRollupPage } from "./rollup-pages";
import {
  encodeReplicaRollupPage,
  fieldPayload,
  readReplicaRollupPage,
  REPLICA_ROLLUP_SECTIONS,
  type ReplicaRollupPart,
  type ReplicaRollupSection,
  type ReplicaRollupSource,
  type VerifiedReplicaRollup,
} from "./rollup-transfer";
import type { ReplicaObjectProvider } from "./transport";

type Reader = Pick<ReplicaObjectProvider, "get">;
type Writer = Pick<ReplicaObjectProvider, "get" | "putImmutable">;
export interface ArchivePages {
  readonly sections: Record<ReplicaRollupSection, ArchiveDirectory>;
  readonly fields: ArchiveDirectory;
  readonly frames: ArchiveDirectory;
}
export function archiveRoot(scope: { source: string; epoch: string }) {
  return libraryObjectRoot(scope.source, scope.epoch) + "archive-v1/";
}
export function readArchivePages(value: unknown): ArchivePages {
  const input = readObject(value);
  const directories = readObject(input.sections);
  const sections = {} as ArchivePages["sections"];
  for (const kind of REPLICA_ROLLUP_SECTIONS) sections[kind] = archiveDirectory(directories[kind]);
  if (sections.frames.count || sections.anchor.count !== 1 || !sections.profiles.count)
    invalidArchive();
  return {
    sections,
    fields: archiveDirectory(input.fields),
    frames: archiveDirectory(input.frames),
  };
}

// 大字段也属于本轮闭包，必须能仅凭归档目录恢复。
function fieldName(root: string, name: string) {
  const hash = /\/([a-f0-9]{64})\.bin$/.exec(name)?.[1];
  if (!hash) invalidArchive();
  return root + "pages/" + hash + ".bin";
}

export async function publishArchivePages(
  provider: Writer,
  source: ReplicaRollupSource<PlannedRollupPage>,
  check: () => void,
  previousFrames?: { hashes: Iterable<string>; has(hash: string): boolean }
): Promise<ArchivePages> {
  const root = archiveRoot(source.header);
  const frames = new ArchiveDirectoryWriter(provider, root, "frames");
  const fields = new ArchiveDirectoryWriter(provider, root, "fields");
  const sections = {} as ArchivePages["sections"];
  const objects = {
    get: (name: string) => provider.get(fieldName(root, name)),
    putImmutable: (name: string, bytes: Uint8Array) =>
      provider.putImmutable(fieldName(root, name), bytes),
  };
  if (previousFrames) for (const hash of previousFrames.hashes) await frames.add(hash);
  for (const kind of REPLICA_ROLLUP_SECTIONS) {
    const directory = new ArchiveDirectoryWriter(provider, root, "parts");
    for await (const plan of source.pages(kind)) {
      check();
      source.check();
      const page = plan.materialize();
      if (kind === "frames") {
        // 尾段原件已在元数据页，兼容旧目录去重只需要编码摘要。
        for (const item of page) {
          const hash = bytesHash(item);
          if (!previousFrames?.has(hash)) await frames.add(hash);
        }
        continue;
      }
      const roots = new Set<string>();
      for (const item of page) {
        const raw = fieldPayload(item, kind);
        if (raw)
          for (const hash of await replicaTransferFieldRoots(raw, hash =>
            source.fieldObjects?.readFieldObject("roots", hash)
          ))
            roots.add(hash);
      }
      for (const hash of roots) {
        if (!source.fieldObjects) invalidArchive();
        await publishReplicaFieldClosure(objects, root, source.fieldObjects, hash);
        await fields.add(hash);
      }
      const { raw, bytes } = encodeReplicaRollupPage(page);
      const hash = bytesHash(bytes);
      await provider.putImmutable(root + "pages/" + hash + ".bin", bytes);
      await directory.add(
        canonicalJson({ kind, hash, items: page.length, rawBytes: raw.length, bytes: bytes.length })
      );
    }
    sections[kind] = await directory.finish();
  }
  return { sections, fields: await fields.finish(), frames: await frames.finish() };
}

function partDescriptor(text: string, kind: ReplicaRollupSection): ReplicaRollupPart {
  const { kind: actual, hash, items, rawBytes, bytes } = readObject(JSON.parse(text));
  const size = (n: unknown, max: number): number => {
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || n > max) invalidArchive();
    return n;
  };
  if (actual !== kind || typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) invalidArchive();
  const result = {
    kind,
    hash,
    items: size(items, 1000),
    rawBytes: size(rawBytes, 65 * 1024 * 1024),
    bytes: size(bytes, 128 * 1024 * 1024),
  };
  if (canonicalJson(result) !== text) invalidArchive();
  return result;
}

export function archivePageReader(provider: Reader, root: string, directory: ArchivePages) {
  const parts: VerifiedReplicaRollup["parts"] = async function* (kind, options) {
    for await (const text of readArchiveDirectory(
      provider,
      root,
      "parts",
      directory.sections[kind]
    )) {
      options?.check?.();
      const part = partDescriptor(text, kind);
      const bytes = await provider.get(root + "pages/" + part.hash + ".bin");
      if (!bytes || bytes.length !== part.bytes || bytesHash(bytes) !== part.hash) invalidArchive();
      yield { part, bytes };
    }
  };
  return {
    parts,
    async *pages(kind: ReplicaRollupSection) {
      for await (const { part, bytes } of parts(kind)) yield readReplicaRollupPage(bytes, part);
    },
    frames: () => readArchiveDirectory(provider, root, "frames", directory.frames),
    async fields(local: ReplicaFieldObjects) {
      const objects = { get: (name: string) => provider.get(fieldName(root, name)) };
      for await (const hash of readArchiveDirectory(provider, root, "fields", directory.fields))
        await receiveReplicaFieldClosure(objects, root, local, hash);
    },
    async checkFields(item: Uint8Array, kind: ReplicaRollupSection, local?: ReplicaFieldObjects) {
      const raw = fieldPayload(item, kind);
      if (!raw || !replicaFieldReferences(raw).size) return;
      if (!local) invalidArchive();
      await replicaTransferFieldRoots(raw, hash => local.readFieldObject("roots", hash));
    },
  };
}

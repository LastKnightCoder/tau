import { canonicalJson, replicaVectorCovers } from "@tau/db-schema/replication";
import type { ReplicaArchiveScope } from "./archive-coordinator";
import {
  publishReplicaCheckpoint,
  readReplicaCheckpointHeader,
  replicaCheckpointPrefix,
} from "./checkpoint-transfer";
import { replicaFieldRoots } from "./large-field";
import { publishReplicaFieldClosure } from "./large-field-transport";
import { bytesHash, libraryObjectRoot, ReplicaProviderSessionChanged } from "./objects";
import { createReplicaList } from "./object-listing";
import { readReplicaRollup } from "./rollup-transfer";
import type { ReplicaDataScope, ReplicaEndpoint, ReplicaObjectProvider } from "./transport";

function invalid(): never {
  throw new Error("REPLICA_ROLLUP_INVALID: 旧快照与本机原件不符，保留原同步方式");
}

// 仅补齐服务已从旧快照中核对过的原件。普通发件游标和本轮新增编辑均不参与修复。
export async function repairReplicaArchiveInputs({
  provider,
  endpoint,
  scope,
  dataScope,
  rollup,
  check,
  yieldToSync,
  onCheckpointParts,
  onUploaded,
}: {
  provider: ReplicaObjectProvider;
  endpoint: ReplicaEndpoint;
  scope: ReplicaArchiveScope;
  dataScope: ReplicaDataScope;
  rollup?: string;
  check(): void;
  yieldToSync?(): Promise<void>;
  onCheckpointParts?(names: ReadonlySet<string>): void;
  onUploaded?(files: number): void;
}) {
  const target = provider.targetIdentity;
  const current = () => {
    check();
    if (provider.targetIdentity !== target || provider.isCurrent?.() === false)
      throw new ReplicaProviderSessionChanged();
  };
  current();
  const { source, epoch, protocolEpoch } = scope;
  if (
    source !== endpoint.configuration.source ||
    epoch !== endpoint.configuration.epoch ||
    endpoint.profile.hash !== scope.profile ||
    protocolEpoch !== 1 ||
    endpoint.protocolEpoch !== protocolEpoch ||
    (await endpoint.archiveStart?.())
  )
    invalid();
  const root = libraryObjectRoot(source, epoch);
  const prefix = replicaCheckpointPrefix(root, dataScope, protocolEpoch);
  const baseline = await (endpoint.publicationCheckpointSource?.() ?? endpoint.checkpointSource());
  let uploaded = 0;
  const reader = {
    get: async (name: string) => {
      await yieldToSync?.();
      current();
      const bytes = await provider.get(name);
      current();
      return bytes;
    },
  };
  const anchor = await readReplicaCheckpointHeader(reader, prefix);
  if (
    baseline.header.id !== scope.checkpoint ||
    baseline.header.source !== source ||
    baseline.header.epoch !== epoch ||
    baseline.header.profile !== dataScope.profile ||
    baseline.rowCount !== anchor.rowCount ||
    canonicalJson(baseline.header) !== canonicalJson(anchor.header)
  )
    invalid();
  current();
  onCheckpointParts?.(
    new Set(anchor.parts.map(part => prefix + "checkpoint-parts/" + part.hash + ".bin"))
  );
  const list = createReplicaList(provider);
  const guarded: ReplicaObjectProvider = {
    ...reader,
    async list(name, after) {
      await yieldToSync?.();
      current();
      const page = await list(name, after);
      current();
      return page;
    },
    async putImmutable(name, bytes) {
      await yieldToSync?.();
      current();
      if (name === prefix + "checkpoint.json" || !name.startsWith(root)) invalid();
      await provider.putImmutable(name, bytes);
      current();
      onUploaded?.(++uploaded);
    },
  };
  if (rollup !== undefined) {
    const old = await readReplicaRollup(reader, { id: rollup, source, epoch, protocolEpoch });
    const position = await endpoint.peerPosition?.();
    if (
      !position?.settled ||
      !replicaVectorCovers(position.applied, old.manifest.covered) ||
      old.manifest.original.id !== scope.checkpoint ||
      old.manifest.original.profile !== dataScope.profile
    )
      invalid();
    const events = root + "data/epoch-1/events/";
    const missing = new Set<string>();
    const fields = new Set<string>();
    for await (const page of old.pages("frames")) {
      current();
      for (const bytes of page) {
        missing.add(bytesHash(bytes));
        for (const digest of replicaFieldRoots(bytes)) fields.add(digest);
      }
    }
    let after: string | undefined;
    do {
      const page = await guarded.list(events, after);
      for (const name of page.names)
        if (name.startsWith(events) && name.endsWith(".bin"))
          missing.delete(name.slice(events.length, -4));
      if (page.next && (after === page.next || !page.names.length)) invalid();
      after = page.next;
    } while (after);
    for (const digest of fields) {
      const read = endpoint.readFieldObject?.bind(endpoint);
      if (!read) invalid();
      await publishReplicaFieldClosure(
        guarded,
        root,
        { readFieldObject: read },
        digest,
        protocolEpoch
      );
    }
    let cursor: string | undefined;
    while (missing.size) {
      await yieldToSync?.();
      current();
      const page = await endpoint.framesPage(cursor);
      if (page.restarted) invalid();
      for (const bytes of page.frames) {
        const hash = bytesHash(bytes);
        if (!missing.delete(hash)) continue;
        await guarded.putImmutable(events + hash + ".bin", bytes);
      }
      if (!page.hasMore) break;
      if (!page.cursor || cursor === page.cursor) invalid();
      cursor = page.cursor;
    }
    if (missing.size) invalid();
  }
  current();
  await publishReplicaCheckpoint(guarded, prefix, baseline, root);
  current();
}

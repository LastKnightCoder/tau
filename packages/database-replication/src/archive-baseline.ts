import {
  assertCounter,
  canonicalJson,
  readObject,
  readReplicaAppliedVector,
  readReplicaCheckpointIdentity,
  replicaVectorCovers,
  referenceKey,
  type TablePolicy,
} from "@tau/db-schema/replication";
import { archiveRetirements } from "./archive-retirement";
import { archiveBasis } from "./archive-basis";
import { archiveInstallations } from "./archive-boundary";
import { type ReplicaArchiveTask } from "./archive-coordinator";
import {
  archiveDirectory,
  invalidArchive,
  readArchiveDirectory,
  writeArchiveDirectory,
} from "./archive-pages";
import {
  archivePageReader,
  archiveRoot,
  publishArchivePages,
  readArchivePages,
} from "./archive-transfer";
import { commonReplicaProgress } from "./archive-progress";
import { Buffer, decodeUtf8, encodeUtf8 } from "./bytes";
import { bytesHash } from "./objects";
import { importReplicaRollup } from "./rollup-import";
import { createRollupVerificationTables } from "./rollup-maintenance";
import { prepareRollupPages } from "./rollup-state";
import type { ReplicaRollupHeader, VerifiedReplicaRollup } from "./rollup-transfer";
import type { ReplicaStore, ReplicaStoreOptions } from "./store";
import type { ReplicaObjectProvider } from "./transport";

const hashPattern = /^[a-f0-9]{64}$/;
const maxRoot = 256 * 1024;
function headerFor(input: unknown, task: ReplicaArchiveTask): ReplicaRollupHeader {
  const value = readObject(input);
  const current = {
    ...readReplicaCheckpointIdentity(encodeUtf8(canonicalJson(value.current))),
    rows: [],
  };
  const covered = readReplicaAppliedVector(value.covered);
  const profiles = value.profiles;
  if (
    task.protocolEpoch !== 1 ||
    current.source !== task.source ||
    current.epoch !== task.epoch ||
    current.profile !== task.profile ||
    current.id !== task.checkpoint ||
    !Array.isArray(profiles) ||
    profiles.length > 1024 ||
    profiles.at(-1) !== task.profile ||
    profiles.some(hash => typeof hash !== "string" || !hashPattern.test(hash)) ||
    new Set(profiles).size !== profiles.length ||
    !replicaVectorCovers(covered, task.candidate) ||
    !replicaVectorCovers(task.candidate, task.covered)
  )
    invalidArchive();
  assertCounter(value.clock, true);
  const count = (n: unknown) => {
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) invalidArchive();
    return n;
  };
  return {
    format: "tau-replica-rollup",
    version: 1,
    source: task.source,
    epoch: task.epoch,
    protocolEpoch: task.protocolEpoch,
    schemaRevision: task.schemaRevision,
    current,
    original: current,
    profiles,
    covered,
    clock: value.clock,
    currentRowCount: count(value.currentRowCount),
    baselineRowCount: count(value.baselineRowCount),
  };
}

// task 和 id 必须来自配对端已确认的正式根，或本轮发布者自己生成的候选。
export async function openReplicaArchive(
  provider: Pick<ReplicaObjectProvider, "get">,
  task: ReplicaArchiveTask,
  id: string,
  check: (actor?: string) => Promise<void> = async () => undefined,
  beforeFiles?: () => Promise<void>
): Promise<VerifiedReplicaRollup> {
  if (!hashPattern.test(id) || !hashPattern.test(task.target)) invalidArchive();
  await check();
  const root = archiveRoot(task);
  const bytes = await provider.get(root + "roots/" + id + ".bin");
  if (!bytes || bytes.length > maxRoot || bytesHash(bytes) !== id) invalidArchive();
  const { header, reader, clock, payload } = await readArchiveRoot(
    provider,
    bytes,
    task,
    beforeFiles
  );
  const rollup: VerifiedReplicaRollup = {
    id,
    manifest: { ...header, parts: [] },
    parts: reader.parts,
    pages: reader.pages,
    fields: reader.checkFields,
  };
  archiveInstallations.set(rollup, {
    manifest: decodeUtf8(bytes),
    payload,
    check,
    reader,
    boundary: { root: id, target: task.target, clock, covered: task.candidate },
  });
  return rollup;
}

function compareArchive(
  snapshot: ReplicaStore,
  restored: ReplicaStore,
  retired: ReadonlySet<string>
) {
  const seen = restored.driver.scratch();
  try {
    const db = seen.db;
    db.exec("CREATE TABLE compare_rows(ref TEXT PRIMARY KEY, hash TEXT NOT NULL) WITHOUT ROWID");
    const remember = db.prepare("INSERT INTO compare_rows VALUES(?,?)");
    const match = db.prepare("DELETE FROM compare_rows WHERE ref=? AND hash=?");
    db.transaction(() => {
      for (const page of snapshot.logicalRowPages())
        for (const row of page)
          if (!retired.has(referenceKey(row.ref)))
            remember.run(referenceKey(row.ref), bytesHash(encodeUtf8(canonicalJson(row))));
      for (const page of restored.logicalRowPages())
        for (const row of page)
          if (!match.run(referenceKey(row.ref), bytesHash(encodeUtf8(canonicalJson(row)))).changes)
            invalidArchive();
    })();
    if (db.prepare("SELECT 1 FROM compare_rows LIMIT 1").get()) invalidArchive();
  } finally {
    seen.close();
  }
}
export async function buildReplicaArchive(input: {
  store: ReplicaStore;
  provider: Pick<ReplicaObjectProvider, "get" | "putImmutable">;
  task: ReplicaArchiveTask;
  schemaRevision: number;
  policies: Readonly<Record<string, TablePolicy>>;
  options: ReplicaStoreOptions;
  check(): void;
}): Promise<string | undefined> {
  const { store, provider, task, schemaRevision, policies, options, check } = input;
  check();
  const view = store.peerView("maintenance");
  const progress = commonReplicaProgress(view);
  const members = view.devices
    .filter(d => d.state === "active")
    .map(d => d.actor)
    .sort();
  if (
    task.owner !== store.configuration.actor ||
    task.source !== store.configuration.source ||
    task.epoch !== store.configuration.epoch ||
    task.profile !== store.profile.hash ||
    task.protocolEpoch !== 1 ||
    store.protocolEpoch !== 1 ||
    task.schemaRevision !== schemaRevision ||
    task.checkpoint !== store.publicationCheckpointHeader().id ||
    canonicalJson(task.members) !== canonicalJson(members) ||
    progress.reason ||
    !replicaVectorCovers(progress.common, task.candidate)
  )
    return;
  const prior = store.archiveStart();
  if (
    prior &&
    (prior.target !== task.target ||
      !replicaVectorCovers(task.covered, prior.covered) ||
      (replicaVectorCovers(prior.covered, task.covered) && prior.root !== task.parent))
  )
    return;
  const cut = await store.archiveReplayRows(task.candidate);
  if (!cut) return;
  const retired = archiveRetirements(store, task.candidate, cut, view);
  const source = await prepareRollupPages(store, schemaRevision, undefined, { ...cut, retired });
  const scoped = {
    get: async (name: string) => {
      check();
      const data = await provider.get(name);
      check();
      return data;
    },
    putImmutable: async (name: string, bytes: Uint8Array) => {
      check();
      await provider.putImmutable(name, bytes);
      check();
    },
  };
  try {
    let previousFrames;
    if (prior && !task.compact) {
      const db = store.driver.db;
      const root = Buffer.from(prior.root, "hex");
      const query = db.prepare(
        "SELECT 1 FROM replica_rollup_frames WHERE manifest_hash=? AND encoding_hash=?"
      );
      previousFrames = {
        hashes: db
          .prepare(
            "SELECT lower(hex(encoding_hash)) FROM replica_rollup_frames WHERE manifest_hash=? ORDER BY encoding_hash"
          )
          .pluck()
          .iterate(root) as Iterable<string>,
        has: (hash: string) => !!query.get(root, Buffer.from(hash, "hex")),
      };
    }
    const prefix = archiveRoot(task);
    const names = new Set<string>();
    // 已存在的大字段只会被读取，和新上传的文件一样属于本代。
    const track = (name: string) => {
      if (!name.startsWith(prefix)) invalidArchive();
      names.add(name.slice(prefix.length));
      return name;
    };
    const files: typeof scoped = {
      get: name => scoped.get(track(name)),
      putImmutable: (name, data) => scoped.putImmutable(track(name), data),
    };
    const pages = await publishArchivePages(
      task.objects ? files : scoped,
      source,
      check,
      previousFrames
    );
    source.check();
    const basis = await archiveBasis(store, cut.changes, retired);
    const content = { basis, header: source.header, pages };
    const identity = { format: "tau-replica-archive", task, clock: cut.clock.toString() };
    let bytes: Uint8Array;
    if (task.objects) {
      const body = encodeUtf8(canonicalJson(content));
      if (body.length > maxRoot) invalidArchive();
      const payload = bytesHash(body);
      await files.putImmutable(prefix + "pages/" + payload + ".bin", body);
      const directory = await writeArchiveDirectory(scoped, prefix, "files", [...names].sort());
      bytes = encodeUtf8(
        canonicalJson({
          ...identity,
          version: 2,
          payload,
          files: directory,
          frames: pages.frames,
          covered: source.header.covered,
        })
      );
    } else {
      bytes = encodeUtf8(canonicalJson({ ...identity, version: 1, ...content }));
    }
    if (bytes.length > maxRoot) invalidArchive();
    const root = bytesHash(bytes);
    await scoped.putImmutable(archiveRoot(task) + "roots/" + root + ".bin", bytes);
    const rollup = await openReplicaArchive(scoped, task, root);
    const driver = store.driver.scratch();
    let restored: ReplicaStore | undefined;
    try {
      createRollupVerificationTables(store, driver);
      restored = await importReplicaRollup({
        driver,
        configuration: { ...store.configuration, actor: crypto.randomUUID() },
        schemaRevision,
        policies,
        codecs: store.codecs,
        rollup,
        options: {
          ...options,
          initialization: "create",
          diagnosticRole: "candidate",
          previousProfiles: undefined,
          resolvePreviousProfiles: undefined,
          checkBootstrap: check,
        },
      });
      compareArchive(store, restored, retired);
      if ((await archiveBasis(restored)) !== basis) invalidArchive();
      source.check();
      check();
      return root;
    } finally {
      if (restored) restored.close();
      else driver.close();
    }
  } finally {
    await source.close?.();
  }
}

export function decodeArchiveRoot(bytes: Uint8Array, task: ReplicaArchiveTask) {
  if (bytes.byteLength > maxRoot) invalidArchive();
  const text = decodeUtf8(bytes);
  const value = readObject(JSON.parse(text));
  const pages = readArchivePages(value.pages);
  const header = headerFor(value.header, task);
  const { clock, basis } = value;
  if (basis !== undefined && (typeof basis !== "string" || !hashPattern.test(basis)))
    invalidArchive();
  assertCounter(clock, true);
  if (
    BigInt(clock) > BigInt(header.clock) ||
    canonicalJson({
      format: "tau-replica-archive",
      version: 1,
      task,
      header,
      clock,
      pages,
      ...(basis === undefined ? {} : { basis }),
    }) !== text
  )
    invalidArchive();
  return { header, pages, clock, basis };
}

// 试恢复、加入和跨代接续共用同一读取边界，不允许从清单外借用尚未清理的旧页。
export async function readArchiveRoot(
  provider: Pick<ReplicaObjectProvider, "get">,
  bytes: Uint8Array,
  task: ReplicaArchiveTask,
  beforeFiles?: () => Promise<void>
) {
  const prefix = archiveRoot(task);
  if (!task.objects) {
    const decoded = decodeArchiveRoot(bytes, task);
    return {
      ...decoded,
      reader: archivePageReader(provider, prefix, decoded.pages),
      payload: undefined,
    };
  }
  if (bytes.length > maxRoot) invalidArchive();
  const text = decodeUtf8(bytes);
  const value = readObject(JSON.parse(text));
  const { payload, clock } = value;
  if (typeof payload !== "string" || !hashPattern.test(payload)) invalidArchive();
  assertCounter(clock, true);
  const files = archiveDirectory(value.files);
  const frames = archiveDirectory(value.frames);
  const covered = readReplicaAppliedVector(value.covered);
  if (
    canonicalJson({
      format: "tau-replica-archive",
      version: 2,
      task,
      clock,
      files,
      frames,
      covered,
      payload,
    }) !== text
  )
    invalidArchive();
  // 手机在确认配对根并登记之前只允许读取根文件。
  await beforeFiles?.();
  const names = new Set<string>();
  let last = "";
  for await (const name of readArchiveDirectory(provider, prefix, "files", files)) {
    if (name <= last) invalidArchive();
    last = name;
    names.add(prefix + name);
  }
  const scoped = {
    get(name: string) {
      if (!names.has(name)) invalidArchive();
      return provider.get(name);
    },
  };
  const body = await scoped.get(prefix + "pages/" + payload + ".bin");
  if (!body || body.length > maxRoot || bytesHash(body) !== payload) invalidArchive();
  const content = decodeUtf8(body);
  const data = readObject(JSON.parse(content));
  const header = headerFor(data.header, task);
  const pages = readArchivePages(data.pages);
  const basis = data.basis;
  if (
    typeof basis !== "string" ||
    !hashPattern.test(basis) ||
    canonicalJson({ basis, header, pages }) !== content ||
    canonicalJson(pages.frames) !== canonicalJson(frames) ||
    canonicalJson(header.covered) !== canonicalJson(covered) ||
    BigInt(clock) > BigInt(header.clock)
  )
    invalidArchive();
  return {
    header,
    pages,
    clock,
    basis,
    payload: content,
    reader: archivePageReader(scoped, prefix, pages),
  };
}

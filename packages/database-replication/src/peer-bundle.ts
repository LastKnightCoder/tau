import type Database from "better-sqlite3";
import * as encoding from "lib0/encoding";
import { Buffer } from "./bytes";
import {
  bytesHash,
  libraryObjectRoot,
  replicaObjectChallenge,
  replicaObjectExists,
} from "./objects";
import { classifyPeer } from "./peer-evidence";
import { smallPeerBytes } from "./receive-window";
import { decodeStoredPayload, encodeStoredPayload } from "./stored-payload";
import { StoredValueReader } from "./stored-values";
import type { ReplicaObjectProvider } from "./transport";

const maxBytes = 4 * 1024 * 1024;
const maxEntries = 4096;
const minimum = 256;

// 同一库最多五份不可变副本。大小跨档才生成后继，不能每次推进水位就再写一份。
export function peerBundleName(root: string, count: number) {
  if (count < minimum) return;
  const tier = 2 ** Math.floor(Math.log2(Math.min(count, maxEntries)));
  return root + "peer-bundles/v1/" + tier + ".bin";
}

export async function publishPeerBundle(
  db: Database.Database,
  scope: { source: string; epoch: string },
  provider: ReplicaObjectProvider,
  check: () => void,
  previous?: string
) {
  if (!provider.targetIdentity || !provider.proveObjects) return;
  const root = libraryObjectRoot(scope.source, scope.epoch);
  const count = db
    .prepare(
      "SELECT count(*) FROM (SELECT 1 FROM replica_peer_records WHERE status='known' AND published=1 LIMIT ?)"
    )
    .pluck()
    .get(maxEntries);
  const name = peerBundleName(root, Number(count));
  if (!name || name === previous) return previous;
  check();
  if (await replicaObjectExists(provider, name)) return name;

  // 切换同步目标后，本机历史不一定在新目标出现过。
  const prefix = root + "peers/";
  const read = db
    .prepare(
      "SELECT payload FROM replica_peer_records WHERE digest=? AND published=1 AND status='known' AND length(payload)<=?"
    )
    .pluck();
  const output = encoding.createEncoder();
  const cursors = new Set<string>();
  let after: string | undefined;
  let scanned = 0;
  let entries = 0;
  check();
  const all = await provider.listAll?.(prefix);
  scan: do {
    check();
    const page = all ? { names: all, next: undefined } : await provider.list(prefix, after);
    check();
    for (const path of page.names) {
      if (++scanned > maxEntries) break scan;
      if (scanned % 128 === 0) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        check();
      }
      if (!path.startsWith(prefix)) continue;
      const match = /^([a-f0-9]{64})\/([a-f0-9]{64})\.json$/.exec(path.slice(prefix.length));
      if (!match) continue;
      const bytes = read.get(match[2], smallPeerBytes) as Uint8Array | undefined;
      if (!bytes || bytesHash(bytes) !== match[2]) continue;
      const evidence = classifyPeer(bytes, scope);
      if (evidence.kind !== "known" || bytesHash(Buffer.from(evidence.record.actor)) !== match[1])
        continue;
      if (encoding.length(output) + bytes.length + 4 > maxBytes) break scan;
      encoding.writeVarUint8Array(output, bytes);
      entries++;
    }
    after = page.next;
    if (!after || scanned >= maxEntries || cursors.has(after) || !page.names.length) break;
    cursors.add(after);
  } while (cursors.size < maxEntries);
  if (entries < minimum) return;
  const raw = encoding.toUint8Array(output);
  const bytes = encodeStoredPayload(raw, raw.length, undefined, 1);
  if (bytes.length > maxBytes) return;
  check();
  await provider.putImmutable(name, bytes);
  return name;
}

type Entry = { name: string; digest: string };

export class PeerBundle {
  private pending?: Promise<Map<string, Uint8Array> | undefined>;

  constructor(
    private readonly provider: ReplicaObjectProvider,
    private readonly name: string
  ) {}

  private async read() {
    const bytes = await this.provider.get(this.name);
    if (!bytes || bytes.byteLength > maxBytes) return;
    const raw = decodeStoredPayload(bytes, () => undefined, maxBytes)?.bytes;
    if (!raw) return;
    const reader = new StoredValueReader(raw);
    const entries = new Map<string, Uint8Array>();
    while (reader.position < raw.length) {
      const payload = reader.data();
      if (!payload.length || payload.length > smallPeerBytes || entries.size >= maxEntries) return;
      const digest = bytesHash(payload);
      if (entries.has(digest)) return;
      entries.set(digest, payload);
    }
    return entries;
  }

  load() {
    return (this.pending ??= this.read().catch(() => undefined));
  }

  // 目录与副本只能提供候选字节。每轮仍从原路径逐件挑战，未命中交回正常下载。
  async verify(missing: readonly Entry[], check: () => void, stopped: () => boolean) {
    const confirmed = new Map<string, Uint8Array>();
    const entries = await this.load();
    if (stopped()) return confirmed;
    check();
    if (!entries) return confirmed;
    const candidates = missing.flatMap(({ name, digest }) => {
      const bytes = entries.get(digest);
      return bytes ? [{ name, bytes }] : [];
    });
    // 单次接收窗口最多 128 项，按现有协议每个请求最多核验 16 份原件。
    const verifyBatch = async (offset: number) => {
      if (stopped()) return;
      check();
      const batch = candidates.slice(offset, offset + 16).map(({ name, bytes }) => ({
        bytes,
        ...replicaObjectChallenge(name, bytes),
      }));
      const proofs = await this.provider
        .proveObjects?.(batch.map(({ name, nonce }) => ({ name, nonce })))
        .catch(() => null);
      if (stopped()) return;
      check();
      if (!proofs || proofs.length !== batch.length) {
        this.pending = Promise.resolve(undefined);
        return;
      }
      for (const [index, item] of batch.entries())
        if (proofs[index] === item.digest) confirmed.set(item.name, item.bytes);
    };
    await Promise.all(
      Array.from({ length: Math.ceil(candidates.length / 16) }, (_, i) => verifyBatch(i * 16))
    );
    return confirmed;
  }
}

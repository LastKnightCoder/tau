import { canonicalJson } from "@tau/db-schema/replication";
import { createHash } from "./crypto";
import { bytesHash } from "./objects";
import type {
  ReplicaRollupManifest,
  ReplicaRollupPart,
  ReplicaRollupSection,
} from "./rollup-transfer";

export interface RollupItem {
  readonly boundary?: string;
  readonly fingerprint: string;
  readonly size: number;
  encode(): Uint8Array;
}

export function wireItem(bytes: Uint8Array): RollupItem {
  return { fingerprint: bytesHash(bytes), size: bytes.byteLength, encode: () => bytes };
}

export interface PageSource {
  readonly first: string;
  readonly digest: string;
  readonly roots?: readonly string[];
}

export interface PlannedRollupPage {
  readonly source: PageSource;
  readonly prior?: ReplicaRollupPart;
  materialize(): readonly Uint8Array[];
}

export const rollupIndexLimit = 1024 * 1024;
const pageBytes = 4 * 1024 * 1024;
const pageItems = 1000;

function identify(items: readonly RollupItem[]): PageSource {
  const hash = createHash("sha256");
  for (const item of items) hash.update(item.fingerprint);
  return { first: items[0].fingerprint, digest: hash.digest("hex") };
}

/** 每个索引条目按位置绑定已认证的旧清单，只留来源摘要和大字段引用。 */
export function previousPages(
  manifest: ReplicaRollupManifest,
  index: string | undefined
): ReadonlyMap<string, { part: ReplicaRollupPart; source: PageSource }> | undefined {
  if (!index || index.length > rollupIndexLimit) return;
  let sources: unknown;
  try {
    sources = JSON.parse(index);
  } catch {
    return;
  }
  if (!Array.isArray(sources) || sources.length !== manifest.parts.length) return;
  const roots = new Set(manifest.fieldRoots);
  const referenced = new Set<string>();
  const digest = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
  const entries = new Map<string, { part: ReplicaRollupPart; source: PageSource }>();
  for (const [i, part] of manifest.parts.entries()) {
    const source: PageSource = sources[i];
    if (
      !source ||
      !digest(source.first) ||
      !digest(source.digest) ||
      (source.roots !== undefined &&
        (!Array.isArray(source.roots) || source.roots.some(root => !roots.has(root))))
    )
      return;
    for (const root of source.roots ?? []) referenced.add(root);
    entries.set(part.kind + source.first, { part, source });
  }
  if (referenced.size === roots.size) return entries;
}

/** 旧页首项仅用来查找候选，整页确认可复用时才切断相邻的变更记录。 */
export class RollupPages {
  private readonly changed: ChangedPages;
  private candidate?: {
    part: ReplicaRollupPart;
    source: PageSource;
    items: RollupItem[];
    bytes: number;
  };
  constructor(
    private readonly kind: ReplicaRollupSection,
    private readonly previous?: ReturnType<typeof previousPages>,
    stable = true
  ) {
    this.changed = new ChangedPages(stable);
  }

  *add(item: RollupItem): Generator<PlannedRollupPage> {
    const start = this.previous?.get(this.kind + item.fingerprint);
    const pending = this.candidate;
    if (
      pending &&
      (start || pending.items.length === pageItems || pending.bytes + item.size > pageBytes)
    )
      yield* this.resolve();
    if (start) this.candidate = { ...start, items: [], bytes: 0 };
    if (this.candidate) {
      this.candidate.items.push(item);
      this.candidate.bytes += item.size;
    } else yield* this.changed.add(item);
  }

  private *resolve(): Generator<PlannedRollupPage> {
    if (!this.candidate) return;
    const { items, part, source } = this.candidate;
    this.candidate = undefined;
    if (items.length !== part.items || identify(items).digest !== source.digest) {
      for (const item of items) yield* this.changed.add(item);
      return;
    }
    yield* this.changed.finish();
    yield { source, prior: part, materialize: () => items.map(item => item.encode()) };
  }

  *finish(): Generator<PlannedRollupPage> {
    yield* this.resolve();
    yield* this.changed.finish();
  }
}

class ChangedPages {
  private items: RollupItem[] = [];
  private pendingBytes = 0;

  constructor(private readonly stable: boolean) {}

  *add(item: RollupItem): Generator<PlannedRollupPage> {
    if (
      this.items.length &&
      (this.items.length === pageItems || this.pendingBytes + item.size > pageBytes)
    )
      yield* this.finish(this.stable ? item : undefined);
    this.items.push(item);
    this.pendingBytes += item.size;
  }

  *finish(next?: RollupItem): Generator<PlannedRollupPage> {
    let end = this.items.length;
    // 在页尾三分之一内选键摘要最小的下一页首项，少量增删后可重新对齐。
    if (next) {
      let least = next.boundary ?? next.fingerprint;
      let carry = 0;
      for (let i = end - 1; i > 0 && i * 3 >= this.items.length * 2; i--) {
        const item = this.items[i];
        carry += item.size;
        if (carry * 3 > this.pendingBytes || carry + next.size > pageBytes) break;
        const key = item.boundary ?? item.fingerprint;
        if (key < least) {
          least = key;
          end = i;
        }
      }
    }
    const items = this.items.splice(0, end);
    for (const item of items) this.pendingBytes -= item.size;
    if (!items.length) return;
    let page: Uint8Array[] = [],
      size = 0,
      start = 0;
    for (const item of items) {
      const bytes = item.encode();
      if (page.length && size + bytes.length > pageBytes) {
        const complete = page;
        yield {
          source: identify(items.slice(start, start + complete.length)),
          materialize: () => complete,
        };
        start += complete.length;
        page = [];
        size = 0;
      }
      page.push(bytes);
      size += bytes.length;
    }
    yield { source: identify(items.slice(start)), materialize: () => page };
  }
}

export function sameRollupEncoding(
  previous: ReplicaRollupManifest,
  next: Omit<ReplicaRollupManifest, "parts">
) {
  return (
    previous.source === next.source &&
    previous.epoch === next.epoch &&
    previous.protocolEpoch === next.protocolEpoch &&
    previous.schemaRevision === next.schemaRevision &&
    canonicalJson(previous.profiles) === canonicalJson(next.profiles) &&
    canonicalJson(previous.original) === canonicalJson(next.original) &&
    canonicalJson(previous.current) === canonicalJson(next.current)
  );
}

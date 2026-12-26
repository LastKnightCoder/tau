import { randomUUID } from "./crypto";
import { ReplicaProviderSessionChanged } from "./objects";
import type { ReplicaObjectProvider } from "./transport";

export type ReplicaListingProvider = Pick<
  ReplicaObjectProvider,
  "listAll" | "captureListingCheck" | "isCurrent" | "targetIdentity"
> &
  Partial<Pick<ReplicaObjectProvider, "list">>;

interface Scan {
  prefix: string;
  target?: string;
  check?: () => Promise<void>;
  names: readonly string[];
  offset: number;
}

/** 每次扫描或 Worker 任务独立创建。同前缀的并行扫描各自续读，末页释放目录。 */
export function createReplicaList(provider: ReplicaListingProvider): ReplicaObjectProvider["list"] {
  if (!provider.listAll && provider.list) return provider.list.bind(provider);
  const pending = new Map<string, Scan>();
  const paginated = new Set<string>();
  return async (prefix, after) => {
    if (!provider.list) throw new Error("REPLICA_ROLLUP_DISCOVERY_UNAVAILABLE");
    let scan: Scan;
    if (after === undefined) {
      const names = await provider.listAll?.(prefix);
      if (names === undefined) {
        paginated.add(prefix);
        return provider.list(prefix);
      }
      if (!Array.isArray(names)) throw new Error("REPLICA_REPLY_INVALID");
      scan = { prefix, target: provider.targetIdentity, names, offset: 0 };
    } else {
      const next = pending.get(after);
      if (!next && paginated.has(prefix)) return provider.list(prefix, after);
      if (!next || next.prefix !== prefix) throw new Error("REPLICA_REPLY_INVALID");
      pending.delete(after);
      if (next.check) await next.check();
      scan = next;
    }
    if (provider.isCurrent?.() === false || provider.targetIdentity !== scan.target)
      throw new ReplicaProviderSessionChanged("列举期间提供方已改变");
    const names = scan.names.slice(scan.offset, scan.offset + 256);
    scan.offset += names.length;
    if (scan.offset === scan.names.length) return { names };
    scan.check ??= provider.captureListingCheck?.();
    const next = randomUUID();
    pending.set(next, scan);
    return { names, next };
  };
}

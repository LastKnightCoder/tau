import type { ReplicaObjectProvider } from "./transport";
import { Buffer } from "./bytes";
import { createHash } from "./crypto";
import { canonicalJson } from "@tau/db-schema/replication";

export class ReplicaProviderSessionChanged extends Error {}

export const bytesHash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export function replicaObjectChallenge(name: string, bytes: Uint8Array) {
  const nonce = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  const digest = createHash("sha256")
    .update(`tau-object-v1\n${nonce}\n${name}\n`)
    .update(bytes)
    .digest("hex");
  return { name, nonce, digest };
}
export function libraryObjectRoot(source: string, epoch: string): string {
  return `tau-replica-v1/${bytesHash(Buffer.from(canonicalJson([source, epoch])))}/`;
}
export function schemaHistoryObjectName(source: string, epoch: string, hash: string): string {
  if (!/^[a-f0-9]{64}$/.test(hash))
    throw new Error("REPLICA_SCHEMA_HISTORY_INVALID: 规则见证摘要无效");
  return `${libraryObjectRoot(source, epoch)}schema-history/${hash}.json`;
}

/** 内容寻址对象已由不可变协议确认时，只查元数据，不重传原字节。 */
export async function replicaObjectExists(
  provider: ReplicaObjectProvider,
  name: string
): Promise<boolean> {
  let after: string | undefined,
    found = false;
  const cursors = new Set<string>();
  do {
    const page = await provider.list(name, after);
    if (
      !page ||
      !Array.isArray(page.names) ||
      page.names.length > 1 ||
      page.names.some(item => item !== name) ||
      (found && page.names.length) ||
      (page.next !== undefined && typeof page.next !== "string")
    )
      throw new Error("不可变对象的准确列举回执无效");
    if (page.next && (!page.names.length || cursors.has(page.next)))
      throw new Error("不可变对象的准确列举游标没有前进");
    found ||= page.names.length === 1;
    after = page.next || undefined;
    if (after) cursors.add(after);
  } while (after);
  return found;
}

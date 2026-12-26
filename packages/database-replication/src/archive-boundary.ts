import { assertCounter, readReplicaAppliedVector, readObject } from "@tau/db-schema/replication";
import { decodeUtf8 } from "./bytes";
import { invalidArchive } from "./archive-pages";
import type { archivePageReader } from "./archive-transfer";
import type { VerifiedReplicaRollup } from "./rollup-transfer";

export interface ArchiveBoundary {
  root: string;
  target: string;
  clock: string;
  cleaned?: true;
  covered: Readonly<Record<string, string>>;
}
export function archiveBoundary(bytes: Uint8Array): ArchiveBoundary | undefined {
  const raw = readObject(JSON.parse(decodeUtf8(bytes))).archive;
  if (raw === undefined) return;
  const { root, target, clock, covered, cleaned } = readObject(raw);
  if (
    (cleaned !== undefined && cleaned !== true) ||
    typeof root !== "string" ||
    !/^[0-9a-f]{64}$/.test(root) ||
    typeof target !== "string" ||
    !/^[0-9a-f]{64}$/.test(target)
  )
    invalidArchive();
  assertCounter(clock, true);
  return {
    root,
    target,
    clock,
    ...(cleaned ? { cleaned: true as const } : {}),
    covered: readReplicaAppliedVector(covered),
  };
}

export function coveredEvent(covered: ArchiveBoundary["covered"], id: string) {
  const at = id.lastIndexOf("#");
  const actor = id.slice(0, at),
    sequence = id.slice(at + 1);
  return (
    at > 0 &&
    Object.hasOwn(covered, actor) &&
    /^[1-9][0-9]{0,18}$/.test(sequence) &&
    BigInt(sequence) <= BigInt(covered[actor])
  );
}

// 普通滚动清单中的自报字段不能让导入端跳过全史核验。
export const archiveInstallations = new WeakMap<
  VerifiedReplicaRollup,
  {
    manifest: string;
    payload?: string;
    boundary: ArchiveBoundary;
    reader: ReturnType<typeof archivePageReader>;
    check(actor?: string): Promise<void>;
  }
>();

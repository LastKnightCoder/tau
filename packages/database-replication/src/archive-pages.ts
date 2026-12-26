import { canonicalJson, readObject } from "@tau/db-schema/replication";
import { decodeUtf8, encodeUtf8 } from "./bytes";
import { bytesHash } from "./objects";
import type { ReplicaObjectProvider } from "./transport";

export interface ArchiveDirectory {
  readonly hash: string;
  readonly count: number;
  readonly height: number;
}
type Kind = "parts" | "frames" | "fields" | "files";
type Writer = Pick<ReplicaObjectProvider, "putImmutable">;
type Reader = Pick<ReplicaObjectProvider, "get">;
const pageLimit = 256 * 1024;
const hashPattern = /^[0-9a-f]{64}$/;

export function invalidArchive(): never {
  throw new Error("REPLICA_ARCHIVE_INVALID: 归档材料不完整或与确认范围不符");
}

export function archiveDirectory(input: unknown): ArchiveDirectory {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalidArchive();
  const value = readObject(input);
  const { hash, count, height } = value;
  if (
    typeof hash !== "string" ||
    !hashPattern.test(hash) ||
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 0 ||
    typeof height !== "number" ||
    !Number.isInteger(height) ||
    height < 0 ||
    height > 8 ||
    (!count && height !== 0) ||
    Object.keys(value).length !== 3
  )
    invalidArchive();
  return { hash, count, height };
}
function entry(kind: Kind, value: unknown): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 4096 ||
    encodeUtf8(value).length > 4096 ||
    (kind === "files"
      ? !/^(pages|directories)\/[a-f0-9]{64}\.bin$/.test(value)
      : kind !== "parts" && !hashPattern.test(value))
  )
    invalidArchive();
  return value;
}
interface Level {
  offset: number;
  count: number;
  size: number;
  items: (string | ArchiveDirectory)[];
}

// 各层仅保留一个未封口的页。偏移绑定目录中的位置，相同内容的条目仍可复用。
export class ArchiveDirectoryWriter {
  private levels: Level[] = [];
  private finished = false;
  constructor(
    private provider: Writer,
    private root: string,
    private kind: Kind
  ) {}
  private async seal(height: number): Promise<ArchiveDirectory> {
    const level = this.levels[height];
    const { offset, count, items } = level;
    const bytes = encodeUtf8(canonicalJson({ kind: this.kind, height, offset, items }));
    if (bytes.length > pageLimit) invalidArchive();
    const hash = bytesHash(bytes);
    await this.provider.putImmutable(this.root + "directories/" + hash + ".bin", bytes);
    this.levels[height] = { offset: offset + count, count: 0, size: 0, items: [] };
    return { height, count, hash };
  }
  private async append(height: number, value: string | ArchiveDirectory): Promise<void> {
    if (height > 8 || this.finished) invalidArchive();
    let level = (this.levels[height] ??= { offset: 0, count: 0, size: 0, items: [] });
    const size = encodeUtf8(canonicalJson(value)).length + 1;
    if (level.size + size > pageLimit - 128 || level.items.length >= 2048) {
      await this.append(height + 1, await this.seal(height));
      level = this.levels[height];
    }
    level.items.push(value);
    level.size += size;
    level.count += typeof value === "string" ? 1 : value.count;
    if (!Number.isSafeInteger(level.offset + level.count)) invalidArchive();
  }
  add(value: string) {
    return this.append(0, entry(this.kind, value));
  }
  async finish() {
    if (this.finished) invalidArchive();
    if (!this.levels.length) this.levels.push({ offset: 0, count: 0, size: 0, items: [] });
    for (let height = 0; height < this.levels.length - 1; height++)
      await this.append(height + 1, await this.seal(height));
    this.finished = true;
    return this.seal(this.levels.length - 1);
  }
}
export async function writeArchiveDirectory(
  provider: Writer,
  root: string,
  kind: Kind,
  entries: AsyncIterable<string> | Iterable<string>
) {
  const writer = new ArchiveDirectoryWriter(provider, root, kind);
  for await (const item of entries) await writer.add(item);
  return writer.finish();
}
export async function* readArchiveDirectory(
  provider: Reader,
  root: string,
  kind: Kind,
  directory: ArchiveDirectory
): AsyncGenerator<string> {
  async function* read(node: ArchiveDirectory, offset: number): AsyncGenerator<string> {
    const bytes = await provider.get(root + "directories/" + node.hash + ".bin");
    if (!bytes || bytes.length > pageLimit || bytesHash(bytes) !== node.hash) invalidArchive();
    let items: unknown;
    try {
      const text = decodeUtf8(bytes);
      items = readObject(JSON.parse(text)).items;
      if (
        !Array.isArray(items) ||
        items.length > 2048 ||
        canonicalJson({ kind, height: node.height, offset, items }) !== text
      )
        invalidArchive();
    } catch {
      invalidArchive();
    }
    let count = 0;
    if (node.height === 0) {
      if (items.length !== node.count) invalidArchive();
      for (const value of items) yield entry(kind, value);
      return;
    }
    for (const value of items) {
      const child = archiveDirectory(value);
      if (child.height !== node.height - 1 || !child.count || child.count > node.count - count)
        invalidArchive();
      yield* read(child, offset + count);
      count += child.count;
    }
    if (count !== node.count) invalidArchive();
  }
  yield* read(archiveDirectory(directory), 0);
}

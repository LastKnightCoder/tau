import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { APP_FEEDBACK_LIMITS, type AppFeedbackCrash } from "@/types/app-feedback";

export type CrashSession = Omit<AppFeedbackCrash, "crashedAt" | "code" | "module" | "offset">;
const retentionMs = 7 * 24 * 3600_000;
const hex = (value: number | bigint) => `0x${value.toString(16)}`;

// Crashpad 也会记录子进程。只认同一会话中与主进程 PID 相符的 MINIDUMP_MISC_INFO。
export function describeMainCrash(
  bytes: Buffer,
  session: CrashSession
): AppFeedbackCrash | undefined {
  if (bytes.length < 32 || bytes.readUInt32LE(0) !== 0x504d444d) return;
  const count = bytes.readUInt32LE(8);
  const directory = bytes.readUInt32LE(12);
  if (count > 256 || directory < 32 || directory + count * 12 > bytes.length) return;
  const streams = new Map<number, Buffer>();
  for (let index = 0; index < count; index++) {
    const entry = directory + 12 * index;
    const length = bytes.readUInt32LE(entry + 4);
    const start = bytes.readUInt32LE(entry + 8);
    if (start + length > bytes.length) return;
    streams.set(bytes.readUInt32LE(entry), bytes.subarray(start, start + length));
  }
  const misc = streams.get(15);
  const exception = streams.get(6);
  if (
    !misc ||
    misc.length < 12 ||
    !(misc.readUInt32LE(4) & 1) ||
    misc.readUInt32LE(8) !== session.pid ||
    !exception ||
    exception.length < 168
  )
    return;
  const report: AppFeedbackCrash = {
    ...session,
    crashedAt: new Date(bytes.readUInt32LE(20) * 1000).toISOString(),
    code: hex(exception.readUInt32LE(8)),
  };
  const modules = streams.get(4);
  if (!modules || modules.length < 4) return report;
  // 访问异常的地址可能指向数据页，用异常线程的指令指针定位代码模块。
  const context = exception.readUInt32LE(164);
  const size = exception.readUInt32LE(160);
  const pc = session.arch === "arm64" ? 264 : session.arch === "x64" ? 248 : undefined;
  const address =
    pc !== undefined && size >= pc + 8 && context + size <= bytes.length
      ? bytes.readBigUInt64LE(context + pc) || exception.readBigUInt64LE(24)
      : exception.readBigUInt64LE(24);
  // MINIDUMP_MODULE 每项 108 字节，模块名是文件内绝对 RVA 指向的 UTF-16 字符串。
  const end = Math.min(modules.length, 4 + modules.readUInt32LE(0) * 108);
  for (let pos = 4; pos + 108 <= end; pos += 108) {
    const offset = address - modules.readBigUInt64LE(pos);
    if (offset < 0n || offset >= BigInt(modules.readUInt32LE(pos + 8))) continue;
    const name = modules.readUInt32LE(pos + 20);
    if (name + 4 > bytes.length) break;
    const length = bytes.readUInt32LE(name);
    if (length > 65536 || length % 2 || name + 4 + length > bytes.length) break;
    const base = path.win32.basename(bytes.toString("utf16le", name + 4, name + 4 + length));
    if (base && !/\p{Cc}/u.test(base)) {
      report.module = base.slice(0, 160);
      report.offset = hex(offset);
    }
    break;
  }
  return report;
}

async function readBounded(file: string, limit: number) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || !stat.size || stat.size > limit) return;
  const handle = await fs.open(file, "r");
  try {
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead === buffer.length) return buffer;
  } finally {
    await handle.close();
  }
}

async function sessionInfo(dir: string): Promise<CrashSession | undefined> {
  const data = await readBounded(path.join(dir, "session.json"), 4096);
  if (!data) return;
  const { sessionId, buildId, appVersion, platform, arch, osVersion, pid } = JSON.parse(
    data.toString("utf8")
  );
  if (
    sessionId !== path.basename(dir) ||
    !Number.isSafeInteger(pid) ||
    ![buildId, appVersion, platform, arch, osVersion].every(
      item => typeof item === "string" && /^[\w.+-]{1,100}$/.test(item)
    )
  )
    return;
  return { sessionId, buildId, appVersion, platform, arch, osVersion, pid };
}

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export class PendingCrash {
  readonly info;
  constructor(
    private file: string,
    readonly summary: AppFeedbackCrash,
    bytes: Buffer
  ) {
    this.info = { id: digest(bytes), size: bytes.length, crashedAt: summary.crashedAt };
  }
  get expiresAt() {
    return Date.parse(this.info.crashedAt) + retentionMs;
  }

  async read(id: string) {
    if (id !== this.info.id || this.expiresAt <= Date.now()) return;
    const bytes = await readBounded(this.file, APP_FEEDBACK_LIMITS.crashBytes);
    if (bytes && digest(bytes) === id) return { bytes, summary: this.summary };
  }
  async remove() {
    await fs.unlink(this.file);
  }
}

// 每次启动仅保留最近一份未发送的主进程转储，当前 Crashpad 数据库始终由它自己管理。
export async function recoverCrash(
  root: string,
  current: string
): Promise<PendingCrash | undefined> {
  let latest: PendingCrash | undefined;
  let keep: { dir: string; file: string } | undefined;
  const stale: string[] = [];
  const dumps: string[] = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === current || !/^[a-f0-9-]{36}$/i.test(entry.name))
      continue;
    const dir = path.join(root, entry.name);
    stale.push(dir);
    const session = await sessionInfo(dir).catch(() => undefined);
    if (!session) continue;
    const children = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    const locations = [
      dir,
      ...children.filter(item => item.isDirectory()).map(item => path.join(dir, item.name)),
    ];
    for (const location of locations) {
      const entries = await fs.readdir(location, { withFileTypes: true }).catch(() => []);
      for (const item of entries) {
        if (!item.isFile() || !item.name.endsWith(".dmp")) continue;
        const file = path.join(location, item.name);
        dumps.push(file);
        const bytes = await readBounded(file, APP_FEEDBACK_LIMITS.crashBytes).catch(
          () => undefined
        );
        const summary = bytes && describeMainCrash(bytes, session);
        if (
          !bytes ||
          !summary ||
          Date.parse(summary.crashedAt) > Date.now() ||
          Date.parse(summary.crashedAt) <= Date.now() - retentionMs ||
          (latest && latest.summary.crashedAt >= summary.crashedAt)
        )
          continue;
        latest = new PendingCrash(file, summary, bytes);
        keep = { dir, file };
      }
    }
  }
  const cleanupFailed = () => console.warn("[crash] 无法清理旧的崩溃文件");
  for (const dir of stale) {
    if (dir !== keep?.dir) await fs.rm(dir, { recursive: true, force: true }).catch(cleanupFailed);
  }
  if (keep) {
    for (const file of dumps) {
      if (file.startsWith(keep.dir + path.sep) && file !== keep.file)
        await fs.unlink(file).catch(cleanupFailed);
    }
  }
  return latest;
}

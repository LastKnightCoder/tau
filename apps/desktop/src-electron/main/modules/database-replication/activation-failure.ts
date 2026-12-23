import {
  replicaDiagnosticError,
  ReplicaReferenceMissing,
} from "@tau/database-replication/diagnostics";

const systemCodes = new Set([
  "EEXIST",
  "ENOENT",
  "EACCES",
  "EPERM",
  "ENOSPC",
  "EROFS",
  "EMFILE",
  "ENOTDIR",
  "EISDIR",
  "EIO",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "SQLITE_CANTOPEN",
  "SQLITE_PERM",
  "SQLITE_AUTH",
  "SQLITE_NOMEM",
  "SQLITE_TOOBIG",
  "SQLITE_SCHEMA",
  "SQLITE_MISMATCH",
  "SQLITE_BUSY_SNAPSHOT",
  "SQLITE_READONLY_DBMOVED",
  "SQLITE_IOERR_READ",
  "SQLITE_IOERR_WRITE",
  "SQLITE_IOERR_FSYNC",
  "UNSUPPORTED_DOCUMENT",
  "INVALID_DOCUMENT",
  "REPLICA_BASELINE_NOT_READY",
  "REPLICA_BACKUP_FAILED",
]);
const mismatches = new Set([
  "foreign-document",
  "baseline-kind",
  "baseline-digest",
  "baseline-source",
  "baseline-format",
  "baseline-metadata",
  "documentId",
  "baselineId",
  "epoch",
  "version",
]);
const reasons = [
  ["session-incomplete", /会话文件身份不一致或尾部未完成|会话本机原件身份或尾部无效/],
  ["session-projection", /会话接收投影|接收会话的原始材料|会话本机记录尚未归档/],
  ["session-reference", /会话历史引用|会话记录父节点|会话记录引用/],
  ["session-integrity", /不可变材料|会话日志记录摘要|会话日志记录身份/],
  ["session-resource", /会话原件或附件|会话接收原字节/],
  ["lock-busy", /正在同步|文件租约/],
  ["schema", /结构升级|结构已变化|未分类/],
  ["baseline-required", /旧会话快照缺少原始基线/],
  ["baseline-source", /原始基线不属于此资料库|资源迁移缺少同源正文身份/],
  ["checkpoint-not-covered", /本机会话未覆盖主库检查点/],
  ["baseline-binding", /正文身份不匹配|核对原始基线/],
  ["identity-changed", /不能更换原文档身份|核对历史版本间/],
  ["identity-invalid", /文档身份、基线或代次无效|读取快照身份|读取文档身份/],
  ["history-chain", /身份链不完整|缺少前一版本|缺少检查点/],
  ["history-dependency", /先行结构/],
  ["history-decode", /解码历史版本|历史载荷/],
  ["history-unsealed", /尚未封口/],
  ["manifest-mismatch", /历史资源来源与已存清单不符|历史资源清单与原版本不一致/],
  ["manifest-missing", /缺少清单|清单尚未接收/],
  ["resource-external", /库外文件/],
  ["resource-unresolved", /资源来源不可用/],
  ["capacity", /预算|容量/],
  ["changed", /已变化|已更换|失效/],
  ["contract", /契约/],
  ["constraint", /constraint/i],
] as const;

// 错误及 cause 可能来自文件系统、插件或远端。仅输出已知分类和代码位置。
export function activationFailure(error: unknown) {
  const causes = [];
  try {
    for (let depth = 0; error instanceof Error && depth < 5; depth++) {
      const code: unknown = Reflect.get(error, "code");
      const message = error.message.slice(0, 2048);
      const head = message.split(":", 1)[0] ?? "";
      const sites = error.stack
        ?.slice(0, 4096)
        .split("\n")
        .slice(1)
        .flatMap(line => {
          const match = /^\s*at .+:(\d{1,8}):(\d{1,8})\)?$/.exec(line);
          return match ? [match[1] + ":" + match[2]] : [];
        })
        .slice(0, 3);
      const mismatch: unknown = Reflect.get(error, "historyMismatch");
      const index = Reflect.get(error, "historyIndex");
      const length = Reflect.get(error, "historyLength");
      causes.push({
        ...(error instanceof ReplicaReferenceMissing ? { reference: error.reference } : {}),
        ...(Number.isSafeInteger(index) && Number.isSafeInteger(length)
          ? {
              historyIndex: index,
              historyLength: length,
              historyCheckpoint: Reflect.get(error, "historyCheckpoint") === true,
              mismatch:
                typeof mismatch === "string" && mismatches.has(mismatch) ? mismatch : undefined,
            }
          : {}),
        code:
          typeof code === "string" && systemCodes.has(code)
            ? code
            : systemCodes.has(head)
              ? head
              : replicaDiagnosticError(error),
        reason: reasons.find(([, pattern]) => pattern.test(message))?.[0],
        sites,
      });
      error = error.cause;
    }
  } catch {
    // 异常对象的属性也可能抛错。
  }
  return causes;
}

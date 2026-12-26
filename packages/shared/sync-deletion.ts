/** 仅在调用 deleteObjects 的边界把服务商错误转换为跨进程可识别的错误码。 */
export function syncDeletionError(error: unknown): unknown {
  const field = (value: unknown, key: string): unknown =>
    value && typeof value === "object" ? Reflect.get(value, key) : undefined;
  const status =
    field(error, "status") ??
    field(error, "statusCode") ??
    field(field(error, "$metadata"), "httpStatusCode") ??
    field(field(error, "response"), "status");
  const message = typeof error === "string" ? error : field(error, "message");
  // 退避秒数也可能是 403，不能把它当成拒绝删除的状态码。
  if (typeof message === "string" && /^REPLICA_HTTP_(429|503)(?::|$)/.test(message)) return error;
  if (
    String(status) === "403" ||
    [field(error, "code"), field(error, "Code"), field(error, "name"), message].some(
      value =>
        typeof value === "string" &&
        /\b(?:AccessDenied|Forbidden|REPLICA_DELETE_FORBIDDEN|REPLICA_HTTP_403|403)\b/i.test(value)
    )
  )
    return new Error("REPLICA_DELETE_FORBIDDEN");
  return error;
}

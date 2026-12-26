export interface NetworkFailure {
  readonly code: string;
  readonly stage?: "headers" | "body";
}

const codes = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_RES_CONTENT_LENGTH_MISMATCH",
  "UND_ERR_RESPONSE_EXCEEDED_MAX_SIZE",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_REVOKED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "ERR_TLS_HANDSHAKE_TIMEOUT",
  "EPROTO",
  "Z_DATA_ERROR",
  "Z_BUF_ERROR",
  "FETCH_DNS",
  "FETCH_TLS",
  "FETCH_CONNECT",
  "FETCH_CANCELLED",
  "FETCH_INCOMPLETE",
  "FETCH_REDIRECT_LIMIT",
  "FETCH_REDIRECT_BLOCKED",
  "FETCH_UNKNOWN",
]);

export function isNetworkCode(code: string) {
  return codes.has(code) || /^HTTP_[45]\d{2}$/.test(code);
}

// 诊断不回填 code、status 或 cause，避免影响调用方的重试与取消判断。
const failures = new WeakMap<object, NetworkFailure>();

export function rememberNetworkFailure(error: Error, failure?: NetworkFailure) {
  if (!failure || typeof failure.code !== "string" || !isNetworkCode(failure.code)) return;
  const { code, stage } = failure;
  // 多个请求可以共用同一个 signal.reason，阶段不一致时无法从异常身份区分。
  const previous = failures.get(error);
  const knownStage =
    (stage === "headers" || stage === "body") && (!previous || stage === previous.stage);
  failures.set(error, knownStage ? { code, stage } : { code });
}

function field(value: unknown, key: string): unknown {
  try {
    if (value && typeof value === "object") return Reflect.get(value, key);
  } catch {
    // 外部异常的属性可能不可读。
  }
}

export function networkFailure(
  error: unknown,
  stage?: NetworkFailure["stage"]
): NetworkFailure | undefined {
  let fallback: string | undefined;
  for (let depth = 0; depth < 5 && error; depth++, error = field(error, "cause")) {
    const name = field(error, "name");
    if (name === "AbortError") return;
    const saved = typeof error === "object" && failures.get(error);
    if (saved) return saved;
    const status =
      field(error, "status") ??
      field(error, "statusCode") ??
      field(field(error, "$metadata"), "httpStatusCode") ??
      field(field(error, "response"), "status");
    if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599)
      return { code: `HTTP_${status}`, stage };
    const code = field(error, "code");
    if (typeof code === "string" && isNetworkCode(code)) return { code, stage };
    const message = typeof error === "string" ? error : field(error, "message");
    if (message === "redirect count exceeded") return { code: "FETCH_REDIRECT_LIMIT", stage };
    if (message === "unexpected redirect") return { code: "FETCH_REDIRECT_BLOCKED", stage };
    if (name === "TimeoutError") fallback = "ETIMEDOUT";
    if (
      name === "NetworkError" ||
      message === "Failed to fetch" ||
      message === "fetch failed" ||
      message === "Load failed"
    )
      fallback ??= "FETCH_UNKNOWN";
  }
  if (fallback || stage) return { code: fallback ?? "FETCH_UNKNOWN", stage };
}

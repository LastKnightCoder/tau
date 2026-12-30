import type { VideoStream } from "@tau/plugins";
import { createSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { connect as connectTls } from "node:tls";
import { createMediaTunnel } from "./media-tunnel";
import { Readable } from "node:stream";
import { createBrotliDecompress, createUnzip } from "node:zlib";

export const PROACTIVE_REFRESH_MARGIN_MS = 15_000;

const NETWORK_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EADDRNOTAVAIL",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "CERT_HAS_EXPIRED",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

// 多地址连接的错误原文可能包含地址和凭据，只保留可识别的类别。
function networkDiagnostic(error: unknown) {
  const codes = new Set<string>();
  for (const cause of error instanceof AggregateError ? error.errors : [error]) {
    if (!(cause instanceof Error) || !("code" in cause) || typeof cause.code !== "string") continue;
    if (NETWORK_CODES.has(cause.code)) codes.add(cause.code);
    else if (/^ERR_(TLS|SSL)_/.test(cause.code)) codes.add("TLS");
  }
  return codes.size ? `network:${[...codes].join(",")}` : "network";
}

export class VideoStreamRequestError extends Error {
  readonly diagnostic: string;

  constructor(
    readonly code: "destination" | "network" | "timeout" | "redirect" | "playlist",
    failure?: unknown
  ) {
    super("无法读取视频来源，请检查地址、网络或访问权限后重试");
    this.name = "VideoStreamRequestError";
    this.diagnostic = code === "network" ? networkDiagnostic(failure) : code;
  }
}

const blocked = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const)
  blocked.addSubnet(address, prefix);
blocked.addSubnet("2001::", 23, "ipv6");
blocked.addSubnet("2001:db8::", 32, "ipv6");
blocked.addSubnet("2002::", 16, "ipv6");
blocked.addSubnet("3fff::", 20, "ipv6");

export function isPublicVideoAddress(address: string): boolean {
  const family = isIP(address);
  return family === 4
    ? !blocked.check(address, "ipv4")
    : family === 6 && /^[23]/i.test(address) && !blocked.check(address, "ipv6");
}

export function videoStreamUrl(value: string, base?: string): URL {
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    throw new VideoStreamRequestError("destination");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.href.length > 16384 ||
    (isIP(hostname)
      ? !isPublicVideoAddress(hostname)
      : !hostname.includes(".") ||
        /(?:^|\.)(localhost|local|internal|home|home\.arpa|lan)\.?$/i.test(hostname))
  )
    throw new VideoStreamRequestError("destination");
  url.hash = "";
  return url;
}

export type VideoStreamResponse = Pick<Response, "status" | "ok" | "headers" | "body" | "url">;
export interface VideoStreamRequestOptions {
  proxy?: string;
  method: "GET" | "HEAD";
  headers: Record<string, string>;
  signal: AbortSignal;
  redirect: "manual";
}
export type VideoStreamFetch = (
  url: string,
  options: VideoStreamRequestOptions
) => Promise<VideoStreamResponse>;

function responseBody(source: Readable): ReadableStream<Uint8Array<ArrayBuffer>> {
  const iterator: AsyncIterator<Uint8Array<ArrayBuffer>> = source[Symbol.asyncIterator]();
  let cancelled = false;
  return new ReadableStream({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (cancelled) return;
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        if (!cancelled) controller.error(error);
      }
    },
    async cancel() {
      cancelled = true;
      source.destroy();
      try {
        await iterator.return?.();
      } catch {
        /* 取消时的流错误由在途读取接收。 */
      }
    },
  });
}

// 虚拟地址只在媒体连接中识别，不改变公网地址的定义。保留隧道自身和网关所在的前四个地址。
const tunnelPool = new BlockList();
tunnelPool.addRange("198.18.0.4", "198.19.255.254");
tunnelPool.addRange("fdfe:dcba:9876::4", "fdfe:dcba:9876::1:fffe", "ipv6");

function tunnelAddress(address: string) {
  return isIP(address) === 4
    ? tunnelPool.check(address, "ipv4")
    : address.toLowerCase().startsWith("fdfe:") && tunnelPool.check(address, "ipv6");
}

/** 让系统选择到目标的出接口，不发送数据。后续 HTTPS 连接绑定同一源地址。 */
async function tunnelSource(address: string, port: number): Promise<string> {
  const ipv4 = isIP(address) === 4;
  const socket = createSocket(ipv4 ? "udp4" : "udp6");
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.connect(port, address, resolve);
    });
    const local = socket.address().address;
    if (ipv4 ? /^198\.18\.0\.[12]$/.test(local) : /^fdfe:dcba:9876::[12]$/i.test(local))
      return local;
  } catch {
    // 路由不可用时保持拒绝。
  } finally {
    socket.close();
  }
  throw new VideoStreamRequestError("destination");
}

/** 每次连接使用刚校验过的地址，重定向由调用方逐跳校验。 */
export const requestVideoStream: VideoStreamFetch = async (value, options) => {
  const url = videoStreamUrl(value);
  options.signal.throwIfAborted();
  const addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ""), { all: true }).catch(
    error => {
      options.signal.throwIfAborted();
      throw new VideoStreamRequestError("network", error);
    }
  );
  options.signal.throwIfAborted();
  if (!addresses.length) throw new VideoStreamRequestError("destination");
  let address = addresses[0];
  let localAddress: string | undefined;
  if (!addresses.every(item => isPublicVideoAddress(item.address))) {
    if (url.protocol !== "https:" || !addresses.every(item => tunnelAddress(item.address)))
      throw new VideoStreamRequestError("destination");
    address = addresses.find(item => item.family === 4) ?? address;
    localAddress = await tunnelSource(address.address, Number(url.port || 443));
    options.signal.throwIfAborted();
  }
  let createConnection: (() => ReturnType<typeof connectTls>) | undefined;
  if (options.proxy) {
    if (url.protocol !== "https:" || url.port) throw new VideoStreamRequestError("destination");
    const proxy = new URL(options.proxy);
    // 虚拟地址只在当前设备的路由表中有效。
    if (localAddress && !["127.0.0.1", "[::1]", "localhost"].includes(proxy.hostname))
      throw new VideoStreamRequestError("destination");
    const tunnel = createMediaTunnel(proxy);
    const socket = await tunnel(address.address, options.signal).catch(error => {
      options.signal.throwIfAborted();
      throw new VideoStreamRequestError("network", error);
    });
    if (options.signal.aborted) {
      socket.destroy();
      options.signal.throwIfAborted();
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    createConnection = () =>
      connectTls({ socket, host, servername: isIP(host) ? undefined : host });
  }
  // 直连交给 Node 在已校验的地址间切换；代理和虚拟网卡只使用已绑定的目标。
  const targets = localAddress || createConnection ? [address] : addresses;
  return new Promise((resolve, reject) => {
    const outgoing = (url.protocol === "https:" ? httpsRequest : httpRequest)(
      url,
      {
        method: options.method,
        headers: options.headers,
        signal: options.signal,
        ...(createConnection ? { createConnection } : { agent: false as const }),
        ...(targets.length > 1 ? { autoSelectFamily: true } : { family: address.family }),
        localAddress,
        lookup: (_hostname, opts, callback) => {
          if (opts.all) callback(null, targets);
          else callback(null, address.address, address.family);
        },
      },
      incoming => {
        const status = incoming.statusCode ?? 502;
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (value !== undefined)
            headers.set(name, Array.isArray(value) ? value.join(", ") : value);
        }
        const encoding = headers.get("content-encoding");
        const decoder =
          options.method === "GET" &&
          (/^(gzip|deflate)$/i.test(encoding ?? "")
            ? createUnzip()
            : /^br$/i.test(encoding ?? "")
              ? createBrotliDecompress()
              : undefined);
        let body: Readable = incoming;
        if (decoder) {
          incoming.on("error", error => decoder.destroy(error));
          decoder.once("close", () => incoming.destroy());
          body = incoming.pipe(decoder);
          headers.delete("content-encoding");
          headers.delete("content-length");
        }
        resolve({
          status,
          ok: status >= 200 && status < 300,
          headers,
          body: responseBody(body),
          url: url.href,
        });
      }
    );
    outgoing.setTimeout(30_000, () => outgoing.destroy(new VideoStreamRequestError("timeout")));
    outgoing.once("error", error =>
      reject(
        options.signal.aborted
          ? options.signal.reason
          : error instanceof VideoStreamRequestError
            ? error
            : new VideoStreamRequestError("network", error)
      )
    );
    outgoing.end();
  });
};

const STRIPPED_UPSTREAM_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authorization",
  "proxy-authenticate",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
]);

/** 下载与播放共用逐跳校验，凭证只发送给原始播放源的同源地址。 */
export async function fetchMediaStream(
  stream: VideoStream,
  options: {
    url?: string;
    method?: "GET" | "HEAD";
    range?: string;
    ifRange?: string;
    signal: AbortSignal;
    fetchImpl?: VideoStreamFetch;
    proxy?: string;
  }
): Promise<VideoStreamResponse> {
  const origin = videoStreamUrl(stream.url).origin;
  let url = videoStreamUrl(options.url ?? stream.url);
  const fetchImpl = options.fetchImpl ?? requestVideoStream;
  for (let redirects = 0; redirects <= 5; redirects++) {
    options.signal.throwIfAborted();
    const headers: Record<string, string> = {};
    if (url.origin === origin) {
      for (const [key, value] of Object.entries(stream.headers ?? {})) {
        if (!STRIPPED_UPSTREAM_HEADERS.has(key.toLowerCase())) headers[key.toLowerCase()] = value;
      }
    }
    if (options.range) headers.range = options.range;
    if (options.ifRange) headers["if-range"] = options.ifRange;
    headers["accept-encoding"] = "identity";
    const response = await fetchImpl(url.href, {
      method: options.method ?? "GET",
      ...(options.proxy ? { proxy: options.proxy } : {}),
      headers,
      redirect: "manual",
      signal: options.signal,
    });
    if (![301, 302, 303, 307, 308].includes(response.status))
      return {
        status: response.status,
        ok: response.ok,
        headers: response.headers,
        body: response.body,
        url: url.href,
      };
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (!location) throw new VideoStreamRequestError("redirect");
    const next = videoStreamUrl(location, url.href);
    if (url.protocol === "https:" && next.protocol !== "https:")
      throw new VideoStreamRequestError("destination");
    url = next;
  }
  throw new VideoStreamRequestError("redirect");
}

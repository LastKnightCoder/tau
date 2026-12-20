import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createServer } from "node:http";
import type { Duplex } from "node:stream";
import { createMediaTunnel } from "./media-tunnel";
import {
  VideoStreamRequestError,
  isPublicVideoAddress,
  videoStreamUrl,
} from "./online-video-stream-request";

const TIMEOUT = 30_000;

/** yt-dlp 的 HTTPS 请求逐次经过公网 DNS 校验；代理也只连接校验后的 IP。 */
export async function createMediaExtractProxy(upstream: string | undefined, signal: AbortSignal) {
  signal.throwIfAborted();
  const proxy = upstream ? new URL(upstream) : undefined;
  const token = randomUUID();
  const authorization = `Basic ${Buffer.from(`${token}:`).toString("base64")}`;
  const lifetime = new AbortController();
  const sockets = new Set<Duplex>();
  const watch = <T extends Duplex>(socket: T): T => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    return socket;
  };
  const tunnel = createMediaTunnel(proxy, watch);

  // 不转发明文 HTTP，重定向不能使 HTTPS 提取任务降级或绕过 CONNECT 校验。
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(403).end();
  });
  server.on("connection", socket => {
    watch(socket);
    socket.setTimeout(TIMEOUT, () => socket.destroy());
  });
  server.on("connect", (request, client, head) => {
    const controller = new AbortController();
    client.once("close", () => controller.abort());
    const scoped = AbortSignal.any([lifetime.signal, signal, controller.signal]);
    const reject = (status: number) => {
      if (!client.destroyed) client.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\n\r\n`);
    };
    void (async () => {
      if (request.headers["proxy-authorization"] !== authorization) return reject(407);
      if (!/^(?:\[[a-f\d:]+\]|[a-z\d_.-]+):443$/i.test(request.url ?? "")) return reject(403);
      const url = videoStreamUrl(`https://${request.url}`);
      const addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ""), { all: true });
      scoped.throwIfAborted();
      if (!addresses.length || addresses.some(item => !isPublicVideoAddress(item.address)))
        return reject(403);
      const socket = await tunnel(addresses[0].address, scoped);
      if (scoped.aborted || client.destroyed) {
        socket.destroy();
        return;
      }
      client.on("error", () => socket.destroy());
      socket.on("error", () => client.destroy());
      socket.once("close", () => client.destroy());
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) socket.write(head);
      client.pipe(socket).pipe(client);
    })().catch(() => reject(502));
  });
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= new Promise<void>(resolve => {
      signal.removeEventListener("abort", cancel);
      lifetime.abort();
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }));
  const cancel = () => {
    void close();
  };
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) {
    await close();
    signal.throwIfAborted();
  }
  const address = server.address();
  if (!address || typeof address === "string") {
    await close();
    throw new VideoStreamRequestError("network");
  }
  return { url: `http://${token}:@127.0.0.1:${address.port}`, close };
}

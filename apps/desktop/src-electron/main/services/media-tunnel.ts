import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { SocksClient } from "socks";

const TIMEOUT = 30_000;

/** 调用方先校验并固定目标 IP，代理只负责建立到该地址的 HTTPS 隧道。 */
export function createMediaTunnel(proxy?: URL, watch?: (socket: Duplex) => void) {
  const tcp = (host: string, port: number, scoped: AbortSignal) =>
    new Promise<Socket>((resolve, reject) => {
      scoped.throwIfAborted();
      const socket = connect({ host, port });
      watch?.(socket);
      const cancel = () => socket.destroy(new DOMException("媒体请求已取消", "AbortError"));
      scoped.addEventListener("abort", cancel, { once: true });
      socket.once("close", () => scoped.removeEventListener("abort", cancel));
      socket.setTimeout(TIMEOUT, () =>
        socket.destroy(new DOMException("媒体请求超时", "TimeoutError"))
      );
      socket.once("error", reject);
      socket.once("connect", () => resolve(socket));
      if (scoped.aborted) cancel();
    });
  const tunnel = async (address: string, scoped: AbortSignal): Promise<Socket> => {
    if (!proxy) return tcp(address, 443, scoped);
    if (proxy.protocol === "socks5:" || proxy.protocol === "socks5h:") {
      const socket = await tcp(
        proxy.hostname.replace(/^\[|\]$/g, ""),
        Number(proxy.port) || 1080,
        scoped
      );
      try {
        const connected = await SocksClient.createConnection({
          command: "connect",
          destination: { host: address, port: 443 },
          proxy: {
            host: proxy.hostname.replace(/^\[|\]$/g, ""),
            port: Number(proxy.port) || 1080,
            type: 5,
            userId: decodeURIComponent(proxy.username),
            password: decodeURIComponent(proxy.password),
          },
          existing_socket: socket,
          timeout: TIMEOUT,
        });
        scoped.throwIfAborted();
        return connected.socket;
      } catch (error) {
        socket.destroy();
        throw error;
      }
    }
    return new Promise((resolve, reject) => {
      const destination = `${address.includes(":") ? `[${address}]` : address}:443`;
      const headers: Record<string, string> = { Host: destination };
      if (proxy.username || proxy.password) {
        headers["Proxy-Authorization"] = `Basic ${Buffer.from(
          `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
        ).toString("base64")}`;
      }
      const endpoint = new URL(proxy);
      endpoint.username = "";
      endpoint.password = "";
      const request = (proxy.protocol === "https:" ? httpsRequest : httpRequest)(endpoint, {
        method: "CONNECT",
        path: destination,
        headers,
        agent: false,
        signal: scoped,
      });
      request.on("socket", socket => watch?.(socket));
      request.setTimeout(TIMEOUT, () =>
        request.destroy(new DOMException("媒体请求超时", "TimeoutError"))
      );
      request.once("error", reject);
      request.once("connect", (response, socket, head) => {
        if (response.statusCode !== 200 || scoped.aborted) {
          socket.destroy();
          reject(new Error("媒体代理连接失败"));
          return;
        }
        const cancel = () => socket.destroy();
        scoped.addEventListener("abort", cancel, { once: true });
        socket.once("close", () => scoped.removeEventListener("abort", cancel));
        if (head.length) socket.unshift(head);
        resolve(socket);
      });
      request.end();
    });
  };

  return tunnel;
}

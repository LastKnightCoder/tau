// @vitest-environment node
import { EventEmitter } from "node:events";
import type { RequestOptions } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { gzipSync } from "node:zlib";
import { beforeEach, expect, it, vi } from "vitest";
import {
  requestVideoStream,
  fetchMediaStream,
  VideoStreamRequestError,
  type VideoStreamFetch,
} from "../online-video-stream-request";

const wire = vi.hoisted(() => ({
  lookup: vi.fn(),
  local: "198.18.0.1",
  request: vi.fn(),
  payload: Buffer.from(""),
  headers: {} as Record<string, string>,
}));
vi.mock("node:dns/promises", () => ({ lookup: wire.lookup }));
vi.mock("node:dgram", () => ({
  createSocket: () =>
    Object.assign(new EventEmitter(), {
      connect: (_port: number, _host: string, ready: () => void) => ready(),
      address: () => ({ address: wire.local }),
      close: vi.fn(),
    }),
}));
vi.mock("node:http", () => ({ request: wire.request }));
vi.mock("node:https", () => ({ request: wire.request }));

beforeEach(() => {
  vi.clearAllMocks();
  wire.local = "198.18.0.1";
  wire.payload = Buffer.from("media bytes");
  wire.headers = {};
  wire.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  wire.request.mockImplementation((_url, _options, receive) => {
    const outgoing = Object.assign(new EventEmitter(), {
      setTimeout: vi.fn(),
      destroy: vi.fn(),
      end: () => {
        const incoming = Object.assign(new PassThrough(), {
          statusCode: 200,
          headers: wire.headers,
        });
        receive(incoming);
        incoming.end(wire.payload);
      },
    });
    return outgoing;
  });
});

const options = () => ({
  method: "GET" as const,
  redirect: "manual" as const,
  signal: new AbortController().signal,
  headers: {},
});

it("DNS 包含私网地址时拒绝建立连接，不能只检查其中一个公网结果", async () => {
  wire.lookup.mockResolvedValue([
    { address: "93.184.216.34", family: 4 },
    { address: "127.0.0.1", family: 4 },
  ]);
  await expect(requestVideoStream("https://cdn.test/v.mp4", options())).rejects.toMatchObject({
    code: "destination",
  });
  expect(wire.request).not.toHaveBeenCalled();
});

it("连接固定到校验过的地址，下一次 DNS 变为私网时拒绝再次连接", async () => {
  const response = await requestVideoStream("https://cdn.test/v.mp4", options());
  await response.body?.cancel();
  wire.lookup.mockResolvedValue([{ address: "10.0.0.1", family: 4 }]);
  const connect = wire.request.mock.calls[0][1];
  const connected = vi.fn();
  connect.lookup("cdn.test", {}, connected);
  expect(connected).toHaveBeenCalledWith(null, "93.184.216.34", 4);
  await expect(requestVideoStream("https://cdn.test/v.mp4", options())).rejects.toMatchObject({
    code: "destination",
  });
  expect(wire.request).toHaveBeenCalledTimes(1);
});

// Windows 上首个 CDN 地址连不上时，播放器和转录都会在首帧前失败。
it("首个地址不可达时通过同批解析的备用地址取回媒体，保留域名和 Range", async () => {
  const http = await vi.importActual<typeof import("node:http")>("node:http");
  const server = http.createServer((req, res) => {
    res.writeHead(206);
    res.end(`${req.headers.host} ${req.headers.range}`);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    wire.lookup.mockResolvedValueOnce([
      { address: "2606:4700:4700::1111", family: 6 },
      { address: "93.184.216.34", family: 4 },
    ]);
    // 仅在传输边界将两个已校验的地址映射到本机，IPv6 端口没有监听。
    wire.request.mockImplementationOnce((url, init: RequestOptions, receive) =>
      http.request(
        url,
        {
          ...init,
          lookup(host, opts, done) {
            if (!init.lookup) throw new Error("missing pinned lookup");
            init.lookup(host, opts, (error, addresses, family) => {
              const local = (ip: string) => (ip === "93.184.216.34" ? "127.0.0.1" : "::1");
              if (typeof addresses === "string") return done(error, local(addresses), family);
              done(
                error,
                addresses.map(item => ({ ...item, address: local(item.address) }))
              );
            });
          },
        },
        receive
      )
    );
    const response = await fetchMediaStream(
      { url: `http://cdn.test:${port}/video` },
      { range: "bytes=4-7", signal: new AbortController().signal }
    );
    expect(await new Response(response.body).text()).toBe(`cdn.test:${port} bytes=4-7`);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it("所有地址连接失败后只保留已知的网络错误类别", async () => {
  wire.request.mockImplementationOnce(() => {
    const errors = ["ENETUNREACH", "ETIMEDOUT", "secret"].map(code =>
      Object.assign(new Error("secret"), { code })
    );
    const outgoing = Object.assign(new EventEmitter(), {
      setTimeout: vi.fn(),
      end: () => outgoing.emit("error", new AggregateError(errors, "secret")),
    });
    return outgoing;
  });
  const failure = await requestVideoStream("https://cdn.test/v.mp4", options()).catch(
    (error: unknown) => error
  );
  if (!(failure instanceof VideoStreamRequestError)) throw new Error("未返回媒体请求错误");
  expect(failure.code).toBe("network");
  expect(failure.diagnostic).toContain("ENETUNREACH");
  expect(failure.diagnostic).toContain("ETIMEDOUT");
  expect(JSON.stringify(failure)).not.toContain("secret");
});

it("媒体范围请求沿用上游代理，代理拒绝时不直连，目标始终是已校验的公网 IP", async () => {
  const proxy = "http://127.0.0.1:8877";
  wire.request.mockImplementationOnce(() => {
    const outgoing = Object.assign(new EventEmitter(), {
      setTimeout: vi.fn(),
      end: () => outgoing.emit("connect", { statusCode: 502 }, new PassThrough(), Buffer.alloc(0)),
    });
    return outgoing;
  });
  await expect(
    fetchMediaStream(
      { url: "https://cdn.test/video" },
      {
        range: "bytes=0-262143",
        signal: new AbortController().signal,
        proxy,
      }
    )
  ).rejects.toMatchObject({ code: "network" });
  expect(wire.request).toHaveBeenCalledTimes(1);
  const [endpoint, request] = wire.request.mock.calls[0];
  expect(endpoint.origin).toBe(proxy);
  expect(request).toMatchObject({ method: "CONNECT", path: "93.184.216.34:443" });
});

it("虚拟网卡双栈只允许域名 HTTPS，固定连接的目标与出接口，切网后重新判断", async () => {
  wire.lookup.mockResolvedValue([
    { address: "fdfe:dcba:9876::107", family: 6 },
    { address: "198.18.1.7", family: 4 },
  ]);
  const response = await requestVideoStream("https://cdn.test:8082/track", options());
  await response.body?.cancel();
  const [url, connect] = wire.request.mock.calls[0];
  expect(url.hostname).toBe("cdn.test");
  expect(connect.localAddress).toBe("198.18.0.1");
  const selected = vi.fn();
  connect.lookup("cdn.test", {}, selected);
  expect(selected).toHaveBeenCalledWith(null, "198.18.1.7", 4);
  wire.local = "192.168.1.20";
  await expect(requestVideoStream("https://cdn.test/track", options())).rejects.toMatchObject({
    code: "destination",
  });
  expect(wire.request).toHaveBeenCalledTimes(1);
});

it("启用隧道时仍拒绝直接 IP、明文、网关和混入内网的解析结果", async () => {
  wire.lookup.mockResolvedValue([{ address: "198.18.1.7", family: 4 }]);
  for (const url of [
    "https://198.18.1.7/",
    "https://[fdfe:dcba:9876::107]/",
    "http://cdn.test/",
    "https://nas.home.arpa/",
  ]) {
    await expect(requestVideoStream(url, options())).rejects.toMatchObject({ code: "destination" });
  }
  for (const ip of [
    "198.18.0.1",
    "198.18.0.2",
    "fd00::1",
    "::ffff:127.0.0.1",
    "10.1.2.3",
    "169.254.169.254",
    "93.184.216.34",
  ]) {
    wire.lookup.mockResolvedValue([
      { address: "198.18.1.7", family: 4 },
      { address: ip, family: ip.includes(":") ? 6 : 4 },
    ]);
    await expect(requestVideoStream("https://cdn.test/track", options())).rejects.toMatchObject({
      code: "destination",
    });
  }
  expect(wire.request).not.toHaveBeenCalled();
});

it("压缩清单解码后删除压缩长度，取消在途读取也能回收流", async () => {
  const playlist = "#EXTM3U\n#EXTINF:1,\npart.ts\n";
  wire.payload = gzipSync(Buffer.from(playlist));
  wire.headers = { "content-encoding": "gzip", "content-length": String(wire.payload.length) };
  const response = await requestVideoStream("https://cdn.test/master.m3u8", options());
  expect(response.headers.get("content-length")).toBeNull();
  expect(response.headers.get("content-encoding")).toBeNull();
  expect(await new Response(response.body).text()).toBe(playlist);
  const cancelled = await requestVideoStream("https://cdn.test/master.m3u8", options());
  await cancelled.body?.cancel();
});

it("下载与播放逐跳校验目标，跨源跳转不转发任何来源凭证", async () => {
  const transport = vi.fn<VideoStreamFetch>();
  transport.mockResolvedValueOnce(
    new Response(null, { status: 302, headers: { location: "https://other.test/audio" } })
  );
  transport.mockResolvedValueOnce(new Response("audio"));
  const response = await fetchMediaStream(
    {
      url: "https://cdn.test/audio",
      headers: {
        Cookie: "sid=synthetic",
        Authorization: "Bearer synthetic",
        "X-API-Key": "synthetic",
      },
    },
    { signal: new AbortController().signal, fetchImpl: transport }
  );
  expect(transport.mock.calls[0][1].headers).toMatchObject({
    cookie: "sid=synthetic",
    authorization: "Bearer synthetic",
    "x-api-key": "synthetic",
  });
  const forwarded = transport.mock.calls[1][1].headers;
  expect(forwarded.cookie).toBeUndefined();
  expect(forwarded.authorization).toBeUndefined();
  expect(forwarded["x-api-key"]).toBeUndefined();
  await response.body?.cancel();
  transport.mockClear();
  await expect(
    fetchMediaStream(
      { url: "http://127.0.0.1/audio" },
      { signal: new AbortController().signal, fetchImpl: transport }
    )
  ).rejects.toMatchObject({ code: "destination" });
  expect(transport).not.toHaveBeenCalled();
  transport.mockResolvedValueOnce(
    new Response(null, { status: 302, headers: { location: "http://cdn.test/audio" } })
  );
  await expect(
    fetchMediaStream(
      { url: "https://cdn.test/audio" },
      { signal: new AbortController().signal, fetchImpl: transport }
    )
  ).rejects.toMatchObject({ code: "destination" });
});

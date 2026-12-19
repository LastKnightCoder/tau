import Express, { type RequestHandler } from "express";
import fs from "node:fs/promises";
import path from "node:path";
import type { LibraryRegistry } from "./registry";
import { containsPath } from "./files";
import { isServableStaticPath } from "../../modules/server-access";
import { warnThrottled } from "../../utils/throttled-log";
import { libraryFileDiagnosticCode } from "./error";

/** 挂载身份绑定本次库位置；敏感文件和越界的真实路径在送入静态中间件前拒绝。 */
export function libraryStaticFiles(registry: LibraryRegistry): RequestHandler {
  const mounted = new Map<string, RequestHandler>();
  return (request, response, next) => {
    if (!request.path.startsWith("/libraries/")) {
      next();
      return;
    }
    const match = /^\/libraries\/([A-Za-z\d_-]{1,128})(\/[^?]*)$/.exec(request.path);
    if (!match || !isServableStaticPath(match[2])) {
      response.sendStatus(404);
      return;
    }
    const location = registry
      .snapshot()
      .libraries.find(item => !item.detached && item.locationId === match[1]);
    const unavailable = (reason: string) => {
      if (match[2].startsWith("/resources/"))
        warnThrottled(
          "library-preview:" + reason,
          "[library-preview] 本库资源预览失败",
          undefined,
          {
            reason,
            layout: location?.layout,
            hasHistoricalRoot: Boolean(location?.historicalRoots.length),
          }
        );
      response.sendStatus(404);
    };
    if (!location) {
      unavailable("unknown-location");
      return;
    }
    void (async () => {
      let relative: string;
      try {
        relative = decodeURIComponent(match[2]);
      } catch {
        unavailable("invalid-encoding");
        return;
      }
      const filename = path.resolve(location.root, "." + relative);
      if (!containsPath(location.root, filename)) {
        unavailable("outside-root");
        return;
      }
      const [root, real] = await Promise.all([fs.realpath(location.root), fs.realpath(filename)]);
      if (!containsPath(root, real)) {
        unavailable("outside-real-root");
        return;
      }
      if (!(await fs.stat(real)).isFile()) {
        unavailable("not-file");
        return;
      }
      let serve = mounted.get(location.locationId);
      if (!serve) {
        serve = Express.static(location.root, { dotfiles: "deny", redirect: false });
        mounted.set(location.locationId, serve);
      }
      const original = request.url;
      request.url = request.url.replace(/^\/libraries\/[A-Za-z\d_-]+/, "");
      serve(request, response, error => {
        request.url = original;
        if (error) next(error);
        else unavailable("static-miss");
      });
    })().catch(error => {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") unavailable(error.code);
      else {
        warnThrottled("library-preview:io", "[library-preview] 本库文件读取异常", undefined, {
          reason: libraryFileDiagnosticCode(error),
          layout: location.layout,
        });
        next(error);
      }
    });
  };
}

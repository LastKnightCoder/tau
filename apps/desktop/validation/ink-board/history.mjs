import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, existsSync, symlinkSync, realpathSync } from "node:fs";
import { join, resolve, relative } from "node:path";
import { build } from "vite";
import { root } from "./native.mjs";
import { renderer } from "./renderer.mjs";

const versions = {
  a: "01a1d72522db03eabf344fb377be748215482f42",
  b: "c89cd1d2062a222cce78f5e5c1876639379f9832",
};
const repo = resolve(root, "../../../..");

// 外部依赖沿用本机安装。工作区依赖必须指向归档，不能把今天的白板链接进去。
function dependencies(archive, path) {
  const modules = join(repo, path, "node_modules");
  if (!existsSync(modules)) return;
  const out = join(archive, path, "node_modules");
  mkdirSync(join(out, "@tau"), { recursive: true });
  for (const key of readdirSync(modules)) {
    if (key.startsWith(".")) continue;
    if (key !== "@tau") symlinkSync(join(modules, key), join(out, key), "dir");
    else
      for (const name of readdirSync(join(modules, key))) {
        const target = relative(repo, realpathSync(join(modules, key, name)));
        if (target.startsWith("packages/") && existsSync(join(archive, target)))
          symlinkSync(join(archive, target), join(out, key, name), "dir");
      }
  }
}
export async function buildHistory(dir) {
  for (const [reader, revision] of Object.entries(versions)) {
    const archive = join(dir, "source-" + reader);
    mkdirSync(archive);
    const file = archive + ".tar";
    execFileSync(
      "git",
      [
        "archive",
        "--format=tar",
        "--output=" + file,
        revision,
        "packages",
        "apps/desktop/src",
        "apps/desktop/validation/ink-board",
        "apps/desktop/package.json",
        "apps/desktop/tsconfig.json",
        "examples/whiteboard/src/style.css",
      ],
      { cwd: repo }
    );
    execFileSync("tar", ["-xf", file, "-C", archive]);
    dependencies(archive, "apps/desktop");
    for (const name of readdirSync(join(archive, "packages")))
      dependencies(archive, "packages/" + name);
    const config = renderer(
      join(archive, relative(repo, root)),
      join(archive, "target"),
      join(dir, "web", reader)
    );
    config.base = "/" + reader + "/";
    config.plugins.push({
      name: "historical-sources",
      moduleParsed({ id }) {
        if (
          id.startsWith(repo + "/packages/") ||
          id.startsWith(repo + "/apps/desktop/src/") ||
          id.startsWith(root)
        )
          throw Error("历史构建引入当前源码 " + id);
      },
    });
    await build(config);
    console.log("历史构建", reader, revision);
  }
}

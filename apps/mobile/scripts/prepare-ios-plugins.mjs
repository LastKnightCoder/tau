import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import AdmZip from "adm-zip";
import { build } from "esbuild";
import { validateMobilePackageManifest, isSkillPackageManifest } from "@tau/plugins/template";
import { assertPortablePluginCompatibility, PORTABLE_SHARED_MODULES } from "@tau/plugins/portable";

const mobile = fileURLToPath(new URL("../", import.meta.url));
const root = path.resolve(mobile, "../..");
const output = path.join(mobile, ".ios-bundled");
const read = file => fs.readFileSync(file, "utf8");
const json = file => JSON.parse(read(file));
const digest = text => createHash("sha256").update(text).digest("hex");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

export function readSelection(text) {
  const config = JSON.parse(text);
  if (!Array.isArray(config?.plugins) || Object.keys(config).length !== 1)
    throw new Error("内置插件配置必须仅包含 plugins 数组");
  const ids = new Set();
  const sources = new Set();
  for (const item of config.plugins) {
    const { id, source, enabledByDefault = false, share = false } = item ?? {};
    if (
      typeof id !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id) ||
      typeof source !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]+$/.test(source) ||
      typeof enabledByDefault !== "boolean" ||
      typeof share !== "boolean" ||
      Object.keys(item).some(key => !["id", "source", "enabledByDefault", "share"].includes(key))
    )
      throw new Error("内置插件配置无效：" + (id ?? source ?? "缺少 ID"));
    if (ids.has(id) || sources.has(source)) throw new Error("内置插件 ID 或来源重复：" + id);
    ids.add(id);
    sources.add(source);
  }
  return config.plugins;
}

function checkout(source, directory) {
  const relative = "plugins/" + source;
  const repo = path.join(root, relative);
  const paths = git(root, "config", "--file", ".gitmodules", "--get-regexp", "path").split("\n");
  const match = /^160000 commit ([a-f0-9]+)\t/.exec(git(root, "ls-tree", "HEAD", "--", relative));
  if (!match || !paths.some(row => row.endsWith(" " + relative)))
    throw new Error("请使用主仓库登记的插件子模块：" + relative);
  if (
    !fs.existsSync(path.join(repo, ".git")) ||
    fs.realpathSync(repo) !== repo ||
    git(repo, "rev-parse", "HEAD") !== match[1] ||
    git(repo, "status", "--porcelain")
  )
    throw new Error(
      "请检查子模块本地改动及版本，确认后执行 git submodule update --init " + relative
    );
  fs.mkdirSync(directory);
  git(repo, "checkout-index", "--all", "--prefix=" + directory + "/");
  return match[1];
}

// 只在临时源码中调整无 AI 版的引导和提示，让发行包自身的完整性清单覆盖改动。
function applyBundledLocales(cwd, overrides) {
  for (const [locale, messages] of Object.entries(overrides ?? {})) {
    if (!/^[a-z]{2}-[A-Z]{2}$/.test(locale)) throw new Error("无效的语言：" + locale);
    const file = path.join(cwd, "src/locales", locale + ".json");
    if (fs.realpathSync(file) !== file) throw new Error("插件语言文件路径越界");
    const original = json(file);
    for (const [key, value] of Object.entries(messages)) {
      if (!Object.hasOwn(original, key) || typeof value !== "string" || !value.trim())
        throw new Error("请检查内置版文案：" + locale + "/" + key);
      original[key] = value;
    }
    fs.writeFileSync(file, JSON.stringify(original));
  }
}

// 各子模块的临时构建目录和指针格式不同，发行 ZIP 统一包含清单、入口与许可。
function readDistribution(dir, id, version) {
  const filename = path.join(dir, id + "-" + version + ".zip");
  if (path.dirname(filename) !== dir || fs.realpathSync(filename) !== filename)
    throw new Error("插件发行包路径越界");
  if (fs.statSync(filename).size > 16 * 1024 * 1024) throw new Error("插件发行包超过 16 MiB");
  const entries = new Map();
  let total = 0;
  for (const entry of new AdmZip(filename).getEntries()) {
    const name = entry.entryName.replace(/\/$/, "");
    if (
      !(name.startsWith(id + "/") || (entry.isDirectory && name === id)) ||
      name.includes("\\") ||
      name.split("/").some(part => !part || part === "." || part === "..") ||
      entries.has(name) ||
      ((entry.attr >>> 16) & 0xf000) === 0xa000 ||
      entry.header.flags & 1
    )
      throw new Error("无效的插件发行包条目：" + name);
    total += entry.header.size;
    if (total > 32 * 1024 * 1024) throw new Error("插件展开超过 32 MiB");
    entries.set(name, entry);
  }
  return name => {
    const entry = entries.get(id + "/" + name);
    if (!entry || entry.isDirectory) throw new Error("插件发行包缺少文件：" + name);
    const bytes = entry.getData();
    if (bytes.length !== entry.header.size) throw new Error("插件文件长度不匹配：" + name);
    return bytes;
  };
}

async function compilePlugin(item, temp, destination, appVersion, locales) {
  const { id, source, enabledByDefault = false, share = false } = item;
  const cwd = path.join(temp, source);
  const commit = checkout(source, cwd);
  const meta = json(path.join(cwd, "manifest.json"));
  if (meta.id !== id) throw new Error("源码的 manifest.id 为 " + meta.id);
  applyBundledLocales(cwd, locales);
  const run = args => execFileSync("pnpm", args, { cwd, stdio: "inherit" });
  run(["install", "--frozen-lockfile", "--prefer-offline", "--reporter=silent"]);
  run(["run", "build"]);
  const dist = path.join(cwd, "dist");
  const file = readDistribution(dist, id, meta.version);
  const manifest = validateMobilePackageManifest(
    JSON.parse(file("manifest.json").toString("utf8")),
    {
      platform: "ios",
      appVersion,
      capabilities: [],
    }
  );
  if (
    isSkillPackageManifest(manifest) ||
    manifest.profile !== "web-v1" ||
    manifest.id !== id ||
    manifest.version !== meta.version
  )
    throw new Error("必须是同 ID、同版本的 web-v1 应用插件");
  assertPortablePluginCompatibility(manifest, {
    environment: { platform: "ios" },
    appVersion,
    profiles: ["web-v1"],
    capabilities: [],
  });
  const verified = new Map();
  let bytes = 0;
  for (const [name, hash] of Object.entries(manifest.integrity)) {
    const content = file(name);
    if (digest(content) !== hash) throw new Error("摘要不匹配：" + name);
    bytes += content.length;
    verified.set(name, content);
  }
  const code = verified.get(manifest.main).toString("utf8");
  const css = manifest.styles ? verified.get(manifest.styles).toString("utf8") : undefined;
  const license = file("LICENSE").toString("utf8");
  if (!license.trim()) throw new Error("插件许可文件为空");
  // 在解析源码依赖时检查，避免把 esbuild 生成的 <runtime> 助手当成宿主模块。
  await build({
    stdin: { contents: code, resolveDir: dist, sourcefile: id + ".js" },
    bundle: true,
    write: false,
    platform: "browser",
    logOverride: { "unsupported-require-call": "error", "unsupported-dynamic-import": "error" },
    plugins: [
      {
        name: "mobile-shared-modules",
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, dep => {
            if (
              dep.kind !== "require-call" ||
              !PORTABLE_SHARED_MODULES.includes(dep.path) ||
              dep.path === "@tau/plugins/whiteboard"
            )
              throw new Error("移动端不支持依赖 " + dep.path);
            return { path: dep.path, external: true };
          });
        },
      },
    ],
  });
  const factory = [
    "export const css = " + JSON.stringify(css ?? "") + ";",
    "export function instantiate(shared) {",
    "const module = { exports: {} };",
    "function require(key) { if (!Object.hasOwn(shared,key)) throw new Error('缺少宿主依赖 '+key); return shared[key]; }",
    "(function(require, module, exports) {",
    code,
    "})(require, module, module.exports);",
    "return module.exports.default;",
    "}",
  ].join("\n");
  fs.writeFileSync(path.join(destination, id + ".mjs"), factory);
  const info = {
    id,
    source,
    commit,
    enabledByDefault,
    share,
    manifest: {
      ...manifest,
      permissions: manifest.permissions?.filter(permission => !permission.startsWith("ai:")),
    },
    bytes,
    licenseHash: digest(license),
    factoryHash: digest(factory),
  };
  return { info, license, shareFiles: share ? { code, css } : undefined };
}

export async function prepare() {
  const config = read(path.join(mobile, "ios-bundled-plugins.json"));
  const selection = readSelection(config);
  const locales = json(path.join(mobile, "ios-bundled-locales.json"));
  const appVersion = json(path.join(mobile, "src-tauri/tauri.conf.json")).version;
  fs.mkdirSync(output, { recursive: true });
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "tau-ios-plugins-"));
  const stage = fs.mkdtempSync(path.join(output, "prepare-"));
  try {
    const plugins = [];
    for (const item of selection) {
      try {
        plugins.push(await compilePlugin(item, temp, stage, appVersion, locales[item.id]));
      } catch (error) {
        throw new Error(item.id + " 内置插件构建失败：" + error.message, { cause: error });
      }
    }
    const shares = JSON.stringify(
      Object.fromEntries(plugins.filter(p => p.shareFiles).map(p => [p.info.id, p.shareFiles]))
    );
    const catalog = JSON.stringify({
      generator: digest(read(fileURLToPath(import.meta.url))),
      appVersion,
      configHash: digest(config),
      shareHash: digest(shares),
      plugins: plugins.map(p => p.info),
    });
    const hash = digest(catalog);
    const loaders = plugins.map(
      ({ info }) =>
        JSON.stringify(info.id) + ": () => import(" + JSON.stringify("./" + info.id + ".mjs") + ")"
    );
    const notices = Object.fromEntries(plugins.map(p => [p.info.id, p.license]));
    const categories = [...new Set(plugins.flatMap(p => p.info.manifest.categories ?? []))];
    fs.writeFileSync(
      path.join(stage, "index.mjs"),
      "export const bundledPlugins = { digest: " +
        JSON.stringify(hash) +
        ", loaders: {" +
        loaders.join(",") +
        "}, categories: " +
        JSON.stringify(categories) +
        ", notices: " +
        JSON.stringify(notices) +
        " };\n"
    );
    fs.writeFileSync(path.join(stage, "share.json"), shares);
    fs.writeFileSync(path.join(stage, "catalog.json"), catalog);
    const target = path.join(output, hash);
    if (!fs.existsSync(target)) fs.renameSync(stage, target);
    else {
      for (const name of fs.readdirSync(stage))
        if (
          !fs.readFileSync(path.join(target, name)).equals(fs.readFileSync(path.join(stage, name)))
        )
          throw new Error("内置插件缓存不一致，请清理 apps/mobile/.ios-bundled 后重新构建");
    }
    const pointer = path.join(output, "active-" + process.pid);
    fs.writeFileSync(pointer, hash);
    fs.renameSync(pointer, path.join(output, "active"));
    console.table(
      plugins.map(({ info: p }) => ({
        id: p.id,
        version: p.manifest.version,
        commit: p.commit.slice(0, 9),
        min: p.manifest.targets.ios.minAppVersion,
        enabled: p.enabledByDefault,
        permissions: p.manifest.permissions?.join(",") ?? "",
        bytes: p.bytes,
      }))
    );
    console.log("iOS 内置插件清单", hash, "分享副本字节数", Buffer.byteLength(shares));
    return hash;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await prepare();

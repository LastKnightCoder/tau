import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join } from "node:path";

const { parse } = createRequire(new URL("../apps/desktop/package.json", import.meta.url))("yaml");
export const DESKTOP_PREFIX = "desktop";

export function isBetaVersion(version) {
  if (
    typeof version !== "string" ||
    !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-beta\.(?:0|[1-9]\d*))?$/.test(version)
  ) {
    throw new Error("桌面版本号需要形如 x.y.z 或 x.y.z-beta.N");
  }
  return version.includes("-beta.");
}

export function planDesktopRelease(releaseDir, version, names) {
  const beta = isBetaVersion(version);
  // 正式版和同号 Beta 的文件名前缀相同，按完整版本匹配。
  const artifacts = names.filter(
    name => /^Tau-v(\d+\.\d+\.\d+(?:-beta\.\d+)?)-/.exec(name)?.[1] === version
  );
  const manifests = names.filter(name => /^latest.*\.yml$/.test(name));
  if (!artifacts.length || !manifests.length) {
    throw new Error(`release 目录中缺少 v${version} 的产物或 latest*.yml，请重新构建`);
  }
  const published = assertReleaseArtifacts(releaseDir, version, artifacts, manifests);
  if (!beta) return { versionedArtifacts: artifacts, latestFiles: manifests, published };

  const installers = [...published].filter(name => /\.(exe|dmg|AppImage|deb|rpm)$/.test(name));
  if (!installers.length) throw new Error("Beta 缺少可手动安装的产物");
  return { versionedArtifacts: installers, latestFiles: [], published };
}

/** 发布清单必须完整引用本次上传的产物，避免半套构建覆盖更新源。 */
export function assertReleaseArtifacts(releaseDir, version, artifacts, latestFiles) {
  const published = new Set();
  for (const name of latestFiles) {
    const feed = parse(readFileSync(join(releaseDir, name), "utf8"));
    if (String(feed?.version) !== version)
      throw new Error(`${name} 的版本与发布版本 ${version} 不一致`);
    if (!Array.isArray(feed.files) || feed.files.length === 0)
      throw new Error(`${name} 缺少 files`);
    for (const file of feed.files) {
      if (
        typeof file.url !== "string" ||
        basename(file.url) !== file.url ||
        !artifacts.includes(file.url)
      ) {
        throw new Error(`${name} 引用了本次未上传的产物：${file.url}`);
      }
      const localFile = join(releaseDir, file.url);
      if (!existsSync(localFile) || !file.size || statSync(localFile).size !== file.size) {
        throw new Error(`${name} 的产物缺失或大小不一致：${file.url}`);
      }
      if (typeof file.sha512 !== "string" || !file.sha512)
        throw new Error(`${name} 缺少 SHA-512：${file.url}`);
      published.add(file.url);
      if (artifacts.includes(`${file.url}.blockmap`)) published.add(`${file.url}.blockmap`);
    }
    if (!feed.files.some(file => file.url === feed.path && file.sha512 === feed.sha512)) {
      throw new Error(`${name} 的默认更新文件与 files 不一致`);
    }
    if (name === "latest-mac.yml") {
      for (const arch of ["x64", "arm64"]) {
        for (const ext of ["dmg", "zip"]) {
          const expected = `Tau-v${version}-darwin-${arch}.${ext}`;
          if (!feed.files.some(file => file.url === expected))
            throw new Error(`${name} 缺少 ${expected}`);
        }
      }
    }
  }
  return published;
}

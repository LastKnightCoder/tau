import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertReleaseArtifacts,
  DESKTOP_PREFIX,
  planDesktopRelease,
} from "./release-artifacts.mjs";
import { obsoleteReleaseKeys } from "./release-retention.mjs";

function withRelease(run) {
  const dir = mkdtempSync(join(tmpdir(), "tau-release-artifacts-"));
  const files = ["x64", "arm64"].flatMap(arch =>
    ["zip", "dmg"].map(ext => ({
      url: `Tau-v0.59.0-darwin-${arch}.${ext}`,
      size: 4,
      sha512: "digest",
    }))
  );
  const feed = { version: "0.59.0", files, path: files[0].url, sha512: files[0].sha512 };
  const validate = (extraArtifacts = []) => {
    writeFileSync(join(dir, "latest-mac.yml"), JSON.stringify(feed));
    return assertReleaseArtifacts(
      dir,
      "0.59.0",
      [...files.map(file => file.url), ...extraArtifacts],
      ["latest-mac.yml"]
    );
  };
  try {
    files.forEach(file => writeFileSync(join(dir, file.url), "data"));
    run({ dir, feed, validate });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("完整的 Mac 双架构安装包和更新包通过发布检查", () => {
  withRelease(({ validate }) => assert.doesNotThrow(validate));
});

test("缺失任一芯片的 DMG 或 ZIP 时拒绝发布", () => {
  for (const index of [1, 2, 3])
    withRelease(({ feed, validate }) => {
      feed.files.splice(index, 1);
      assert.throws(validate, /缺少 Tau-/);
    });
});

test("清单引用的文件不存在或体积不符时拒绝发布", () => {
  withRelease(({ dir, feed, validate }) => {
    rmSync(join(dir, feed.files[1].url));
    assert.throws(validate, /产物缺失或大小不一致/);
  });
  withRelease(({ feed, validate }) => {
    feed.files[1].size++;
    assert.throws(validate, /产物缺失或大小不一致/);
  });
});

test("清单版本及默认更新文件必须与产物一致", () => {
  withRelease(({ feed, validate }) => {
    feed.version = "0.58.0";
    assert.throws(validate, /版本.*不一致/);
  });
  withRelease(({ feed, validate }) => {
    feed.path = "Tau-v0.59.0-darwin.zip";
    assert.throws(validate, /默认更新文件/);
  });
});

test("只发 EXE 时清理到前两版为止，不动差分文件、其他平台或更高版本", () => {
  const published = new Set(["Tau-v0.77.2-win32.exe"]);
  const keys = [
    "desktop/Tau-v0.77.0-win32.exe",
    "desktop/Tau-v0.77.0-win32.exe.blockmap",
    "desktop/Tau-v0.77.2-win32.exe",
    "desktop/Tau-v0.76.9-win32.exe",
    "desktop/Tau-v0.78.0-win32.exe",
    "desktop/Tau-v0.77.1-win32.exe",
    "desktop/Tau-v0.76.0-darwin-arm64.zip",
    "desktop/Tau-v0.75.0-darwin-arm64.zip",
    "desktop/Tau-v0.74.0-win32.exe.bak",
    "desktop/Tau-v0.74.0-beta-win32.exe",
    "desktop/archive/Tau-v0.74.0-win32.exe",
    "desktop-symbols/Tau-v0.74.0-win32.exe",
    "desktop/latest.yml",
  ];
  assert.deepEqual(obsoleteReleaseKeys(DESKTOP_PREFIX, "0.77.2", published, keys).sort(), [
    "desktop/Tau-v0.76.9-win32.exe",
    "desktop/Tau-v0.77.0-win32.exe",
  ]);
});

test("跳号发布按架构和包类型各保留上一版，孤立差分文件不挤掉可用安装包", () => {
  withRelease(({ feed, validate }) => {
    const published = validate(["Tau-v0.59.0-darwin-arm64.zip.blockmap", "Tau-v0.59.0-win32.exe"]);
    const keys = [
      "desktop/Tau-v0.58.10-darwin-arm64.zip",
      "desktop/Tau-v0.58.10-darwin-arm64.zip.blockmap",
      "desktop/Tau-v0.58.11-darwin-arm64.zip.blockmap",
      "desktop/Tau-v0.58.9-darwin-arm64.zip",
      "desktop/Tau-v0.58.9-darwin-arm64.zip.blockmap",
      "desktop/Tau-v0.58.9-darwin-x64.zip",
      "desktop/Tau-v0.57.1-darwin-x64.zip",
      "desktop/Tau-v0.57.1-darwin-arm64.dmg",
      "desktop/Tau-v0.57.1-win32.exe",
      "desktop/Tau-v0.57.0-win32.exe",
    ];
    assert.deepEqual(obsoleteReleaseKeys(DESKTOP_PREFIX, feed.version, published, keys).sort(), [
      "desktop/Tau-v0.57.1-darwin-x64.zip",
      "desktop/Tau-v0.58.9-darwin-arm64.zip",
      "desktop/Tau-v0.58.9-darwin-arm64.zip.blockmap",
    ]);
  });
});

test("同目录先发 Beta 再发正式版，Beta 只分发安装包且不混入正式版", () => {
  withRelease(({ dir, feed, validate }) => {
    const beta = "0.59.0-beta.1";
    const files = feed.files.map(file => ({
      ...file,
      url: file.url.replace(feed.version, beta),
    }));
    for (const file of files) writeFileSync(join(dir, file.url), "data");
    const names = [
      "latest-mac.yml",
      ...files.map(file => file.url),
      ...feed.files.map(file => file.url),
    ];
    writeFileSync(
      join(dir, "latest-mac.yml"),
      JSON.stringify({
        ...feed,
        version: beta,
        files,
        path: files[0].url,
      })
    );
    const preview = planDesktopRelease(dir, beta, names);
    assert.deepEqual(preview.latestFiles, []);
    assert.deepEqual(preview.versionedArtifacts.sort(), [
      "Tau-v0.59.0-beta.1-darwin-arm64.dmg",
      "Tau-v0.59.0-beta.1-darwin-x64.dmg",
    ]);
    assert.throws(() => planDesktopRelease(dir, feed.version, names), /版本/);
    validate();
    const stable = planDesktopRelease(dir, feed.version, names);
    assert.deepEqual(stable.latestFiles, ["latest-mac.yml"]);
    assert.deepEqual(
      stable.versionedArtifacts,
      feed.files.map(file => file.url)
    );
  });
});

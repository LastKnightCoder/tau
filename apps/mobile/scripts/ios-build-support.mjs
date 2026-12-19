import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { applicationTarget, configureIOSProject, serializeProject } from "./ios-project.mjs";
import { selectProfiles, validateBundle } from "./ios-signing.mjs";

export const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const appleRoot = path.join(mobileRoot, "src-tauri/gen/apple");

// Xcode 的 Rust 编译阶段不继承启动 Tauri 时的自定义环境变量。
export const iosAiEnabled = ["1", "true"].includes(
  process.env.TAU_MOBILE_ENABLE_AI?.trim().toLowerCase()
);
export const iosBuildArgs = [
  "exec",
  "tauri",
  "ios",
  "build",
  "--target",
  "aarch64",
  ...(iosAiEnabled ? ["--features", "ios-ai"] : []),
];

function capture(command, args, input) {
  return execFileSync(command, args, {
    cwd: mobileRoot,
    input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

export function readPlist(file) {
  return JSON.parse(capture("plutil", ["-convert", "json", "-o", "-", file]));
}

function writePlist(file, value) {
  const data = capture("plutil", ["-convert", "xml1", "-o", "-", "-"], JSON.stringify(value));
  if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== data) fs.writeFileSync(file, data);
}

function readProfile(file) {
  const xml = capture("security", ["cms", "-D", "-i", file]);
  return parseProfile(xml);
}

export function parseProfile(xml) {
  function extract(key, format = "json", fallback) {
    try {
      const result = capture("plutil", ["-extract", key, format, "-o", "-", "-"], xml).trim();
      return format === "json" ? JSON.parse(result) : result;
    } catch (error) {
      if (fallback !== undefined) return fallback;
      throw error;
    }
  }
  const certificatesXML = extract("DeveloperCertificates", "xml1");
  return {
    name: extract("Name", "raw"),
    uuid: extract("UUID", "raw"),
    teams: extract("TeamIdentifier"),
    expires: extract("ExpirationDate", "raw"),
    entitlements: extract("Entitlements"),
    devices: extract("ProvisionedDevices", "json", []),
    allDevices: extract("ProvisionsAllDevices", "raw", "false") === "true",
    certificates: [...certificatesXML.matchAll(/<data>([\s\S]*?)<\/data>/g)].map(([, data]) =>
      createHash("sha1")
        .update(Buffer.from(data.replace(/\s/g, ""), "base64"))
        .digest("hex")
        .toUpperCase()
    ),
  };
}

export function readIOSContext() {
  if (process.platform !== "darwin") throw new Error("iOS 构建需要 macOS 与完整 Xcode。");
  const config = JSON.parse(
    fs.readFileSync(path.join(mobileRoot, "src-tauri/tauri.conf.json"), "utf8")
  );
  const projectFile = path.join(appleRoot, `${config.productName}.xcodeproj/project.pbxproj`);
  if (!fs.existsSync(projectFile))
    throw new Error("iOS 工程不存在，请先在 apps/mobile 执行 pnpm exec tauri ios init。");
  const extensions = [
    {
      name: "TauShareExtension",
      suffix: ".share",
      directory: "ios-share-extension",
      entitlements: "TauShareExtension.entitlements",
      minimumOS: "14.0",
      extensionPoint: "com.apple.share-services",
    },
    {
      name: "TauWidgetsExtension",
      suffix: ".widgets",
      directory: "ios-widgets-extension",
      entitlements: "TauWidgetsExtension.entitlements",
      minimumOS: "16.0",
      extensionPoint: "com.apple.widgetkit-extension",
    },
  ].map(extension => {
    const directory = path.join(mobileRoot, "src-tauri", extension.directory);
    const entries = fs.readdirSync(directory);
    const sources = entries.filter(name => name.endsWith(".swift")).sort();
    if (!sources.length) throw new Error(`${extension.name} 缺少 Swift 源码`);
    const localized = new Map();
    for (const localeDirectory of entries.filter(name => name.endsWith(".lproj")).sort()) {
      for (const name of fs.readdirSync(path.join(directory, localeDirectory))) {
        if (!name.endsWith(".strings"))
          throw new Error(`未支持的扩展资源：${localeDirectory}/${name}`);
        if (!localized.has(name)) localized.set(name, []);
        localized.get(name).push(localeDirectory.slice(0, -6));
      }
    }
    return {
      ...extension,
      sources,
      resources: [...localized].map(([name, locales]) => ({ name, locales })),
    };
  });
  const groups = extensions.map(
    extension =>
      readPlist(path.join(mobileRoot, "src-tauri", extension.directory, extension.entitlements))[
        "com.apple.security.application-groups"
      ]
  );
  if (
    !groups[0]?.length ||
    groups.some(group => JSON.stringify(group) !== JSON.stringify(groups[0]))
  )
    throw new Error("两个 iOS 扩展的 App Group 声明不一致。");
  const exportOptions = readPlist(path.join(mobileRoot, "src-tauri/ios-export.plist"));
  if (
    exportOptions.teamID !== config.bundle.iOS.developmentTeam ||
    exportOptions.signingStyle !== "manual" ||
    exportOptions.method !== "app-store-connect"
  )
    throw new Error("iOS 正式导出配置与开发团队或手动签名策略不一致。");
  const applications = [
    { bundleId: config.identifier },
    ...extensions.map(extension => ({
      bundleId: `${config.identifier}${extension.suffix}`,
      extension,
    })),
  ].map(application => ({
    ...application,
    profile: exportOptions.provisioningProfiles[application.bundleId],
  }));
  if (applications.some(application => !application.profile))
    throw new Error("ios-export.plist 必须声明主应用和两个扩展的分发描述文件。");
  return { config, projectFile, extensions, appGroups: groups[0], exportOptions, applications };
}

export function preflightIOSSigning(context, signing, device) {
  const directories = [
    "Library/MobileDevice/Provisioning Profiles",
    "Library/Developer/Xcode/UserData/Provisioning Profiles",
  ];
  const profiles = [];
  for (const directory of directories.map(directory => path.join(os.homedir(), directory))) {
    if (!fs.existsSync(directory)) continue;
    for (const file of fs
      .readdirSync(directory)
      .filter(file => file.endsWith(".mobileprovision"))) {
      try {
        profiles.push(readProfile(path.join(directory, file)));
      } catch {
        console.warn(`无法解析本地描述文件：${file}`);
      }
    }
  }
  const identities = [
    ...capture("security", ["find-identity", "-v", "-p", "codesigning"]).matchAll(
      /\b([A-F0-9]{40})\b/g
    ),
  ].map(([, identity]) => identity);
  return selectProfiles({
    profiles,
    identities,
    applications: context.applications,
    team: context.config.bundle.iOS.developmentTeam,
    appGroups: context.appGroups,
    signing,
    device,
  });
}

export function prepareIOSProject(context, signing = "distribution", profiles) {
  const project = readPlist(context.projectFile);
  const [, app] = applicationTarget(project);
  const configurations = project.objects[app.buildConfigurationList].buildConfigurations;
  const infoPaths = new Set();
  const entitlementsPaths = new Set();
  for (const id of configurations) {
    const settings = project.objects[id].buildSettings;
    if (!settings.INFOPLIST_FILE || !settings.CODE_SIGN_ENTITLEMENTS)
      throw new Error("主应用缺少 Info.plist 或 entitlements 路径。");
    for (const [value, paths] of [
      [settings.INFOPLIST_FILE, infoPaths],
      [settings.CODE_SIGN_ENTITLEMENTS, entitlementsPaths],
    ]) {
      const resolved = path.resolve(
        appleRoot,
        value.replace(/\$\((SRCROOT|PROJECT_DIR)\)/g, appleRoot)
      );
      if (!resolved.startsWith(`${appleRoot}${path.sep}`))
        throw new Error("主应用配置文件必须位于生成工程目录内。");
      paths.add(resolved);
    }
  }
  const configuredProfiles =
    profiles ??
    Object.fromEntries(
      context.applications.map(application => [application.bundleId, application.profile])
    );
  configureIOSProject(project, { ...context, signing, profiles: configuredProfiles });
  const serialized = `// !$*UTF8*$!\n${serializeProject(project)}\n`;
  capture("plutil", ["-lint", "-"], serialized);
  // Tauri 用 agvtool 改写所有 Target 的 Info.plist，不能让它写入已提交的模板。
  for (const extension of context.extensions) {
    const destination = path.join(appleRoot, extension.name);
    const source = path.join(mobileRoot, "src-tauri", extension.directory);
    fs.mkdirSync(destination, { recursive: true });
    const info = readPlist(path.join(source, "Info.plist"));
    info.CFBundleShortVersionString = context.config.version;
    info.CFBundleVersion = context.config.bundle.iOS.bundleVersion;
    writePlist(path.join(destination, "Info.plist"), info);
    writePlist(
      path.join(destination, extension.entitlements),
      readPlist(path.join(source, extension.entitlements))
    );
  }
  for (const file of entitlementsPaths) {
    const entitlements = readPlist(file);
    entitlements["com.apple.security.application-groups"] = [
      ...new Set([
        ...(entitlements["com.apple.security.application-groups"] ?? []),
        ...context.appGroups,
      ]),
    ];
    writePlist(file, entitlements);
  }
  for (const file of infoPaths) {
    const info = readPlist(file);
    info.CFBundleShortVersionString = context.config.version;
    info.CFBundleVersion = context.config.bundle.iOS.bundleVersion;
    writePlist(file, info);
  }
  if (fs.readFileSync(context.projectFile, "utf8") !== serialized)
    fs.writeFileSync(context.projectFile, serialized);
  writePlist(path.join(appleRoot, "ExportOptions.plist"), {
    ...context.exportOptions,
    provisioningProfiles: {
      ...context.exportOptions.provisioningProfiles,
      ...(signing === "distribution" ? profiles : {}),
    },
  });
}

export function acquireIOSBuildLock() {
  const lock = path.join(appleRoot, ".ios-build.lock");
  const previous = path.join(appleRoot, ".ios-release-install.lock");
  if (fs.existsSync(previous))
    throw new Error(`已有安装任务或遗留锁：${previous}。请先确认任务退出并恢复其工程备份。`);
  try {
    fs.mkdirSync(lock);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(
      `已有 iOS 构建或遗留锁：${lock}。确认构建进程已退出；若有 project.pbxproj.before，先恢复工程，再移除锁目录重试。`
    );
  }
  return { directory: lock, release: () => fs.rmSync(lock, { recursive: true, force: true }) };
}

function verifyBundledPlugins(executable) {
  const directory = path.join(mobileRoot, ".ios-bundled");
  const digest = fs.readFileSync(path.join(directory, "active"), "utf8");
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("内置插件清单摘要无效");
  const data = fs.readFileSync(path.join(directory, digest, "catalog.json"));
  if (
    createHash("sha256").update(data).digest("hex") !== digest ||
    !fs.readFileSync(executable).includes(digest)
  )
    throw new Error("签名应用与内置插件清单不匹配");
  const { plugins } = JSON.parse(data);
  return {
    digest,
    plugins: plugins.map(({ id, commit, enabledByDefault, bytes, manifest, share }) => ({
      id,
      commit,
      enabledByDefault,
      bytes,
      share,
      version: manifest.version,
      main: manifest.integrity[manifest.main],
      css: manifest.styles ? manifest.integrity[manifest.styles] : undefined,
    })),
  };
}

export function verifyIOSApp(context, appPath, signing, device) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tau-ios-verify-"));
  try {
    const results = [];
    for (const application of context.applications) {
      const bundle = application.extension
        ? path.join(appPath, "PlugIns", `${application.extension.name}.appex`)
        : appPath;
      if (!fs.existsSync(bundle)) throw new Error(`安装包缺少 ${application.bundleId}，停止交付。`);
      capture("codesign", ["--verify", "--deep", "--strict", bundle]);
      const info = readPlist(path.join(bundle, "Info.plist"));
      if (
        typeof info.CFBundleExecutable !== "string" ||
        path.basename(info.CFBundleExecutable) !== info.CFBundleExecutable
      )
        throw new Error("安装包的可执行文件名无效。");
      capture("lipo", [path.join(bundle, info.CFBundleExecutable), "-verify_arch", "arm64"]);
      const entitlementsXML = capture("codesign", ["-d", "--entitlements", ":-", bundle]);
      const entitlements = JSON.parse(
        capture("plutil", ["-convert", "json", "-o", "-", "-"], entitlementsXML)
      );
      const profile = readProfile(path.join(bundle, "embedded.mobileprovision"));
      validateBundle({
        info,
        entitlements,
        profile,
        signing,
        device,
        expected: {
          bundleId: application.bundleId,
          team: context.config.bundle.iOS.developmentTeam,
          appGroups: context.appGroups,
          version: context.config.version,
          build: context.config.bundle.iOS.bundleVersion,
          extensionPoint: application.extension?.extensionPoint,
        },
      });
      const prefix = path.join(temporary, `${application.bundleId}-`);
      capture("codesign", ["-d", `--extract-certificates=${prefix}`, bundle]);
      const certificate = createHash("sha1")
        .update(fs.readFileSync(`${prefix}0`))
        .digest("hex")
        .toUpperCase();
      if (!profile.certificates.includes(certificate))
        throw new Error(`${application.bundleId} 实际签名证书不属于其描述文件。`);
      results.push({
        ...(!application.extension && !iosAiEnabled
          ? { bundledPlugins: verifyBundledPlugins(path.join(bundle, info.CFBundleExecutable)) }
          : {}),
        bundleIdentifier: application.bundleId,
        version: info.CFBundleShortVersionString,
        build: info.CFBundleVersion,
        appGroups: entitlements["com.apple.security.application-groups"],
      });
    }
    return results;
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

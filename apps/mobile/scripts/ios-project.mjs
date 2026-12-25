import { createHash } from "node:crypto";

const identifier = key =>
  createHash("sha256").update(`tau-ios:${key}`).digest("hex").slice(0, 24).toUpperCase();
const append = (array, value) => {
  if (!array.includes(value)) array.push(value);
};

export function applicationTarget(project) {
  const matches = Object.entries(project.objects).filter(
    ([, object]) =>
      object.isa === "PBXNativeTarget" &&
      object.productType === "com.apple.product-type.application"
  );
  if (matches.length !== 1) throw new Error("无法唯一定位 iOS 主应用 Target，停止修改工程。");
  return matches[0];
}

export function configureIOSProject(project, { config, extensions, signing, profiles = {} }) {
  const objects = project.objects;
  const root = objects[project.rootObject];
  const [appId, app] = applicationTarget(project);
  const configurations = objects[app.buildConfigurationList].buildConfigurations.map(
    id => objects[id]
  );
  if (
    configurations.filter(configuration => configuration.name.toLowerCase() === "release")
      .length !== 1
  ) {
    throw new Error("无法唯一定位 release 构建配置，停止修改工程。");
  }
  const mainGroup = objects[root.mainGroup];
  let productsId = root.productRefGroup;
  if (!productsId) {
    productsId = mainGroup.children.find(id =>
      objects[id].children?.includes(app.productReference)
    );
  }
  if (!productsId) throw new Error("iOS 工程缺少 Products 分组，停止修改工程。");

  function put(key, value) {
    const id = identifier(key);
    if (objects[id] && objects[id].isa !== value.isa) throw new Error(`iOS 工程标识冲突：${key}`);
    objects[id] = value;
    return id;
  }

  function sign(settings, name, bundleId) {
    const distribution = name.toLowerCase() === "release" && signing === "distribution";
    for (const key of Object.keys(settings)) {
      if (
        /^(CODE_SIGN_IDENTITY|CODE_SIGN_STYLE|PROVISIONING_PROFILE(?:_SPECIFIER)?|DEVELOPMENT_TEAM)(?:\[|$)/.test(
          key
        )
      )
        delete settings[key];
    }
    settings.DEVELOPMENT_TEAM = config.bundle.iOS.developmentTeam;
    settings.CODE_SIGN_STYLE = distribution ? "Manual" : "Automatic";
    settings.CODE_SIGN_IDENTITY = distribution ? "Apple Distribution" : "Apple Development";
    settings.PROVISIONING_PROFILE_SPECIFIER = distribution ? (profiles[bundleId] ?? "") : "";
    settings.MARKETING_VERSION = config.version;
    settings.CURRENT_PROJECT_VERSION = config.bundle.iOS.bundleVersion;
  }

  for (const configuration of configurations) {
    // 关闭会阻塞命令行归档的 SDK 文件统计缓存。
    configuration.buildSettings.SDK_STAT_CACHE_ENABLE = "NO";
    const settings = configuration.buildSettings;
    for (const [key, entries] of Object.entries({
      FRAMEWORK_SEARCH_PATHS: ["$(TARGET_BUILD_DIR)/$(FRAMEWORKS_FOLDER_PATH)"],
      OTHER_LDFLAGS: ["-weak_framework", "pdfium"],
    })) {
      const value = settings[key] ?? "$(inherited)";
      const list = Array.isArray(value) ? value : [value];
      if (!list.includes(entries.at(-1))) list.push(...entries);
      settings[key] = list;
    }
    sign(configuration.buildSettings, configuration.name, config.identifier);
  }

  const pdfium = put("pdfium:embed", {
    isa: "PBXShellScriptBuildPhase",
    buildActionMask: "2147483647",
    files: [],
    inputPaths: [],
    outputPaths: [],
    name: "Embed PDFium",
    runOnlyForDeploymentPostprocessing: "0",
    shellPath: "/bin/sh",
    shellScript:
      'set -eu\nplatform=ios-device-arm64\nif [ "$PLATFORM_NAME" = iphonesimulator ]; then case "$ARCHS" in *arm64*) platform=ios-simulator-arm64;; *) platform=ios-simulator-x64;; esac; fi\nnode "$PROJECT_DIR/../../../scripts/pdfium.mjs" "$platform" embed\n',
  });
  if (!app.buildPhases.includes(pdfium)) app.buildPhases.unshift(pdfium);

  const embedKey = "extensions:embed";
  const embedId = identifier(embedKey);
  const embed = objects[embedId] ?? {
    isa: "PBXCopyFilesBuildPhase",
    buildActionMask: "2147483647",
    dstPath: "",
    dstSubfolderSpec: "13",
    files: [],
    name: "Embed App Extensions",
    runOnlyForDeploymentPostprocessing: "0",
  };
  objects[embedId] = embed;
  append(app.buildPhases, embedId);

  for (const extension of extensions) {
    const key = `extension:${extension.name}`;
    const targetId = identifier(key);
    if (
      Object.entries(objects).some(
        ([id, value]) =>
          value.isa === "PBXNativeTarget" && value.name === extension.name && id !== targetId
      )
    ) {
      throw new Error(
        `已存在手动创建的 ${extension.name} Target，请先核对该 Target，避免重复接入。`
      );
    }
    const sourceFiles = [];
    const resourceFiles = [];
    const children = [];
    const basePath = `../../${extension.directory}`;
    for (const source of extension.sources) {
      const fileId = put(`${key}:source:${source}`, {
        isa: "PBXFileReference",
        lastKnownFileType: "sourcecode.swift",
        path: `${basePath}/${source}`,
        sourceTree: "SOURCE_ROOT",
      });
      children.push(fileId);
      sourceFiles.push(put(`${key}:build:${source}`, { isa: "PBXBuildFile", fileRef: fileId }));
    }
    for (const resource of extension.resources) {
      const variants = resource.locales.map(locale => {
        append(root.knownRegions, locale);
        return put(`${key}:resource:${resource.name}:${locale}`, {
          isa: "PBXFileReference",
          lastKnownFileType: "text.plist.strings",
          name: locale,
          path: `${basePath}/${locale}.lproj/${resource.name}`,
          sourceTree: "SOURCE_ROOT",
        });
      });
      const variantId = put(`${key}:resource:${resource.name}`, {
        isa: "PBXVariantGroup",
        children: variants,
        name: resource.name,
        sourceTree: "<group>",
      });
      children.push(variantId);
      resourceFiles.push(
        put(`${key}:resource-build:${resource.name}`, { isa: "PBXBuildFile", fileRef: variantId })
      );
    }
    for (const filename of ["Info.plist", extension.entitlements]) {
      children.push(
        put(`${key}:file:${filename}`, {
          isa: "PBXFileReference",
          lastKnownFileType: "text.plist.xml",
          path: `${extension.name}/${filename}`,
          sourceTree: "SOURCE_ROOT",
        })
      );
    }
    const groupId = put(`${key}:group`, {
      isa: "PBXGroup",
      children,
      name: extension.name,
      sourceTree: "<group>",
    });
    append(mainGroup.children, groupId);
    const productId = put(`${key}:product`, {
      isa: "PBXFileReference",
      explicitFileType: "wrapper.app-extension",
      includeInIndex: "0",
      path: `${extension.name}.appex`,
      sourceTree: "BUILT_PRODUCTS_DIR",
    });
    append(objects[productsId].children, productId);
    const buildPhases = [
      put(`${key}:sources`, {
        isa: "PBXSourcesBuildPhase",
        buildActionMask: "2147483647",
        files: sourceFiles,
        runOnlyForDeploymentPostprocessing: "0",
      }),
      put(`${key}:frameworks`, {
        isa: "PBXFrameworksBuildPhase",
        buildActionMask: "2147483647",
        files: [],
        runOnlyForDeploymentPostprocessing: "0",
      }),
      put(`${key}:resources`, {
        isa: "PBXResourcesBuildPhase",
        buildActionMask: "2147483647",
        files: resourceFiles,
        runOnlyForDeploymentPostprocessing: "0",
      }),
    ];
    const bundleId = `${config.identifier}${extension.suffix}`;
    const buildConfigurations = configurations.map(configuration => {
      const settings = {
        APPLICATION_EXTENSION_API_ONLY: "YES",
        CLANG_ENABLE_MODULES: "YES",
        CODE_SIGN_ENTITLEMENTS: `${extension.name}/${extension.entitlements}`,
        INFOPLIST_FILE: `${extension.name}/Info.plist`,
        IPHONEOS_DEPLOYMENT_TARGET: extension.minimumOS,
        LD_RUNPATH_SEARCH_PATHS: [
          "$(inherited)",
          "@executable_path/Frameworks",
          "@executable_path/../../Frameworks",
        ],
        PRODUCT_BUNDLE_IDENTIFIER: bundleId,
        PRODUCT_NAME: extension.name,
        SDKROOT: "iphoneos",
        SDK_STAT_CACHE_ENABLE: "NO",
        SKIP_INSTALL: "YES",
        SUPPORTED_PLATFORMS: "iphoneos iphonesimulator",
        SWIFT_VERSION: "5.0",
        TARGETED_DEVICE_FAMILY: "1,2",
      };
      sign(settings, configuration.name, bundleId);
      return put(`${key}:configuration:${configuration.name}`, {
        isa: "XCBuildConfiguration",
        name: configuration.name,
        buildSettings: settings,
      });
    });
    const configurationList = put(`${key}:configurations`, {
      isa: "XCConfigurationList",
      buildConfigurations,
      defaultConfigurationIsVisible: "0",
      defaultConfigurationName: objects[app.buildConfigurationList].defaultConfigurationName,
    });
    put(key, {
      isa: "PBXNativeTarget",
      name: extension.name,
      productName: extension.name,
      productReference: productId,
      productType: "com.apple.product-type.app-extension",
      buildConfigurationList: configurationList,
      buildPhases,
      buildRules: [],
      dependencies: [],
    });
    append(root.targets, targetId);
    const proxyId = put(`${key}:proxy`, {
      isa: "PBXContainerItemProxy",
      containerPortal: project.rootObject,
      proxyType: "1",
      remoteGlobalIDString: targetId,
      remoteInfo: extension.name,
    });
    append(
      app.dependencies,
      put(`${key}:dependency`, {
        isa: "PBXTargetDependency",
        target: targetId,
        targetProxy: proxyId,
      })
    );
    append(
      embed.files,
      put(`${key}:embed`, {
        isa: "PBXBuildFile",
        fileRef: productId,
        settings: { ATTRIBUTES: ["RemoveHeadersOnCopy"] },
      })
    );
    root.attributes.TargetAttributes ??= {};
    root.attributes.TargetAttributes[targetId] = {
      DevelopmentTeam: config.bundle.iOS.developmentTeam,
      SystemCapabilities: { "com.apple.ApplicationGroups.iOS": { enabled: "1" } },
    };
  }
  root.attributes.TargetAttributes ??= {};
  root.attributes.TargetAttributes[appId] ??= {};
  root.attributes.TargetAttributes[appId].SystemCapabilities ??= {};
  root.attributes.TargetAttributes[appId].SystemCapabilities["com.apple.ApplicationGroups.iOS"] = {
    enabled: "1",
  };
  return project;
}

export function serializeProject(value, depth = 0) {
  const indent = "\t".repeat(depth);
  if (Array.isArray(value))
    return `(\n${value.map(item => `${indent}\t${serializeProject(item, depth + 1)},`).join("\n")}\n${indent})`;
  if (value && typeof value === "object")
    return `{\n${Object.entries(value)
      .map(
        ([key, item]) => `${indent}\t${JSON.stringify(key)} = ${serializeProject(item, depth + 1)};`
      )
      .join("\n")}\n${indent}}`;
  if (typeof value === "string" || typeof value === "number") return JSON.stringify(value);
  throw new Error("不支持的 Xcode 工程属性类型");
}

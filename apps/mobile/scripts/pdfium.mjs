import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  readdirSync,
  writeFileSync,
  chmodSync,
  existsSync,
  readFileSync,
  mkdirSync,
  copyFileSync,
  renameSync,
  mkdtempSync,
  rmSync,
  cpSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../src-tauri/", import.meta.url));
const version = "8230";
const hashes = {
  "android-arm": "f570c5c92f8e199fac362122dab1743e7178c1a4670d763ea22b2d504cd31363",
  "android-arm64": "ed3c3ea004f2ebba30b1f9f3866a6fdf16895cf2be135a7d276441e10d07cae8",
  "android-x64": "922abf8b534ad141235f4b8ae42281782b48d7d9d17fc6f91bd290949bc4f1a1",
  "android-x86": "28afa957eee8ec41f97ea3cbe059daff761aca8adabe81f738189bd0c23367bd",
  "ios-device-arm64": "bedd4089567886416f432636da4f1e87e12e9e03667e0ac3713cb0d2a8bc21e5",
  "ios-simulator-arm64": "da5cd250258a373d9d8330da0506a659cae1d3be0b8e797a93b3c86dc37a21b2",
  "ios-simulator-x64": "faf45bc00c10886a7840be502f9d5b515664af598ac74f752db183de82f1e843",
};
const [platform, abi] = process.argv.slice(2);
if (!Object.hasOwn(hashes, platform)) throw Error("Unsupported PDFium target " + platform);
const cache = resolve(root, "target", "pdfium", version);
mkdirSync(cache, { recursive: true });
const destination = join(cache, platform);
const temporary = mkdtempSync(join(cache, "download-"));
try {
  const archive = join(cache, platform + ".tgz");
  if (!existsSync(archive)) {
    const tmp = join(temporary, "pdfium.tgz");
    execFileSync(
      "curl",
      [
        "-fsSL",
        "--retry",
        "3",
        "--proto",
        "=https",
        "-o",
        tmp,
        `https://github.com/bblanchon/pdfium-binaries/releases/download/chromium%2F${version}/pdfium-${platform}.tgz`,
      ],
      { stdio: "inherit" }
    );
    renameSync(tmp, archive);
  }
  if (createHash("sha256").update(readFileSync(archive)).digest("hex") !== hashes[platform]) {
    rmSync(archive);
    throw Error("PDFium checksum mismatch");
  }
  if (!existsSync(destination)) {
    execFileSync("tar", ["-xzf", archive, "-C", temporary]);
    renameSync(temporary, destination);
  }
  const notices = () =>
    [
      "LICENSE",
      ...readdirSync(join(destination, "licenses"))
        .sort()
        .map(f => "licenses/" + f),
    ]
      .map(file => file + "\n" + readFileSync(join(destination, file), "utf8"))
      .join("\n\n");
  if (platform.startsWith("android-")) {
    const dir = join(root, "gen/android/app/src/main/jniLibs", abi);
    mkdirSync(dir, { recursive: true });
    copyFileSync(join(destination, "lib/libpdfium.so"), join(dir, "libpdfium.so"));
    const assets = join(root, "gen/android/app/src/main/assets");
    mkdirSync(assets, { recursive: true });
    writeFileSync(join(assets, "pdfium-notices.txt"), notices());
  }
  if (abi === "embed") {
    const framework = join(
      process.env.TARGET_BUILD_DIR,
      process.env.FRAMEWORKS_FOLDER_PATH,
      "pdfium.framework"
    );
    cpSync(join(destination, "lib/pdfium.framework"), framework, { recursive: true });
    chmodSync(join(framework, "pdfium"), 0o755);
    writeFileSync(join(framework, "pdfium-notices.txt"), notices());
    if (process.env.EXPANDED_CODE_SIGN_IDENTITY)
      execFileSync("codesign", [
        "--force",
        "--sign",
        process.env.EXPANDED_CODE_SIGN_IDENTITY,
        framework,
      ]);
  }
  process.stdout.write(destination);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}

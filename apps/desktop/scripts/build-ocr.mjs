import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  renameSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import AdmZip from "adm-zip";
import { parse } from "yaml";

const root = fileURLToPath(new URL("../", import.meta.url));
const cwd = path.join(root, "native/ocr");
const cache = path.join(cwd, "target/assets");
const wheels = {
  "darwin-arm64": [
    "aarch64-apple-darwin",
    "1.24.3",
    "0d244227dc5e00a9ae15a7ac1eba4c4460d7876dfecafe73fb00db9f1d914d91",
  ],
  "darwin-x64": [
    "x86_64-apple-darwin",
    "1.23.2",
    "218295a8acae83905f6f1aed8cacb8e3eb3bd7513a13fe4ba3b2664a19fc4a6b",
  ],
  "linux-x64": [
    "x86_64-unknown-linux-gnu",
    "1.24.3",
    "b354afce3333f2859c7e8706d84b6c552beac39233bcd3141ce7ab77b4cabb5d",
  ],
  "linux-arm64": [
    "aarch64-unknown-linux-gnu",
    "1.24.3",
    "0a9847b870b6cb462652b547bc98c49e0efb67553410a082fde1918a38707452",
  ],
  "win32-x64": [
    "x86_64-pc-windows-msvc",
    "1.24.3",
    "44ea708c34965439170d811267c51281d3897ecfc4aa0087fa25d4a4c3eb2e4a",
  ],
};
function download(hash, url) {
  const file = path.join(cache, hash);
  const valid = candidate =>
    createHash("sha256").update(readFileSync(candidate)).digest("hex") === hash;
  if (existsSync(file) && valid(file)) return file;
  const tmp = mkdtempSync(path.join(cache, "download-"));
  try {
    const part = path.join(tmp, hash);
    execFileSync("curl", ["-fsSL", "--retry", "3", url(), "-o", part], { stdio: "inherit" });
    if (!valid(part)) throw new Error("OCR 资源校验失败 " + hash);
    renameSync(part, file);
    return file;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function buildOcr(arch) {
  const key = process.platform + "-" + arch;
  if (!Object.hasOwn(wheels, key)) throw new Error("没有适用于 " + key + " 的 OCR 运行库");
  const [target, version, hash] = wheels[key];
  const parent = path.join(root, "build/bin/ocr");
  mkdirSync(parent, { recursive: true });
  mkdirSync(cache, { recursive: true });
  // 在空目录准备本次目标的完整文件集，避免增量构建残留其他版本的库。
  const tmp = mkdtempSync(path.join(parent, "stage-"));
  try {
    const out = path.join(tmp, key);
    mkdirSync(out);
    prepareRuntime(out, target, version, hash);
    prepareModels(tmp, out);
    const destination = path.join(parent, key);
    rmSync(destination, { recursive: true, force: true });
    renameSync(out, destination);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function prepareRuntime(out, target, version, hash) {
  const exe = process.platform === "win32" ? "tau-ocr.exe" : "tau-ocr";
  const host = execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/host: (.*)/)[1];
  if (host !== target) execFileSync("rustup", ["target", "add", target], { stdio: "inherit" });
  execFileSync(
    "cargo",
    ["build", "--release", "--locked", "--target-dir", "target", "--target", target],
    {
      cwd,
      stdio: "inherit",
    }
  );
  copyFileSync(path.join(cwd, "target", target, "release", exe), path.join(out, exe));
  const wheel = new AdmZip(
    download(hash, () => {
      const meta = JSON.parse(
        execFileSync(
          "curl",
          ["-fsSL", "--retry", "3", "https://pypi.org/pypi/onnxruntime/" + version + "/json"],
          { encoding: "utf8", maxBuffer: 5e6 }
        )
      );
      return meta.urls.find(f => f.digests.sha256 === hash).url;
    })
  );
  if (process.platform === "win32") {
    const shared = "onnxruntime_providers_shared.dll";
    writeFileSync(path.join(out, shared), wheel.readFile("onnxruntime/capi/" + shared));
  }
  const lib = {
    darwin: "libonnxruntime.dylib",
    win32: "onnxruntime.dll",
    linux: "libonnxruntime.so",
  }[process.platform];
  const entry = wheel
    .getEntries()
    .find(f =>
      /^onnxruntime\/capi\/(libonnxruntime[.\d]*(dylib|so[.\d]*)|onnxruntime.dll)$/.test(
        f.entryName
      )
    );
  writeFileSync(path.join(out, lib), entry.getData());
  for (const name of ["LICENSE", "ThirdPartyNotices.txt"])
    writeFileSync(path.join(out, name), wheel.readFile("onnxruntime/" + name));
}

function prepareModels(tmp, out) {
  for (const [kind, digest] of Object.entries({
    det: "ff6ab415b0a6e0c488550f2fb5d5046f1719848df220b2dc21b56402a65bc05d",
    rec: "1e13b22717b1edd89d4cde4fda272b6c17d5b505c97c2baea99da1a3a2d54b29",
  })) {
    const folder = "PP-OCRv6_tiny_" + kind + "_onnx_infer";
    const file = download(
      digest,
      () =>
        "https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0/" +
        folder +
        ".tar"
    );
    execFileSync("tar", ["xf", file, "-C", tmp]);
    copyFileSync(path.join(tmp, folder, "inference.onnx"), path.join(out, kind + ".onnx"));
    if (kind === "rec") {
      const dict = parse(readFileSync(path.join(tmp, folder, "inference.yml"), "utf8")).PostProcess
        .character_dict;
      writeFileSync(path.join(out, "dict.json"), JSON.stringify(["", ...dict, " "]));
    }
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) buildOcr(process.arch);

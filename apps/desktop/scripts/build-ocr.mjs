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
    "d0/7f/dfdc4e52600fde4c02d59bfe98c4b057931c1114b701e175aee311a9bc11/onnxruntime-1.24.3-cp312-cp312-macosx_14_0_arm64.whl",
    "0d244227dc5e00a9ae15a7ac1eba4c4460d7876dfecafe73fb00db9f1d914d91",
  ],
  "darwin-x64": [
    "x86_64-apple-darwin",
    "91/9d/a81aafd899b900101988ead7fb14974c8a58695338ab6a0f3d6b0100f30b/onnxruntime-1.23.2-cp312-cp312-macosx_13_0_x86_64.whl",
    "218295a8acae83905f6f1aed8cacb8e3eb3bd7513a13fe4ba3b2664a19fc4a6b",
  ],
  "linux-x64": [
    "x86_64-unknown-linux-gnu",
    "28/7c/fd253da53594ab8efbefdc85b3638620ab1a6aab6eb7028a513c853559ce/onnxruntime-1.24.3-cp312-cp312-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl",
    "b354afce3333f2859c7e8706d84b6c552beac39233bcd3141ce7ab77b4cabb5d",
  ],
  "linux-arm64": [
    "aarch64-unknown-linux-gnu",
    "1c/dc/1f5489f7b21817d4ad352bf7a92a252bd5b438bcbaa7ad20ea50814edc79/onnxruntime-1.24.3-cp312-cp312-manylinux_2_27_aarch64.manylinux_2_28_aarch64.whl",
    "0a9847b870b6cb462652b547bc98c49e0efb67553410a082fde1918a38707452",
  ],
  "win32-x64": [
    "x86_64-pc-windows-msvc",
    "71/5f/eaabc5699eeed6a9188c5c055ac1948ae50138697a0428d562ac970d7db5/onnxruntime-1.24.3-cp312-cp312-win_amd64.whl",
    "44ea708c34965439170d811267c51281d3897ecfc4aa0087fa25d4a4c3eb2e4a",
  ],
};

function download(hash, ...urls) {
  const file = path.join(cache, hash);
  const valid = candidate =>
    createHash("sha256").update(readFileSync(candidate)).digest("hex") === hash;
  if (existsSync(file) && valid(file)) return file;
  const tmp = mkdtempSync(path.join(cache, "download-"));
  try {
    const part = path.join(tmp, hash);
    const options = ["-fsSL", "--connect-timeout", "10", "--max-time", "180", "--retry", "3"];
    for (const url of urls) {
      try {
        execFileSync("curl", [...options, url, "-o", part], { stdio: "inherit" });
        if (!valid(part)) throw new Error("SHA-256 不匹配");
      } catch (error) {
        console.warn(`[ocr] ${url} 下载或校验失败：${error.message}`);
        continue;
      }
      renameSync(part, file);
      return file;
    }
    throw new Error(`OCR 资源获取失败，请检查网络或将 SHA-256 为 ${hash} 的文件放到 ${file}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function buildOcr(arch) {
  const key = process.platform + "-" + arch;
  if (!Object.hasOwn(wheels, key)) throw new Error("没有适用于 " + key + " 的 OCR 运行库");
  const [target, wheelPath, hash] = wheels[key];
  const parent = path.join(root, "build/bin/ocr");
  mkdirSync(parent, { recursive: true });
  mkdirSync(cache, { recursive: true });
  // 在空目录准备本次目标的完整文件集，避免增量构建残留其他版本的库。
  const tmp = mkdtempSync(path.join(parent, "stage-"));
  try {
    const out = path.join(tmp, key);
    mkdirSync(out);
    prepareRuntime(out, target, wheelPath, hash);
    prepareModels(tmp, out);
    const destination = path.join(parent, key);
    rmSync(destination, { recursive: true, force: true });
    renameSync(out, destination);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function prepareRuntime(out, target, wheelPath, hash) {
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
    download(
      hash,
      "https://files.pythonhosted.org/packages/" + wheelPath,
      "https://pypi.tuna.tsinghua.edu.cn/packages/" + wheelPath
    )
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

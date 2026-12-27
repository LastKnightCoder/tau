import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const inkRoot = fileURLToPath(new URL("../packages/ink/", import.meta.url));
const target = "wasm32-unknown-unknown";
const options = { cwd: inkRoot, stdio: "inherit" };

function hasWasmStd(sysroot) {
  const lib = join(sysroot, "lib", "rustlib", target, "lib");
  return existsSync(lib) && readdirSync(lib).some(file => /^libcore-.*\.rlib$/.test(file));
}

function prepareToolchain(out) {
  const inspect = arg => execFileSync("rustc", [arg], { cwd: inkRoot, encoding: "utf8" }).trim();
  const sysroot = inspect("--print=sysroot");
  const version = inspect("-vV");
  const host = version.match(/^host: (\S+)/m)[1];
  const linker = join(
    "lib",
    "rustlib",
    host,
    "bin",
    process.platform === "win32" ? "rust-lld.exe" : "rust-lld"
  );
  if (existsSync(join(sysroot, linker)) || process.env.CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_LINKER) {
    if (!hasWasmStd(sysroot)) execFileSync("rustup", ["target", "add", target], options);
    return options;
  }

  // rust-lld 随宿主编译器分发，补装 Wasm 标准库无法恢复缺失的链接器。
  const release = version.match(/^release: (\d+\.\d+\.\d+)\s*$/m)?.[1];
  if (!release) throw new Error(`缺少 rust-lld，无法自动匹配非稳定版工具链：${sysroot}`);
  const toolchain = `${release}-${host}`;
  const home = join(out, "ink-rustup");
  const env = { ...process.env, RUSTUP_HOME: home, RUSTUP_TOOLCHAIN: toolchain };
  const cached = join(home, "toolchains", toolchain);
  if (!existsSync(join(cached, linker)) || !hasWasmStd(cached)) {
    console.log(`[tau-ink-wasm] 缺少 rust-lld，正在准备独立工具链 ${toolchain}`);
    execFileSync(
      "rustup",
      [
        "toolchain",
        "install",
        toolchain,
        "--profile",
        "minimal",
        "--target",
        target,
        "--no-self-update",
      ],
      { ...options, env }
    );
    if (!existsSync(join(cached, linker)))
      throw new Error(`安装后仍缺少 ${join(cached, linker)}，请检查安全软件隔离记录`);
  }
  return { ...options, env };
}

export function buildInkWasm() {
  const out = resolve(inkRoot, process.env.CARGO_TARGET_DIR ?? "target");
  execFileSync(
    "cargo",
    [
      "build",
      "--locked",
      "-p",
      "tau-ink-wasm",
      "--release",
      "--target",
      target,
      "--target-dir",
      out,
    ],
    prepareToolchain(out)
  );
  return join(out, target, "release", "tau_ink_wasm.wasm");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) buildInkWasm();

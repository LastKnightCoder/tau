"""从独立 Tauri 工程构建本地验证包。只使用已有的 Apple Development 描述文件。"""

import argparse
from datetime import datetime
from fnmatch import fnmatchcase
from hashlib import sha256
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess as sp

from devices import APP, HERE, ID, BUILD_TARGETS, OUT, ROOT, artifact, wired_ipad

TAURI = HERE / "src-tauri"
GEN = TAURI / "gen"
CLI = ROOT / "apps/mobile/node_modules/@tauri-apps/cli/tauri.js"


def build_id():
    # 两端原生产物不同。用共同的源码、夹具和实际 Wasm 标识同一批构建。
    sources = sp.check_output([
        "git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--",
        "web", "fixtures", "web-build.mjs", "package.json", "src-tauri",
        ROOT / "packages/ink",
    ], cwd=HERE).split(b"\0")
    wasm = OUT / "wasm/wasm32-unknown-unknown/release/tau_ink_wasm.wasm"
    digest = sha256(wasm.read_bytes())
    for name in sorted(set(sources) - {b""}):
        path = HERE / os.fsdecode(name)
        if path.is_file():
            digest.update(name + b"\0" + sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def profile():
    pad = wired_ipad()
    team = json.loads((ROOT / "apps/mobile/src-tauri/tauri.conf.json").read_text())["bundle"]["iOS"]["developmentTeam"]
    choices = []
    for directory in ("Developer/Xcode/UserData/Provisioning Profiles", "MobileDevice/Provisioning Profiles"):
        for path in (Path.home() / "Library" / directory).glob("*.mobileprovision"):
            result = sp.run(["security", "cms", "-D", "-i", path], capture_output=True)
            if result.returncode:
                continue
            data = plistlib.loads(result.stdout)
            grants = data["Entitlements"]
            if (team in data.get("TeamIdentifier", []) and grants.get("get-task-allow")
                    and data["ExpirationDate"] > datetime.utcnow()
                    and pad["hardwareProperties"]["udid"] in data.get("ProvisionedDevices", [])
                    and fnmatchcase(team + "." + ID, grants["application-identifier"])):
                choices.append((data["ExpirationDate"], data["UUID"]))
    if not choices:
        raise RuntimeError("没有适用于本机验证包与有线 iPad 的本地开发描述文件")
    return team, max(choices)[1]


def command(*args):
    sp.run(args, cwd=HERE, check=True)


def tauri(*args):
    command("node", CLI, *args)


def configure_android():
    task = next((GEN / "android/buildSrc/src").rglob("BuildTask.kt"))
    source, count = re.subn(r'listOf\("[^"]+", "android", "android-studio-script"',
                            f'listOf("{CLI}", "android", "android-studio-script"', task.read_text())
    if count != 1:
        raise RuntimeError("Gradle 模板已变更")
    task.write_text(source)
    manifest = GEN / "android/app/src/main/AndroidManifest.xml"
    manifest.write_text(manifest.read_text().replace(
        '<uses-permission android:name="android.permission.INTERNET" />', ''))


def build_ios(target):
    sim = target == "sim"
    project = GEN / "apple/inklab.xcodeproj/project.pbxproj"
    source, count = re.subn(r'shellScript = "node .*? ios xcode-script ',
                            lambda _: f'shellScript = "node \\"{CLI}\\" ios xcode-script ', project.read_text())
    if count != 1:
        raise RuntimeError("Xcode 模板已变更")
    source = re.sub(r'^\s*(?:INSTALL_GROUP|DEVELOPMENT_TEAM|CODE_SIGN_STYLE|PROVISIONING_PROFILE_SPECIFIER) = [^;]*;',
                    '', source, flags=re.M)
    unsigned, count = re.subn(r'CODE_SIGN_IDENTITY = [^;]+;', 'CODE_SIGN_STYLE = Automatic;\n'
                              '\t\t\t\tCODE_SIGN_IDENTITY = "-";', source)
    if not count:
        raise RuntimeError("缺少签名配置")
    # 域用户组名称可能含空格，Xcode 归档使用当前进程的同一数字组。
    unsigned = unsigned.replace('CODE_SIGN_STYLE = Automatic;',
                                f'INSTALL_GROUP = {os.getgid()};\n\t\t\t\tCODE_SIGN_STYLE = Automatic;')
    config = []
    signing = unsigned
    if not sim:
        team, uuid = profile()
        signing = unsigned.replace(
            'CODE_SIGN_IDENTITY = "-";',
            f'CODE_SIGN_IDENTITY = "Apple Development";\n\t\t\t\tDEVELOPMENT_TEAM = {team};')
        os.environ["APPLE_DEVELOPMENT_TEAM"] = team
        config = ["--config", json.dumps({"bundle": {"iOS": {"developmentTeam": team}}})]
    try:
        project.write_text(signing)
        tauri("ios", "build", "--ci", "--debug", "--target", "aarch64-sim" if sim else "aarch64",
              "--archive-only", *config)
    finally:
        project.write_text(unsigned)
    app = GEN / "apple/build/inklab_iOS.xcarchive/Products/Applications" / APP
    if not sim:
        embedded = sp.check_output(["security", "cms", "-D", "-i", app / "embedded.mobileprovision"])
        if plistlib.loads(embedded)["UUID"] != uuid:
            raise RuntimeError("签名未使用预检的开发描述文件")
    dest = artifact(target)
    if dest.exists():
        shutil.rmtree(dest)
    command("ditto", app, dest)
    command("codesign", "--verify", "--deep", dest)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("targets", nargs="+", choices=BUILD_TARGETS)
    args = parser.parse_args()
    if json.loads((TAURI / "tauri.conf.json").read_text())["identifier"] != ID:
        raise RuntimeError("拒绝构建非验证目标")
    os.environ["CI"] = "true"
    for key in ("npm_execpath", "npm_lifecycle_event", "APPLE_DEVELOPMENT_TEAM"):
        os.environ.pop(key, None)
    command("cargo", "build", "--locked", "--manifest-path", ROOT / "packages/ink/wasm/Cargo.toml",
            "--features", "lab-transfer",
            "--release", "--target", "wasm32-unknown-unknown", "--target-dir", OUT / "wasm")
    os.environ["INK_LAB_BUILD"] = build_id()
    command("node", "web-build.mjs")
    for target in args.targets:
        platform = "android" if target == "android" else "ios"
        if not (GEN / ("android/app" if platform == "android" else "apple/inklab.xcodeproj")).exists():
            tauri(platform, "init", "--ci", "--skip-targets-install")
    tauri("icon", "icon.svg")
    for target in args.targets:
        dest = artifact(target)
        dest.parent.mkdir(parents=True, exist_ok=True)
        marker = dest.parent / ".incomplete"
        marker.touch()
        if target == "android":
            configure_android()
            tauri("android", "build", "--apk", "--target", "aarch64", "--debug", "--ci")
            shutil.copy2(GEN / "android/app/build/outputs/apk/universal/debug/app-universal-debug.apk", dest)
        else:
            build_ios(target)
        (dest.parent / "build-id.txt").write_text(os.environ["INK_LAB_BUILD"])
        marker.unlink()
        print(f"已构建 {target}  {dest.relative_to(ROOT)}", flush=True)


if __name__ == "__main__":
    main()

"""独立验证应用的设备入口。所有写操作均需明确目标，不枚举并选择首台设备。"""

import argparse
import hashlib
import json
import os
import plistlib
import re
import subprocess as sp
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
OUT = ROOT / "output/ink-mobile"
OUT.mkdir(parents=True, exist_ok=True)
ID = "com.txiong.tau.inklab"
IOS_SIMS = {
    "sim": ("TauInkLab_Air11", "ipad.txt", "iPad-Air-11-inch-M3"),
    "phone": ("TauInkLab_Compact", "phone.txt", "iPhone-SE-3rd-generation"),
}
ANDROID_NAME = "TauInkLab_Tablet"
ANDROID_SERIAL = "emulator-5582"
BUILD_TARGETS = ("sim", "android", "ipad")
OS_TARGETS = (*BUILD_TARGETS, "phone", "handset")
ANDROID_TARGETS=("android","handset")
SDK = Path(os.environ.get("ANDROID_HOME", Path.home() / "Library/Android/sdk"))
ADB = SDK / "platform-tools/adb"
SIM = ["xcrun", "simctl"]
APP = "Tau Ink Lab.app"
MANUAL_FILES = {
    "handwriting.sqlite", "handwriting.sqlite-wal", "handwriting.sqlite-shm",
    "board.json", "trial.json", "replay.json", "copy1.json", "copy2.json", "page1.json", "page2.json",
    "sample-script.json", "sample-formula.json", "sample-angle.json", "sample-mark.json", "sample-cut.json",
}


def artifact(target):
    if target in IOS_SIMS:
        target = "sim"
    if target=="handset":
        target="android"
    return OUT / "builds" / target / ("inklab.apk" if target == "android" else APP)


def dev(*args, timeout=20):
    # 不把设备标识、签名信息或其他已装应用列表带入共享报告。
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "result.json"
        proc = sp.run(["xcrun", "devicectl", *args, "--timeout", str(timeout),
                       "-q", "--json-output", path], capture_output=True, timeout=timeout + 10, check=False)
        if proc.returncode or not path.is_file():
            raise RuntimeError("devicectl 失败，检查配对、锁屏和目标文件")
        return json.loads(path.read_bytes())["result"]


def wired_ipad():
    devices = [d for d in dev("list", "devices")["devices"]
               if d.get("hardwareProperties", {}).get("deviceType") == "iPad"
               and d.get("connectionProperties", {}).get("transportType") == "wired"
               and d["connectionProperties"].get("pairingState") == "paired"]
    if len(devices) != 1:
        raise RuntimeError("需要恰好一台已配对的有线 iPad")
    return devices[0]


def simulator(target="sim"):
    name, file, _ = IOS_SIMS[target]
    uid = (OUT / file).read_text().strip()
    records = json.loads(sp.check_output([*SIM, "list", "devices", "--json"]))["devices"]
    if not any(d["udid"] == uid and d["name"] == name and d["state"] == "Booted"
               for devices in records.values() for d in devices):
        raise RuntimeError("找不到已启动的指定 iOS 模拟器")
    return uid


def android():
    adb = [ADB, "-s", ANDROID_SERIAL]
    name = sp.check_output([*adb, "emu", "avd", "name"], timeout=8).decode().splitlines()[0]
    if name != ANDROID_NAME:
        raise RuntimeError("Android 模拟器身份不符")
    return adb


def handset():
    selected=os.environ.get("INK_ANDROID_PHONE")
    if not selected or selected.startswith("emulator-"):
        raise RuntimeError("真机需要显式指定 INK_ANDROID_PHONE")
    port=int(os.environ.get("INK_ADB_PORT","5037"))
    if not 1024<=port<=65535: raise ValueError("本机 ADB 服务端口无效")
    client=[ADB,"-P",str(port)]
    lines=sp.check_output([*client,"devices"]).decode().splitlines()[1:]
    if not any(row.split()==[selected,"device"] for row in lines):
        raise RuntimeError("指定的手机未在线或尚未授权")
    transport=sp.check_output([*client,"-s",selected,"get-state"],stderr=sp.DEVNULL,timeout=8)
    if transport.strip()!=b"device":
        raise RuntimeError("无法确认真机状态")
    adb=[*client,"-s",selected]
    def prop(key):
        return sp.check_output([*adb,"shell","getprop",key],timeout=8).decode().strip()
    if prop("ro.kernel.qemu")=="1" or "arm64-v8a" not in prop("ro.product.cpu.abilist").split(","):
        raise RuntimeError("真机目标需要 ARM64 Android")
    return adb


class Device:
    def __init__(self, target):
        self.target = target
        self._performance_build = None
        if target in IOS_SIMS:
            self.uid = simulator(target)
        elif target in ANDROID_TARGETS:
            self.adb = android() if target=="android" else handset()
        elif target == "ipad":
            self.pad = wired_ipad()
            self.uid = self.pad["identifier"]
        else:
            raise ValueError("未知目标")

    def check_pad(self):
        if wired_ipad()["identifier"] != self.uid:
            raise RuntimeError("连接目标已改变")
        lock = dev("device", "info", "lockState", "--device", self.uid)
        if lock.get("passcodeRequired", True):
            raise RuntimeError("iPad 已锁定，停止设备写入和启动")

    def performance_build(self):
        path = artifact(self.target)
        marker = path.parent / "build-id.txt"
        if (path.parent / ".incomplete").exists() or not path.exists() or not marker.is_file():
            raise RuntimeError("请先完成对应平台的 Ink Lab 构建")
        identity = marker.read_text().strip()
        if not re.fullmatch("[0-9a-f]{64}", identity):
            raise RuntimeError("缺少本次构建标识")
        build = {"id": identity}
        if self.target in ANDROID_TARGETS:
            packages = sp.check_output(
                [*self.adb, "shell", "pm", "path", ID], text=True, timeout=10
            ).splitlines()
            if len(packages) != 1 or not re.fullmatch(r"package:/[\w./=+~-]+/base\.apk", packages[0]):
                raise RuntimeError("找不到单一的 Ink Lab 安装包")
            installed = sp.check_output(
                [*self.adb, "shell", "sha256sum", packages[0].removeprefix("package:")],
                text=True, timeout=30,
            ).split()[0]
            if installed != hashlib.sha256(path.read_bytes()).hexdigest():
                raise RuntimeError("设备上的 APK 与候选构建不一致")
            build["apkSha256"] = installed
        if self._performance_build is not None and self._performance_build != build:
            raise RuntimeError("本次验证期间候选构建发生变化")
        self._performance_build = build
        return build

    def check_performance_target(self):
        if self.target == "ipad":
            self.check_pad()
        if self.target != "handset":
            return

        def shell(command):
            return sp.check_output([*self.adb, "shell", command], timeout=10, text=True)

        # 仅检查已选手机。其他调试应用可能也包含 launcher 字样。
        lock = shell("dumpsys window policy | grep 'showing='")
        if "showing=false" not in lock or "showing=true" in lock:
            raise RuntimeError("手机还在锁屏，停止性能验证")
        home = shell(
            "cmd package resolve-activity --brief -a android.intent.action.MAIN "
            "-c android.intent.category.HOME"
        ).splitlines()
        package = home[-1].split("/")[0] if home else ""
        focus = shell("dumpsys window | grep 'mCurrentFocus='")
        if not any(
            "." in name and re.search(r"\s" + re.escape(name) + "/", focus)
            for name in (ID, package)
        ):
            raise RuntimeError("手机前台不是系统桌面或 Ink Lab，暂停以免打断其他应用")

    def manual_drafts(self):
        """外部验证只看试写文件元数据，不回收私人内容。"""
        if self.target=="handset":
            filenames=["files/"+name for name in sorted(MANUAL_FILES)]
            script=('for f in '+' '.join(filenames)+'; do if test -f "$f"; then '
                    'stat -c "%n %s %Y" "$f" || exit 1; fi; done')
            args=[*self.adb,"shell","run-as",ID,"sh","-c","'"+script+"'"]
            result=sp.run(args,capture_output=True,timeout=10,check=False)
            if result.returncode:
                raise RuntimeError("无法核对手写区元数据")
            return {line.split()[0]:line.split()[1:] for line in result.stdout.decode().splitlines()
                    if len(line.split())==3 and line.split()[0] in filenames}
        if self.target != "ipad":
            return {}
        listing = dev("device", "info", "files", "--device", self.uid,
                      "--domain-type", "appDataContainer", "--domain-identifier", ID,
                      "--subdirectory", "Documents")
        return {item["name"]: (item["metadata"]["size"], item["metadata"]["lastModDate"])
                for item in listing["files"]
                if item.get("name") in MANUAL_FILES}

    def install(self):
        path = artifact(self.target)
        if (path.parent / ".incomplete").exists():
            raise RuntimeError("本轮构建尚未完成")
        if self.target in ANDROID_TARGETS:
            aapt = next(iter(sorted((SDK / "build-tools").glob("*/aapt2"), reverse=True)))
            identity = sp.check_output([aapt, "dump", "badging", path]).decode().splitlines()[0]
            if not identity.startswith(f"package: name='{ID}' "):
                raise RuntimeError("Android 包名不符")
            sp.run([*self.adb, "install", "-r", "-t", path], check=True, timeout=90)
            return
        plist = plistlib.loads((path / "Info.plist").read_bytes())
        platform = "iphoneos" if self.target == "ipad" else "iphonesimulator"
        if plist["CFBundleIdentifier"] != ID or plist["DTPlatformName"] != platform:
            raise RuntimeError("iOS 应用或平台不符")
        if self.target in IOS_SIMS:
            sp.run([*SIM, "install", self.uid, path], check=True, timeout=60)
        else:
            self.check_pad()
            dev("device", "install", "app", "--device", self.uid, path, timeout=90)

    def launch(self):
        if self.target in IOS_SIMS:
            sp.check_output([*SIM, "launch", "--terminate-running-process", self.uid, ID], timeout=30)
        elif self.target in ANDROID_TARGETS:
            status = sp.check_output([*self.adb, "shell", "am", "start", "-S", "-W",
                                      "-n", ID + "/.MainActivity"], timeout=45)
            if b"Status: ok" not in status:
                raise RuntimeError("Android 启动失败")
        else:
            self.check_pad()
            dev("device", "process", "launch", "--terminate-existing", "--device", self.uid, ID)

    def file(self, name, data=None):
        if not re.fullmatch(r"[a-z][a-z0-9-]*\.(json|png)", name):
            raise ValueError("无效的实验文件名")
        if data is None and name not in {
                "fixture.json","fixture1.json","fixture2.json","evidence.png","diagnostics.json",
                "progress.json","report.json"}:
            raise ValueError("外部工具不回收个人手写稿")
        if data is not None and name != "request.json":
            raise ValueError("只允许放入实验请求")
        if self.target in IOS_SIMS:
            base = sp.check_output([*SIM, "get_app_container", self.uid, ID, "data"]).decode().strip()
            path = Path(base) / "Documents" / name
            if data is None:
                return path.read_bytes()
            path.write_bytes(data)
        elif self.target in ANDROID_TARGETS:
            cmd = [*self.adb, "exec-out", "run-as", ID]
            if data is None:
                return sp.check_output([*cmd, "cat", "files/" + name], timeout=12)
            sp.run([*self.adb,"shell","run-as",ID,"mkdir","-p","files"],check=True,timeout=12)
            sp.run([*self.adb, "shell", "-T", "run-as", ID, "sh", "-c",
                    "'cat > files/request.json'"], input=data, check=True, timeout=15)
        else:
            with tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / name
                source, dest, direction = "Documents/" + name, path, "from"
                if data is not None:
                    self.check_pad()
                    path.write_bytes(data)
                    source, dest, direction = dest, source, "to"
                dev("device", "copy", direction, "--device", self.uid, "--domain-type",
                    "appDataContainer", "--domain-identifier", ID, "--source", source,
                    "--destination", dest)
                if data is None:
                    return path.read_bytes()

    def report(self, nonce=None, timeout=25):
        deadline = time.monotonic() + timeout
        while True:
            try:
                result = json.loads(self.file("report.json"))
                if result.get("id") == ID and (nonce is None or result.get("nonce") == nonce):
                    return result
            except (FileNotFoundError, RuntimeError, sp.CalledProcessError, json.JSONDecodeError):
                pass
            if time.monotonic() >= deadline:
                raise TimeoutError("未收到本次验证回执")
            time.sleep(12 if timeout > 180 else 0.25)


def diagnostics(device):
    """只读取上一次诊断。仅输出计数与触点时序，不收集画面、原稿和设备标识。"""
    data = json.loads(device.file("diagnostics.json"))
    metrics = data["metrics"]
    sampled = data.get("sampledAt")
    stamp = (
        time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(sampled / 1000))
        if sampled
        else "旧版无时间"
    )
    print(
        stamp, "隔离实验" if data.get("nonce") else "普通试写", data.get("backend", "")
    )
    print(
        "笔数",
        data["strokes"],
        "保存次数",
        data["saved"],
        "写入失败",
        data["writeFailures"],
    )
    print(
        "原生",
        {
            key: metrics[key]
            for key in ("received", "accepted", "pending", "rejected", "different")
        },
    )
    for name, counts in (
        ("触点", metrics["counters"]),
        ("WebView", data.get("webEvents", {})),
    ):
        print(
            name,
            {key: value for key, value in counts.items() if isinstance(value, int)},
        )
    keys = (
        "id",
        "source",
        "eraser",
        "end",
        "gapMs",
        "gapDistance",
        "firstStep",
        "turnDegrees",
        "durationMs",
        "points",
        "previewPoints",
        "fingerOverlap",
        "ignoredFingers",
        "maxStep",
        "maxReturn",
        "peakPressure",
        "estimatedForce",
        "estimatedLocation",
        "exits",
        "returns",
        "endedOutside",
        "accepted",
        "changed",
        "shortLine",
    )
    for contact in metrics.get("contacts", []):
        print(
            json.dumps(
                {k: contact[k] for k in keys if k in contact}, ensure_ascii=False
            )
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("target", choices=OS_TARGETS)
    parser.add_argument("action", choices=("install", "launch", "report", "diagnostics"))
    args = parser.parse_args()
    device = Device(args.target)
    if args.action == "install":
        device.install()
    elif args.action == "launch":
        device.launch()
    elif args.action == "diagnostics":
        diagnostics(device)
    else:
        report = device.report()
        (OUT / (args.target + "-report.json")).write_text(json.dumps(report, ensure_ascii=False))
        print(args.target, report["status"], report.get("platform"), report.get("case"))

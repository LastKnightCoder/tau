"""只创建、启动或关闭 Ink Lab 专用模拟器，不抹除数据。"""

import argparse
import json
import os
import subprocess as sp
import time

from devices import ADB, ANDROID_NAME, ANDROID_SERIAL, IOS_SIMS, OUT, SDK, SIM, android, simulator

AVD = OUT / "avd"
PORT = ANDROID_SERIAL.split("-")[-1]
ENV = dict(os.environ, ANDROID_AVD_HOME=str(AVD))
IMAGE = "system-images;android-35;default;arm64-v8a"


def ios_sim(target,runtime):
    name, file, model = IOS_SIMS[target]
    path = OUT / file
    devices = [d for group in json.loads(sp.check_output([*SIM, "list", "devices", "--json"]))["devices"].values()
               for d in group if d["name"] == name]
    if not path.is_file():
        if devices:
            raise RuntimeError("发现同名的模拟器，恢复本次创建的设备记录 后再试")
        uid = sp.check_output([*SIM, "create", name,
                               "com.apple.CoreSimulator.SimDeviceType."+model,
                               "com.apple.CoreSimulator.SimRuntime.iOS-" + runtime]).decode().strip()
        path.write_text(uid)
    else:
        uid = path.read_text().strip()
        if not any(d["udid"] == uid for d in devices):
            raise RuntimeError("本地记录与模拟器不符")
    sp.run([*SIM, "bootstatus", uid, "-b"], check=True, timeout=150, stdout=sp.DEVNULL)
    simulator(target)
    print(name,"已就绪")


def emulator():
    AVD.mkdir(parents=True, exist_ok=True)
    if not (SDK.joinpath(*IMAGE.split(";")) / "system.img").exists():
        raise RuntimeError("需要已安装的 " + IMAGE)
    if not (AVD / (ANDROID_NAME + ".ini")).is_file():
        manager = SDK / "cmdline-tools/latest/bin/avdmanager"
        sp.run([manager, "create", "avd", "-n", ANDROID_NAME, "-d", "pixel_tablet", "-k", IMAGE],
               input=b"no\n", env=ENV, check=True)
    if ANDROID_SERIAL not in sp.check_output([ADB, "devices"]).decode():
        with (OUT / "emulator.log").open("w") as log:
            sp.Popen([SDK / "emulator/emulator", "-avd", ANDROID_NAME, "-port", PORT,
                      "-no-audio", "-no-window", "-no-boot-anim", "-no-snapshot", "-gpu", "host",
                      "-memory", "3072", "-cores", "4"], env=ENV, stdin=sp.DEVNULL,
                     stdout=log, stderr=sp.STDOUT, start_new_session=True)
    sp.run([ADB, "-s", ANDROID_SERIAL, "wait-for-device"], check=True, timeout=120)
    adb = android()
    deadline = time.monotonic() + 150
    while sp.check_output([*adb, "shell", "getprop", "sys.boot_completed"]).strip() != b"1":
        if time.monotonic() > deadline:
            raise TimeoutError("Android 模拟器启动超时")
        time.sleep(0.5)
    print("Android 模拟器已就绪")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("start", "stop"))
    parser.add_argument("targets", nargs="+", choices=(*IOS_SIMS, "android"))
    parser.add_argument("--runtime", default="26-3")
    args = parser.parse_args()
    for target in args.targets:
        if args.action == "start":
            if target in IOS_SIMS:
                ios_sim(target,args.runtime)
            else:
                emulator()
        elif target in IOS_SIMS:
            sp.run([*SIM, "shutdown", simulator(target)], check=True)
        else:
            sp.run([*android(), "emu", "kill"], check=True)

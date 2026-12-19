"""从模拟器系统触摸入口送入已知数量的点按及短划，按页面确认和重读双重核对。"""

import argparse
import json
import shutil
import subprocess as sp
import time

from devices import Device, HERE, OUT, SIM, ID, simulator, android
from trial import run


def ios_events():
    uid = simulator()
    project = OUT / "touch"
    project.mkdir(exist_ok=True)
    for name in ("project.yml", "InkEvents.swift"):
        shutil.copy2(HERE / "touch" / name, project / name)
    sp.run(["xcodegen", "generate"], cwd=project, check=True)
    with (OUT / "touch.log").open("w") as log:
        sp.run(["xcodebuild", "test", "-project", "InkEvents.xcodeproj", "-scheme", "InkEvents",
                "-destination", "platform=iOS Simulator,id=" + uid,
                "-derivedDataPath", project / "build", "-parallel-testing-enabled", "NO"],
               cwd=project, stdout=log, stderr=sp.STDOUT, timeout=180, check=True)


def android_events(report):
    adb = android()
    commands = []
    width = report["width"] * report["scale"]
    height = report["height"] * report["scale"]
    for i in range(12):
        x = round(width * (0.16 + i * 0.06), 4)
        commands.extend([f"input tap {x} {round(height*0.39,4)}",
                         f"input swipe {x} {round(height*0.48,4)} {round(x+width*0.025,4)} {round(height*0.565,4)} 65"])
    sp.run([*adb, "shell", " && ".join(commands)], check=True, timeout=60)


def events(target):
    device = Device(target)
    report, folder = run(device, "system", snapshot=False)
    if target == "sim":
        ios_events()
    else:
        android_events(report)
    deadline = time.monotonic() + 12
    result = {}
    while time.monotonic() < deadline:
        try:
            last = json.loads(device.file("diagnostics.json"))
            if last.get("nonce") == report["nonce"]:
                result = last
                # 落盘和原生撤帧回执是两条独立队列，可以先看见 24 次保存和 23 次撤帧。
                if result["saved"] >= 24 and result["metrics"]["pending"] == 0:
                    break
        except (FileNotFoundError, json.JSONDecodeError):
            pass
        time.sleep(0.15)
    (folder / "input.json").write_text(json.dumps(result, indent=2))
    if target == "sim":
        sp.run([*SIM, "io", device.uid, "screenshot", folder / "evidence.png"], check=True)
    else:
        status = sp.check_output([*device.adb, "shell", "dumpsys", "window"])
        if any(ID.encode() in line and b"mCurrentFocus=" in line for line in status.splitlines()):
            (folder / "evidence.png").write_bytes(sp.check_output([*device.adb, "exec-out", "screencap", "-p"]))
    if result.get("saved") != 24 or result["writeFailures"]:
        raise RuntimeError("未收到全部落盘回执 " + str(result))
    metrics = result["metrics"]
    if (metrics["accepted"] != 24 or metrics["pending"] or metrics["different"]
            or metrics["counters"].get("ack") != 24):
        raise RuntimeError("预览与页面交接不符 " + str(metrics))
    strokes = json.loads(device.file("replay.json"))["strokes"]
    if len(strokes) != 24 or not all(s["source"] == "触摸" for s in strokes):
        raise RuntimeError("触摸笔迹未完整读回")
    frame = result["frame"]
    scale = min(frame["width"]/960, frame["height"]/500)
    errors = []
    for index, stroke in enumerate(strokes):
        rows = stroke["rows"]
        px = frame["left"] + frame["width"]/2 + (rows[0] - 480)*scale
        py = frame["top"] + frame["height"]/2 + (rows[1] - 250)*scale
        expected_x = report["width"] * (0.16 + (index//2)*0.06)
        expected_y = report["height"] * (0.39 if index % 2 == 0 else 0.48)
        errors.append(max(abs(px-expected_x), abs(py-expected_y))*report["scale"])
        span = max(rows[1::4]) - min(rows[1::4])
        if (index % 2 == 0 and span > 5) or (index % 2 == 1 and span < 20):
            raise RuntimeError(f"第 {index + 1} 笔的几何与点按或短划不符")
    print(target, "12 组点和短划已读回", metrics["counters"], "最大起点误差 px", max(errors))
    (folder / "offsets.json").write_text(json.dumps(errors))
    if max(errors) > 1.001:
        raise RuntimeError("起点偏差超过一个物理像素")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("target", choices=("sim", "android"))
    events(parser.parse_args().target)

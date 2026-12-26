"""专用模拟器验证后台切换和手动中断，不在个人真机触发系统手势。"""

import argparse
import json
import subprocess as sp
import time
import uuid

from devices import Device, ID, OUT, android
from system_input import ios_events
from trial import run


def wait_for_progress(device, nonce):
    deadline = time.monotonic()+45
    while time.monotonic()<deadline:
        try:
            status=json.loads(device.file("progress.json"))
            if status["nonce"] == nonce and status["count"] > 0:
                return
        except (FileNotFoundError, json.JSONDecodeError):
            pass
        time.sleep(0.2)
    raise TimeoutError("未收到本轮连续负载的第一批回执")


def interrupt(device, nonce):
    wait_for_progress(device, nonce)
    if device.target=="sim":
        ios_events("testResume")
    elif device.target=="android":
        adb=android()
        sp.run([*adb,"shell","input","keyevent","KEYCODE_HOME"],check=True)
        deadline=time.monotonic()+15
        while time.monotonic()<deadline:
            focus=sp.check_output([*adb,"shell","dumpsys","window"])
            if any(b"mCurrentFocus=Window{" in line and ID.encode() not in line for line in focus.splitlines()):
                break
            time.sleep(.1)
        else:
            raise TimeoutError("未能离开应用")
        sp.check_output([*adb,"shell","am","start","-W","-n",ID+"/.MainActivity"],timeout=30)
    else:
        raise RuntimeError("生命周期注入只支持模拟器")
    print("已执行系统退后台并返回",flush=True)


def verify(device,seconds):
    report,path=run(device,"soak",seconds=seconds,driver="native",on_launch=interrupt,timeout=seconds+120)
    summary=report["result"]
    if not summary["end"]["interruptions"] and not summary["hiddenMs"]:
        raise RuntimeError("没有捕捉到后台切换")
    if (summary["activeMs"]<seconds*1000 or summary["count"]!=report["saved"]
            or report["writeFailures"] or report["metrics"]["pending"]):
        raise RuntimeError("持续回放未达到要求")
    before=device.file("fixture.json")
    after,_=run(device,"resume",snapshot=False)
    if device.file("fixture.json")!=before or after["strokes"]!=report["strokes"]:
        raise RuntimeError("冷启动后内容变化")
    print(device.target,"后台恢复及冷启动重读通过",summary["count"],summary["hiddenMs"],summary["restarts"],path.name)


def touch_stop():
    # 真机曾在回放期间被接手。用模拟器复现相同的隔离请求和返回流程。
    device = Device("android")
    size = sp.check_output([*device.adb, "shell", "wm", "size"], text=True, timeout=5)
    middle = [str(int(n) // 2) for n in size.split()[-1].split("x")]

    def tap():
        focus = sp.check_output([*device.adb, "shell", "dumpsys", "window"], timeout=8)
        if not any(ID.encode() in row and b"mCurrentFocus=" in row for row in focus.splitlines()):
            raise RuntimeError("前台已变化，停止触控")
        sp.run([*device.adb, "shell", "input", "touchscreen", "tap", *middle],
               check=True, timeout=5)

    nonce = uuid.uuid4().hex
    request = dict(case="soak", seconds=6, nonce=nonce, driver="native",
                   returnToDraft=True, snapshot=False)
    device.file("request.json", json.dumps(request).encode())
    device.launch()
    wait_for_progress(device, nonce)
    before = device.file("fixture.json")
    tap()
    result = device.report(nonce, timeout=20)
    if (
        result["status"] != "error" or "interrupted" not in result["message"]
        or result["stats"]["accepted"] != len(json.loads(before)["strokes"])
        or device.file("fixture.json") != before
    ):
        raise RuntimeError("中断接触进入了合成稿或回放仍被判成功")
    tap()
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        opened = device.report(timeout=2)
        if opened.get("case") == "boot" and not opened.get("nonce") and opened["status"] == "ready":
            break
        time.sleep(0.1)
    else:
        raise RuntimeError("中断后无法返回手写区")
    if device.file("fixture.json") != before:
        raise RuntimeError("返回手写区时修改了合成稿")
    folder = OUT / "runs/android" / ("touch-stop-" + nonce[:8])
    folder.mkdir(parents=True)
    (folder / "interrupted.json").write_text(json.dumps(result, indent=2))
    print(folder.name, "中断、已确认前缀和返回手写区通过")


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("target",choices=("sim","android"))
    parser.add_argument("--seconds",type=int,default=30)
    parser.add_argument("--touch-stop", action="store_true", help="接触画板打断自动回放并返回")
    args=parser.parse_args()
    if args.touch_stop:
        if args.target != "android":
            parser.error("中断接触仅支持专用 Android 模拟器")
        touch_stop()
    else:
        verify(Device(args.target),args.seconds)

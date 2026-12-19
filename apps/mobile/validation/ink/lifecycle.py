"""专用模拟器中途退到桌面再回来，不在个人真机触发系统手势。"""

import argparse
import json
import subprocess as sp
import time

from devices import Device, ID, android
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


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("target",choices=("sim","android"))
    parser.add_argument("--seconds",type=int,default=30)
    args=parser.parse_args()
    verify(Device(args.target),args.seconds)

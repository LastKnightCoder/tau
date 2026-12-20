"""从模拟器系统触摸入口送入已知数量的点按及短划，按页面确认和重读双重核对。"""

import argparse
import json
import shutil
import subprocess as sp
import time

from devices import HERE, ID, OUT, SIM, Device, android, simulator
from trial import run


def ios_events(method="testShortStrokes", tool=(0, 0), anchors=()):
    uid = simulator()
    project = OUT / "touch"
    project.mkdir(exist_ok=True)
    for name in ("project.yml", "InkEvents.swift"):
        shutil.copy2(HERE / "touch" / name, project / name)
    with (project / "InkEvents.swift").open("a") as out:
        out.write(f"\nprivate let toolPosition = CGVector(dx:{float(tool[0])},dy:{float(tool[1])})\n")
        coords = ",".join(f"CGVector(dx:{float(x)},dy:{float(y)})" for x,y in anchors)
        out.write("private let pageAnchors: [CGVector] = [" + coords + "]\n")
    sp.run(["xcodegen", "generate"], cwd=project, check=True)
    with (OUT / "touch.log").open("w") as log:
        sp.run(["xcodebuild", "test", "-project", "InkEvents.xcodeproj", "-scheme", "InkEvents",
                "-only-testing:InkEvents/InkEvents/" + method,
                "-destination", "platform=iOS Simulator,id=" + uid,
                "-derivedDataPath", project / "build", "-parallel-testing-enabled", "NO"],
               cwd=project, stdout=log, stderr=sp.STDOUT, timeout=180, check=True)


def landscape():
    from PIL import Image
    device = Device("sim")
    for case in ("boot","pdf"):
        _,folder = run(device,case,step="show",snapshot=False)
        ios_events("testLandscape")
        latest = max((OUT/"touch/build/Logs/Test").glob("*.xcresult"), key=lambda p:p.stat().st_mtime)
        attachments = folder / "landscape"
        sp.run(["xcrun","xcresulttool","export","attachments","--path",latest,
                "--output-path",attachments], check=True)
        screens = list(attachments.glob("*.png"))
        if len(screens)!=1:
            raise RuntimeError("未得到唯一横屏画面")
        png=screens[0].read_bytes()
        # XCUIScreen 可能返回竖向存储、以 EXIF 方向显示的横屏 PNG。
        with Image.open(screens[0]) as image:
            width,height=image.size
            if image.getexif().get(274) in (5,6,7,8):
                width,height=height,width
        if width<=height:
            raise RuntimeError("应用仍以竖屏范围截图")
        (folder/"landscape.png").write_bytes(png)
        print(case,width,height,flush=True)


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


def page_events(target,turn,zoom):
    device=Device(target)
    report,folder=run(device,"pdf",step="show",number=1,turn=turn,zoom=zoom,snapshot=False)
    box=report["result"]["box"]
    w,h=report["width"],report["height"]
    # 期待点直接用四角在裁切框中的比例给出，不调用应用坐标转换代码。
    positions=[(24,24),(936,24),(936,476),(24,476)] if zoom==1 else [
        (280,150),(680,150),(680,350),(280,350)]
    anchors=[]
    for px,py in positions:
        a,b=px/960,py/500
        x,y=[(a,b),(1-b,a),(1-a,1-b),(b,1-a)][turn]
        anchors.append(((box["left"]+x*box["width"])/w,(box["top"]+y*box["height"])/h))
    if not all(0<x<1 and 0<y<1 for x,y in anchors):
        raise RuntimeError("页内锚点不在屏幕内")
    if target=="sim":
        ios_events("testPageCorners",anchors=anchors)
    else:
        adb=android()
        commands=[f"input tap {x*w*report['scale']:.4f} {y*h*report['scale']:.4f}" for x,y in anchors]
        sp.run([*adb,"shell"," && ".join(commands)],check=True,timeout=12)
    stats=wait_for_input(device,report,folder,len(positions))
    if stats.get("saved")!=len(positions) or stats["metrics"]["pending"]:
        raise RuntimeError("页角点未全部落盘")
    packet=json.loads(device.file("fixture1.json"))
    strokes=json.loads(packet["ink"])["strokes"]
    if packet["number"]!=1 or len(strokes)!=len(positions):
        raise RuntimeError("页面或笔数不符")
    pixels=report["scale"]*(box["width"] if turn%2==0 else box["height"])/960
    errors=[max(abs(s["rows"][0]-x),abs(s["rows"][1]-y))*pixels
            for s,(x,y) in zip(strokes,positions)]
    (folder / "offsets.json").write_text(json.dumps(errors))
    print(target,"PDF",turn*90,zoom,"最大单轴偏差 px",round(max(errors),4),flush=True)
    if max(errors)>1.001:
        raise RuntimeError("PDF 锚点偏差超过一个显示像素")


def eraser_events(target, case):
    device = Device(target)
    report, folder = run(device, "system", snapshot=False)
    tool = report["controls"][case]
    if not all(0 < value < 1 for value in tool):
        raise RuntimeError("工具不在可见区内")
    boundary = target == "sim" and case == "erase"
    if target == "sim":
        ios_events("testEraserBoundary" if boundary else "testEraserGesture", tool)
    else:
        adb = android()
        width, height = [report[axis] * report["scale"] for axis in ("width", "height")]

        def point(x, y):
            return f"{round(width * x)} {round(height * y)}"

        command = (
            f"input swipe {point(0.22, 0.45)} {point(0.78, 0.45)} 300 && input tap {point(*tool)}"
            f" && input swipe {point(0.5, 0.37)} {point(0.5, 0.53)} 180"
        )
        sp.run([*adb, "shell", command], check=True, timeout=12)
    expected = 4 if boundary else 2
    result = wait_for_input(device, report, folder, expected)
    if result.get("saved") != expected or result["metrics"]["accepted"] != expected:
        raise RuntimeError("写入或擦除没有收到回执")
    if boundary:
        contacts = result["metrics"]["contacts"]
        if (
            len(contacts) != expected
            or not contacts[-2]["exits"]
            or not contacts[-2]["endedOutside"]
            or contacts[-1]["endedOutside"]
            or not all(
                c["end"] == "up" and c["accepted"] and c["changed"] for c in contacts
            )
        ):
            raise RuntimeError("未验证板外抬笔后继续擦除")
    strokes = json.loads(device.file("fixture.json"))["strokes"]
    if case == "erase":
        if len(strokes) != 1 or len(strokes[0]["cuts"]) != expected - 1:
            raise RuntimeError("局部橡皮未留下正确切口")
    elif strokes:
        raise RuntimeError("整笔橡皮未删除命中的笔")
    print(target, case, "原生书写后切换并擦除通过")


def stylus_reentry():
    """用系统触控笔流跨出左边界两次，抬笔后核对三个目标和空白间隔。"""
    device = Device("android")
    report, folder = run(device, "system", snapshot=False)
    rect, scale = report["bounds"], report["scale"]

    def point(x, y):
        return (
            f"{round((rect['left'] + rect['width'] * x) * scale)} "
            f"{round((rect['top'] + rect['height'] * y) * scale)}"
        )

    tool = report["controls"]["erase"]
    commands = [
        f"input stylus swipe {point(x, 0.26)} {point(x, 0.74)} 125"
        for x in (0.25, 0.5, 0.75)
    ]
    commands.append(
        f"input tap {round(report['width'] * scale * tool[0])} {round(report['height'] * scale * tool[1])}"
    )
    edge = round(rect["left"] * scale / 2)
    cy = round((rect["top"] + rect["height"] / 2) * scale)
    for event, pos in [
        ("DOWN", point(0.25, 0.5)),
        ("MOVE", f"{edge} {cy}"),
        ("MOVE", point(0.75, 0.5)),
        ("MOVE", f"{edge} {cy}"),
        ("MOVE", point(0.75, 0.64)),
        ("UP", point(0.75, 0.64)),
    ]:
        commands.append(f"input stylus motionevent {event} {pos}")
    sp.run([*device.adb, "shell", " && ".join(commands)], check=True, timeout=20)
    result = wait_for_input(device, report, folder, 4)
    raw = device.file("fixture.json")
    strokes = json.loads(raw)["strokes"]
    counters = result["metrics"]["counters"]
    if (
        counters.get("penDown") != 4
        or counters.get("penUp") != 4
        or counters.get("ack") != 4
        or result["saved"] != 4
        or result["writeFailures"]
    ):
        raise RuntimeError("系统输入没有保持同一次连续擦除")
    if (
        len(strokes) != 3
        or any(s["source"] != "笔" for s in strokes)
        or strokes[1]["cuts"]
    ):
        raise RuntimeError("橡皮出界回入误擦了中间笔或触控笔来源错误")
    for index, y in [(0, 250), (2, 250), (2, 320)]:
        stroke = strokes[index]
        x = stroke["rows"][0]
        if not any(
            abs(px - x) < 3 and abs(py - y) < 3
            for cut in stroke["cuts"]
            for px, py in cut["points"]
        ):
            raise RuntimeError("系统橡皮回入后未继续擦除")
    reopened, _ = run(device, "resume", snapshot=False)
    if reopened["strokes"] != 3 or raw != device.file("fixture.json"):
        raise RuntimeError("系统橡皮冷启动后切口丢失")
    print("Android 系统触控笔两次出界回入和冷启动通过")


def consecutive():
    device = Device("sim")
    report, folder = run(device, "system", backend="web", snapshot=False)
    ios_events("testConsecutive")
    result = wait_for_input(device, report, folder, 12)
    counts = result.get("webEvents", {})
    if (report["backend"] != "web" or counts.get("down") != 12 or counts.get("up") != 12
            or counts.get("cancelled") or result.get("saved") != 12):
        raise RuntimeError("WebView 连续点按丢失或重复")
    saved = device.file("fixture.json")
    strokes = json.loads(saved)["strokes"]
    if len(strokes) != 12 or any(
        abs(strokes[i]["rows"][0] - strokes[i+1]["rows"][0]) > 1 for i in range(0,len(strokes),2)
    ):
        raise RuntimeError("同位置点按未逐笔保存")
    reopened, _ = run(device, "resume", snapshot=False)
    if reopened["strokes"] != 12 or device.file("fixture.json") != saved:
        raise RuntimeError("WebView 连写重开不一致")


def concurrent_touches():
    """手指可书写时只接纳一个触点，另一根手指不能留下第二条线。"""
    device = Device("sim")
    for backend in ("native", "web"):
        report, folder = run(device, "system", backend=backend, snapshot=False)
        ios_events("testConcurrentTouches")
        result = wait_for_input(device, report, folder, 2)
        metrics = result["metrics"]
        counters = metrics["counters"] if backend == "native" else result["webEvents"]
        if (
            report["backend"] != backend or counters.get("ignored") != 1
            or counters.get("down") != 2 or counters.get("up") != 2
            or counters.get("cancelled") or result["saved"] != 2 or result["writeFailures"]
            or metrics["pending"] or metrics["different"] or metrics["rejected"]
        ):
            raise RuntimeError(backend + " 双指输入时触点被抢占、重复或遗漏")
        if backend == "native" and (
            counters.get("ack") != 2 or metrics["contacts"][0]["ignoredFingers"] != 1
        ):
            raise RuntimeError("原生双指接触没有按预期确认")
        saved = device.file("fixture.json")
        strokes = json.loads(saved)["strokes"]
        if len(strokes) != 2 or any(s["source"] != "触摸" for s in strokes):
            raise RuntimeError(backend + " 双指操作留下多余笔迹")
        drag, tap = (s["rows"] for s in strokes)
        # 两指从中心两侧向外移动，任一侧都可先收到，但不可把另一侧串到同一笔里。
        xs = drag[::4]
        if min(xs) <= 480 <= max(xs) or max(drag[1::4]) - min(drag[1::4]) < 3:
            raise RuntimeError(backend + " 双指轨迹串线或缩成点")
        frame = result["frame"]
        scale = min(frame["width"] / 960, frame["height"] / 500)
        x = frame["left"] + frame["width"] / 2 + (tap[0] - 480) * scale
        y = frame["top"] + frame["height"] / 2 + (tap[1] - 250) * scale
        if max(abs(x - report["width"] * 0.25), abs(y - report["height"] * 0.4)) * report["scale"] > 1.001:
            raise RuntimeError(backend + " 双指结束后独立点按位置发生偏移")
        reopened, _ = run(device, "resume", snapshot=False)
        if reopened["strokes"] != 2 or device.file("fixture.json") != saved:
            raise RuntimeError(backend + " 双指操作后重开不一致")
        print(backend, "双指移动与后续单点均只落盘一次", flush=True)


def events(target):
    device = Device(target)
    report, folder = run(device, "system", snapshot=False)
    if target == "sim":
        ios_events()
    else:
        android_events(report)
    result = wait_for_input(device,report,folder,24)
    validate_strokes(device,report,folder,result)


def wait_for_input(device,report,folder,expected):
    target = device.target
    deadline = time.monotonic() + 12
    result = {}
    while time.monotonic() < deadline:
        try:
            last = json.loads(device.file("diagnostics.json"))
            if last.get("nonce") == report["nonce"]:
                result = last
                # 落盘和原生撤帧回执是两条独立队列，可以先看见 24 次保存和 23 次撤帧。
                if result["saved"] >= expected and result["metrics"]["pending"] == 0:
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
    return result


def validate_strokes(device,report,folder,result):
    target = device.target
    if result.get("saved") != 24 or result["writeFailures"]:
        raise RuntimeError("未收到全部落盘回执 " + str(result))
    metrics = result["metrics"]
    if (metrics["accepted"] != 24 or metrics["pending"] or metrics["different"]
            or metrics["counters"].get("ack") != 24):
        raise RuntimeError("预览与页面交接不符 " + str(metrics))
    strokes = json.loads(device.file("fixture.json"))["strokes"]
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
    parser.add_argument("--tool", choices=("pen", "erase", "remove","pdf","landscape","web-pairs","multi-touch","stylus-reentry"),default="pen")
    parser.add_argument("--turn",type=int, choices=(0,1,2,3))
    parser.add_argument("--zoom",type=float,choices=(1,1.5,2),default=1)
    args = parser.parse_args()
    if args.tool == "stylus-reentry":
        if args.target != "android":
            parser.error("系统触控笔只在专用 Android 模拟器执行")
        stylus_reentry()
    elif args.tool == "web-pairs":
        if args.target != "sim":
            parser.error("连续双击只在专用 iPad 模拟器执行")
        consecutive()
    elif args.tool == "multi-touch":
        if args.target != "sim":
            parser.error("双指输入只在专用 iPad 模拟器执行")
        concurrent_touches()
    elif args.tool == "landscape":
        if args.target!="sim":
            raise ValueError("这里只控制专用 iPad 模拟器的横屏")
        landscape()
    elif args.tool == "pdf":
        for turn in (range(4) if args.turn is None else (args.turn,)):
            page_events(args.target,turn,args.zoom)
    elif args.tool == "pen":
        events(args.target)
    else:
        eraser_events(args.target,args.tool)

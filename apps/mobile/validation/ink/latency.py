"""在专用模拟器上对照长笔的保存与确认。只写受控合成稿。"""

import argparse
import json
import os
import re
import statistics
import subprocess as sp
import time
from threading import Event, Thread

from devices import ID, OUT, SIM, Device
from trial import run


def processes(device):
    if device.target == "sim":
        table = sp.check_output(
            [*SIM, "spawn", device.uid, "launchctl", "list"], text=True
        )
        app = next(
            line.split()[0]
            for line in table.splitlines()
            if "UIKitApplication:" + ID + "[" in line
        )
        parent = sp.check_output(["ps", "-o", "ppid=", "-p", app], text=True).strip()
        rows = [
            line.split(None, 3)
            for line in sp.check_output(
                ["ps", "-axo", "pid=,ppid=,rss=,comm="], text=True
            ).splitlines()
        ]

        def scoped(suffix):
            candidates = [
                (pid, int(rss))
                for pid, ppid, rss, exe in rows
                if ppid == parent and exe.endswith("/com.apple.WebKit." + suffix)
            ]
            if len(candidates) != 1:
                raise ValueError("网页进程无法唯一识别")
            return candidates[0]

        # 只在专用模拟器里记录唯一的同父渲染进程，不能当作应用独占显存。
        web, web_kib = scoped("WebContent")
        gpu, gpu_kib = scoped("GPU")
        return (app, web, gpu), {"webRss": web_kib, "gpuRss": gpu_kib}

    def shell(*cmd):
        return sp.check_output([*device.adb, "shell", *cmd], text=True, timeout=15)

    app = shell("pidof", ID).strip()
    blocks = shell("dumpsys", "activity", "services", ID).split("* ServiceRecord{")
    children = [
        re.search(
            r"app=ProcessRecord\{\S+ (\d+):com.android.webview:sandboxed_process", block
        )
        for block in blocks
        if ID + "/org.chromium.content.app.Sandboxed" in block
    ]
    if len(children) != 1 or not children[0] or not app.isdigit():
        raise ValueError("无法确认独立 WebView 的所属应用")
    web = children[0][1]
    info = shell("dumpsys", "meminfo", web)
    pss = int(re.search(r"TOTAL PSS:\s+(\d+)", info)[1])
    return (app, web), {"webPss": pss}


def monitor(device, folder, stop):
    origin = time.monotonic()
    prior = None
    with (folder / "renderer.jsonl").open("x") as stream:
        while not stop.wait(5 if prior is None else 30):
            seconds = round(time.monotonic() - origin, 2)
            try:
                ids, reading = processes(device)
                reading["changed"] = prior is not None and ids != prior
                prior = ids
            except (ValueError, StopIteration, TypeError, sp.SubprocessError) as e:
                reading = {"unavailable": type(e).__name__}
            print(json.dumps(dict(seconds=seconds, **reading)), file=stream, flush=True)


def summarize(report):
    result = report["result"]
    cycles = result["rounds"]
    costs = [s for cycle in cycles for s in cycle["strokes"]]
    repeats = [s for cycle in cycles for s in cycle["strokes"][1:]]
    return {
        "run": report["nonce"][:8],
        "incremental": result["incremental"],
        "rounds": len(cycles),
        "pageLong": sum(c["pageFrames"]["over49"] for c in cycles),
        "nativeLong": sum(c["platform"]["frames"]["over49"] for c in cycles),
        "previewP95": statistics.median(c["previewMs"]["p95"] for c in cycles),
        "ackMax": round(max(s["ackMs"] for s in costs), 2),
        "writeMedian": round(
            statistics.median(s["done"] - s["begin"] for s in repeats), 3
        ),
        "diskMedian": statistics.median(s["diskUs"] for s in repeats) / 1000,
        "bytes": sum(s["sentBytes"] for s in costs),
    }


def measure(device, incremental, seconds=0):
    monitor_stop = Event()
    worker = None

    def launched(d, nonce):
        nonlocal worker
        path = OUT / "memory" / (d.target + "-" + nonce[:8])
        path.mkdir(parents=True, exist_ok=False)
        worker = Thread(target=monitor, args=(d, path, monitor_stop), daemon=True)
        worker.start()
        print("进程采样", path.name, flush=True)

    load = round(os.getloadavg()[0], 2)
    try:
        r, base = run(
            device,
            "latency",
            incremental=incremental,
            duration=seconds,
            timeout=seconds + 110,
            snapshot=False,
            on_launch=launched if seconds else None,
        )
    finally:
        monitor_stop.set()
        if worker:
            worker.join()
    m = r["metrics"]
    result = r["result"]
    cycles = result["rounds"]
    count = len(cycles) * 7
    if (
        not count
        or result["incremental"] != incremental
        or result["activeMs"] < seconds * 1000
        or m["accepted"] != count
        or m["counters"]["ack"] != count
        or r["saved"] != count
        or r["strokes"] != 807
        or m["points"] != 1927 * len(cycles)
        or m["pending"]
        or m["rejected"]
        or m["errors"]
        or m["duplicates"]
        or m["different"]
        or r["writeFailures"]
    ):
        raise RuntimeError("运行中断、漏笔或模式不符")
    for cycle in cycles:
        if len(cycle["strokes"]) != 7 or any(
            not s["accepted"] or s["append"] != (incremental and i > 0)
            for i, s in enumerate(cycle["strokes"])
        ):
            raise RuntimeError("没有按指定基线写入")
    stats = summarize(r)
    stats["hostLoad"] = load
    print(device.target, stats, flush=True)
    (base / "summary.json").write_text(json.dumps(stats, indent=2))
    return device.file("fixture.json")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("targets", nargs="+", choices=("sim", "android"))
    parser.add_argument("--install", action="store_true")
    parser.add_argument(
        "--seconds", type=int, default=0, help="在同一进程反复回放增量组并采样内存"
    )
    args = parser.parse_args()
    if not 0 <= args.seconds <= 3600:
        parser.error("时长应在 0 到 3600 秒之间")
    devices = [Device(t) for t in args.targets]
    if args.install:
        for device in devices:
            device.install()
    sample = None
    for incremental in (
        (True,) if args.seconds else (False, True, True, False, False, True)
    ):
        for device in devices:
            current = measure(device, incremental, args.seconds)
            if sample is not None and current != sample:
                raise RuntimeError("整页与增量传输保存的内容不同")
            sample = current
    for device in devices:
        resume, folder = run(device, "resume", snapshot=False, timeout=60)
        if resume["strokes"] != 807 or device.file("fixture.json") != sample:
            raise RuntimeError("重开后发生变化")
        print(device.target, "重开一致", len(sample))

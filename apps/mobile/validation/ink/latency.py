"""对照长笔的保存与确认。只写受控合成稿，真机必须显式选择单组。"""

import argparse
import json
import os
import re
import statistics
import subprocess as sp
import time
from concurrent.futures import ThreadPoolExecutor
from threading import Event, Thread

from devices import ANDROID_TARGETS, BUILD_TARGETS, ID, OUT, SIM, Device
from trial import run


def processes(device):
    if device.target == "ipad":
        return (), {"unavailable": "iPad 独立网页进程不可归属"}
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
            r"app=ProcessRecord\{\S+ (\d+):[\w.]+:sandboxed_process", block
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


def merge_window(collected, packet):
    rounds = packet["rounds"]
    start = packet["completed"] - len(rounds)
    if start < 0 or start > len(collected) or packet["completed"] < len(collected):
        raise RuntimeError("长测轮次缺失或倒退")
    overlap = len(collected) - start
    if collected[start:] != rounds[:overlap]:
        raise RuntimeError("长测重叠区间不一致")
    collected.extend(rounds[overlap:])


def monitor(device, folder, stop, nonce, windows):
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
            try:
                packet = json.loads(device.file("progress.json"))
            except (OSError, RuntimeError, sp.SubprocessError, json.JSONDecodeError):
                continue
            if packet.get("nonce") == nonce and packet.get("case") == "latency":
                windows.append(packet)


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


def measure(
    device,
    variant,
    seconds=0,
    *,
    pressure="none",
    schedule=False,
    lean=False,
    view_preview=False,
    sliced=False,
    read_often=False,
    prefer_clone=False,
    observe=False,
    catch_up=False,
):
    device.check_performance_target()
    build = device.performance_build()
    incremental = variant != "full"
    direct = variant in ("direct", "ready", "frozen", "aligned")
    seed = variant in ("ready", "frozen", "aligned")
    monitor_stop = Event()
    worker = None
    windows = []

    def launched(d, nonce):
        nonlocal worker
        path = OUT / "memory" / (d.target + "-" + nonce[:8])
        path.mkdir(parents=True, exist_ok=False)
        worker = Thread(
            target=monitor, args=(d, path, monitor_stop, nonce, windows), daemon=True
        )
        worker.start()
        print("进程采样", path.name, flush=True)

    load = round(os.getloadavg()[0], 2)
    try:
        r, base = run(
            device,
            "latency",
            incremental=incremental,
            direct=direct,
            freeze=variant == "frozen",
            aligned=variant == "aligned",
            seed=seed,
            lean=lean,
            viewPreview=view_preview,
            schedule=schedule,
            pressure=pressure,
            sliced=sliced,
            readOften=read_often,
            preferClone=prefer_clone,
            observe=observe,
            catchUp=catch_up,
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
    if r.get("buildId") != build["id"]:
        raise RuntimeError("回放的构建标识与候选包不一致")
    result = r["result"]
    cycles = []
    for packet in [*windows, result]:
        merge_window(cycles, packet)
    result["retained"] = len(result["rounds"])
    if result["retained"] > 8:
        raise RuntimeError("页面保留了过多逐笔记录")
    result["rounds"] = cycles
    count = len(cycles) * 7
    if (
        not count
        or result["pressure"] != pressure
        or result["lean"] != lean
        or result["schedule"] != schedule
        or m["heldBytes"] != 0
        or result["incremental"] != incremental
        or result["direct"] != direct
        or result["seed"] != seed
        or result["freeze"] != (variant == "frozen")
        or result["aligned"] != (variant == "aligned")
        or result["activeMs"] < seconds * 1000
        or m["accepted"] != count
        or m["counters"]["ack"] != count
        or r["saved"] != count + (len(cycles) if seed else 0)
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
    if direct:
        packets = sum(c["delivery"]["packets"] for c in cycles)
        draws = sum(c["delivery"]["draws"] for c in cycles)
        if result["packets"] != packets or (
            view_preview and result.get("viewPackets") != packets
        ):
            raise RuntimeError("原始预览包数或交付通道不符")
        # 每轮计时结束后会另画一次用于取消的预览。
        if m["previewBatches"] != draws + len(cycles):
            raise RuntimeError("实际绘制与取消探针计数不符")
    if direct and (
        not m["counters"]["strokeBytesPeak"]
        or bool(m["counters"]["pendingBytesPeak"]) == lean
    ):
        raise RuntimeError("待确认几何没有按选择的方式保留或释放")
    for cycle in cycles:
        if direct:
            delivery = cycle["delivery"]
            if (
                not delivery["packets"]
                or delivery["dueToSendMs"]["n"] != 1927
                or delivery["dueToDrawMs"]["n"] != 1927
                or any(
                    not delivery.get(key) or delivery[key]["n"] != len(cycle["strokes"])
                    for key in ("firstSendMs", "firstDrawMs", "firstFrameMs")
                )
                or any(
                    delivery["packets"] != delivery[k]["n"]
                    for k in (
                        "arrivalMs",
                        "startedMs",
                        "completedMs",
                        "queueMs",
                        "afterReleaseMs",
                    )
                )
                or delivery["draws"] != cycle["previewMs"]["n"]
                or delivery["peakQueuedPoints"] > 64
            ):
                raise RuntimeError("预览交付计数、积压上限或明细不符")
            if (
                pressure == "burst"
                and schedule
                and delivery["draws"] * 2 > delivery["packets"]
            ):
                raise RuntimeError("成批交付时绘制次数未减半")
            if pressure == "render":
                redraw = delivery["redraw"]
                # 部分 WebView 以字符串枚举返回 willReadFrequently。
                hint = redraw["frequent"]
                if read_often and hint is not True and hint != "true":
                    raise RuntimeError("频繁读取提示未生效")
                if (
                    not delivery["pressureMs"]
                    or redraw["sliced"] != sliced
                    or redraw["submitMs"]["n"] != delivery["pressureMs"]["n"]
                    or redraw["readMs"]["n"] != delivery["pressureMs"]["n"]
                    or redraw["strokes"] != 16 * 800
                    or redraw["activeMs"]["n"] != 16
                ):
                    raise RuntimeError("密集重绘次数或笔数不符")
        if (
            seed
            and incremental
            and any(
                bool(s["cacheBytes"]) == lean or s["fileBacked"] != lean
                for s in [cycle["prepared"], *cycle["strokes"]]
            )
        ):
            raise RuntimeError("合成稿缓存方式不符")
        for gaps, stats in (
            (cycle["gaps"], cycle["pageFrames"]),
            (cycle["platform"]["gaps"], cycle["platform"]["frames"]),
        ):
            if len(gaps) != min(stats["over49"], 64):
                raise RuntimeError("长帧明细与汇总不符")
        if device.target in ANDROID_TARGETS:
            platform = cycle["platform"]
            if (
                len(platform["callbacks"]) != len(platform["gaps"])
                or platform["catchUp"] != catch_up
                or len(platform["finishMs"]) != len(cycle["strokes"])
                or any(not stroke.get("ack") for stroke in cycle["strokes"])
            ):
                raise RuntimeError("显示回调与抬笔、确认明细不完整")
            if observe:
                window = platform["windowFrames"]
                if not window["count"] or window["count"] != window["stages"]["total"]["n"]:
                    raise RuntimeError("窗口绘制测量不完整")
                index = window["index"]
                if (
                    sum(index.values()) != window["count"]
                    or index["indexed"] + window["omitted"] != window["count"]
                    or window["ambiguous"] > index["conflicting"]
                ):
                    raise RuntimeError("窗口通知与时间戳索引数量不一致")
                if len(window["beforeGaps"]) != len(platform["gaps"]) or any(
                    frame and frame["vsync"] != start
                    for frame, (start, _) in zip(window["beforeGaps"], platform["gaps"])
                ):
                    raise RuntimeError("长间隔起点和窗口绘制帧不一致")
                for pulse in (
                    platform["workerPulse"],
                    platform["mainPulse"],
                    cycle["pagePulse"],
                ):
                    if not pulse["ticks"] or pulse["dropped"]:
                        raise RuntimeError("调度对照缺采样或明细截断")
            elif (
                cycle.get("pagePulse")
                or platform.get("mainPulse")
                or platform.get("workerPulse")
            ):
                raise RuntimeError("非对照组启动了额外计时")
        for stroke in cycle["strokes"]:
            command = stroke["command"]
            if not (
                command["entered"]
                <= command["worker"]
                <= command["resolved"]
                <= command["started"]
                <= command["finished"]
                <= command["resumed"]
            ):
                raise RuntimeError("保存阶段顺序不符")
        if direct and cycle["work"]["verified"] != 1927:
            raise RuntimeError("直接交付未覆盖整笔")
        if len(cycle["strokes"]) != 7 or any(
            not s["accepted"] or s["append"] != (incremental and (seed or i > 0))
            for i, s in enumerate(cycle["strokes"])
        ):
            raise RuntimeError("没有按指定基线写入")
    if seconds:
        (base / "report.json").write_text(json.dumps(r, ensure_ascii=False, indent=2))
    stats = summarize(r)
    stats["build"] = build
    stats["hostLoad"] = load
    stats["direct"] = direct
    stats["variant"] = variant
    stats.update(
        pressure=pressure,
        sliced=sliced,
        schedule=schedule,
        lean=lean,
        viewPackets=result.get("viewPackets", 0),
        previewDraws=m.get("previewBatches", 0) - len(cycles) if direct else None,
        pendingBytes=m["counters"]["pendingBytesPeak"],
        cacheBytes=max(s["cacheBytes"] for c in cycles for s in c["strokes"]),
        observe=observe,
        catchUp=catch_up,
        cloned=sum(s["fileCosts"]["cloned"] for c in cycles for s in c["strokes"]),
    )
    stats["draws"] = m["counters"].get("draw", 0)
    stats["prepareBytes"] = sum(
        c["prepared"]["sentBytes"] for c in cycles if c["prepared"]
    )
    if pressure == "render" and not seconds:
        delivery = cycles[0]["delivery"]
        stats.update(
            redraw=delivery["redraw"],
            blockMs=delivery["pressureMs"],
            completedMs=delivery["completedMs"],
        )
    print(device.target, stats, flush=True)
    (base / "summary.json").write_text(json.dumps(stats, indent=2))
    return device.file("fixture.json")


def reopen(device, sample, *, strokes=807):
    device.check_performance_target()
    resume, _ = run(device, "resume", snapshot=False, timeout=60)
    if resume.get("buildId") != device.performance_build()["id"]:
        raise RuntimeError("冷重开前后构建标识不同")
    if resume["strokes"] != strokes or device.file("fixture.json") != sample:
        raise RuntimeError("重开后发生变化")
    print(device.target, "重开一致", len(sample))


def quick(device):
    sample = measure(
        device,
        "aligned",
        pressure="burst",
        schedule=True,
        lean=True,
        view_preview=True,
        prefer_clone=device.target in ("sim", "ipad"),
    )
    reopen(device, sample)
    return sample


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("targets", nargs="+", choices=(*BUILD_TARGETS, "handset"))
    parser.add_argument("--install", action="store_true")
    parser.add_argument(
        "--seconds", type=int, default=0, help="在同一进程反复回放增量组并采样内存"
    )
    parser.add_argument(
        "--pipeline", action="store_true", help="轮换对照增量、直接交付、预置背景三组"
    )
    parser.add_argument(
        "--variant",
        choices=["full", "tail", "direct", "ready", "frozen", "aligned"],
        help="只跑指定组，可配合持续时长",
    )
    parser.add_argument(
        "--pressure", choices=["none", "burst", "render"], default="none"
    )
    parser.add_argument(
        "--schedule", action="store_true", help="只合并未赶上刷新周期的预览包"
    )
    parser.add_argument(
        "--lean",
        action="store_true",
        help="直接交付后不保留原生几何，使用已提交文件作为增量基线",
    )
    parser.add_argument(
        "--compare-schedule",
        action="store_true",
        help="按 AB、BA、AB 逐端轮换，比较三种压力下的调度",
    )
    parser.add_argument(
        "--view-preview", action="store_true", help="直接向 WebView 发送合成预览"
    )
    parser.add_argument(
        "--prefer-clone",
        action="store_true",
        help="iPad 和模拟器的增量基线优先使用文件克隆",
    )
    parser.add_argument(
        "--quick", action="store_true", help="并行跑一次受控积压并重开合成稿"
    )
    parser.add_argument(
        "--observe",
        action="store_true",
        help="在 Android 单组回放时对照主线程、后台与页面计时器",
    )
    parser.add_argument("--catch-up", action="store_true", help="Android 按回调入口补齐已到期的合成点")
    parser.add_argument("--sliced", action="store_true", help="将另一张密集页的重绘分摊到多帧")
    parser.add_argument("--read-often", action="store_true", help="对照另一张密集页的频繁像素读取提示")
    args = parser.parse_args()
    if args.read_often and not args.sliced:
        parser.error("读回对照需要 --sliced 和 --pressure render")
    if args.sliced and (args.pressure != "render" or not args.variant):
        parser.error("分帧重绘需要指定 --variant 和 --pressure render")
    if args.catch_up and (not args.variant or not set(args.targets) <= set(ANDROID_TARGETS)):
        parser.error("补齐到期点需要 Android 单组回放")
    if args.observe and (len(args.targets) != 1 or args.targets[0] not in ANDROID_TARGETS or not args.variant or args.quick):
        parser.error("独立计时对照需要一个 Android 目标和 --variant")
    if args.prefer_clone and (
        not args.lean or len(args.targets) != 1 or args.targets[0] not in ("sim", "ipad") or not args.variant
    ):
        parser.error("文件克隆对照需要 sim 或 ipad、--variant 和 --lean")
    if args.quick and (
        args.pipeline
        or args.variant
        or args.seconds
        or args.compare_schedule
        or args.pressure != "none"
    ):
        parser.error("快测使用固定合成样本，不与计时对照混跑")
    if len(set(args.targets)) != len(args.targets):
        parser.error("目标重复")
    if args.compare_schedule:
        if (
            args.seconds
            or args.pipeline
            or args.variant
            or args.schedule
            or args.pressure != "none"
        ):
            parser.error("调度对照已包含压力、调度开关与按列分块")
        args.variant = "aligned"
    if (
        args.pressure != "none" or args.schedule or args.lean or args.view_preview
    ) and args.variant not in (
        "ready",
        "aligned",
        "frozen",
    ):
        parser.error("压力及内存对照必须指定预置背景、直接交付的组")
    if args.seconds and not args.variant:
        parser.error("连续回放需要指定 --variant")
    if args.pipeline and args.variant:
        parser.error("不能同时指定单组和多组")
    if not 0 <= args.seconds <= 3600:
        parser.error("时长应在 0 到 3600 秒之间")
    if set(args.targets) & {"handset", "ipad"} and not (args.quick or (args.variant and not args.compare_schedule)):
        parser.error("真机请指定 --quick 或单组 --variant，避免默认启动多轮对照")
    devices = [Device(t) for t in args.targets]
    if args.install:
        for device in devices:
            device.check_performance_target()
            device.install()
    if len(devices) > 1 and len({d.performance_build()["id"] for d in devices}) != 1:
        raise RuntimeError("目标构建不同，不能合并对照")
    if args.quick:
        with ThreadPoolExecutor(max_workers=len(devices)) as pool:
            pages = list(pool.map(quick, devices))
        if any(page != pages[0] for page in pages):
            raise RuntimeError("快测两端保存内容不同")
        raise SystemExit(0)
    sample = None
    variants = ("full", "tail", "tail", "full", "full", "tail")
    if args.pipeline:
        variants = (
            "tail",
            "direct",
            "ready",
            "direct",
            "ready",
            "tail",
            "ready",
            "tail",
            "direct",
        )
    if args.variant:
        variants = (args.variant,)
    cases = [(v, args.pressure, args.schedule) for v in variants]
    if args.compare_schedule:
        cases = [
            ("aligned", pressure, scheduled)
            for pressure in ("burst", "render", "none")
            for scheduled in (False, True, True, False, False, True)
        ]
    for variant, pressure, scheduled in cases:
        for device in devices:
            current = measure(
                device,
                variant,
                args.seconds,
                pressure=pressure,
                schedule=scheduled,
                lean=args.lean,
                view_preview=args.view_preview,
                prefer_clone=args.prefer_clone,
                observe=args.observe,
                catch_up=args.catch_up,
                sliced=args.sliced,
                read_often=args.read_often,
            )
            if sample is not None and current != sample:
                raise RuntimeError("整页与增量传输保存的内容不同")
            sample = current
    for device in devices:
        reopen(device, sample)

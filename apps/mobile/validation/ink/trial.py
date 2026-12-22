"""运行一次带请求编号的独立实验，拒收旧回执。"""

import argparse
import json
import subprocess as sp
import time
import uuid

from devices import ANDROID_TARGETS, ID, OS_TARGETS, OUT, Device


def first_stroke(report, observe):
    data = report["result"]
    watch, end = data["watch"], data["end"]
    base = watch["clockMs"]
    first = end["firstInk"]
    if end["interruptions"] or data["hiddenMs"] or data["restarts"]:
        raise RuntimeError("首笔短测受前后台切换影响，不能合并比较")
    if (
        report["saved"] != data["count"] or report["writeFailures"]
        or report["metrics"]["points"] != data["points"]
        or report["metrics"]["pending"] or report["metrics"]["active"]
    ):
        raise RuntimeError("首笔短测的输入、保存或撤帧未完成")
    samples = [watch, *data["memory"]]
    if not data["memory"] or any(
        sample["pss"]["main"]
        or not sample["clockMs"] <= sample["pss"]["start"] <= sample["pss"]["end"]
        for sample in samples
    ):
        raise RuntimeError("内存读取线程或采样顺序异常")
    if not (
        watch["pss"]["end"] <= first["started"] <= first["vsync"] <= first["batch"]
        <= first["drawn"] <= end["clockMs"]
        and base <= first["firstCallback"] <= first["batch"]
        and first["points"] > 0
    ):
        raise RuntimeError("首笔输入、采样与绘制顺序异常")
    window = end.get("windowFrames")
    if bool(window) != observe:
        raise RuntimeError("窗口观察开关未生效")
    if observe and (
        not window["count"] or sum(window["index"].values()) != window["count"]
        or len(window["beforeGaps"]) != len(end["gaps"])
    ):
        raise RuntimeError("窗口通知或长间隔缺少明细")
    frame = window.get("firstDraw") if window else None
    if frame and frame["vsync"] != first["vsync"]:
        raise RuntimeError("首笔绘制和窗口帧不匹配")
    if len(data["pageGaps"]) != min(data["webFrames"]["over49"], 64):
        raise RuntimeError("页面间隔与帧统计不一致")
    before, native, after = min(data["clock"], key=lambda t: t[2] - t[0])
    offset = native - (before + after) / 2 - base
    return {
        "buildId": report["buildId"],
        "offsetMs": {
            k: round(first[k] - base, 3)
            for k in ("firstCallback", "started", "batch", "drawn", "vsync")
        },
        "windowCompletedMs": (
            round(frame["intended"] + frame["total"] - base, 3)
            if frame and "intended" in frame and "total" in frame else None
        ),
        "pssMs": [
            round(row["pss"]["end"] - row["pss"]["start"], 3) for row in samples
        ],
        "clockErrorMs": round((after - before) / 2 + 1, 3),
        "pageRequestMs": round(data["firstRequest"] + offset, 3),
        "pageGapsMs": [[round(t + offset, 3), round(dt, 3)] for t, dt in data["pageGaps"]],
        "longGapsMs": [[round(t - base, 3), round(dt, 3)] for t, dt in end["gaps"]],
    }


def run(
    device,
    case="boot",
    *,
    snapshot=True,
    timeout=35,
    folder=None,
    on_launch=None,
    **options,
):
    if case in (
        "journal",
        "journalReopen",
        "journalHold",
        "journalRecover",
        "journalDense",
        "exchange",
        "reconnect",
        "sampleSwitch",
        "shortLine",
        "continuation",
        "handoff",
        "viewport",
        "saveCosts",
        "fileHeap",
        "allocations",
        "handwriting",
    ) and device.target not in (
        "sim",
        "android",
    ):
        raise ValueError("重载和录制探针只在专用模拟器上运行")
    before = device.manual_drafts()
    nonce = uuid.uuid4().hex
    request = dict(
        options,
        case=case,
        snapshot=snapshot,
        nonce=nonce,
        returnToDraft=device.target in ("ipad", "handset"),
        appSnapshot=device.target == "handset",
    )
    device.file("request.json", json.dumps(request).encode())
    started = time.monotonic()
    device.launch()
    if on_launch:
        on_launch(device, nonce)
    result = device.report(nonce, timeout)
    result["target"] = device.target
    if device.target in ("ipad", "handset"):
        result["manualDraftsUnchanged"] = before == device.manual_drafts()
        if not result["manualDraftsUnchanged"]:
            raise RuntimeError("手动试写区发生变化，停止自动化")
    result["hostRoundTripMs"] = round((time.monotonic() - started) * 1000, 1)
    base = (folder or OUT / "runs") / device.target / f"{case}-{nonce[:8]}"
    base.mkdir(parents=True, exist_ok=False)
    (base / "report.json").write_text(json.dumps(result, ensure_ascii=False, indent=2))
    expected = "android" if device.target in ANDROID_TARGETS else "ios"
    if (
        result.get("case") != case
        or result.get("platform") != expected
        or result.get("status") != "ready"
    ):
        raise RuntimeError("实验失败，请检查 " + str(base))
    if snapshot:
        if device.target == "android":
            status = sp.check_output([*device.adb, "shell", "dumpsys", "window"])
            if not any(
                ID.encode() in line and b"mCurrentFocus=" in line
                for line in status.splitlines()
            ):
                raise RuntimeError("验证应用未在前台，跳过截图")
            png = sp.check_output([*device.adb, "exec-out", "screencap", "-p"])
        else:
            png = device.file("evidence.png")
        if not png.startswith(b"\x89PNG\r\n\x1a\n"):
            raise RuntimeError("没有收到有效的测试画面")
        (base / "evidence.png").write_bytes(png)
    print(device.target, case, result["status"], base.relative_to(OUT), flush=True)
    return result, base


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("targets", nargs="+", choices=OS_TARGETS)
    parser.add_argument("--install", action="store_true")
    parser.add_argument(
        "--case",
        default="boot",
        choices=(
            "journal",
            "journalDense",
            "boot",
            "input",
            "system",
            "edge",
            "burst",
            "arbitration",
            "shortLine",
            "continuation",
            "fault",
            "soak",
            "erase",
            "pdf",
            "brushes",
            "resume",
            "selection",
            "dense",
            "allocations",
            "fileHeap",
            "limits",
            "cover",
            "recovery",
            "sampleSwitch",
            "volume",
            "legibility",
            "handwriting",
            "reconnect",
            "viewport",
        ),
    )
    parser.add_argument("--theme", choices=("dark", "light"))
    parser.add_argument("--driver", choices=("native", "web"), default="native")
    parser.add_argument("--observe", action="store_true", help="Android 普通笔短测记录首笔窗口和线程调度")
    parser.add_argument("--seconds", type=int, default=30)
    parser.add_argument(
        "--candidate", action="store_true", help="用新起笔算法替换小字对照第三行"
    )
    parser.add_argument(
        "--steady", action="store_true", help="小字试验第三行改用慢写降噪候选"
    )
    parser.add_argument(
        "--fine", action="store_true", help="用原始、慢写和细线候选对照相同的闭合样本"
    )
    parser.add_argument(
        "--lean",
        action="store_true",
        help="验证合成稿以前一次已提交文件做增量基线时的恢复",
    )
    parser.add_argument("--no-snapshot", action="store_true")
    parser.add_argument("--reverse", action="store_true", help="文件分配对照先测字节读取")
    parser.add_argument(
        "--directional", action="store_true", help="使用轻压收笔候选与旧笔对照"
    )
    parser.add_argument(
        "--view-preview", action="store_true", help="直接向 WebView 发送分配实验的预览"
    )
    args = parser.parse_args()
    if args.observe and (
        args.case != "soak" or args.driver != "native" or not 5 <= args.seconds <= 12
        or len(args.targets) != 1 or args.targets[0] not in ANDROID_TARGETS
    ):
        parser.error("窗口观察只适用于一台 Android 上 5 到 12 秒的原生普通笔回放")
    if args.reverse and args.case != "fileHeap":
        parser.error("反向文件对照仅适用于 fileHeap")
    if args.view_preview and args.case != "allocations":
        parser.error("仅在分配实验使用 --view-preview")
    if sum((args.steady, args.fine, args.directional)) > 1:
        parser.error("请选择一个对照模式")
    if args.steady or args.fine or args.directional:
        args.candidate = True
    if args.lean and args.case != "recovery":
        parser.error("文件基线仅用于恢复检查")
    if args.candidate and args.case != "legibility":
        parser.error("候选参数仅用于小字对照")
    for target in args.targets:
        device = Device(target)
        startup = (
            args.case == "soak" and target in ANDROID_TARGETS
            and args.driver == "native" and args.seconds <= 30
        )
        selection = args.case == "selection"
        if startup or selection:
            device.check_performance_target()
        if args.install:
            device.install()
        if startup or selection:
            device.check_performance_target()
            build = device.performance_build()
        result, folder = run(
            device,
            args.case,
            snapshot=not (args.no_snapshot or selection),
            seconds=args.seconds,
            driver=args.driver,
            observe=args.observe,
            reverse=args.reverse,
            candidate=args.candidate,
            steady=args.steady,
            fine=args.fine,
            directional=args.directional,
            lean=args.lean,
            viewPreview=args.view_preview,
            incremental=args.lean,
            theme=args.theme,
            timeout=args.seconds + 150
            if args.case == "soak"
            else 230
            if args.case in ("dense", "volume", "allocations", "fileHeap","journalDense")
            else 35,
        )
        if selection:
            if result.get("buildId") != build["id"]:
                raise RuntimeError("选区试验与本地构建不一致")
            print(json.dumps(result["result"], ensure_ascii=False))
        if startup:
            if result.get("buildId") != build["id"]:
                raise RuntimeError("普通笔回放与本地构建不一致")
            summary = first_stroke(result, args.observe)
            (folder / "startup.json").write_text(json.dumps(summary, indent=2))
        if args.case == "legibility":
            for lane in result["result"]["measured"]:
                print(
                    lane["name"],
                    "短横长度",
                    round(lane["minusSpan"], 2),
                    "未覆盖",
                    lane["missed"],
                )
            if args.candidate and (
                bool(result["result"].get("directional")) != args.directional
                or bool(result["result"].get("fine")) != args.fine
                or bool(result["result"].get("steady")) != args.steady
                or result["result"].get("candidateMisses") != []
                or not result["result"].get("candidate")
            ):
                raise RuntimeError("候选笔迹未覆盖所有关键位置")
        if args.case == "journal":
            reopened, _ = run(device, "journalReopen", snapshot=False)
            if result["result"] != reopened["result"] or reopened["saved"]:
                raise RuntimeError("重开改变了手写页回执")
            held, _ = run(device, "journalHold", snapshot=False)
            restored, _ = run(device, "journalRecover", snapshot=False)
            if (held["result"]["revision"] + 2 != restored["result"]["revision"]
                    or restored["strokes"] != reopened["strokes"] + 2):
                raise RuntimeError("异常重启后丢失或重复应用笔迹")
        elif args.case == "volume":
            run(
                device,
                "volume",
                step="reopen",
                snapshot=not args.no_snapshot,
                timeout=90,
            )
        elif args.case in ("recovery", "sampleSwitch", "shortLine", "continuation"):
            saved = device.file("fixture.json")
            reopened, _ = run(device, "resume", snapshot=not args.no_snapshot)
            if (
                reopened["strokes"] != result["strokes"]
                or device.file("fixture.json") != saved
            ):
                raise RuntimeError("保存重试后未能完整重开")

"""运行一次带请求编号的独立实验，拒收旧回执。"""

import argparse
import json
import subprocess as sp
import time
import uuid

from devices import ANDROID_TARGETS, ID, OS_TARGETS, OUT, Device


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
        if args.install:
            device.install()
        result, _ = run(
            device,
            args.case,
            snapshot=not args.no_snapshot,
            seconds=args.seconds,
            driver=args.driver,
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
            if args.case in ("dense", "volume", "allocations", "fileHeap")
            else 35,
        )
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
        if args.case == "volume":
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

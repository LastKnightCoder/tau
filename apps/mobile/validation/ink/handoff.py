"""只在专用模拟器录制合成荧光笔，逐帧核对单笔在交接时是否出现双层颜色。"""

import argparse
import json
import signal
import subprocess as sp
import tempfile
import time
from pathlib import Path
from statistics import median

from devices import ID, OUT, SIM, Device
from trial import run


def observe(device, nonce):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        try:
            r = json.loads(device.file("progress.json"))
            if r.get("nonce") == nonce and r.get("case") == "handoff":
                return
        except (FileNotFoundError, json.JSONDecodeError):
            pass
        time.sleep(0.08)
    raise RuntimeError("没有收到前台合成场景信号")


def capture(
    target,
    install,
    frames,
    page=False,
    patch=False,
    dense=False,
    measure=False,
    diagonal=False,
    tiled=False,
    repeat=False,
    direct=False,
    aligned=False,
    schedule=False,
    view_preview=False,
):
    if target not in ("sim", "android"):
        raise ValueError("只在专用模拟器录制")
    device = Device(target)
    if install:
        device.install()
    ios = target == "sim"
    with tempfile.TemporaryDirectory(dir=OUT) as tmp:
        clip = Path(tmp) / ("layers.mov" if ios else "layers.h264")
        recorder = None

        def start(device, nonce):
            nonlocal recorder
            observe(device, nonce)
            if ios:
                recorder = sp.Popen(
                    [*SIM, "io", device.uid, "recordVideo", "--codec=h264", clip],
                    stderr=sp.DEVNULL,
                )
            else:
                windows = sp.check_output([*device.adb, "shell", "dumpsys", "window"])
                if not any(
                    ID.encode() in row and b"mCurrentFocus" in row
                    for row in windows.splitlines()
                ):
                    raise RuntimeError("验证应用未取得焦点")
                with clip.open("wb") as stream:
                    recorder = sp.Popen(
                        [
                            *device.adb,
                            "exec-out",
                            "screenrecord",
                            "--size",
                            "1280x800",
                            "--time-limit",
                            "19" if diagonal else "10",
                            "--output-format=h264",
                            "-",
                        ],
                        stdout=stream,
                    )

        try:
            report, folder = run(
                device,
                "handoff",
                on_launch=None if measure else start,
                theme="light",
                timeout=120 if repeat else 50,
                repeat=4 if repeat else None,
                patchPreview=patch,
                diagonal=diagonal,
                tiled=tiled,
                direct=direct,
                aligned=aligned,
                schedule=schedule,
                viewPreview=view_preview,
                pressure="burst" if schedule else "none",
                dense=dense,
                measureOnly=measure,
                snapshot=not measure,
                ackFrames=frames,
                pagePreview=page,
            )
        finally:
            if recorder:
                if ios and recorder.poll() is None:
                    recorder.send_signal(signal.SIGINT)
                try:
                    recorder.wait(timeout=22 if diagonal else 14)
                except sp.TimeoutExpired:
                    recorder.terminate()
                    recorder.wait(timeout=5)
                    raise
        if (
            report["result"].get("aligned", False) != aligned
            or report["result"].get("direct", False) != direct
            or report["result"].get("tiled", False) != tiled
            or report["result"].get("diagonal", False) != diagonal
            or report["result"].get("patchPreview", False) != patch
            or report["result"].get("size", 0) != (800 if dense else 0)
            or report["result"].get("measureOnly", False) != measure
            or report["result"].get("pagePreview", False) != page
            or report["result"].get("ackFrames", 2) != frames
            or report["metrics"]["pending"]
            or (repeat and len(report["result"].get("memory", [])) != 4)
            or report["saved"] != (28 if repeat else 7)
            or report["metrics"]["counters"]["ack"] != (28 if repeat else 7)
        ):
            raise RuntimeError("笔迹没有全部确认，不能判断最终影像")
        if view_preview and not report["result"].get("viewPackets"):
            raise RuntimeError("录制未使用 WebView 直送")
        if schedule:
            delivery = report["result"]["delivery"]
            if (
                delivery["draws"] >= delivery["packets"]
                or delivery["packets"] != delivery["completedMs"]["n"]
                or report["result"]["work"]["verified"] != 1927
            ):
                raise RuntimeError("录制中未合并预览或未完成逐点对账")
        if measure:
            result = report["result"]
            print(
                "预览", result["previewMs"], "页面长帧", result["pageFrames"]["over49"]
            )
            return None, report
        if not clip.is_file() or clip.stat().st_size < 1000:
            raise RuntimeError("未生成有效的模拟器录像")
        return clip.rename(folder / clip.name), report


def sample(clip, report):
    streams = json.loads(
        sp.check_output(
            [
                "ffprobe",
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=width,height",
                "-of",
                "json",
                clip,
            ]
        )
    )["streams"]
    width, height = streams[0]["width"], streams[0]["height"]
    if abs(width / height - report["width"] / report["height"]) > 0.08:
        raise RuntimeError("录像与应用方向不符")
    rect = report["bounds"]
    scale = min(rect["width"] / 960, rect["height"] / 500)
    center = rect["top"] + rect["height"] / 2
    coords = [
        round((center + (y - 250) * scale) * height / report["height"])
        for y in report["result"]["rows"]
    ]
    if not all(3 < y < height - 3 for y in coords):
        raise RuntimeError("采样越界")
    # 只解码中间窄带，在各条笔迹内部取蓝色通道中位数，黄色叠加后蓝色降低。
    data = sp.check_output(
        [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            clip,
            "-vf",
            # 部分模拟器录像时间戳重复或回退，只按解码次序编号，不能用来测量延迟。
            "crop=16:ih:(iw-16)/2:0,settb=1/1000,setpts=N*40",
            "-enc_time_base",
            "1:1000000",
            "-fps_mode",
            "passthrough",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-",
        ],
        timeout=40,
    )
    size = height * 16 * 3
    if len(data) % size or len(data) < size * 10:
        raise RuntimeError("缺少完整视频帧")
    values = [
        [median(data[i + (y - 2) * 48 + 2 : i + (y + 3) * 48 : 3]) for y in coords]
        for i in range(0, len(data), size)
    ]
    lines = list(zip(*values))
    double = median(lines[-1][-3:])
    rows = []
    for line in lines[:-1]:
        blank = median(line[:3])
        ink = median(line[-3:])
        if blank - ink < 35 or ink - double < 20:
            raise RuntimeError(f"录像对照不足，空纸 {blank}、单笔 {ink}、双笔 {double}")
        overlap = [i for i, v in enumerate(line) if v < (ink + double) / 2]
        started = next(i for i, v in enumerate(line) if v < (blank + ink) / 2)
        if len(line) - started < 8:
            raise RuntimeError("录像未覆盖完整落笔和提笔")
        gaps = [i for i, v in enumerate(line) if i > started and v > (blank + ink) / 2]
        rows.append(
            {
                "blank": blank,
                "settled": ink,
                "minimum": min(line),
                "darkerFrames": overlap,
                "blankFrames": gaps,
            }
        )
    result = {
        "frames": len(values),
        "twoStrokes": double,
        "singles": rows,
        "blue": values,
    }
    for idx, row in enumerate(rows):
        anomalies = sorted(row["darkerFrames"] + row["blankFrames"])
        if not anomalies:
            continue
        frame = anomalies[0]
        if not 0 < frame < len(values) - 1:
            continue
        k = scale * height / report["height"]
        w, h = 2 * round(k * 360), 2 * round(k * 35)
        top = coords[idx] - h // 2
        strip = sp.check_output(
            [
                "ffmpeg",
                "-v",
                "error",
                "-i",
                clip,
                "-vf",
                f"select='between(n,{frame - 1},{frame + 1})',crop={w}:{h}:(iw-{w})/2:{top},tile=1x3",
                "-frames:v",
                "1",
                "-f",
                "image2pipe",
                "-c:v",
                "png",
                "-",
            ],
            timeout=30,
        )
        if not strip.startswith(b"\x89PNG\r\n\x1a\n"):
            raise RuntimeError("未提取到连续三帧")
        (clip.parent / "transition.png").write_bytes(strip)
        result["transition"] = {
            "lane": idx + 1,
            "frame": frame,
            "blue": lines[idx][frame - 1 : frame + 2],
        }
        break
    (clip.parent / "colors.json").write_text(json.dumps(result, indent=2))
    print(
        clip.parent.name,
        "等待",
        report["result"].get("ackFrames", 2),
        "帧数",
        len(values),
        "双笔基准",
        double,
        "单笔与最低值",
        [(row["settled"], row["minimum"]) for row in rows],
        "疑似重叠帧数",
        [len(row["darkerFrames"]) for row in rows],
        "消失帧数",
        [len(row["blankFrames"]) for row in rows],
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("target", choices=("sim", "android"))
    parser.add_argument("--install", action="store_true")
    parser.add_argument("--frames", type=int, choices=(0, 1, 2), default=2)
    parser.add_argument("--page", action="store_true")
    parser.add_argument("--patch", action="store_true", help="仅恢复临时笔迹影响的区域")
    parser.add_argument("--dense", action="store_true", help="预置 800 笔")
    parser.add_argument("--measure", action="store_true", help="只计时，不录屏")
    parser.add_argument("--diagonal", action="store_true", help="长斜笔及原路折返")
    parser.add_argument(
        "--tiles", action="store_true", help="使用原生增量几何和分块底图"
    )
    parser.add_argument(
        "--repeat",
        action="store_true",
        help="同一进程连续回放四轮密集长斜笔并保留内存读数",
    )
    parser.add_argument("--direct", action="store_true", help="按帧直接发出分块几何")
    parser.add_argument(
        "--aligned", action="store_true", help="按首次经过各列的方向分块"
    )
    parser.add_argument(
        "--schedule", action="store_true", help="录制成批到达和积压合并"
    )
    parser.add_argument(
        "--view-preview", action="store_true", help="录制预览直送与调度合并的组合"
    )
    args = parser.parse_args()
    if args.view_preview:
        args.schedule = True
    if args.schedule:
        args.aligned = args.dense = args.diagonal = True
    if args.aligned:
        args.direct = True
    if args.direct:
        args.tiles = True
    if args.repeat:
        args.dense = args.measure = args.diagonal = True
    if args.tiles and args.patch:
        parser.error("分块与整笔矩形是不同对照组")
    clip, report = capture(
        args.target,
        args.install,
        args.frames,
        args.page or args.patch or args.tiles,
        args.patch,
        args.dense,
        args.measure,
        args.diagonal,
        args.tiles,
        args.repeat,
        args.direct,
        args.aligned,
        args.schedule,
        args.view_preview,
    )
    if args.repeat:
        print("每轮前后 KiB", report["result"]["memory"])
    if clip:
        sample(clip, report)

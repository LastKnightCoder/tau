"""把专用合成场景的画面与指标打包成离线可读的证据页。只读取输出目录，不连接设备。"""

import json
import re
from base64 import b64encode
from datetime import datetime

from devices import HERE, ID, OUT

LABELS = {
    "ipad": "iPad Air 4 真机",
    "handset": "Android 手机真机",
    "sim": "iPad 模拟器",
    "android": "Android 平板模拟器",
    "phone": "iPhone 模拟器",
}
PAGES = {
    "handwriting": "自然书写",
    "directional": "轻压收笔",
    "fine": "细线闭合",
    "steady": "慢写降噪",
    "tiles": "长斜笔与折返",
    "legibility": "小字与公式",
    "relay": "白板互改",
    "relayPdf": "PDF 互改",
    "candidate": "起笔对照",
    "handoff": "荧光笔交接",
    "patch": "局部恢复",
    "pdf": "PDF 批注",
    "input": "点与短划",
    "brushes": "混合笔型",
    "erase": "局部切口",
    "cover": "卡片遮挡",
    "burst": "快速连写",
    "dense": "密集画布",
    "volume": "百页练习本",
    "boot": "启动画面",
}


def collect():
    series = []
    devices = []
    dense = []
    for target, label in LABELS.items():
        folder = OUT / "runs" / target
        selected = {}
        density = None
        for path in sorted(
            folder.glob("*/report.json"), key=lambda item: item.stat().st_mtime
        ):
            report = json.loads(path.read_text())
            nonce = report.get("nonce", "")
            name = report.get("case", "")
            if (
                report.get("id") != ID
                or report.get("status") != "ready"
                or not re.fullmatch("[0-9a-f]{32}", nonce)
                or path.parent.name != name + "-" + nonce[:8]
            ):
                continue
            result = report.get("result") or {}
            reference = path.parent.name
            if name == "soak" and result.get("requested", 0) >= 1800:
                stats = report["metrics"]
                count = result["count"]
                valid = (
                    result["activeMs"] >= 1800000
                    and report["saved"] == count == stats["accepted"]
                    and stats["counters"]["ack"] == count
                    and result["points"] == count * 73
                    and not any(
                        (
                            stats["pending"],
                            stats["different"],
                            stats["duplicates"],
                            stats["rejected"],
                            report["writeFailures"],
                        )
                    )
                )
                series.append(
                    {
                        "device": label,
                        "run": reference,
                        "driver": result.get("driver", "web"),
                        "valid": valid,
                        "seconds": result["activeMs"] / 1000,
                        "count": count,
                        "points": result["points"],
                        "retries": result["restarts"],
                        "ack": result["ackMs"],
                        "page": result["pageMs"],
                        "frames": result["end"]["frames"],
                        "measurement": result["end"]["measurement"],
                        "memory": [
                            [round(item["ms"] / 60000, 3), round(item["kib"] / 1024, 2)]
                            for item in result["memory"]
                        ],
                    }
                )
            if name == "dense" and result.get("summary"):
                density = {"label": label, "run": reference, "rows": result["summary"]}
            if name not in PAGES or (name == "pdf" and not result.get("page1")):
                continue
            if name == "cover" and result.get("phase") != "commit":
                continue
            png = path.parent / "evidence.png"
            if not png.is_file():
                continue
            description = ""
            if name == "relay":
                if result.get("step") != "reopen" or not result.get("study"):
                    continue
                if result["pdf"]:
                    name = "relayPdf"
                description = "桌面擦去下划线中段，Android 圈移公式与下划线。冷启动后切口仍在，圈外绿色小点未移动。"
                if result.get("directional"):
                    description += "本组公式使用轻压收笔候选。"
                elif result.get("fine"):
                    description += "本组公式使用细线候选。"
                elif result.get("steady"):
                    description += "本组公式使用慢写降噪候选。"
            if name == "handwriting":
                description = "从上到下是原始轨迹、模式 7 和模式 8 配合压感曲线 3。对照永字的转折和钩、连笔的细线、公式的小点与末端提笔。三组都使用合成输入。"
                if result["lanes"][-1]["mode"] == 9:
                    description = "从上到下是原始输入、上一版和细化轮廓。后两行的轨迹与压感相同，比较笔身边缘、连笔内侧和收锋。"
                elif result["lanes"][-1]["mode"] == 10:
                    description = "从上到下是原始输入、轮廓细化和限制急停回弹。后两行使用相同压力曲线，比较减速处的转折和收锋。"
                elif result["lanes"][-1]["mode"] == 11:
                    description = "从上到下是原始输入、上一版自然笔和当前自然笔。比较慢写时的起伏、转折和轻压收笔。三组使用同一份合成输入。"
                elif result["lanes"][-1]["mode"] == 12:
                    description = "从上到下是原始输入、上一版自然笔和按行笔距离调整轮廓的新自然笔。三行的输入一致，可对照笔身起伏和收锋。"
                elif result["lanes"][-1]["mode"] == 13:
                    description = "从上到下是原始输入、上一版自然笔和改善小字及连续提按的自然笔。三组使用同一份合成输入。"
                elif result["lanes"][-1]["mode"] == 14:
                    description = "从上到下是原始输入、上一版自然笔和改善转折跟随的自然笔。可对照同样输入下的轻压弯钩与小字。"
            if name == "legibility":
                measured = result["measured"]
                spans = "、".join(f"{entry['minusSpan']:.2f}" for entry in measured)
                description = f"从上到下为原轨迹、默认平滑、同样的点放慢一倍。负号的中心线长度依次为 {spans} 个内容单位。"
                if result["needsReview"]:
                    description += "有关键位置未覆盖，笔形待改进。"
                if result.get("candidate"):
                    name = "steady" if result.get("steady") else "candidate"
                    description = f"从上到下为原轨迹、默认平滑、{PAGES[name]}候选。三组速度相同，负号中心线长度依次为 {spans}。"
                    if result["candidateMisses"]:
                        description += "候选仍有关键位置未覆盖。"
                    else:
                        description += "候选覆盖了这组样本的七处检查位置。"
                if result.get("fine"):
                    name = "fine"
                    gaps = "、".join(f"{entry['gap']:.2f}" for entry in measured)
                    description = f"从上到下是原轨迹、慢写降噪、细线候选。最右边的菱形线宽为 2，首尾中心距离依次为 {gaps}。距离小于线宽时，首尾圆头有交叠。"
                if result.get("directional"):
                    name = "directional"
                    gaps = "、".join(f"{entry['gap']:.2f}" for entry in measured)
                    description = f"从上到下是原轨迹、细线候选、轻压收笔候选。右侧菱形的首尾中心距离为 {gaps}。菱形上方的零应闭合，下方的弧要保留开口。"
            if (
                name == "handoff"
                and (
                    result.get("patchPreview")
                    or (result.get("tiled") and result.get("diagonal"))
                )
                and result.get("size") == 800
            ):
                colors = path.parent / "colors.json"
                if not colors.is_file():
                    continue
                singles = json.loads(colors.read_bytes())["singles"]
                if not singles:
                    continue
                dark = sum(bool(lane["darkerFrames"]) for lane in singles)
                blank = sum(bool(lane["blankFrames"]) for lane in singles)
                name = "tiles" if result.get("tiled") else "patch"
                method = (
                    "首笔原路折返，按分块合成" if name == "tiles" else "单层局部恢复"
                )
                description = f"{method}，背景 800 笔。这次录像前 {len(singles)} 行各写一笔，{dark} 条出现变深，{blank} 条出现闪断。末行两笔作对照。"
            if name == "handoff":
                if result.get("pagePreview") or result.get("ackFrames", 2) != 2:
                    continue
                png = path.parent / "transition.png"
                colors = path.parent / "colors.json"
                if not png.is_file() or not colors.is_file():
                    continue
                sequence = json.loads(colors.read_bytes()).get("transition")
                if not sequence:
                    continue
                blue = "、".join(str(round(n)) for n in sequence["blue"])
                description = f"基线等待两次页面刷新。同一笔交接前、中、后连续三帧的局部画面从上到下排列。蓝色通道分别为 {blue}，中间一帧颜色变化。"
            if name == "volume":
                description = "百页练习本第 100 页，批量加载 1,000 笔。"
                if result["cold"]:
                    description += "本次画面为冷启动抽查。"
            selected[name] = (png, reference, description)
        if density:
            dense.append(density)
        gallery = []
        for name, title in PAGES.items():
            if name not in selected:
                continue
            path, run, description = selected[name]
            data = path.read_bytes()
            if not data.startswith(b"\x89PNG\r\n\x1a\n"):
                raise ValueError("验证画面不是 PNG")
            gallery.append(
                {
                    "title": title,
                    "run": run,
                    "description": description,
                    "image": "data:image/png;base64," + b64encode(data).decode(),
                }
            )
        if gallery:
            devices.append({"name": label, "gallery": gallery})
    devices.sort(key=lambda d: d["gallery"][0]["title"] != PAGES["handwriting"])
    if not devices:
        raise RuntimeError("请先运行至少一个可取证的场景")
    return {
        "devices": devices,
        "series": series,
        "dense": dense,
        "time": datetime.now().strftime("%Y-%m-%d %H:%M %z"),
    }


if __name__ == "__main__":
    data = json.dumps(collect(), ensure_ascii=False, separators=(",", ":")).replace(
        "<", r"\u003c"
    )
    base = HERE / "report"
    template = (base / "index.html").read_text()
    html = template.replace("/* REPORT_CSS */", (base / "style.css").read_text())
    html = html.replace("/* REPORT_JS */", (base / "viewer.js").read_text())
    html = html.replace("REPORT_DATA", data)
    output = OUT / "Tau-Ink-Evidence.html"
    output.write_text(html)
    print(output)

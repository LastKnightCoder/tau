"""用实际 Wasm 和 Chrome 比较分块预览与同一笔落定的边缘。"""

import argparse
import json
import shutil
import uuid

from devices import HERE, ROOT
from relay import desktop_driver, run_chrome


def run(caps=False, tiles=False, edges=False):
    directory = ROOT / "output/playwright" / ("ink-contour-" + uuid.uuid4().hex[:8])
    site = directory / "site"
    site.mkdir(parents=True)
    modules = []
    if edges:
        modules.extend(["editor", "continuation", "viewport", "drag"])
    for source in [
        *(HERE / f"web/{name}.mjs" for name in modules),
        *(ROOT / "packages/ink/validation").glob("*.mjs"),
        *(ROOT / "packages/ink/src").glob("*.mjs"),
    ]:
        target = site / source.relative_to(ROOT)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
    (site / "index.html").write_text(
        '<!doctype html><body><canvas id="paper"></canvas>'
    )
    shutil.copy2(
        ROOT
        / "output/ink-exploration/target/wasm32-unknown-unknown/release/tau_ink_wasm.wasm",
        site / "core.wasm",
    )
    if caps:
        source = ROOT / "docs/tasks/whiteboard-pdf-ink/lab/fidelity.mjs"
        target = site / source.relative_to(ROOT)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
    (directory / "check.js").write_text(
        desktop_driver(
            "edges" if edges else "caps" if caps else "tiles" if tiles else "contour"
        )
    )
    output = run_chrome(directory, "check.js")
    measured = json.loads(output.split("### Result")[1].split("### Ran")[0])
    (directory / "result.json").write_text(json.dumps(measured, indent=2))
    if edges:
        print(directory.name)
        if not any(r["name"] == "wave" and r["candidate"] for r in measured):
            raise RuntimeError("缺少边缘对照")
        for row in measured:
            print(row["name"], row["mode"], row["scale"], round(100 * row["reduction"], 1))
            if row["name"] == "wave" and row["scale"] >= 4 and row["reduction"] < 0.3:
                raise RuntimeError("放大波形的轮廓改善不足")
            if abs(row["after"]["area"] / row["before"]["area"] - 1) > 0.05:
                raise RuntimeError("墨色覆盖面积改变过多")
        return
    if tiles:
        if not measured or any(
            r["lost"] or r["deepDiff"][1] > r["deepDiff"][0] for r in measured
        ):
            raise RuntimeError("分块取消残留或内部新增缺口")
        print(directory.name)
        for r in measured:
            print(r["label"], r["area"], r["fill"], r["maxDiff"], r["deepDiff"])
        return
    if caps:
        if not any(r["candidate"] for r in measured) or any(not r["open"] or not r["closed"] for r in measured):
            raise RuntimeError("缺少开口或闭合样本")
        print(directory.name)
        for row in measured:
            print(
                row["sample"],
                row["curve"],
                row["scale"],
                row["mode"],
                row["response"],
                row["leak"],
                row["filled"],
                row["closed"],
                row["open"],
            )
        for r in measured:
            if r["mode"] not in (7, 8, 9) and not r["candidate"]:
                continue
            if r["filled"] or (not r["response"] and r["leak"]):
                raise RuntimeError("吞掉故意开口或等宽笔新增缺口")
            if r["refine"] and r["scale"] >= 2 and r["leak"]:
                raise RuntimeError("轮廓细化后新增开口")
            if r["scale"] == 6 and r["sample"] == "original" and r["leak"] > 6:
                raise RuntimeError("减压闭合改善未达一半")
        return
    data = measured["result"]
    if not data or any(r["gaps"] or r["extra"] or r["maxAlpha"] > 112 for r in data):
        raise RuntimeError("出现缺口、越界或自叠色")
    print(
        directory.name,
        "最大边缘差",
        max(r["maxDelta"] for r in data),
        "最多偏差像素",
        max(r["deltaPixels"] for r in data),
        "密集绕圈中心透明度",
        measured["center"],
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--caps", action="store_true", help="从内圈向外检查开口及闭合")
    parser.add_argument(
        "--tiles", action="store_true", help="多方向笔画的分块和取消对照"
    )
    parser.add_argument(
        "--edges", action="store_true", help="测量笔迹边缘的像素覆盖和起伏"
    )
    args = parser.parse_args()
    if sum((args.tiles, args.caps, args.edges)) > 1:
        parser.error("请选择一个场景")
    run(args.caps, args.tiles, args.edges)

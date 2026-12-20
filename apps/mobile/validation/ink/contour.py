"""用实际 Wasm 和 Chrome 比较分块预览与同一笔落定的边缘。"""

import argparse
import json
import shutil
import uuid

from devices import HERE, ROOT
from relay import desktop_driver, run_chrome


def run(caps=False, tiles=False):
    directory = ROOT / "output/playwright" / ("ink-contour-" + uuid.uuid4().hex[:8])
    site = directory / "site"
    site.mkdir(parents=True)
    for source in [
        HERE / "web/marker.mjs",
        *(ROOT / "packages/ink/validation").glob("*.mjs"),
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
        desktop_driver("caps" if caps else "tiles" if tiles else "contour")
    )
    output = run_chrome(directory, "check.js")
    measured = json.loads(output.split("### Result")[1].split("### Ran")[0])
    (directory / "result.json").write_text(json.dumps(measured, indent=2))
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
        if not measured or any(not r["open"] or not r["closed"] for r in measured):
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
            if r["mode"] not in (7, 8):
                continue
            if r["filled"] or (not r["response"] and r["leak"]):
                raise RuntimeError("吞掉故意开口或等宽笔新增缺口")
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
    args = parser.parse_args()
    if args.tiles and args.caps:
        parser.error("请选择一个场景")
    run(args.caps, args.tiles)

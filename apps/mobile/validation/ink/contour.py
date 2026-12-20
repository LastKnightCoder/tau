"""用实际 Wasm 和 Chrome 比较分块预览与同一笔落定的边缘。"""

import json
import shutil
import uuid

from devices import HERE, ROOT
from relay import desktop_driver, run_chrome


def run():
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
    (directory / "check.js").write_text(desktop_driver("contour"))
    output = run_chrome(directory, "check.js")
    measured = json.loads(output.split("### Result")[1].split("### Ran")[0])
    (directory / "result.json").write_text(json.dumps(measured, indent=2))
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
    run()

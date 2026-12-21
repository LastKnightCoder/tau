"""只连接两台专用模拟器。将桌面擦除和移动后的合成稿分别经隔离副本重建。"""

import json
import subprocess as sp
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[4]
sys.path.insert(0, str(ROOT / "apps/mobile/validation/ink"))
from build import build_id
from devices import Device
from relay import desktop
from trial import run


def bridge(**edits):
    result = sp.run(
        ["node", HERE / "run.mjs", "--relay"],
        input=json.dumps(edits), text=True, stdout=sp.PIPE, timeout=90, check=True,
    )
    records = [json.loads(s[11:]) for s in result.stdout.splitlines() if s.startswith("INK_RESULT ")]
    if len(records) != 1:
        raise RuntimeError("隔离副本没有返回唯一结果")
    return records[0]


def route(origin, other, build, pressure, pdf, folder):
    neighbors = {}
    ids = []

    def step(device, action, sample=None):
        r, _ = run(device, "relay", step=action, study=True, pressure=pressure,
                   directional=True, pdf=pdf, sample=sample, timeout=70, snapshot=False)
        if r["buildId"] != build or r["result"]["step"] != action or r["writeFailures"]:
            raise RuntimeError("回执、版本或写入不一致")
        ids.append(r["nonce"][:8])
        if not pdf:
            return device.file("fixture.json").decode()
        packet = json.loads(device.file("fixture1.json"))
        neighbor = device.file("fixture2.json")
        if (
            packet["number"] != 1 or packet["workbook"] != "ink-lab-mathematics/1"
            or neighbors.setdefault(device.target, neighbor) != neighbor
        ):
            raise RuntimeError("PDF 原件、页号或相邻页发生变化")
        return packet["ink"]

    original = step(origin, "start")
    erased = desktop(original, folder, True)
    cut = bridge(pdf=pdf, original=original, erased=erased)
    moved = step(other, "move", cut["sample"])
    expected = json.loads(erased)
    for item in expected["strokes"][:-1]:
        item["dx"] += 120
        item["dy"] += 60
    if json.loads(moved) != expected or step(other, "reopen") != moved:
        raise RuntimeError("圈移改写了笔形、圈外点或切口")
    result = bridge(pdf=pdf, original=original, erased=erased, moved=moved)
    if (step(origin, "return", result["sample"]) != moved
            or step(origin, "reopen") != moved):
        raise RuntimeError("原端冷重开不一致")
    return dict(pdf=pdf, pressure=pressure, runs=ids, frames=result["frames"], size=len(moved.encode()))


def main():
    origin, other = Device("sim"), Device("android")
    identity = build_id()
    if any(d.performance_build()["id"] != identity for d in (origin, other)):
        raise RuntimeError("先构建并安装同版本的专用模拟器应用")
    results = []
    root = ROOT / "output/playwright"
    root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=root, prefix="ink-m2-") as temp:
        for pressure in (False, True):
            def boards():
                return [d.file("fixture.json") for d in (origin, other)]

            results.append(route(origin, other, identity, pressure, False, Path(temp) / f"board-{pressure}"))
            before = boards()
            results.append(route(origin, other, identity, pressure, True, Path(temp) / f"pdf-{pressure}"))
            if before != boards():
                raise RuntimeError("PDF 编辑影响了白板")
    report = ROOT / "output/ink-exploration/m2-relay.json"
    report.write_text(json.dumps(dict(build=identity, routes=results), indent=2))
    print("三端隔离稿往返通过", results)


if __name__ == "__main__":
    main()

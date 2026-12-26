"""同一合成笔经过 iPad、桌面离线实验页、Android、iPad，并分别冷启动读回。"""

import argparse
import json
import os
import shutil
import subprocess as sp
import uuid
from contextlib import contextmanager
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from devices import HERE, ROOT, Device
from trial import run


class Handler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


@contextmanager
def serve(folder):
    def handler(*args):
        return Handler(*args, directory=str(folder))

    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/"
        finally:
            server.shutdown()
            thread.join()


def run_chrome(directory, script):
    cli = os.environ.get("PWCLI") or shutil.which("playwright-cli")
    if not cli:
        cli = Path.home() / ".codex/skills/playwright/scripts/playwright_cli.sh"
    session = "ink-" + uuid.uuid4().hex[:8]

    def execute(*args):
        proc = sp.run(
            [cli, "--session", session, *args],
            cwd=directory,
            text=True,
            capture_output=True,
            timeout=90,
            check=False,
        )
        with (directory / "actions.log").open("a") as log:
            log.write(proc.stdout)
            log.write(proc.stderr)
        if proc.returncode or "### Error" in proc.stdout:
            raise RuntimeError("桌面实验失败，查看 " + str(directory / "actions.log"))

        return proc.stdout

    with serve(directory / "site") as url:
        try:
            execute("open", url, "--browser", "chrome")
            execute("snapshot")
            return execute("run-code", "--filename=" + script)
        finally:
            execute("close")


def desktop_driver(name):
    return sp.check_output(
        [
            "node",
            "--input-type=module",
            "-e",
            f'import driver from "./desktop-{name}.mjs"; console.log(driver.toString())',
        ],
        cwd=HERE,
        text=True,
    ).strip()


def desktop(sample, directory, study):
    directory.mkdir(parents=True, exist_ok=False)
    site = directory / "site"
    site.mkdir()
    shutil.copy2(ROOT / "output/ink-exploration/Tau-Ink-Lab.html", site / "index.html")
    (directory / "original.json").write_text(sample)
    driver = desktop_driver("cut")
    flag = "true" if study else "false"
    (directory / "cut.js").write_text(f"async page=>({driver})(page,{flag})")
    run_chrome(directory, "cut.js")
    data = (directory / "cut.json").read_text()
    original = json.loads(sample)
    revised = json.loads(data)
    line = revised["strokes"][0]
    expected = dict(original["strokes"][0], cuts=line["cuts"])
    if (
        revised != {**original, "strokes": [expected, *original["strokes"][1:]]}
        or len(line["cuts"]) != 1
    ):
        raise RuntimeError("桌面改写了切口以外的数据")
    cut = line["cuts"][0]
    xs = [point[0] for point in cut["points"]]
    edges = [min(xs) - cut["radius"], max(xs) + cut["radius"]]
    start, end = (174, 226) if study else (360, 480)
    if max(abs(edges[0] - start), abs(edges[1] - end)) > 1:
        raise RuntimeError("切口端点偏差超过一个内容单位")
    print("desktop", directory.relative_to(ROOT), "切口", edges, flush=True)
    return data


def exchange(
    origin,
    destination,
    pressure,
    study=False,
    pdf=False,
    steady=False,
    fine=False,
    directional=False,
):
    kind = "pressure" if pressure else "mono"
    if study:
        kind += "-pdf" if pdf else "-board"
    folder = ROOT / "output/playwright" / f"ink-{kind}-{uuid.uuid4().hex[:8]}"
    other = {}

    def step(device, stage, sample=None):
        result, base = run(
            device,
            "relay",
            step=stage,
            pressure=pressure,
            sample=sample,
            study=study,
            steady=steady,
            fine=fine,
            directional=directional,
            pdf=pdf,
            timeout=60,
        )
        if (
            bool(result["result"].get("study")) != study
            or bool(result["result"].get("steady")) != steady
            or bool(result["result"].get("fine")) != fine
            or bool(result["result"].get("directional")) != directional
            or bool(result["result"].get("pdf")) != pdf
        ):
            raise RuntimeError("设备未使用指定的宿主和公式样本")
        if result["result"]["step"] != stage:
            raise RuntimeError("跨端阶段不符")
        name = "fixture1.json" if pdf else "fixture.json"
        data = device.file(name).decode()
        (base / name).write_text(data)
        if pdf:
            packet = json.loads(data)
            if packet["number"] != 1 or packet["workbook"] != "ink-lab-mathematics/1":
                raise RuntimeError("来源书与页号不匹配")
            neighbor = device.file("fixture2.json")
            if other.setdefault(device.target, neighbor) != neighbor:
                raise RuntimeError("第 2 页被改写")
            data = packet["ink"]
        return data

    original = step(origin, "start")
    if fine or directional:
        strokes = json.loads(original)["strokes"]
        if (
            strokes[0]["brush"]["mode"] != 0
            or not strokes[1:]
            or any(s["brush"]["mode"] != (7 if directional else 6) for s in strokes[1:])
        ):
            raise RuntimeError("输入没有同时包含旧笔和细线候选")
    cut = desktop(original, folder, study)
    moved = step(destination, "move", cut)
    (folder / "moved.json").write_text(moved)
    expected = json.loads(cut)
    movable = expected["strokes"][:-1] if study else expected["strokes"]
    for stroke in movable:
        stroke["dx"] += 120
        stroke["dy"] += 60
    if json.loads(moved) != expected:
        raise RuntimeError("移动改变了笔形、局部切口、位移或圈外内容")
    for device, stage, data in [
        (destination, "reopen", None),
        (origin, "return", moved),
        (origin, "reopen", None),
    ]:
        if step(device, stage, data) != moved:
            raise RuntimeError("交换结果冷启动后变化")
    if study:
        sp.run(
            ["node", ROOT / "docs/tasks/whiteboard-pdf-ink/lab/edit-cost.mjs", folder],
            check=True,
            timeout=45,
        )
    print(
        kind,
        "三端回环完成",
        len(original.encode()),
        len(cut.encode()),
        len(moved.encode()),
        flush=True,
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("origin", choices=("sim", "ipad"))
    parser.add_argument("--install", action="store_true")
    parser.add_argument(
        "--study",
        action="store_true",
        help="用带上下标和小数点的推导分别验证白板与 PDF",
    )
    parser.add_argument(
        "--steady", action="store_true", help="使用慢写降噪候选进行白板与 PDF 公式回环"
    )
    parser.add_argument(
        "--fine", action="store_true", help="使用细线候选复验白板与 PDF 公式互改"
    )
    parser.add_argument(
        "--directional", action="store_true", help="使用轻压收笔候选与旧笔对照"
    )
    args = parser.parse_args()
    if sum((args.steady, args.fine, args.directional)) > 1:
        parser.error("请选择一个对照模式")
    if args.steady or args.fine or args.directional:
        args.study = True
    origin, destination = Device(args.origin), Device("android")
    if args.install:
        origin.install()
        destination.install()
    for pressure in (False, True):
        exchange(
            origin,
            destination,
            pressure,
            study=args.study,
            steady=args.steady,
            fine=args.fine,
            directional=args.directional,
        )
        if args.study:
            boards = [device.file("fixture.json") for device in (origin, destination)]
            exchange(
                origin,
                destination,
                pressure,
                study=True,
                pdf=True,
                steady=args.steady,
                fine=args.fine,
                directional=args.directional,
            )
            if boards != [
                device.file("fixture.json") for device in (origin, destination)
            ]:
                raise RuntimeError("PDF 试验改变了白板")

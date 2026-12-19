"""同一合成笔经过 iPad、桌面离线实验页、Android、iPad，并分别冷启动读回。"""

import argparse
from contextlib import contextmanager
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess as sp
from threading import Thread
import uuid

from devices import Device, HERE, OUT, ROOT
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


def desktop(sample, directory):
    directory.mkdir(parents=True, exist_ok=False)
    site = directory / "site"
    site.mkdir()
    shutil.copy2(ROOT / "output/ink-exploration/Tau-Ink-Lab.html", site / "index.html")
    (directory / "original.json").write_text(sample)
    driver = sp.check_output(["node", "--input-type=module", "-e",
        'import cut from "./desktop-cut.mjs"; console.log(cut.toString())'], cwd=HERE)
    (directory / "cut.js").write_bytes(driver)
    cli = os.environ.get("PWCLI") or shutil.which("playwright-cli")
    if not cli:
        cli = Path.home() / ".codex/skills/playwright/scripts/playwright_cli.sh"
    session = "ink-" + uuid.uuid4().hex[:8]

    def execute(*args):
        proc = sp.run([cli, "--session", session, *args], cwd=directory,
                      text=True, capture_output=True, timeout=90)
        with (directory / "actions.log").open("a") as log:
            log.write(proc.stdout)
            log.write(proc.stderr)
        if proc.returncode or "### Error" in proc.stdout:
            raise RuntimeError("桌面实验失败，查看 " + str(directory / "actions.log"))

    with serve(site) as url:
        try:
            execute("open", url, "--browser", "chrome")
            execute("snapshot")
            execute("run-code", "--filename=cut.js")
        finally:
            execute("close")
    data = (directory / "cut.json").read_text()
    line = json.loads(data)["strokes"][0]
    if line["rows"] != json.loads(sample)["strokes"][0]["rows"] or len(line["cuts"]) != 1:
        raise RuntimeError("桌面改变了原始采样或切口数")
    cut = line["cuts"][0]
    xs = [point[0] for point in cut["points"]]
    edges = [min(xs) - cut["radius"], max(xs) + cut["radius"]]
    if max(abs(edges[0] - 360), abs(edges[1] - 480)) > 1:
        raise RuntimeError("切口端点偏差超过一个内容单位")
    print("desktop", directory.relative_to(ROOT), "切口", edges, flush=True)
    return data


def exchange(origin, destination, pressure):
    kind = "pressure" if pressure else "mono"
    folder = ROOT / "output/playwright" / f"ink-{kind}-{uuid.uuid4().hex[:8]}"
    def step(device, stage, sample=None):
        result, base = run(device, "relay", step=stage, pressure=pressure, sample=sample)
        if result["result"]["step"] != stage:
            raise RuntimeError("跨端阶段不符")
        data = device.file("fixture.json").decode()
        (base / "fixture.json").write_text(data)
        return data
    original = step(origin, "start")
    cut = desktop(original, folder)
    moved = step(destination, "move", cut)
    line = json.loads(moved)["strokes"][0]
    prior = json.loads(cut)["strokes"][0]
    if (line["dx"], line["dy"]) != (120,60) or any(line[k] != prior[k] for k in ("rows","cuts","tool")):
        raise RuntimeError("移动改变了笔形、局部切口或位移")
    for device, stage, data in [(destination,"reopen",None),(origin,"return",moved),(origin,"reopen",None)]:
        if step(device,stage,data) != moved:
            raise RuntimeError("交换结果冷启动后变化")
    print(kind, "三端回环完成", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("origin", choices=("sim","ipad"))
    parser.add_argument("--install", action="store_true")
    args = parser.parse_args()
    origin, destination = Device(args.origin), Device("android")
    if args.install:
        origin.install()
        destination.install()
    for pressure in (False, True):
        exchange(origin, destination, pressure)

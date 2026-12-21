"""通过桌面公开互编入口往返模拟器合成稿，不操作真实设备或用户文件。"""

import argparse
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory

from devices import ROOT, Device
from relay import desktop_driver, run_chrome
from trial import run


def desktop(packet, edit):
    parent = ROOT / "output/playwright"
    parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="ink-exchange-", dir=parent) as folder:
        work = Path(folder)
        (work / "site").mkdir()
        shutil.copy2(ROOT / "output/ink-exploration/Tau-Ink-Lab.html", work / "site/index.html")
        (work / "input.tauink").write_text(packet)
        driver = desktop_driver("exchange")
        (work / "exchange.js").write_text(f"async page=>({driver})(page,{str(edit).lower()})")
        try:
            run_chrome(work, "exchange.js")
        except RuntimeError:
            print((work / "actions.log").read_text()[-1500:])
            raise
        return (work / "return.tauink").read_text()


def exchange(target, pdf):
    device = Device(target)

    def step(name, packet=None):
        result, _ = run(device, "exchange", step=name, packet=packet, pdf=pdf, snapshot=False)
        return result["result"]["packet"]

    original = step("send")
    changed = desktop(original, True)
    updated = step("receive", changed)
    if step("reopen") != updated or desktop(updated, False) != updated:
        raise RuntimeError("跨端编辑或冷重开后交换稿变化")
    print(target, "PDF" if pdf else "白板", "互编与重开通过")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("targets", nargs="+", choices=("sim", "android"))
    parser.add_argument("--pdf", action="store_true")
    args = parser.parse_args()
    for target in args.targets:
        exchange(target, args.pdf)

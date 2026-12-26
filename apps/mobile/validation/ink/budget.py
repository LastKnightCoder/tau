"""短回放只比较一项变量。保留各组原始报告，禁止用于真机。"""

import argparse
import json
from math import ceil
from statistics import median

from devices import Device
from latency import measure, reopen
from trial import run


def distribution(samples):
    values = sorted(samples)
    return {
        "median": median(values),
        "p95": values[ceil(0.95 * len(values)) - 1],
        "max": values[-1],
    }


def save(device):
    report, path = run(device, "saveCosts", snapshot=False, timeout=60)
    runs = report["result"]["runs"]
    grouped = {}
    expected = None
    for group in runs:
        writes = group["writes"]
        sizes = [(w["sentBytes"], w["pageBytes"]) for w in writes]
        if len(writes) != 16 or (expected and sizes != expected):
            raise RuntimeError("保存对照没有使用相同增量")
        expected = sizes
        for write in writes:
            method = "clone" if write["fileCosts"]["cloned"] else "copy"
            if method == "clone" and not group["preferClone"]:
                raise RuntimeError("对照组误用了文件克隆")
            grouped.setdefault(method, []).append(write)
    if report["saved"] != 17 * len(runs) or report["writeFailures"]:
        raise RuntimeError("底稿或增量未逐笔确认")
    summary = {}
    for method, writes in grouped.items():
        summary[method] = dict(
            n=len(writes),
            diskUs=distribution(w["diskUs"] for w in writes),
            totalMs=distribution(w["done"] - w["begin"] for w in writes),
            **{
                field: distribution(w["fileCosts"][field] for w in writes)
                for field in ("prefixUs", "writeUs", "syncUs", "renameUs")
            },
        )
    print(device.target, summary, flush=True)
    (path / "summary.json").write_text(json.dumps(summary, indent=2))
    sample = device.file("fixture.json")
    reopen(device, sample, strokes=816)
    recovery, _ = run(
        device,
        "recovery",
        snapshot=False,
        incremental=True,
        lean=True,
        preferClone=device.target == "sim",
    )
    reopen(device, device.file("fixture.json"), strokes=recovery["strokes"])
    return sample


def frames(device, reverse):
    sample = None
    for sliced in (reverse, not reverse):
        current = measure(
            device,
            "aligned",
            pressure="render",
            schedule=True,
            lean=True,
            view_preview=True,
            sliced=sliced,
        )
        if sample is not None and sample != current:
            raise RuntimeError("分帧后合成稿与整画不同")
        sample = current
    reopen(device, sample)
    return sample


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("case", choices=("save", "frames"))
    parser.add_argument("targets", nargs="+", choices=("sim", "android"))
    parser.add_argument("--install", action="store_true")
    parser.add_argument("--reverse", action="store_true", help="先跑分帧组，再跑整画组")
    args = parser.parse_args()
    if len(set(args.targets)) != len(args.targets) or (
        args.case == "save" and args.reverse
    ):
        parser.error("目标不可重复，保存对照已内置正反序")
    # 计时对照逐端执行，避免主机上的两场压力测试互相污染。
    baseline = None
    for target in args.targets:
        device = Device(target)
        if args.install:
            device.install()
        sample = save(device) if args.case == "save" else frames(device, args.reverse)
        if baseline is not None and baseline != sample:
            raise RuntimeError("双端落盘内容不同")
        baseline = sample

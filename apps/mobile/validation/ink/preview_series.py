"""只在已安装同一构建的两台专用模拟器上运行。计时与画面分轮。"""

import argparse
import json
import os
import time
from datetime import datetime

from handoff import OUT, capture, sample


def run(record):
    phase = "clips" if record else "timing"
    path = OUT / f"{phase}-{datetime.now():%Y%m%d-%H%M%S}.jsonl"
    print(path.name, flush=True)
    with path.open("x") as output:
        for dense in (False, True):
            for index in range(3):
                variants = (True,) if record else (index == 1, index != 1)
                for tiled in variants:
                    for target in ("sim", "android"):
                        load = round(os.getloadavg()[0], 2)
                        print(
                            time.strftime("%T"), target, dense, tiled, load, flush=True
                        )
                        clip, report = capture(
                            target,
                            False,
                            2,
                            page=True,
                            patch=not tiled,
                            dense=dense,
                            measure=not record,
                            diagonal=True,
                            tiled=tiled,
                        )
                        metrics = report["metrics"]
                        result = report["result"]
                        if (
                            metrics["points"] != 1927
                            or metrics["accepted"] != 7
                            or metrics["different"]
                            or metrics["errors"]
                            or metrics["rejected"]
                            or metrics["duplicates"]
                            or report["writeFailures"]
                            or result["platform"]["interruptions"]
                            or not result["work"]["points"]
                        ):
                            raise RuntimeError("回放中断、落笔不完整或几何不一致")
                        row = dict(
                            target=target,
                            run=report["nonce"][:8],
                            hostLoad=load,
                            pair=index + 1,
                            **result,
                        )
                        if record:
                            sample(clip, report)
                            colors = json.loads(
                                (clip.parent / "colors.json").read_bytes()
                            )
                            row["frames"] = colors["frames"]
                            row["singles"] = colors["singles"]
                            row["twoStrokes"] = colors["twoStrokes"]
                        print(json.dumps(row), file=output, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--record", action="store_true", help="只录分块长斜笔，不计时")
    run(parser.parse_args().record)

"""对齐专用长笔回放中的显示间隔与保存，并按五分钟归纳内存。"""

import argparse
import json
from collections import defaultdict
from math import ceil
from pathlib import Path
from statistics import median

from devices import OUT


def quantiles(values):
    if not values:
        return None
    ordered = sorted(values)
    return {
        tag: round(ordered[ceil(len(ordered) * pct) - 1], 3)
        for tag, pct in (("p50", 0.5), ("p95", 0.95), ("p99", 0.99), ("max", 1))
    }


def calibration(samples):
    before, native, after = min(samples, key=lambda t: t[2] - t[0])
    return (before + after) / 2 - native, (after - before) / 2 + 1


def costs(rounds):
    stages = []
    delays = []
    for cycle in rounds:
        clock, clock_error = calibration(cycle["clock"])
        storage, storage_error = calibration(cycle["saveClock"])
        for stroke in cycle["strokes"]:
            cmd = stroke["command"]
            row = {
                "id": stroke["id"],
                "nativeError": clock_error,
                "storageError": storage_error,
                "upToPage": stroke["receive"] - stroke["up"] - clock,
                "waitFrames": stroke["ackAt"] - stroke["receive"] - stroke["pageMs"],
                "ackRoundTrip": stroke["ackMs"] + stroke["receive"] - stroke["ackAt"],
                "save": stroke["done"] - stroke["begin"],
                "prepare": stroke["dispatched"] - stroke["begin"],
                "toRust": cmd["entered"] + storage - stroke["dispatched"],
                "waitWorker": cmd.get("worker", cmd["entered"]) - cmd["entered"],
                "resolveDir": cmd["resolved"] - cmd.get("worker", cmd["entered"]),
                "lockAndSetup": cmd["started"] - cmd["resolved"],
                "write": cmd["finished"] - cmd["started"],
                "toPage": stroke["done"] - cmd["finished"] - storage,
                "sync": stroke["fileCosts"]["syncUs"] / 1000,
                "ack": stroke["ackMs"],
            }
            if cycle["platform"].get("callbacks") is not None:
                ack = stroke["ack"]
                row.update(
                    toPlugin=ack["entered"] + clock - stroke["ackAt"],
                    toMain=ack["applied"] - ack["entered"],
                    apply=ack["finished"] - ack["applied"],
                    ackReturn=stroke["receive"]
                    + stroke["ackMs"]
                    - ack["finished"]
                    - clock,
                )
            # 跨时钟短段会落入校时误差区间，保留符号，避免裁成零后夸大总耗时。
            stages.append({k: round(v, 3) for k, v in row.items()})
        delays.extend(cycle["platform"].get("callbacks", []))
    result = {
        "ms": {k: quantiles([r[k] for r in stages]) for k in stages[0] if k != "id"},
        "slowSave": max(stages, key=lambda r: r["save"]),
        "slowAck": max(stages, key=lambda r: r["ack"]),
    }
    if "maxWorkMs" in rounds[0]["platform"]:
        result["maxWorkMs"] = max(c["platform"]["maxWorkMs"] for c in rounds)
        result["callbackGaps"] = len(delays)
        result["finishMs"] = quantiles(
            [ms for c in rounds for ms in c["platform"].get("finishMs", [])]
        )
        if delays:
            result["callbackMs"] = {
                k: quantiles([r[k] for r in delays]) for k in delays[0]
            }
            result["longestCallback"] = max(delays, key=lambda r: r["interval"])
    return result


def summarize(path):
    report = json.loads(path.read_bytes())
    data = report["result"]
    rounds = data["rounds"]
    if not rounds or report["case"] != "latency" or report["status"] != "ready":
        raise ValueError("不是一次完整的长笔回放")
    key = (
        ("sim" if report["platform"] == "ios" else "android")
        + "-"
        + report["nonce"][:8]
    )
    result = {
        "run": key,
        "activeMs": data["activeMs"],
        "rounds": len(rounds),
        "points": report["metrics"]["points"],
    }
    records = [row for cycle in rounds for row in cycle["strokes"]]
    if "saveClock" in rounds[0]:
        result["costs"] = costs(rounds)
    longest = max(records, key=lambda row: row["ackMs"])
    result["slowest"] = {
        name: longest[name]
        for name in (
            "id",
            "pageMs",
            "ackMs",
            "writeMs",
            "diskUs",
            "filterUs",
            "sentBytes",
        )
    }
    result["slowest"]["waitForFramesMs"] = (
        longest["ackAt"] - longest["receive"] - longest["pageMs"]
    )
    result["slowest"]["afterFramesMs"] = longest["ackMs"] - (
        longest["ackAt"] - longest["receive"]
    )
    for field in ("ackMs", "writeMs", "encodeMs", "filterUs", "diskUs"):
        result[field] = quantiles([s[field] for s in records])
    result["previewP95ByRound"] = quantiles([c["previewMs"]["p95"] for c in rounds])
    result["nativeLong"] = sum(c["platform"]["frames"]["over49"] for c in rounds)
    result["pageLong"] = sum(c["pageFrames"]["over49"] for c in rounds)
    result["nativeFrames"] = sum(c["platform"]["frames"]["n"] for c in rounds)
    result["pageFrames"] = sum(c["pageFrames"]["n"] for c in rounds)
    result["visiblePoints"] = sum(c["work"]["verified"] for c in rounds)
    result["sentBytes"] = sum(s["sentBytes"] for s in records)
    result["seedBytes"] = sum(
        c["prepared"]["sentBytes"] for c in rounds if c.get("prepared")
    )
    if rounds[0].get("delivery"):
        delivery = [c["delivery"] for c in rounds]
        result["delivery"] = {
            "packets": sum(d["packets"] for d in delivery),
            "draws": sum(d["draws"] for d in delivery),
            "peakQueuedPoints": max(d["peakQueuedPoints"] for d in delivery),
            "completionP95ByRound": quantiles(
                [d["completedMs"]["p95"] for d in delivery]
            ),
            "worstMs": max(d["completedMs"]["max"] for d in delivery),
            "clockErrorMs": quantiles([c["transit"]["uncertainty"] for c in rounds]),
        }
        result["pendingBytesPeak"] = report["metrics"]["counters"]["pendingBytesPeak"]
        result["cacheBytesPeak"] = max(s["cacheBytes"] for s in records)
    result["matchedDisplayGaps"] = 0
    result["gapsDuringSave"] = 0
    result["recordedGaps"] = 0
    buckets = defaultdict(lambda: defaultdict(list))

    def remember(seconds, field, value):
        if seconds >= 0 and value > 0:
            buckets[field][int(seconds // 300)].append(value / 1024)

    for cycle in rounds:
        remember(cycle["elapsed"] / 1000, "app", cycle["platform"]["memoryKiB"])
        for metric in ("heapKiB", "reservedKiB", "managedKiB"):
            if metric in cycle["platform"]:
                remember(
                    cycle["elapsed"] / 1000, metric[:-3], cycle["platform"][metric]
                )
        before, stamp, after = min(cycle["clock"], key=lambda x: x[2] - x[0])
        lower = before - stamp
        upper = after - stamp
        for begin, dt in cycle["gaps"]:
            result["recordedGaps"] += 1
            # 用误差区间内仍有交集的长帧计数，不推断因果。
            if any(
                a + upper < begin + dt and a + b + lower > begin
                for a, b in cycle["platform"]["gaps"]
            ):
                result["matchedDisplayGaps"] += 1
            if any(
                s["begin"] < begin + dt and s["done"] > begin for s in cycle["strokes"]
            ):
                result["gapsDuringSave"] += 1
    sample = OUT / "memory" / key / "renderer.jsonl"
    if sample.is_file():
        points = [json.loads(line) for line in sample.read_text().splitlines()]
        result["unavailable"] = sum("unavailable" in p for p in points)
        result["restarted"] = sum(bool(p.get("changed")) for p in points)
        for p in points:
            for name in ("webRss", "gpuRss", "webPss"):
                if name in p:
                    remember(p["seconds"], name, p[name])
    result["memoryMiB"] = {
        name: [
            {
                "bin": window + 1,
                "n": len(group),
                "median": round(median(group), 2),
                "max": round(max(group), 2),
            }
            for window, group in sorted(groups.items())
        ]
        for name, groups in buckets.items()
    }
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("reports", nargs="+", type=Path)
    args = parser.parse_args()
    for path in args.reports:
        data = summarize(path)
        (path.parent / "timeline.json").write_text(json.dumps(data, indent=2))
        print(
            data["run"],
            data["rounds"],
            "页面长帧",
            data["pageLong"],
            "确认",
            data["ackMs"],
            "内存 MiB",
            data["memoryMiB"],
        )

"""对齐专用长笔回放中的显示间隔与保存，并按五分钟归纳内存。"""

import argparse
import json
from collections import Counter, defaultdict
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


def delayed_lanes(lanes, begin, end):
    # 只算校时误差范围内仍会相交的逾期区间。没有相交并不代表线程一直空闲。
    return [
        name
        for name, (meter, offset, error) in lanes.items()
        if any(
            a + offset + error < end and a + dt + offset - error > begin
            for a, dt in meter["late"]
        )
    ]


def frame_summary(rounds):
    windows = [r["platform"]["windowFrames"] for r in rounds]
    stages = {}
    for key in windows[0]["stages"]:
        rows = [w["stages"][key] for w in windows]
        stages[key] = {
            "n": sum(row["n"] for row in rows),
            "over16": sum(row["over16"] for row in rows),
            "over49": sum(row["over49"] for row in rows),
            "max": max(row["max"] for row in rows),
        }
    result = {
        "count": sum(w["count"] for w in windows),
        "dropped": sum(w["dropped"] for w in windows),
        "worst": max((w["worst"] for w in windows), key=lambda w: w.get("total", 0)),
        "stages": stages,
    }
    if all("index" in w for w in windows):
        result["index"] = {
            key: sum(w["index"][key] for w in windows) for key in windows[0]["index"]
        }
        result["ambiguous"] = sum(w["ambiguous"] for w in windows)
    if all("beforeGaps" in w for w in windows):
        matched = []
        missing = 0
        previous = []
        recorded = 0
        for cycle, window in zip(rounds, windows):
            platform = cycle["platform"]
            if len(platform["gaps"]) != len(window["beforeGaps"]):
                raise ValueError("长间隔和窗口帧明细不完整")
            for (start, _), frame in zip(platform["gaps"], window["beforeGaps"]):
                if frame:
                    if frame["vsync"] != start:
                        raise ValueError("窗口帧与长间隔不是同一刷新时间")
                    matched.append(frame)
                else:
                    missing += 1
            if "priorFrames" in window:
                prior = window["priorFrames"]
                if len(prior) != len(platform["gaps"]):
                    raise ValueError("上一窗口帧明细不完整")
                for (start, _), frame in zip(platform["gaps"], prior):
                    if not frame:
                        continue
                    if frame["vsync"] >= start:
                        raise ValueError("上一窗口帧的时间不早于长间隔起点")
                    if "intended" in frame and "total" in frame:
                        recorded += 1
                        if frame["intended"] + frame["total"] > start:
                            previous.append(frame)
        result["beforeGaps"] = {
            "matched": len(matched),
            "unmatched": missing,
            "omitted": sum(w["omitted"] for w in windows),
            "unrecordedGaps": sum(
                r["platform"]["frames"]["over49"] - len(r["platform"]["gaps"]) for r in rounds
            ),
            "over49": {
                key: sum(row.get(key, -1) >= 49.9 for row in matched) for key in stages
            },
            "ms": {key: quantiles([r[key] for r in matched if key in r]) for key in stages},
        }
        if all("priorFrames" in w for w in windows):
            result["priorFrames"] = {
                "recorded": recorded,
                "overlap": len(previous),
                "over49DuringOverlap": {
                    key: sum(row.get(key, -1) >= 49.9 for row in previous) for key in stages
                },
            }
    return result


def pulse_summary(rounds):
    timers = defaultdict(list)
    frames = Counter()
    returns = []
    for cycle in rounds:
        platform = cycle["platform"]
        clock, clock_error = calibration(cycle["clock"])
        storage, storage_error = calibration(cycle["saveClock"])
        lanes = {
            "page": (cycle["pagePulse"], 0, 0),
            "main": (platform["mainPulse"], clock, clock_error),
            "worker": (platform["workerPulse"], clock, clock_error),
        }
        for name, (meter, _, _) in lanes.items():
            if not meter["ticks"] or meter["dropped"]:
                raise ValueError("线程间隔明细丢失")
            timers[name].extend(dt for _, dt in meter["late"])

        for start, dt in cycle["gaps"]:
            frames["+".join(delayed_lanes(lanes, start, start + dt)) or "none"] += 1
        for stroke in cycle["strokes"]:
            start = stroke["command"]["resumed"] + storage
            end = stroke["done"]
            if end - start - storage_error >= 16:
                returns.append(
                    {
                        "id": stroke["id"],
                        "ms": round(end - start, 3),
                        "overlap": delayed_lanes(lanes, start + storage_error, end),
                    }
                )
    return {
        "lateMs": {
            k: {"count": len(v), "duration": quantiles(v)} for k, v in timers.items()
        },
        "longFrameOverlap": dict(frames),
        "slowReturns": returns,
    }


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
            if "resumed" in cmd:
                row["resumeWorker"] = cmd["resumed"] - cmd["finished"]
                row["dispatchReturn"] = stroke["done"] - cmd["resumed"] - storage
            if cycle["platform"].get("callbacks") is not None:
                ack = stroke["ack"]
                if "rustEntered" in ack:
                    row.update(
                        ackToRust=ack["rustEntered"] + storage - stroke["ackAt"],
                        rustToPlugin=ack["entered"]
                        + clock
                        - ack["rustEntered"]
                        - storage,
                        pluginToRust=ack["rustResumed"]
                        + storage
                        - ack["finished"]
                        - clock,
                        rustToPage=stroke["receive"]
                        + stroke["ackMs"]
                        - ack["rustResumed"]
                        - storage,
                    )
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
    if rounds[0].get("pagePulse"):
        result["pulses"] = pulse_summary(rounds)
        window = rounds[0]["platform"].get("windowFrames", {})
        if "stages" in window:
            result["windowFrames"] = frame_summary(rounds)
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


def increasing(rows, field):
    return all(rows[i - 1][field] < rows[i][field] for i in range(1, len(rows)))


def summarize(path):
    report = json.loads(path.read_bytes())
    data = report["result"]
    rounds = data["rounds"]
    if not rounds or report["case"] != "latency" or report["status"] != "ready":
        raise ValueError("不是一次完整的长笔回放")
    # 页面仅带回最近八轮。驱动中途退出时就绪回执也可能尚未合并主机采集的前缀。
    records = [row for cycle in rounds for row in cycle["strokes"]]
    if (
        data.get("completed", len(rounds)) != len(rounds)
        or len(records) != report["metrics"]["accepted"]
        or not increasing(rounds, "elapsed")
        or not increasing(records, "id")
    ):
        raise ValueError("回放明细缺失、重复或乱序，不能汇总阶段结果")
    key = (
        report.get("target", "sim" if report["platform"] == "ios" else "android")
        + "-"
        + report["nonce"][:8]
    )
    result = {
        "run": key,
        "buildId": report.get("buildId"),
        "activeMs": data["activeMs"],
        "rounds": len(rounds),
        "points": report["metrics"]["points"],
    }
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
    if data.get("direct") and result["visiblePoints"] != result["points"]:
        raise ValueError("原生采样与直接交付的预览点数不一致")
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
        if any("dueToSendMs" in d or "dueToDrawMs" in d for d in delivery):
            for field in ("dueToSendMs", "dueToDrawMs"):
                if any(
                    d.get(field, {}).get("n") != c["work"]["verified"]
                    for d, c in zip(delivery, rounds)
                ):
                    raise ValueError("采样时序与已核对的预览点数不一致")
                result["delivery"][field] = {
                    "p95ByRound": quantiles([d[field]["p95"] for d in delivery]),
                    "worst": max(d[field]["max"] for d in delivery),
                }
        result["pendingBytesPeak"] = report["metrics"]["counters"]["pendingBytesPeak"]
        result["cacheBytesPeak"] = max(s["cacheBytes"] for s in records)
    result["matchedDisplayGaps"] = 0
    result["gapsDuringSave"] = 0
    result["matchedDuringSave"] = 0
    if "saveClock" in rounds[0]:
        result["gapsDuringFileWrite"] = 0
    result["recordedGaps"] = 0
    buckets = defaultdict(lambda: defaultdict(list))

    def remember(seconds, field, value):
        if seconds >= 0 and value > 0:
            buckets[field][int(seconds // 300)].append(value / 1024)

    for cycle in rounds:
        remember(cycle["elapsed"] / 1000, "app", cycle["platform"]["memoryKiB"])
        for metric in ("heapKiB", "reservedKiB", "managedKiB", "liveKiB"):
            if metric in cycle["platform"]:
                remember(
                    cycle["elapsed"] / 1000, metric[:-3], cycle["platform"][metric]
                )
        before, stamp, after = min(cycle["clock"], key=lambda x: x[2] - x[0])
        lower = before - stamp
        upper = after - stamp
        if "saveClock" in cycle:
            offset, error = calibration(cycle["saveClock"])
        for begin, dt in cycle["gaps"]:
            result["recordedGaps"] += 1
            # 用误差区间内仍有交集的长帧计数，不推断因果。
            matched = any(
                a + upper < begin + dt and a + b + lower > begin
                for a, b in cycle["platform"]["gaps"]
            )
            if matched:
                result["matchedDisplayGaps"] += 1
            if any(
                s["begin"] < begin + dt and s["done"] > begin for s in cycle["strokes"]
            ):
                result["gapsDuringSave"] += 1
                if matched:
                    result["matchedDuringSave"] += 1
            if "saveClock" in cycle and any(
                s["command"]["started"] + offset + error < begin + dt
                and s["command"]["finished"] + offset - error > begin
                for s in cycle["strokes"]
            ):
                result["gapsDuringFileWrite"] += 1
    sample = OUT / "memory" / key / "renderer.jsonl"
    if sample.is_file():
        points = [json.loads(line) for line in sample.read_text().splitlines()]
        result["rendererSamples"] = len(points)
        result["unavailable"] = sum("unavailable" in p for p in points)
        result["restarted"] = sum(bool(p.get("changed")) for p in points)
        for p in points:
            for name in ("webRss", "gpuRss", "webPss"):
                if name in p:
                    remember(p["seconds"], name, p[name])
    result["fullMemoryWindows"] = int(data["activeMs"] // 300000)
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

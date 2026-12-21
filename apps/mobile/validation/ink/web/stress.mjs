import { trace } from "../../../../../packages/ink/validation/shared.mjs";
import { restore } from "../../../../../packages/ink/validation/session.mjs";
import { surface, nextFrame } from "./native.mjs";

export function distribution(values) {
  if (!values.length) return null;
  const ordered = values.slice().sort((a, b) => a - b);
  const q = fraction => +ordered[Math.ceil(fraction * ordered.length) - 1].toFixed(3);
  return { n: ordered.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: q(1) };
}

function frames(segments, longest) {
  segments = segments.slice().sort(([a], [b]) => a - b);
  const total = segments.reduce((n, [, count]) => n + count, 0);
  function quantile(fraction) {
    let remaining = Math.ceil(total * fraction);
    for (const [bucket, count] of segments) {
      remaining -= count;
      if (remaining <= 0) return bucket / 10;
    }
    return null;
  }
  return {
    n: total,
    p50: quantile(0.5),
    p95: quantile(0.95),
    p99: quantile(0.99),
    max: +longest.toFixed(3),
    over49: segments.reduce((n, [bucket, count]) => n + (bucket >= 499 ? count : 0), 0),
  };
}

// 计时器到期到实际执行之间的延迟。页面有机会运行脚本时，仍可能收不到显示回调。
export function capturePulse() {
  const meter = { ticks: 0, dropped: 0, late: [] };
  let handle, due;
  function schedule() {
    due = performance.now() + 16;
    handle = setTimeout(() => {
      const dt = performance.now() - due;
      meter.ticks++;
      if (dt >= 16) {
        if (meter.late.length < 128) meter.late.push([due, dt]);
        else meter.dropped++;
      }
      schedule();
    }, 16);
  }
  schedule();
  return () => {
    clearTimeout(handle);
    return meter;
  };
}

export function captureFrames(gaps) {
  let previous = 0,
    handle = 0,
    longest = 0;
  const bins = new Map();
  function tick(now) {
    if (previous && now > previous) {
      const dt = now - previous;
      longest = Math.max(longest, dt);
      const bin = Math.round(dt * 10);
      if (gaps && bin >= 499 && gaps.length < 64) gaps.push([previous, dt]);
      bins.set(bin, (bins.get(bin) ?? 0) + 1);
    }
    previous = now;
    handle = requestAnimationFrame(tick);
  }
  handle = requestAnimationFrame(tick);
  return () => {
    cancelAnimationFrame(handle);
    return frames(Array.from(bins), longest);
  };
}

function check(condition, reason) {
  if (!condition) throw Error(reason);
}

function chord(index) {
  const x = 86 + (index % 4) * 204,
    y = 76 + Math.floor(index / 4) * 70;
  return trace(
    73,
    i => {
      const t = i / 72,
        angle = t * 4 * Math.PI;
      return [
        x + 163 * t + 11 * Math.sin(angle),
        y + 20 * Math.sin(angle + index * 0.4),
        Math.max(0.04, Math.min(1, 0.56 + Math.cos(angle) * 0.38 - 0.18 * t)),
      ];
    },
    120
  );
}

export function summarize(meter) {
  const { histogram, longest, ...value } = meter;
  return { ...value, frames: frames(histogram, longest) };
}

// 以样本时间驱动回放。每帧只送到期样本，滞后的帧合批补齐，不能跳过中间点。
async function timed(native, rows) {
  const start = await nextFrame();
  let i = 0;
  const id = await native.submit(rows.subarray(0, 4), { phase: "begin" });
  i += 4;
  while (i < rows.length) {
    const time = (await nextFrame()) - start;
    let end = i;
    while (end < rows.length && rows[end + 3] <= time + 0.05) end += 4;
    if (end === i) continue;
    const phase = end === rows.length ? "end" : "more";
    const result = await native.submit(rows.subarray(i, end), { phase });
    if (phase === "end") {
      check(result.id === id && result.points === rows.length / 4, "分帧回放丢点");
      return result;
    }
    i = end;
  }
  throw Error("缺少抬笔");
}

export async function soak({ editor, native, request, record, flush, refresh, platform }) {
  const seconds = request.seconds ?? 30;
  const driver = request.driver ?? "native";
  check(["native", "web"].includes(driver), "回放驱动不可用");
  check(Number.isInteger(seconds) && seconds >= 5 && seconds <= 2400, "持续时间超出实验范围");
  const groups = Array.from({ length: 24 }, (_, i) => chord(i));
  const startup = platform === "android" && driver === "native" && seconds <= 30;
  const watch = summarize(
    await surface("watch", {
      observe: request.observe === true,
      startup,
    })
  );
  const pageGaps = startup ? [] : undefined;
  const stopWeb = captureFrames(pageGaps);
  const begin = performance.now();
  const memory = [],
    acks = [],
    page = [],
    filter = [],
    batch = [],
    latency = [];
  let firstRequest,
    count = 0,
    first = 0,
    last = 0,
    hiddenAt = null,
    hiddenMs = 0,
    restarts = 0;
  const elapsed = () => performance.now() - begin - hiddenMs;
  function visibility() {
    if (document.hidden && hiddenAt === null) hiddenAt = performance.now();
    if (!document.hidden && hiddenAt !== null) {
      hiddenMs += performance.now() - hiddenAt;
      hiddenAt = null;
    }
  }
  document.addEventListener("visibilitychange", visibility);
  async function checkpoint() {
    await flush();
    const metrics = await native.report();
    const meter = summarize(await surface("frames"));
    check(meter.enabled, "测量已中止");
    check(
      metrics.pending === 0 &&
        metrics.accepted === count &&
        metrics.points === count * 73 &&
        !metrics.different,
      "连续回放计数不符"
    );
    check(
      metrics.counters.ack === count && !metrics.rejected && !metrics.duplicates,
      "撤帧计数不符"
    );
    const saved = restore(await record("fixture"));
    check(
      saved.strokes.length === count - first &&
        saved.strokes.every(
          (stroke, i) =>
            stroke.rows.length === groups[i].length &&
            stroke.rows.every((value, j) => value === groups[i][j])
        ),
      "换页前重读不符"
    );
    memory.push({
      ms: Math.round(elapsed()),
      kib: meter.memoryKiB,
      thermal: meter.thermal,
      strokes: count,
      ...(meter.pss && { pss: meter.pss, clockMs: meter.clockMs }),
    });
    await record(
      "progress",
      JSON.stringify({ nonce: request.nonce, ms: Math.round(elapsed()), count, meter, metrics })
    );
    check(!(platform === "ios" ? meter.thermal >= 2 : meter.thermal >= 3), "设备温控达到停止条件");
    last = count;
    return meter;
  }
  try {
    let current;
    do {
      if (count - first === groups.length) {
        first = count;
        editor.replace([]);
        editor.past = [];
        editor.color = (editor.color + 1) % 4;
        refresh();
        await native.update();
      }
      const start = performance.now();
      firstRequest ??= start;
      let sample;
      try {
        const rows = groups[count - first];
        sample =
          driver === "web"
            ? await timed(native, rows)
            : await native.submit(rows, { phase: "paced" });
        check(sample.points === rows.length / 4, "回放丢点");
      } catch (error) {
        if ((hiddenMs > 0 || error.message === "background") && restarts < 3) {
          const metrics = await native.report();
          if (
            metrics.accepted === count &&
            !metrics.active &&
            metrics.counters.background > restarts
          ) {
            restarts++;
            continue;
          }
        }
        throw error;
      }
      acks.push(sample.ackMs);
      page.push(sample.pageMs);
      filter.push(sample.filterUs);
      batch.push(sample.batches);
      latency.push(performance.now() - start);
      count++;
      if (count - first === groups.length || count === 1) current = await checkpoint();
    } while (elapsed() < seconds * 1000);
    if (last !== count) current = await checkpoint();
    const activeMs = Math.round(elapsed());
    const webFrames = stopWeb();
    const clock = [];
    // 校时留到短测结束，避免探针本身推迟冷启动后的首笔。
    if (startup) {
      for (let i = 0; i < 3; i++) {
        const before = performance.now();
        const { clockMs } = await surface("probe");
        check(Number.isFinite(clockMs), "首笔回放无法校时");
        clock.push([before, clockMs, performance.now()]);
      }
    }
    return {
      driver,
      requested: seconds,
      activeMs,
      ...(startup && { firstRequest, clock, pageGaps }),
      hiddenMs,
      restarts,
      count,
      points: count * 73,
      pages: Math.ceil(count / groups.length),
      watch,
      end: current,
      memory,
      webFrames,
      ackMs: distribution(acks),
      pageMs: distribution(page),
      filterUs: distribution(filter),
      batches: distribution(batch),
      strokeMs: distribution(latency),
    };
  } finally {
    document.removeEventListener("visibilitychange", visibility);
    stopWeb();
    await surface("unwatch");
  }
}

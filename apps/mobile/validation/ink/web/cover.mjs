import { painted, nextFrame, surface } from "./native.mjs";
import { grid } from "./load.mjs";
import { captureFrames, capturePulse, distribution, summarize } from "./stress.mjs";
import { PreviewFeed, renderingPressure } from "./preview.mjs";
import { view } from "../../../../../packages/ink/validation/paper.mjs";
import { steadyMotion } from "../../../../../packages/ink/validation/session.mjs";
import { trace } from "../../../../../packages/ink/validation/shared.mjs";

export function showCard(editor, visible) {
  editor.card = visible;
  document.getElementById("card").hidden = !visible || !!editor.page;
  document.getElementById("pin").setAttribute("aria-pressed", String(visible));
}

export async function cover({ editor, native, request, refresh, record, flush }) {
  const phase = request.step ?? "commit";
  showCard(editor, phase !== "open");
  editor.tool = "mono";
  editor.config.width = 18;
  editor.config.mode = 0;
  editor.color = 1;
  refresh();
  await painted();
  await native.update();
  const raw = [46, 250, -1, 0, 914, 250, -1, 30];
  if (phase === "hold") {
    await native.submit(raw, { phase: "begin" });
  } else if (phase !== "blank") {
    await native.submit(raw);
    await flush();
    if (editor.strokes.length !== 1 || (await record("fixture")) !== editor.save())
      throw Error("卡片下的笔迹丢失");
    const before = editor.save(),
      history = editor.past.length;
    native.backend = "web";
    await native.update();
    await painted();
    native.backend = "native";
    await native.update();
    if (before !== editor.save() || editor.past.length !== history)
      throw Error("切换呈现方式写入了页面");
  }
  await painted();
  return { phase, cover: native.layout.occlusion, epoch: native.epoch };
}

function alphaAtCenter(canvas, y) {
  const v = view(canvas);
  return canvas
    .getContext("2d")
    .getImageData(Math.floor(canvas.width / 2), Math.floor(v.ratio * (v.y + y * v.scale)), 1, 1)
    .data[3];
}

async function checkCancellation(editor, native) {
  const wait = async hasInk => {
    const start = performance.now();
    while (Boolean(alphaAtCenter(editor.canvas, 250)) !== hasInk) {
      if (performance.now() - start > 3000)
        throw Error(hasInk ? "荧光预览未出现" : "取消后仍有荧光");
      await nextFrame();
    }
  };
  if (alphaAtCenter(editor.canvas, 250)) throw Error("取消对照区并非空白");
  await native.submit([410, 250, -1, 0, 555, 250, -1, 55], { phase: "begin" });
  await wait(true);
  await native.submit([], { phase: "cancel" });
  await wait(false);
}

function slantedLine(y, retrace) {
  return trace(
    retrace ? 481 : 241,
    i => {
      const x = 80 + (i > 240 ? 480 - i : i) * (800 / 240);
      return [x, y + (x - 480) * 0.3];
    },
    240
  );
}

// 长测只保存每笔边界和长帧，避免持续保留轨迹与逐帧对象。
export async function latency(context) {
  const { request, queue, native, editor } = context;
  const seconds = request.duration ?? 0;
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > 3600) throw Error("回放时长越界");
  queue.fileBacked = native.releaseGeometry = request.lean === true;
  queue.preferClone = request.preferClone === true;
  native.packedInput = context.platform === "ios" && request.viewPreview === true;
  queue.incremental = request.incremental === true;
  queue.measure = native.timing = true;
  const run = {
    ...context,
    request: {
      ...request,
      measureOnly: true,
      dense: true,
      diagonal: true,
      pagePreview: true,
      tiled: true,
    },
  };
  const rounds = [];
  let completed = 0,
    packets = 0;
  const begin = performance.now();
  do {
    if (completed) {
      editor.reset(null);
      editor.replace([]);
    }
    const result = await round(run);
    const { work, previewMs, platform, pageFrames, start, clock, gaps } = result;
    if (request.returnToDraft && platform.thermal >= (context.platform === "ios" ? 2 : 3))
      throw Error("设备温控达到停止条件");
    const writes = queue.measurements.slice(-7);
    if (
      platform.interruptions ||
      !platform.enabled ||
      !Number.isFinite(start.clockMs) ||
      queue.saved !== (completed + 1) * (request.seed ? 8 : 7) ||
      writes.some((entry, i) => entry.append !== (queue.incremental && (request.seed || i > 0)))
    )
      throw Error("回放中断或传输路径不符");
    const strokes = native.trace.slice(-7).map((s, i) => ({ ...s, ...writes[i] }));
    rounds.push({
      elapsed: performance.now() - begin,
      transit: result.transit,
      delivery: result.delivery,
      totalPreviewMs: result.totalPreviewMs,
      prepared: request.seed ? queue.measurements.at(-8) : null,
      clock,
      saveClock: result.saveClock,
      pagePulse: result.pagePulse,
      gaps,
      work,
      previewMs,
      platform,
      pageFrames,
      strokes,
      memoryKiB: start.memoryKiB,
    });
    packets += result.delivery?.packets ?? 0;
    completed++;
    if (seconds) {
      // 主机每 30 秒收取一次，保留八轮以覆盖至少两次采集间隔。
      if (rounds.length > 8) rounds.shift();
      await context.record(
        "progress",
        JSON.stringify({ case: "latency", nonce: request.nonce, completed, rounds })
      );
    }
  } while (performance.now() - begin < seconds * 1000);
  return {
    incremental: queue.incremental,
    direct: native.layout.directPreview,
    seed: !!request.seed,
    freeze: editor.backdrop === "frozen",
    aligned: editor.backdrop === "aligned",
    completed,
    packets,
    pressure: request.pressure ?? "none",
    schedule: request.schedule === true,
    lean: queue.fileBacked,
    rounds,
    activeMs: performance.now() - begin,
  };
}

export async function handoff(context) {
  const { request, native, editor } = context;
  if (!request.repeat) return round(context);
  if (!request.measureOnly || !request.diagonal || !request.dense || request.repeat !== 4)
    throw Error("连续回放只用于密集长笔计时");
  const memory = [];
  let result;
  for (let i = 0; i < request.repeat; i++) {
    if (i) {
      editor.reset(null);
      editor.replace([]);
    }
    result = await round(context);
    packets += result.delivery?.packets ?? 0;
    if (result.platform.interruptions || native.errors.length || editor.tiles)
      throw Error("密集长笔回放中断");
    memory.push([result.start.memoryKiB, result.platform.memoryKiB]);
  }
  return { ...result, memory, packets };
}

async function round({ editor, native, request, refresh, flush, record, save }) {
  const frames = request.ackFrames ?? 2;
  if (frames === 1) native.beforeAck = nextFrame;
  else if (frames === 0) native.beforeAck = () => Promise.resolve();
  else if (frames !== 2) throw Error("不支持的撤帧对照");
  editor.backdrop = request.aligned ? "aligned" : request.freeze ? "frozen" : "grid";
  native.pagePreview = request.pagePreview === true;
  native.patchPreview = request.patchPreview === true;
  native.tiledPreview = request.tiled === true;
  native.directPreview = request.direct === true;
  if (native.timing || request.schedule) native.transit = [];
  native.previewTimes = [];
  const diagonal = request.diagonal === true;
  native.work = {
    points: 0,
    processed: 0,
    joins: 0,
    verified: 0,
    fillPoints: 0,
    flattened: 0,
    pixels: 0,
    peakPixels: 0,
    peakIdle: 0,
    reused: 0,
  };
  const size = request.dense ? 800 : 0;
  if (size) {
    editor.config.width = 4;
    const strokes = grid(size, 80);
    // 中央留白给逐帧取色，背景笔迹仍在荧光线下。
    for (const stroke of strokes) stroke.dx = stroke.rows[0] < 470 ? -24 : 24;
    editor.replace(strokes);
  }
  editor.tool = "high";
  editor.color = 5;
  editor.config = diagonal
    ? { ...editor.config, ...steadyMotion, width: 6 }
    : { ...editor.config, mode: 0, width: 12 };
  refresh();
  await native.update();
  await painted();
  if (document.visibilityState !== "visible") throw Error("应用不在前台");
  if (!native.timing)
    await record("progress", JSON.stringify({ nonce: request.nonce, case: "handoff" }));
  // 给模拟器录制器留出空纸基准帧，三组只改变接纳后等待的帧数。
  if (!request.measureOnly) for (let i = 0; i < 75; i++) await nextFrame();
  const rows = diagonal ? [150, 190, 230, 270, 310, 350] : [50, 130, 210, 290, 370, 450];
  if (request.seed && native.timing) {
    await save();
    await flush();
  }
  // 读取进程内存可能耗时数毫秒。用短往返单独校时，并为页面时钟取整留 1 ms。
  const calibrations = [];
  if (native.timing || request.schedule) {
    for (let i = 0; i < 3; i++) {
      const begin = performance.now();
      const { clockMs } = await surface("probe");
      if (!Number.isFinite(clockMs)) throw Error("原生时钟不可用");
      calibrations.push([begin, clockMs, performance.now()]);
    }
  }
  const saveClock = [];
  if (native.timing) {
    for (let i = 0; i < 3; i++) {
      const before = performance.now();
      const stamp = Number(await record("clock"));
      if (!Number.isFinite(stamp)) throw Error("保存时钟不可用");
      saveClock.push([before, stamp, performance.now()]);
    }
  }
  const beforeWatch = performance.now();
  const start = summarize(
    await surface("watch", { observe: request.observe === true, catchUp: request.catchUp === true })
  );
  const afterWatch = performance.now();
  const gaps = native.timing ? [] : undefined;
  const pressure =
    request.pressure === "render"
      ? renderingPressure(editor, request.sliced === true, request.readOften === true)
      : null;
  const lowerOffset =
    Math.max(start.clockMs - afterWatch, ...calibrations.map(([, t, b]) => t - b)) - 1;
  const feed =
    native.directPreview && (native.timing || request.schedule)
      ? new PreviewFeed(native, start.maxHz, lowerOffset, request, pressure?.render)
      : null;
  native.feed = feed;
  const stop = captureFrames(gaps);
  const stopPulse = request.observe ? capturePulse() : null;
  try {
    for (const y of [...rows, rows.at(-1)]) {
      const points = diagonal ? slantedLine(y, y === rows[0]) : trace(61, i => [180 + i * 10, y]);
      const before = native.stats.previewBatches ?? 0;
      const stroke = await native.submit(points, { phase: "paced" });
      if (feed && native.timing) feed.finishStroke(stroke.start, points);
      const actual = editor.strokes.at(-1).rows;
      if (points.length !== actual.length || !points.every((v, i) => v === actual[i]))
        throw Error("长笔原始采样丢失");
      if (native.pagePreview && (!(native.stats.previewBatches > before) || native.errors.length))
        throw Error("页面未收到本笔预览增量");
      await flush();
      for (let i = 0; i < 8; i++) await nextFrame();
    }
    await pressure?.drain();
    const pageFrames = stop();
    const pagePulse = stopPulse?.();
    const beforeEnd = performance.now();
    const platform = summarize(await surface("frames"));
    const afterEnd = performance.now();
    const clock =
      native.timing || request.schedule
        ? [
            ...calibrations,
            [beforeWatch, start.clockMs, afterWatch],
            [beforeEnd, platform.clockMs, afterEnd],
          ]
        : undefined;
    let transit, delivery;
    if (clock) {
      const [before, stamp, after] = clock.reduce((a, b) => (a[2] - a[0] < b[2] - b[0] ? a : b));
      const offset = stamp - (before + after) / 2;
      if (feed) {
        if (
          feed.completed.length !== feed.packets ||
          feed.issued.length ||
          feed.deferred.length ||
          feed.queue?.pending
        )
          throw Error("交付队列未排空");
        if (feed.onsets.some(({ first }) => !Number.isFinite(first.frame)))
          throw Error("缺少起笔后的显示回调");
        delivery = {
          packets: feed.packets,
          draws: feed.draws,
          peakQueuedPoints: feed.queue?.peak ?? 0,
          arrivalMs: distribution(feed.arrivals.map(v => v + offset)),
          startedMs: distribution(feed.started.map(v => v + offset)),
          completedMs: distribution(feed.completed.map(v => v + offset)),
          dueToSendMs: distribution(feed.dueToSend),
          firstSendMs: distribution(feed.onsets.map(({ first, due }) => first.sent - due)),
          firstDrawMs: distribution(feed.onsets.map(({ first, due }) => first.done - due + offset)),
          firstFrameMs: distribution(
            feed.onsets.map(({ first, due }) => first.frame - due + offset)
          ),
          dueToDrawMs: distribution(feed.dueToDraw.map(v => v + offset)),
          queueMs: distribution(feed.started.map((v, i) => v - feed.arrivals[i])),
          afterReleaseMs: distribution(feed.afterRelease),
          pressureMs: pressure ? distribution(pressure.activeMs) : null,
          redraw: pressure
            ? {
                ...pressure.verify(gaps),
                submitMs: distribution(pressure.slices.map(row => row.read - row.start)),
                readMs: distribution(pressure.slices.map(row => row.end - row.read)),
                activeMs: distribution(pressure.jobs.map(job => job.cost)),
                elapsedMs: distribution(pressure.jobs.map(job => job.elapsed)),
              }
            : null,
        };
      }
      transit = {
        ...distribution(native.transit.map(dt => dt + offset)),
        uncertainty: (after - before) / 2 + 1,
      };
    }
    native.feed = null;
    const samples = native.previewTimes;
    native.previewTimes = null;
    const previewMs = distribution(samples);
    const work = { ...native.work, canvasPixels: editor.canvas.width * editor.canvas.height };
    native.work = null;
    if (
      native.tiledPreview &&
      (!work.points ||
        work.points !== work.verified ||
        work.points + work.joins !== work.processed ||
        editor.tiles ||
        work.peakPixels > work.canvasPixels)
    )
      throw Error("增量预览未释放或工作量异常");
    const visible = rows.map(y => alphaAtCenter(editor.canvas, y));
    if (native.pagePreview) await checkCancellation(editor, native);
    await painted();
    if (
      visible
        .slice(0, -1)
        .some((v, i) => !v || v >= visible.at(-1) || alphaAtCenter(editor.canvas, rows[i]) !== v)
    )
      throw Error("荧光落定或取消后层次不符");
    if (editor.strokes.length !== size + 7 || editor.save() !== (await record("fixture")))
      throw Error("交接回放未保存指定的七笔");
    if (diagonal) {
      const expected = editor.save();
      editor.history(false);
      refresh();
      if (alphaAtCenter(editor.canvas, rows.at(-1)) >= visible.at(-1))
        throw Error("撤销没有去掉第二层");
      editor.history(true);
      refresh();
      if (
        editor.save() !== expected ||
        alphaAtCenter(editor.canvas, rows.at(-1)) !== visible.at(-1)
      )
        throw Error("重做没有还原荧光");
    }
    return {
      rows,
      diagonal,
      tiled: native.tiledPreview,
      work,
      start,
      repeated: rows.at(-1),
      ackFrames: frames,
      pagePreview: native.pagePreview,
      patchPreview: native.patchPreview,
      size,
      measureOnly: request.measureOnly === true,
      pageFrames,
      pagePulse,
      saveClock,
      clock,
      gaps,
      transit,
      delivery,
      direct: native.layout.directPreview,
      aligned: editor.backdrop === "aligned",
      platform,
      previewMs,
      totalPreviewMs: +samples.reduce((sum, time) => sum + time, 0).toFixed(3),
      smallestNonzeroMs: samples.some(v => v > 0)
        ? +Math.min(...samples.filter(v => v > 0)).toFixed(3)
        : null,
      visible,
      ackMs: distribution(native.trace.slice(-7).map(v => v.ackMs)),
    };
  } finally {
    native.feed = null;
    feed?.reset();
    pressure?.remove();
    stopPulse?.();
    stop();
    await surface("unwatch");
  }
}

// 用同一块画布上的像素检查接缝与回滚，避免把 PDF 底图或录制压缩当成墨迹。
export async function viewport({ editor, native, refresh, flush, book, record, request }) {
  if (request.aligned) editor.backdrop = "aligned";
  const { canvas } = editor;
  native.pagePreview = native.tiledPreview = true;
  const pixels = () =>
    new Uint32Array(
      canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data.buffer
    );
  const unchanged = before => {
    const now = pixels();
    if (before.length !== now.length || now.some((v, i) => v !== before[i]))
      throw Error("取消后背景像素发生变化");
  };
  async function cross() {
    editor.config = { ...editor.config, width: 6, mode: 0 };
    editor.tool = "mono";
    editor.color = 2;
    refresh();
    await native.submit([480, 100, -1, 0, 480, 400, -1, 23]);
    await flush();
    editor.tool = "high";
    editor.color = 5;
    refresh();
    await native.update();
    return pixels();
  }
  async function send(rows, phase) {
    const count = native.stats.previewBatches ?? 0;
    await native.submit(rows, { phase });
    const start = performance.now();
    while (!(native.stats.previewBatches > count)) {
      if (native.errors.length || performance.now() - start > 3000)
        throw Error(native.errors.at(-1) ?? "中间帧未出现");
      await nextFrame();
    }
  }
  const checkLine = () => {
    const { x, y, ratio, scale } = view(canvas);
    const at = n => Math.floor((x + n * scale) * ratio);
    const left = at(100);
    const rgba = canvas
      .getContext("2d")
      .getImageData(left, Math.floor((y + 250 * scale) * ratio), at(860) - left, 1).data;
    for (let i = 0; i < rgba.length; i += 4) {
      const position = left + i / 4;
      if (position >= at(475) && position <= at(485)) continue;
      if (Math.abs(rgba[i + 3] - 255 * 0.43) > 2) throw Error("中段有缺口或自叠色 " + position);
    }
    if (alphaAtCenter(canvas, 250) !== 255) throw Error("下层笔画被擦除");
    return rgba.length / 4;
  };
  async function retrace() {
    await send([80, 250, -1, 0, 300, 250, -1, 20], "begin");
    refresh();
    await send([624, 250, -1, 50, 880, 250, -1, 70], "more");
    checkLine();
    await send([80, 250, -1, 140], "more");
    return checkLine();
  }
  const board = await cross();
  const boardDraft = await record("fixture");
  const span = await retrace();
  await native.submit([], { phase: "cancel" });
  await painted();
  unchanged(board);
  await retrace();
  await book.open(1, true);
  if (pixels().some(Boolean)) throw Error("翻页后白板暂画残留");
  const page = await cross();
  const packet = await record("fixture1");
  await retrace();
  await book.transform(1, 1.5, 20, -10);
  if (alphaAtCenter(canvas, 250) !== 255) throw Error("旋转后页面原笔丢失");
  const rotated = pixels();
  const rotatedSpan = await retrace();
  await native.submit([], { phase: "cancel" });
  await painted();
  unchanged(rotated);
  await retrace();
  await book.open(2, true);
  if (pixels().some(Boolean)) throw Error("第二页有旧预览");
  await book.open(1);
  unchanged(page);
  await book.open(0);
  unchanged(board);
  await painted();
  const { pending } = await surface("metrics");
  if (
    !packet ||
    !boardDraft ||
    (await record("fixture1")) !== packet ||
    (await record("fixture")) !== boardDraft ||
    pending ||
    editor.tiles ||
    native.preview ||
    native.errors.length ||
    native.stats.accepted !== 2
  )
    throw Error("切换视口覆盖了旧笔或有未结笔迹");
  return { span, rotatedSpan, boardBytes: boardDraft.length, pageBytes: packet.length };
}

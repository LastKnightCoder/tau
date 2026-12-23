import * as Y from "yjs";
import { packSheet } from "../../../../packages/ink/validation/transfer.mjs";
import { StrokeIds } from "../../../../packages/ink/validation/document.mjs";
import { trace } from "../../../../packages/ink/validation/shared.mjs";
import { createExchangeCodec } from "../../../../packages/ink/validation/codec.mjs";
import { ink, packet, type, previewPath } from "./geometry.mjs";

const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));

function denseCommands(binding, client, count, pack) {
  const target = binding.options.catalog.current(type).id;
  return Array.from({ length: count }, (_, i) => {
    const rows = trace(73, j => [
      j * (0.29 + (i % 7) * 0.005),
      4 * Math.sin(j * (0.08 + (i % 11) * 0.003)),
      0.5 + 0.4 * Math.sin(j / 23 + i * 0.1),
    ]);
    const shape = ink(rows, "笔", "pen", i % 5, 3);
    return {
      type: "create",
      id: crypto.randomUUID(),
      contractId: target,
      parent: { kind: "page", id: client.pageId },
      data: { ink: pack(shape.stroke) },
      geometry: {
        x: 100 + (i % 32) * 32 + shape.left,
        y: 110 + Math.floor(i / 32) * 19 + shape.top,
        width: shape.width,
        height: shape.height,
        rotation: 0,
      },
    };
  });
}

// 容量探针只运行在白板自身的隔离候选上，不把数千笔试装写入正式视图或历史。
export function capacity({ binding, client }) {
  const entry = binding.options.catalog.current(type);
  const ids = new StrokeIds();
  const codec = createExchangeCodec(Uint8Array.from(atob(__INK_WASM__), c => c.charCodeAt(0)));
  const legacy = stroke => packSheet(codec, ids, [stroke], stroke.brush, "board", null);
  const results = [];
  for (const [pack, counts] of [
    [legacy, [3100, 3300]],
    [packet, [4600, 4800]],
  ]) {
    const commands = denseCommands(binding, client, counts.at(-1), pack);
    for (const count of counts) {
      const result = { codec: pack === legacy ? "sheet" : "stroke", count };
      try {
        client.model.preflight(candidate => {
          candidate.submitChunks(commands.slice(0, count), null, [entry.prepared]);
          result.bytes = Y.encodeStateAsUpdate(candidate.doc).byteLength;
        });
      } catch (error) {
        if (error.metric !== "documentBytes") throw error;
        result.rejectedBytes = error.actual;
      }
      results.push(result);
    }
  }
  return results;
}

// 整页样本只用来铺底，后续追加由真实鼠标手势驱动。
export async function prepareDense({ binding, client }, count) {
  const { doc } = client.model;
  const initial = Y.encodeStateAsUpdate(doc).byteLength;
  const start = performance.now();
  const commands = denseCommands(binding, client, count, packet);
  const ready = performance.now();
  if (count) binding.submit(commands, crypto.randomUUID());
  const submitted = performance.now();
  await nextFrame();
  await nextFrame();
  const displayed = performance.now();
  await client.flush();
  const bytes = Y.encodeStateAsUpdate(doc).byteLength - initial;
  const nodes = [...document.querySelectorAll("[data-ink-id] path")];
  const result = {
    count,
    bytes,
    encodeMs: ready - start,
    submitMs: submitted - ready,
    displayMs: displayed - submitted,
    visible: nodes.length,
    svgChars: nodes.reduce((sum, node) => sum + node.getAttribute("d").length, 0),
  };
  const frames = [],
    commits = [];
  let last, raf, down;
  const frame = now => {
    if (last) frames.push(now - last);
    last = now;
    raf = requestAnimationFrame(frame);
  };
  const mark = () => {
    down = performance.now();
  };
  const updates = [];
  const committed = (delta, origin, doc, t) => {
    if (!t.local) return;
    updates.push(delta.byteLength);
    if (down) {
      commits.push(performance.now() - down);
      down = undefined;
    }
  };
  doc.on("update", committed);
  window.addEventListener("pointerup", mark, true);
  frame(await nextFrame());
  return async () => {
    await client.flush();
    await nextFrame();
    await nextFrame();
    cancelAnimationFrame(raf);
    doc.off("update", committed);
    window.removeEventListener("pointerup", mark, true);
    frames.sort((a, b) => a - b);
    const pct = p => frames[Math.ceil(p * frames.length) - 1];
    return {
      ...result,
      commits,
      updates,
      frames: frames.length,
      p50: pct(0.5),
      p95: pct(0.95),
      p99: pct(0.99),
      max: frames.at(-1),
      slow: frames.filter(t => t >= 49.9).length,
    };
  };
}

export function seedTargets({ binding, client }) {
  const contractId = binding.options.catalog.current(type).id;
  const commands = Array.from({ length: 280 }, (_, i) => {
    const shape = ink([0, 0, 0.6, 0, 0, 50, 0.8, 150], "笔", "pen", i % 5, 3);
    return {
      type: "create",
      id: crypto.randomUUID(),
      contractId,
      parent: { kind: "page", id: client.pageId },
      data: { ink: packet(shape.stroke) },
      geometry: {
        x: 220 + i * 2 + shape.left,
        y: 490 + shape.top,
        width: shape.width,
        height: shape.height,
        rotation: 0,
      },
    };
  });
  binding.submit(commands, crypto.randomUUID());
}

// 只比较事件分批对最终轮廓的影响，不把特定画法写死。
export function comparePreview(rows) {
  const durations = [];
  for (const tool of ["pen", "mono", "high"]) {
    const append = previewPath(tool, 3, 5);
    const batch = tool === "pen" ? rows : rows.slice(0, 1024);
    const raw = [];
    for (let i = 0; i < batch.length;) {
      const end = Math.min(i + (i < 28 ? 4 : 96), batch.length);
      raw.push(...batch.slice(i, end));
      const start = performance.now();
      const preview = append.update(raw);
      durations.push(performance.now() - start);
      if (i < 28 || end === batch.length) {
        const full = ink(raw, "笔", tool, 3, 5);
        const [left, top, right, bottom] = preview.bounds;
        if (
          left !== full.left ||
          top !== full.top ||
          right - left !== full.width ||
          bottom - top !== full.height
        )
          throw Error("增量预览与落笔的边界不一致 " + tool + " " + end / 4);
        if (preview.parts.join("") !== full.path)
          throw Error("分批预览与整笔轮廓不一致 " + tool + " " + end / 4);
      }
      i = end;
    }
    append.close();
  }
  return { batches: durations.length, max: Math.max(...durations) };
}

import { StrokeIds } from "../../../../packages/ink/validation/document.mjs";
import { packSheet, unpackSheet } from "../../../../packages/ink/validation/transfer.mjs";

const ids = new StrokeIds();
const prefix = "ib1:";
// 短键及 patch 外壳的余量。只接纳本实验写出的分片长度和连续编号。
const partSize = kib => kib * 1024 - 64;

export function packOriginal(filter, stroke, legacy = false) {
  if (legacy) return packSheet(filter, ids, [stroke], stroke.brush, "board", null);
  return prefix + filter.board(JSON.stringify(ids.encode(stroke)), true);
}

export function openOriginal(filter, body) {
  if (body.startsWith(prefix)) {
    const pen = JSON.parse(filter.board(body.slice(prefix.length), false));
    return ids.restore({ strokes: [pen] }).strokes[0];
  }
  // M3-A 的整页交换包保持只读兼容，编辑切口时原笔不重编码。
  const sheet = unpackSheet(filter, body);
  const [pen] = sheet.document.strokes;
  if (
    sheet.page !== "board" ||
    sheet.base !== null ||
    sheet.document.strokes.length !== 1 ||
    pen.dx ||
    pen.dy ||
    pen.cuts.length
  )
    throw Error("原笔必须独立于位移和切口");
  return ids.restore(sheet.document).strokes[0];
}

// 独立标量键让大笔一次提交，切口和位移无需重写原笔。
export function splitOriginal(body, kib) {
  if (kib !== 32 && kib !== 48) throw Error("分片档位无效");
  const limit = partSize(kib);
  const parts = [];
  for (let offset = 0; offset < body.length; offset += limit)
    parts.push(body.slice(offset, offset + limit));
  return parts;
}

export function joinOriginal(data) {
  if (typeof data.ink !== "string" || !data.ink || data.ink.length > 65536) throw Error("原笔无效");
  const keys = Object.keys(data).filter(key => key.startsWith("part-"));
  if (!keys.length) return data.ink;
  if (!data.ink.startsWith(prefix) || ![partSize(32), partSize(48)].includes(data.ink.length))
    throw Error("不支持的原笔分片");
  return (
    data.ink +
    keys
      .map((_, i) => {
        const value = data["part-" + i];
        if (
          typeof value !== "string" ||
          !value.length ||
          value.length > data.ink.length ||
          (i < keys.length - 1 && value.length !== data.ink.length)
        )
          throw Error("原笔分片不完整");
        return value;
      })
      .join("")
  );
}

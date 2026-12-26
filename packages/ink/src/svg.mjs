import { outline, strokeBounds } from "./geometry.mjs";

// 在位移较大的轴上单调前进。其余坐标与半径的线性插值的误差按显示像素约束。
// 保存可行斜率区间，方向或压力超出区间时保留上一点。换批只需两个端点和四个界限。
export function detailLevel(zoom, ratio = globalThis.devicePixelRatio ?? 1) {
  return 2 ** Math.ceil(Math.log2(Math.max(1, zoom * ratio)));
}

class ContourReducer {
  constructor(level) {
    this.tolerance = 1 / (32 * level);
  }
  x = 0;
  y = 0;
  diameter = 0;
  endX = 0;
  endY = 0;
  endDiameter = 0;
  vertical = false;
  direction = 1;
  distance = 0;
  low = 0;
  high = 0;
  thin = 0;
  thick = 0;
  started = false;

  append(
    rows,
    start = 0,
    limit = rows.length,
    finish = true,
    out = new Float32Array(limit - start + 8)
  ) {
    const tolerance = this.tolerance;
    let used = 0;
    if (!this.started) {
      this.started = true;
      this.x = rows[start];
      this.y = rows[start + 1];
      this.diameter = rows[start + 2];
      start += 4;
    }
    out[used++] = this.x;
    out[used++] = this.y;
    out[used++] = this.diameter;
    used++;
    for (let i = start; i < limit; i += 4) {
      const x = rows[i],
        y = rows[i + 1],
        diameter = rows[i + 2];
      if (this.distance) {
        const d = this.direction * (this.vertical ? y - this.y : x - this.x);
        const lateral = this.vertical ? x - this.x : y - this.y;
        const radius = (diameter - this.diameter) * 0.5;
        if (
          d > this.distance &&
          lateral >= this.low * d &&
          lateral <= this.high * d &&
          radius >= this.thin * d &&
          radius <= this.thick * d
        ) {
          this.distance = d;
          this.low = Math.max(this.low, (lateral - tolerance) / d);
          this.high = Math.min(this.high, (lateral + tolerance) / d);
          this.thin = Math.max(this.thin, (radius - tolerance) / d);
          this.thick = Math.min(this.thick, (radius + tolerance) / d);
          this.endX = x;
          this.endY = y;
          this.endDiameter = diameter;
          continue;
        }
        out[used++] = this.x = this.endX;
        out[used++] = this.y = this.endY;
        out[used++] = this.diameter = this.endDiameter;
        used++;
      }
      const dx = x - this.x,
        dy = y - this.y;
      this.vertical = Math.abs(dy) > Math.abs(dx);
      const axis = this.vertical ? dy : dx;
      const d = (this.distance = Math.abs(axis));
      if (!d) {
        out[used++] = this.x = x;
        out[used++] = this.y = y;
        out[used++] = this.diameter = diameter;
        used++;
        continue;
      }
      this.direction = Math.sign(axis);
      const lateral = this.vertical ? dx : dy;
      this.low = (lateral - tolerance) / d;
      this.high = (lateral + tolerance) / d;
      this.thin = ((diameter - this.diameter) * 0.5 - tolerance) / d;
      this.thick = ((diameter - this.diameter) * 0.5 + tolerance) / d;
      this.endX = x;
      this.endY = y;
      this.endDiameter = diameter;
    }
    if (finish && this.distance) {
      out[used++] = this.endX;
      out[used++] = this.endY;
      out[used++] = this.endDiameter;
      used++;
    }
    return out.subarray(0, used);
  }
}

// 仅压缩 SVG 显示坐标，命中、文档与轮廓仍用原始浮点。
const units = 1024;
export const svgScale = 1 / units;
const unit = value => Math.round(value * units);
// 直接写入有界的 ASCII 缓冲，避免挂载时逐笔展开成千上万个临时字符串。
// outline 同步消费数值点列，不会把缓冲交给画布、预览或下一帧。
const pathBytes = new Uint8Array(16384);
const decodePath = new TextDecoder();

function pathData(rows, start = 0, end = rows.length) {
  let data = "",
    size = 0;
  function flush() {
    data += decodePath.decode(pathBytes.subarray(0, size));
    size = 0;
  }
  function text(value) {
    for (let i = 0; i < value.length; i++) pathBytes[size++] = value.charCodeAt(i);
  }
  function integer(value) {
    if (value < 0) {
      pathBytes[size++] = 45;
      value = -value;
    }
    // 大坐标保留 JS 原有的指数表示，不经 32 位整数转换。
    if (!(value < 10000000)) return text(String(value));
    // 取余前就把范围已确认的坐标转为整数，包括四舍五入产生的负零。
    value |= 0;
    if (value < 1000) size += value < 10 ? 1 : value < 100 ? 2 : 3;
    else if (value < 100000) size += value < 10000 ? 4 : 5;
    else size += value < 1000000 ? 6 : 7;
    let pos = size;
    do {
      pathBytes[--pos] = 48 + (value % 10);
      value = (value / 10) | 0;
    } while (value);
  }
  function pair(command, x, y) {
    // 一个完整圆含一对坐标和两段弧，连同指数表示的数值始终小于 256 字节。
    if (size > pathBytes.length - 256) flush();
    pathBytes[size++] = command.charCodeAt(0);
    integer(unit(x));
    pathBytes[size++] = 32;
    integer(unit(y));
  }
  function halfCircle(radius, dx) {
    pathBytes[size++] = 97;
    integer(radius);
    pathBytes[size++] = 32;
    integer(radius);
    // SVG 相对半圆弧的旋转角、大弧标记和方向。
    for (const flag of [0, 1, 1]) {
      pathBytes[size++] = 32;
      pathBytes[size++] = 48 + flag;
    }
    pathBytes[size++] = 32;
    integer(dx);
    pathBytes[size++] = 32;
    pathBytes[size++] = 48;
  }
  outline(
    rows,
    end,
    {
      moveTo(x, y) {
        pair("M", x, y);
      },
      lineTo(x, y) {
        pair(" ", x, y);
      },
      arc(x, y, r) {
        const radius = Math.max(1, unit(r));
        halfCircle(radius, -2 * radius);
        halfCircle(radius, 2 * radius);
      },
      closePath() {
        pathBytes[size++] = 90;
      },
    },
    start
  );
  flush();
  return data;
}

export function svgPath(rows, level) {
  return pathData(new ContourReducer(level).append(rows));
}

export function createSvgPreview(engine, tool, brush, level) {
  let scratch = new Float32Array(256),
    tail = "",
    building = "";
  const frozen = [];
  const fixedBounds = strokeBounds([]);
  let bounds = fixedBounds;
  const stablePath = new ContourReducer(level);
  const transient = new ContourReducer(level);
  const session = engine.beginStroke(tool, brush);
  return {
    close: session.close,
    update(raw) {
      const delta = session.append(raw);
      if (delta) {
        const { rows, stable, start: offset } = delta;
        if (scratch.length < rows.length + 8) scratch = new Float32Array(rows.length + 8);
        strokeBounds(rows, fixedBounds, offset, stable);
        bounds = strokeBounds(rows, fixedBounds.slice(), stable);
        if (stable)
          building += pathData(stablePath.append(rows, offset, stable, false, scratch), offset);
        if (building.length >= 4096) {
          frozen.push(building);
          building = "";
        }
        Object.assign(transient, stablePath);
        tail = pathData(transient.append(rows, stable, rows.length, true, scratch), stable ? 4 : 0);
      }
      return {
        level,
        bounds,
        parts: [...frozen, building + tail],
      };
    },
  };
}

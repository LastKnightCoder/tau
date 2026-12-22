// 在位移较大的轴上单调前进。其余坐标与半径的线性插值的误差按显示像素约束。
// 保存可行斜率区间，方向或压力超出区间时保留上一点。换批只需两个端点和四个界限。
export function detailLevel(zoom, ratio = window.devicePixelRatio) {
  return 2 ** Math.ceil(Math.log2(Math.max(1, zoom * ratio)));
}

export class ContourReducer {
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

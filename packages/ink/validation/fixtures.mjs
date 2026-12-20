import { trace } from "./shared.mjs";

export const palette = [
  ["可可", "ink"],
  ["陶土", "accent"],
  ["松绿", "sage"],
  ["雾蓝", "ocean"],
  ["玫瑰", "rose"],
  ["金黄", "ochre"],
];

// 末两段间隔不同，转向后需要迅速收回，但不能强行吸附尾点。
export function diamond(x = 0, y = 0) {
  const points = new Float32Array([
    0, 0, -1, 0, 2, 2, -1, 6, 6, 6, -1, 17, 9, 9, -1, 23, 12, 12, -1, 33, 16, 8, -1, 46, 20, 4, -1,
    57, 24, 0, -1, 65, 17, -7, -1, 85, 12, -12, -1, 100, 5, -5, -1, 122, 0, 0, -1, 140,
  ]);
  for (let i = 0; i < points.length; i += 4) {
    points[i] += x;
    points[i + 1] += y;
  }
  return points;
}

// 轻压起落的手写零和开口弧。沿同一条轮廓书写，开口组提前抬笔。
export function lightZero(x, y, closed, hz, duration, direction = 1) {
  const steps = Math.round((hz * duration) / 1000);
  return trace(
    steps + 1,
    i => {
      const t = i / steps;
      const angle = (closed ? 2 : 1.73) * Math.PI * (t + 0.08 * Math.sin(2 * Math.PI * t));
      const side = Math.sin(angle);
      const h = Math.cos(angle);
      return [
        x + direction * (8.5 * side * (1 - 0.18 * h) + 2 * h),
        y - 12 * h,
        0.15 + 0.58 * Math.sin(Math.PI * t) * (1 - 0.25 * side),
      ];
    },
    (steps * 1000) / duration
  );
}

// 手绘控制点只用于生成可重复的合成样本，滤波和压力计算仍走公共入口。
function pen(d, color = 0, scale = 1, tool = "pen") {
  const commands = d.split(" ").map(Number);
  const rows = [];
  let x = commands[0],
    y = commands[1],
    time = 0,
    lastPressure = 0.12;
  rows.push(x, y, lastPressure, time);
  for (let i = 2; i < commands.length; i += 6) {
    const [a, b, c, e, u, v] = commands.slice(i, i + 6);
    const steps = Math.max(
      8,
      Math.ceil(
        (Math.hypot(a - x, b - y) + Math.hypot(c - a, e - b) + Math.hypot(u - c, v - e)) / 4
      )
    );
    const fromX = x,
      fromY = y;
    for (let j = 1; j <= steps; j++) {
      const t = j / steps,
        s = 1 - t;
      const px = s ** 3 * fromX + 3 * s * s * t * a + 3 * s * t * t * c + t ** 3 * u;
      const py = s ** 3 * fromY + 3 * s * s * t * b + 3 * s * t * t * e + t ** 3 * v;
      const slope = (py - y) / Math.max(0.01, Math.hypot(px - x, py - y));
      const p = Math.max(0.04, Math.min(1, 0.46 + 0.52 * slope + 0.13 * Math.sin(time / 90)));
      lastPressure += (p - lastPressure) * 0.25;
      time += 4;
      const taper = i + 6 === commands.length ? Math.min(1, (steps - j) * 0.1 + 0.05) : 1;
      rows.push(px, py, tool === "pen" ? lastPressure * taper : -1, time);
      x = px;
      y = py;
    }
  }
  return makeStroke(rows, tool, color, scale);
}

export function makeStroke(rows, tool, color, scale = 1, source = "合成") {
  return { rows: new Float32Array(rows), tool, color, scale, source, dx: 0, dy: 0, cuts: [] };
}

export function preset(id) {
  switch (id) {
    case "script":
      return [
        pen("201 180 94 209 155 92 324 89 439 86 605 142 697 62 694 104 623 140 548 139", 0, 1.1),
        pen("461 83 450 105 343 298 295 350 185 470 194 344 377 322", 0, 1.55),
        pen(
          "530 243 558 170 444 193 397 286 357 371 475 307 548 202 492 286 448 397 631 223",
          0,
          1.2
        ),
        pen("630 213 558 339 548 383 708 206 656 276 585 410 816 219", 0, 1.35),
        pen("261 408 389 359 640 360 761 365 800 367 813 373 799 380", 1, 0.86),
      ];
    case "formula":
      return [
        pen(
          "168 220 190 149 219 147 216 190 210 247 153 316 155 370 156 412 203 397 211 356",
          0,
          0.9
        ),
        pen("131 238 165 230 219 229 253 218", 0, 0.8),
        pen("291 143 217 216 213 298 259 343"),
        pen("292 228 325 180 324 333 378 273", 0, 0.8),
        pen("370 200 368 196 308 273 282 302", 0, 0.8),
        pen("395 158 436 210 428 268 370 345"),
        pen("487 217 522 212 550 211 578 210", 1, 0.8),
        pen("477 258 516 254 545 250 565 250", 1, 0.8),
        pen("638 228 671 174 677 336 746 279", 0, 0.9),
        pen("742 205 700 232 690 270 630 307", 0, 0.9),
        pen("739 138 756 85 833 106 751 171 734 184 748 181 809 172", 0, 0.62),
      ];
    case "angle":
      return [
        makeStroke(
          trace(420, i => [
            93 + i * 1.85,
            125 + Math.sin(i * 1.7) * 5 + Math.sin(i * 2.4) * 3,
            0.2 + (0.65 * i) / 420,
          ]),
          "pen",
          0
        ),
        makeStroke(
          trace(241, i => [
            96 + 3.2 * i,
            i % 80 < 40 ? 372 - 3.6 * (i % 80) : 228 + 3.6 * (i % 40),
            0.6,
          ]),
          "pen",
          1
        ),
      ];
    case "mark":
      return [
        pen("125 158 347 120 488 170 809 139 906 137 555 148 274 177", 5, 1.15, "high"),
        pen("125 335 347 297 488 347 809 316", 5, 1.15, "high"),
        pen("785 367 602 351 557 290 305 302", 5, 1.15, "high"),
        pen("162 237 257 59 355 417 444 199 492 76 606 369 806 201", 0, 0.86),
      ];
    case "cut":
      return [
        makeStroke(
          trace(101, i => [120 + 6 * i, 190]),
          "mono",
          0,
          12 / 9.5
        ),
      ];
    default:
      return [];
  }
}

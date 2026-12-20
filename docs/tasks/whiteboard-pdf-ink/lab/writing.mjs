import { naturalWriting } from "../../../../packages/ink/validation/fixtures.mjs";
import { outline, composite } from "../../../../packages/ink/validation/paper.mjs";
import {
  defaults,
  directionalMotion,
  naturalPen,
  smoothOutline,
} from "../../../../packages/ink/validation/session.mjs";
import { createFilter } from "../../../../packages/ink/validation/shared.mjs";

const get = id => document.getElementById(id);
const filter = createFilter(Uint8Array.from(atob(get("wasm").textContent), c => c.charCodeAt(0)));
const marks = naturalWriting();
const colors = ["#382f29", "#b44826", "#28745f", "#396595"];
const areas = [
  [93, 31, 110],
  [312, 2, 133],
  [444, -11, 123],
  [733, -7, 170],
  [855, -2, 128],
];
const enabled = id => get(id).getAttribute("aria-pressed") === "true";

const source = document.createElement("canvas");

function draw(id, brush, [x, y, width], ratio) {
  const canvas = get(id);
  // 按实际显示像素做整数倍采样，逐次二合一，避免浏览器对任意比例的画面抽样。
  canvas.width = Math.max(
    1,
    Math.round(canvas.getBoundingClientRect().width * Math.min(devicePixelRatio, 3))
  );
  canvas.height = Math.max(1, Math.round(canvas.width * ratio));
  const factor = canvas.width <= 1120 ? 4 : 2;
  source.width = canvas.width * factor;
  source.height = canvas.height * factor;
  const ctx = source.getContext("2d");
  ctx.translate(source.width / 2, source.height / 2);
  ctx.scale(source.width / width, source.width / width);
  ctx.translate(-x, -y);
  for (const mark of marks) {
    const rows = filter(mark.rows, { ...defaults, ...brush, width: mark.width });
    ctx.fillStyle = colors[mark.color];
    ctx.fill(outline(brush.mode === smoothOutline.mode ? filter.envelope(rows) : rows));
  }
  composite(canvas.getContext("2d"), source, [0, 0, canvas.width, canvas.height], factor);
}

function display() {
  const trial = {
    ...directionalMotion,
    mode: enabled("outline")
      ? smoothOutline.mode
      : enabled("smooth")
        ? naturalPen.mode
        : directionalMotion.mode,
    curve: enabled("pressure") ? naturalPen.curve : 1,
  };
  get("current").textContent = [
    enabled("smooth") ? "位置平滑" : "基础轨迹",
    enabled("pressure") ? "压感与笔锋" : "线性压感",
    enabled("outline") ? "轮廓细化" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const area = areas[get("detail").selectedIndex];
  draw("before", naturalPen, [475, 0, 940], 0.14);
  draw("after", trial, [475, 0, 940], 0.14);
  draw("left", naturalPen, area, 0.39);
  draw("right", trial, area, 0.39);
}
for (const id of ["smooth", "pressure", "outline"])
  get(id).onclick = () => {
    get(id).setAttribute("aria-pressed", String(!enabled(id)));
    if (id === "outline" && enabled("outline")) get("smooth").setAttribute("aria-pressed", "true");
    if (id === "smooth" && !enabled("smooth")) get("outline").setAttribute("aria-pressed", "false");
    display();
  };
get("detail").onchange = display;
let frame;
window.addEventListener("resize", () => {
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(display);
});
display();

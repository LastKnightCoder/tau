import { naturalWriting } from "../../../../packages/ink/validation/fixtures.mjs";
import { outline } from "../../../../packages/ink/validation/paper.mjs";
import {
  defaults,
  directionalMotion,
  naturalPen,
} from "../../../../packages/ink/validation/session.mjs";
import { createFilter } from "../../../../packages/ink/validation/shared.mjs";

const get = id => document.getElementById(id);
const filter = createFilter(Uint8Array.from(atob(get("wasm").textContent), c => c.charCodeAt(0)));
const marks = naturalWriting();
const colors = ["#382f29", "#b44826", "#28745f", "#396595"];
const areas = [
  [93, 31, 110],
  [312, 3, 103],
  [444, -11, 123],
  [733, -7, 124],
  [855, -2, 128],
];
const enabled = id => get(id).getAttribute("aria-pressed") === "true";

function draw(id, brush, [x, y, width], ratio) {
  const canvas = get(id);
  canvas.width = 2048;
  canvas.height = Math.round(canvas.width * ratio);
  const ctx = canvas.getContext("2d");
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.scale(canvas.width / width, canvas.width / width);
  ctx.translate(-x, -y);
  for (const mark of marks) {
    const rows = filter(mark.rows, { ...defaults, ...brush, width: mark.width });
    ctx.fillStyle = colors[mark.color];
    ctx.fill(outline(rows));
  }
}

function display() {
  const trial = {
    ...directionalMotion,
    mode: enabled("smooth") ? naturalPen.mode : directionalMotion.mode,
    curve: enabled("pressure") ? naturalPen.curve : 1,
  };
  get("current").textContent =
    `模式 ${trial.mode} · ${trial.curve === 1 ? "线性压感" : "平滑压感与收锋"}`;
  const area = areas[get("detail").selectedIndex];
  draw("before", directionalMotion, [475, 0, 940], 0.14);
  draw("after", trial, [475, 0, 940], 0.14);
  draw("left", directionalMotion, area, 0.39);
  draw("right", trial, area, 0.39);
}
for (const id of ["smooth", "pressure"])
  get(id).onclick = () => {
    get(id).setAttribute("aria-pressed", String(!enabled(id)));
    display();
  };
get("detail").onchange = display;
display();

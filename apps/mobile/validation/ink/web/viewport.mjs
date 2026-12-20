import { view } from "../../../../../packages/ink/validation/paper.mjs";

// 页面和原生预览共享同一个可见矩形。内容的 (0,0) 始终在裁切框左上角，单位为 PDF 点。
export function projection(editor) {
  const { canvas, page } = editor;
  const box = canvas.getBoundingClientRect();
  const { scale, x, y } = view(canvas);
  if (!page) {
    return {
      box,
      cos: 1,
      sin: 0,
      turn: 0,
      unit: 1 / scale,
      originX: -x / scale,
      originY: -y / scale,
    };
  }
  const sheet = canvas.parentElement.parentElement.getBoundingClientRect();
  const left = Math.max(box.left, sheet.left);
  const top = Math.max(box.top, sheet.top);
  const width = Math.min(box.right, sheet.right) - left;
  const height = Math.min(box.bottom, sheet.bottom) - top;
  const { turn } = page;
  const cos = [1, 0, -1, 0][turn],
    sin = [0, 1, 0, -1][turn];
  const unit = 960 / (turn % 2 ? box.height : box.width);
  const dx = (left - box.left - box.width / 2) * unit;
  const dy = (top - box.top - box.height / 2) * unit;
  return {
    box: { left, top, width, height },
    turn,
    cos,
    sin,
    unit,
    originX: 480 + dx * cos + dy * sin,
    originY: 250 - dx * sin + dy * cos,
  };
}

export function toContent(projection, x, y) {
  const { box, cos, sin, originX, originY, unit } = projection;
  const dx = (x - box.left) * unit,
    dy = (y - box.top) * unit;
  return [originX + cos * dx + sin * dy, originY - sin * dx + cos * dy];
}

// 保留一次按下的所有可见段。两次进入之间没有板内采样，不能补一条擦除线。
export function eraseSegments(editor, points) {
  const { box, unit, cos, sin, originX, originY } = projection(editor);
  const right = box.width * unit;
  const bottom = box.height * unit;
  const segments = [];
  let current;
  for (const point of points) {
    const dx = point[0] - originX;
    const dy = point[1] - originY;
    const x = dx * cos - dy * sin;
    const y = dx * sin + dy * cos;
    if (x < 0 || x > right || y < 0 || y > bottom) {
      current = null;
      continue;
    }
    if (!current) {
      current = [];
      segments.push(current);
    }
    current.push(point);
  }
  return segments;
}

export function fitPage(world, page) {
  if (!page) {
    world.removeAttribute("style");
    return;
  }
  const sheet = world.parentElement;
  const w = sheet.clientWidth,
    h = sheet.clientHeight;
  const [a, b] = page.turn % 2 ? [500, 960] : [960, 500];
  const k = Math.min((w - 16) / a, (h - 16) / b) * page.zoom;
  const maxX = Math.max(0, (a * k - w) / 2),
    maxY = Math.max(0, (b * k - h) / 2);
  page.panX = Math.min(maxX, Math.max(-maxX, page.panX));
  page.panY = Math.min(maxY, Math.max(-maxY, page.panY));
  world.style.width = 960 * k + "px";
  world.style.height = 500 * k + "px";
  world.style.transform =
    "translate(-50%,-50%) translate(" +
    page.panX +
    "px," +
    page.panY +
    "px) rotate(" +
    page.turn * 90 +
    "deg)";
}

export function occlusion(active, rect) {
  const card = document.getElementById("card");
  if (!active || card.hidden) return null;
  const box = card.getBoundingClientRect();
  return [
    (box.left - rect.left) / rect.width,
    (box.top - rect.top) / rect.height,
    box.width / rect.width,
    box.height / rect.height,
  ];
}

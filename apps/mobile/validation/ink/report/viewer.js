const get = id => document.getElementById(id);
const report = JSON.parse(get("data").textContent);
get("generated").textContent = report.time;
const format = n => Number(n).toLocaleString("zh-CN", { maximumFractionDigits: 2 });
function node(tag, parent, text) {
  const child = document.createElement(tag);
  if (text !== undefined) child.textContent = text;
  parent.append(child);
  return child;
}
function choices(id, items, title, show) {
  const host = get(id);
  host.replaceChildren();
  items.forEach((item, index) => {
    const button = node("button", host, title(item));
    button.onclick = () => {
      for (const control of host.children)
        control.setAttribute("aria-pressed", String(button === control));
      show(item);
    };
    button.setAttribute("aria-pressed", String(index === 0));
  });
  if (items.length) show(items[0]);
}
function selectDevice() {
  const device = report.devices[get("device").selectedIndex];
  choices(
    "choices",
    device.gallery,
    shot => shot.title,
    shot => {
      get("picture").src = shot.image;
      get("picture").alt = device.name + " · " + shot.title;
      get("key").textContent = [shot.description, shot.run].filter(Boolean).join("  ·  ");
    }
  );
}
report.devices.forEach(device => node("option", get("device"), device.name));
get("device").onchange = selectDevice;
selectDevice();
const dialog = document.querySelector("dialog");
get("preview").onclick = () => {
  get("large").src = get("picture").src;
  dialog.showModal();
  dialog.scrollTop = 0;
};
get("close").onclick = () => dialog.close();
dialog.onclick = event => {
  if (event.target === dialog) dialog.close();
};

let selected;
function plot() {
  if (!selected) return;
  const svg = get("chart");
  const width = svg.clientWidth,
    height = svg.clientHeight;
  if (width < 90 || !height) return;
  svg.replaceChildren();
  const element = (name, attrs, content) => {
    const el = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
    if (content !== undefined) el.textContent = content;
    svg.append(el);
    return el;
  };
  const series = selected.memory;
  const ceiling = Math.ceil(Math.max(...series.map(row => row[1])) / 10) * 10;
  const x = value => 33 + ((width - 55) * value) / Math.max(30, series.at(-1)[0]);
  const y = value => height - 31 - ((height - 47) * value) / ceiling;
  for (let i = 0; i <= 4; i++) {
    const tick = (ceiling * i) / 4;
    element("line", { x1: 33, y1: y(tick), x2: width - 20, y2: y(tick), stroke: "var(--line)" });
    element("text", { x: 26, y: y(tick) + 4, "text-anchor": "end" }, format(tick));
  }
  for (const minute of [0, 10, 20, 30])
    element("text", { x: x(minute), y: height - 6, "text-anchor": "middle" }, minute + " 分");
  const d = series.map(([a, b], i) => (i ? "L" : "M") + x(a) + " " + y(b)).join(" ");
  element("path", {
    d,
    stroke: "var(--chart)",
    "stroke-width": 2.5,
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    fill: "none",
  });
  for (const [a, b] of [series[0], series.at(-1)])
    element("circle", { cx: x(a), cy: y(b), r: 4, fill: "var(--chart)" });
}

function showRun(run) {
  selected = run;
  get("memoryLabel").textContent = "应用进程内存 · MiB";
  get("memory").textContent =
    "首批 " +
    format(run.memory[0][1]) +
    "，末批 " +
    format(run.memory.at(-1)[1]) +
    "。采样口径为 " +
    run.measurement +
    "。";
  get("result").textContent = run.valid ? "采样、撤帧与保存一致" : "计数不一致，需复核";
  get("evidence").textContent = run.run + " · " + format(run.seconds) + " 秒";
  const stats = get("stats");
  stats.replaceChildren();
  for (const [label, value] of [
    ["完成笔迹", format(run.count) + " 笔"],
    ["有效采样", format(run.points) + " 点"],
    ["中断后从头重播", format(run.retries) + " 笔"],
    ["原生回调间隔 P95", format(run.frames.p95) + " ms"],
    ["≥ 49.9 ms 的间隔", format(run.frames.over49) + " / " + format(run.frames.n)],
    ["最长间隔", format(run.frames.max) + " ms"],
    ["撤帧回执 P95", format(run.ack.p95) + " ms"],
  ]) {
    const row = node("div", stats);
    node("dt", row, label);
    node("dd", row, value);
  }
  plot();
}
get("endurance").hidden = !report.series.length;
choices(
  "runs",
  report.series,
  s => s.device + " · " + (s.driver === "web" ? "网页送样" : "原生送样") + " · " + s.run.slice(-4),
  showRun
);
new ResizeObserver(plot).observe(get("chart"));
get("density").hidden = !report.dense.length;
for (const group of report.dense) {
  const table = node("table", get("tables"));
  const caption = node("caption", table, group.label);
  node("small", caption, group.run);
  const head = node("tr", node("thead", table));
  for (const key of ["已有笔数", "页面处理", "编码", "撤帧回执", "写文件"]) node("th", head, key);
  const rows = node("tbody", table);
  for (const datum of group.rows) {
    const row = node("tr", rows);
    node("td", row, datum.size);
    for (const field of ["pageMs", "encodeMs", "ackMs", "writeMs"])
      node("td", row, format(datum[field].p95));
  }
}

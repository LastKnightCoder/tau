const paths = {
  edit: "M5 5H3v16h16v-3M8 16l1-4L19 2l3 3-10 10-4 1ZM16 5l3 3",
  compare: "M3 4h7v16H3zM14 4h7v16h-7z",
  open: "M3 17V5h7l2 3h8v3M3 19l3-8h16l-3 8H3Z",
  down: "M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4",
  nib: "M3 21l3-12 8-2 3 3-2 8-12 3Zm0 0 6-6M14 7l3-4 4 4-4 3M11.5 13a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0Z",
  pen: "M4 20l1-5L17 3l4 4L9 19l-5 1Zm10-14 4 4M5 15l4 4",
  marker: "M4 17l3-4 4 4-4 3H3Zm3-4 1-3 8-8 6 6-8 8-3 1M8 10l6 6M13 21h8",
  wipe: "M4 21h16M3 12c2-6 4-6 6-2l2 3m3-6c3-5 5-5 7 1M5 18 19 4M11 18l4-4m3-3 2-2",
  grid: "M5 5h.1M12 5h.1M19 5h.1M5 12h.1M12 12h.1M19 12h.1M5 19h.1M12 19h.1M19 19h.1",
  rub: "M11 20H8l-6-6 11-11a2 2 0 0 1 3 0l5 5a2 2 0 0 1 0 3L11 20ZM7 9l9 9M10 20h11",
  lasso:
    "M6 17C-1 14 2 4 12 4c12 0 13 14 0 14h-2M7 20c1 2 4 2 6 0M10 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0",
  undo: "M9 5l-6 6 6 6M3 11h12c4 0 6 2 6 7",
  redo: "M15 5l6 6-6 6M21 11H9c-4 0-6 2-6 7",
  bin: "M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15m-8 4v7m4-7v7",
  sheet: "M5 3h14v18H5zM9 8h6M9 12h6M9 16h3",
  drop: "m6 9 6 6 6-6",
  curve: "M3 17C10 17 12 7 20 7M5 7h3m8 10h3",
  dots: "M6 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0m8 0a2 2 0 1 1-4 0 2 2 0 1 1 4 0m8 0a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  play: "M6 4v16l14-8Z",
  pause: "M8 6v12m8-12v12",
  reset: "M3 10a9 9 0 1 1 2 8M3 4v6h6",
  info: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 11v5m0-9v.4",
  close: "M6 6l12 12M18 6 6 18",
};

export function drawIcon(node, name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const shape = document.createElementNS(svg.namespaceURI, "path");
  for (const [key, value] of Object.entries({
    d: paths[name],
    fill: name === "play" ? "currentColor" : "none",
    stroke: "currentColor",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "stroke-width": name === "pause" || name === "grid" ? 3.5 : 1.65,
  })) {
    shape.setAttribute(key, value);
  }
  svg.append(shape);
  node.querySelector("svg")?.remove();
  node.prepend(svg);
}

/* Lucide 风格线性图标库（零网络依赖，桌面 18px / 浮层 16px / iPad 20px） */
window.TAU_ICONS = (() => {
  const svg = (body, extra = "") =>
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extra}>${body}</svg>`;

  return {
    pointer: svg(`<path d="M5 3l14 8-6.5 1.8L10.5 19 5 3z"/>`),
    hand: svg(
      `<path d="M18 11V6a2 2 0 0 0-4 0v4"/><path d="M14 10V4a2 2 0 0 0-4 0v6"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.9-5.9-2.3L3.3 16.9a2 2 0 0 1 2.8-2.8L8 16"/>`
    ),
    chevronDown: svg(`<path d="M6 9l6 6 6-6"/>`),
    contentCard: svg(
      `<rect x="4" y="4" width="16" height="16" rx="2.5"/><path d="M8 9h8"/><path d="M8 13h5"/>`
    ),
    shape: svg(
      `<rect x="4" y="4" width="9" height="9" rx="1.5"/><circle cx="15.5" cy="15.5" r="4.5"/>`
    ),
    arrow: svg(`<path d="M5 19L19 5"/><path d="M11 5h8v8"/>`),
    handwrite: svg(
      `<path d="M12 19l7-7 3 3-7 7-3-3z"/><path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z"/><path d="M2 2l7.586 7.586"/><circle cx="11" cy="11" r="1.5"/>`
    ),
    mindmap: svg(
      `<rect x="3" y="9.5" width="5" height="5" rx="1.2"/><rect x="16" y="4" width="5" height="4.5" rx="1.2"/><rect x="16" y="15.5" width="5" height="4.5" rx="1.2"/><path d="M8 12h4c1.5 0 1.5-5.75 4-5.75"/><path d="M12 12c1.5 0 1.5 5.75 4 5.75"/>`
    ),
    frame: svg(`<path d="M22 6H2"/><path d="M22 18H2"/><path d="M6 2v20"/><path d="M18 2v20"/>`),
    columns: svg(
      `<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/><path d="M15 4v16"/>`
    ),
    puzzle: svg(
      `<path d="M14 3a2 2 0 0 1 2 2v2h2a2 2 0 0 1 2 2v3h-2a2 2 0 1 0 0 4h2v3a2 2 0 0 1-2 2h-3v-2a2 2 0 1 0-4 0v2H6a2 2 0 0 1-2-2v-3h2a2 2 0 1 0 0-4H4V9a2 2 0 0 1 2-2h2V5a2 2 0 0 1 2-2h4z"/>`
    ),
    more: svg(
      `<circle cx="6" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="18" cy="12" r="1.5" fill="currentColor" stroke="none"/>`
    ),

    /* 三种笔型：压感笔（钢笔尖）/ 等宽笔（细尖签字笔）/ 荧光笔（斜切马克笔） */
    penPressure: svg(
      `<path d="M12 19l7-7 3 3-7 7-3-3z"/><path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z"/><path d="M2 2l7.5 7.5"/><circle cx="11" cy="11" r="1.2"/>`
    ),
    penMono: svg(
      `<path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/><path d="M14 6l4 4"/>`
    ),
    penHighlighter: svg(
      `<path d="M9 11l-6 6v3h9l3-3"/><path d="M22 12l-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/>`
    ),

    /* 局部擦除（圆弧缺口暗示）与 整笔擦除（斜线断笔暗示） */
    eraserPartial: svg(
      `<path d="M7 21h13"/><path d="M5.5 13.5l7-7a2.5 2.5 0 0 1 3.5 0l3.5 3.5a2.5 2.5 0 0 1 0 3.5L12 21H7l-1.5-1.5a2.5 2.5 0 0 1 0-3.5z"/><circle cx="17.5" cy="17.5" r="2.2" stroke-dasharray="2 1.5"/>`
    ),
    eraserWhole: svg(
      `<path d="M5.5 13.5l7-7a2.5 2.5 0 0 1 3.5 0l3.5 3.5a2.5 2.5 0 0 1 0 3.5L12 21H7l-1.5-1.5a2.5 2.5 0 0 1 0-3.5z"/><path d="M3 21l18-18" stroke-width="1.6"/>`
    ),

    /* 手写套索 */
    lasso: svg(
      `<path d="M7 22a5 5 0 0 1-2-4"/><path d="M3.3 14A6.8 6.8 0 0 1 2 10c0-4.4 4.5-8 10-8s10 3.6 10 8-4.5 8-10 8a12 12 0 0 1-5-1"/><circle cx="5" cy="18" r="2"/>`
    ),

    undo: svg(`<path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>`),
    redo: svg(`<path d="M15 14l5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/>`),
    trash: svg(
      `<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/>`
    ),
    lock: svg(
      `<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>`
    ),
    copy: svg(
      `<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>`
    ),
    sliders: svg(
      `<path d="M4 21v-7"/><path d="M4 10V3"/><path d="M12 21v-9"/><path d="M12 8V3"/><path d="M20 21v-5"/><path d="M20 12V3"/><path d="M2 14h4"/><path d="M10 8h4"/><path d="M18 16h4"/>`
    ),
    minus: svg(`<path d="M5 12h14"/>`),
    plus: svg(`<path d="M12 5v14"/><path d="M5 12h14"/>`),
    maximize: svg(
      `<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>`
    ),
    play: svg(`<polygon points="6 4 20 12 6 20 6 4"/>`),
    penLine: svg(
      `<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>`
    ),
    fileText: svg(
      `<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M8 13h8"/><path d="M8 17h5"/>`
    ),
    bookOpen: svg(
      `<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>`
    ),
    alert: svg(`<circle cx="12" cy="12" r="9"/><path d="M12 8v4"/><path d="M12 16h.01"/>`),
    close: svg(`<path d="M18 6L6 18"/><path d="M6 6l12 12"/>`),
    info: svg(`<circle cx="12" cy="12" r="9"/><path d="M12 16v-4"/><path d="M12 8h.01"/>`),
    home: svg(`<path d="M3 10.5L12 3l9 7.5"/><path d="M5 9.5V20h14V9.5"/>`),
    layers: svg(
      `<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 12 12 17 22 12"/><polyline points="2 17 12 22 22 17"/>`
    ),
    layout: svg(`<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>`),
    tablet: svg(`<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M18 12h.01"/>`),
    monitor: svg(
      `<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/>`
    ),
  };
})();

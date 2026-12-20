window.MockIcons = (() => {
  const svg = (body, size = 15, extra = "") =>
    `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" ${extra}>${body}</svg>`;

  return {
    back: () => svg('<path d="m15 18-6-6 6-6"/>', 19),
    chevDown: (s = 13) => svg('<path d="m6 9 6 6 6-6"/>', s),
    chevRight: (s = 13) => svg('<path d="m9 18 6-6-6-6"/>', s),
    play: (s = 14) =>
      `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>`,
    pause: (s = 14) =>
      `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>`,
    back15: () => svg('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>', 14),
    fwd15: () => svg('<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>', 14),
    captions: () =>
      svg(
        '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 15h4M15 15h2M7 11h2M13 11h4"/>',
        14
      ),
    max: () =>
      svg(
        '<path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/>',
        14
      ),
    sparkles: (s = 14) =>
      svg(
        '<path d="M9.9 15.5 12 21l2.1-5.5L19.5 13 14.1 10.9 12 5.4 9.9 10.9 4.5 13l5.4 2.5Z"/><path d="M5 3v4M3 5h4M19 17v4M17 19h4"/>',
        s
      ),
    alignLeft: (s = 13) => svg('<path d="M21 6H3M15 12H3M17 18H3"/>', s),
    fileText: (s = 14) =>
      svg(
        '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M16 13H8M16 17H8M10 9H8"/>',
        s
      ),
    clock: (s = 13) => svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', s),
    camera: (s = 13) =>
      svg(
        '<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>',
        s
      ),
    quote: (s = 12) =>
      svg(
        '<path d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z"/><path d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1z"/>',
        s
      ),
    copy: (s = 12) =>
      svg(
        '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
        s
      ),
    close: (s = 14) => svg('<path d="M18 6 6 18M6 6l12 12"/>', s),
    plus: (s = 14) => svg('<path d="M12 5v14M5 12h14"/>', s),
    history: (s = 16) =>
      svg(
        '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5M12 7v5l4 2"/>',
        s
      ),
    newChat: (s = 15) =>
      svg('<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>', s),
    send: (s = 15) => svg('<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>', s),
    listTree: (s = 13) =>
      svg('<path d="M21 12h-8M21 6H8M21 18h-8M3 6v4c0 1.1.9 2 2 2h3M3 10v6c0 1.1.9 2 2 2h3"/>', s),
    arrowUpRight: (s = 12) => svg('<path d="M7 17 17 7M7 7h10v10"/>', s),
    insertNote: (s = 12) =>
      svg(
        '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M12 18v-6M9 15h6"/>',
        s
      ),
  };
})();

/* 轻量线性图标集（不依赖外部 CDN，离线双击 HTML 即完整渲染） */
window.EbookMockIcons = (function () {
  const PATHS = {
    plus: '<path d="M12 5v14M5 12h14"/>',
    minus: '<path d="M5 12h14"/>',
    back: '<path d="M15 18l-6-6 6-6"/>',
    next: '<path d="M9 18l6-6-6-6"/>',
    close: '<path d="M18 6L6 18M6 6l12 12"/>',
    check: '<path d="M20 6L9 17l-5-5"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.6-3.6"/>',
    home: '<path d="M3 10.5L12 3l9 7.5V20a1 1 0 0 1-1 1h-5.5v-6.5h-5V21H4a1 1 0 0 1-1-1z"/>',
    layers:
      '<path d="M12 3l9 4.5-9 4.5-9-4.5z"/><path d="M3 12.5L12 17l9-4.5"/><path d="M3 17l9 4.5 9-4.5"/>',
    notebook:
      '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 7h6M9 11h6M9 15h4M3 8h2M3 12h2M3 16h2"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 20c1.6-3.5 4.4-5 8-5s6.4 1.5 8 5"/>',
    todo: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8.5 12l2.3 2.3L15.8 9.3"/>',
    article: '<path d="M5 4h14v16H5z"/><path d="M8 9h8M8 13h8M8 17h5"/>',
    film: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M10 9.5l5 2.5-5 2.5z"/>',
    book: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v16H6.5A2.5 2.5 0 0 0 4 21z"/><path d="M4 5.5V21"/><path d="M8 7h8M8 11h6"/>',
    bookOpen:
      '<path d="M2 5h7a3 3 0 0 1 3 3v12a2.5 2.5 0 0 0-2.5-2.5H2z"/><path d="M22 5h-7a3 3 0 0 0-3 3v12a2.5 2.5 0 0 1 2.5-2.5H22z"/>',
    cards: '<rect x="4" y="7" width="14" height="12" rx="2"/><path d="M8 5h10a2 2 0 0 1 2 2v8"/>',
    folder:
      '<path d="M3 6.5A2 2 0 0 1 5 4.5h4.2l2 2H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    timer: '<circle cx="12" cy="13" r="7"/><path d="M12 10v3.5l2.2 1.5M9.5 3h5"/>',
    walk: '<circle cx="13" cy="5" r="2"/><path d="M10 21l1.5-5.5L9 13l2-4 3 1 2 3"/>',
    grid: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/>',
    list: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
    more: '<circle cx="6" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="18" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
    tag: '<path d="M4 11V5a1 1 0 0 1 1-1h6l8 8-6 6-8-8z"/><circle cx="8.5" cy="8.5" r="1"/>',
    bookmark: '<path d="M6 4h12v16l-6-4-6 4z"/>',
    bookmarkFill: '<path d="M6 4h12v16l-6-4-6 4z" fill="currentColor"/>',
    toc: '<path d="M4 6h16M4 12h12M4 18h14"/>',
    type: '<path d="M4 7V5h16v2M12 5v14M9 19h6"/>',
    highlighter: '<path d="M15 4l5 5-9.5 9.5H5.5v-5z"/><path d="M13 6l5 5"/>',
    underline: '<path d="M7 5v6a5 5 0 0 0 10 0V5M5 19h14"/>',
    squiggly: '<path d="M4 16c1.5-2 3-2 4.5 0s3 2 4.5 0 3-2 4.5 0 2 1 2.5 0"/><path d="M6 10h12"/>',
    strike:
      '<path d="M5 12h14"/><path d="M8.5 7.5C9.3 6.3 10.6 5.8 12.2 5.8c2 0 3.3 1 3.3 2.5"/><path d="M15.5 16c-.6 1.4-2 2.2-3.8 2.2-2.1 0-3.4-.9-3.7-2.2"/>',
    note: '<path d="M6 4h12a1.5 1.5 0 0 1 1.5 1.5v10L15 20H6a1.5 1.5 0 0 1-1.5-1.5v-13A1.5 1.5 0 0 1 6 4z"/><path d="M15 15v5M15 15h4.5"/>',
    sparkle: '<path d="M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2z"/>',
    chat: '<path d="M5 18l-1 3 3.5-1H18a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v12z"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
    download: '<path d="M12 4v11M7.5 11.5L12 16l4.5-4.5M5 20h14"/>',
    cloud: '<path d="M6.5 18h11a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 7.6 8.3 4.2 4.2 0 0 0 6.5 18z"/>',
    scissors:
      '<circle cx="6.5" cy="7" r="2.5"/><circle cx="6.5" cy="17" r="2.5"/><path d="M8.5 8.5L20 18M8.5 15.5L20 6"/>',
    crop: '<path d="M6 3v13a2 2 0 0 0 2 2h13M3 6h13a2 2 0 0 1 2 2v13"/>',
    columns: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/>',
    panelLeft: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
    panelRight: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>',
    undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
    checkSquare:
      '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8.5 12l2.5 2.5 4.8-5"/>',
    archive:
      '<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 13h4"/>',
    share: '<path d="M12 4v11M8 8l4-4 4 4M5 14v5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5"/>',
    chevronDown: '<path d="M6 9l6 6 6-6"/>',
    link: '<path d="M10 14a4 4 0 0 0 5.7 0l2.3-2.3a4 4 0 0 0-5.7-5.7L11 7.3"/><path d="M14 10a4 4 0 0 0-5.7 0L6 12.3a4 4 0 0 0 5.7 5.7L13 16.7"/>',
    send: '<path d="M21 3L10 14"/><path d="M21 3l-7 18-4-7-7-4z"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 10v6M12 7h.01"/>',
    zoomIn: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.6-3.6M11 8v6M8 11h6"/>',
    sliders: '<path d="M4 7h16M7 12h10M10 17h4"/>',
  };

  function icon(name, size = 18) {
    const body = PATHS[name] || PATHS.book;
    return `<svg class="ic" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  }

  return { icon };
})();

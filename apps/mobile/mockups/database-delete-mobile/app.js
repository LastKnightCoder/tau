// 移动端 · 删除数据库设计稿交互脚本
(function () {
  const svgNS = "http://www.w3.org/2000/svg";

  const ICONS = {
    "chevron-left": [["path", { d: "m15 18-6-6 6-6" }]],
    "chevron-right": [["path", { d: "m9 18 6-6-6-6" }]],
    plus: [
      ["path", { d: "M5 12h14" }],
      ["path", { d: "M12 5v14" }],
    ],
    check: [["path", { d: "M20 6 9 17l-5-5" }]],
    x: [
      ["path", { d: "M18 6 6 18" }],
      ["path", { d: "m6 6 12 12" }],
    ],
    ellipsis: [
      ["circle", { cx: "12", cy: "12", r: "1" }],
      ["circle", { cx: "19", cy: "12", r: "1" }],
      ["circle", { cx: "5", cy: "12", r: "1" }],
    ],
    database: [
      ["ellipse", { cx: "12", cy: "5", rx: "9", ry: "3" }],
      ["path", { d: "M3 5v14a9 3 0 0 0 18 0V5" }],
      ["path", { d: "M3 12a9 3 0 0 0 18 0" }],
    ],
    trash: [
      ["path", { d: "M3 6h18" }],
      ["path", { d: "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" }],
      ["path", { d: "M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" }],
      ["line", { x1: "10", x2: "10", y1: "11", y2: "17" }],
      ["line", { x1: "14", x2: "14", y1: "11", y2: "17" }],
    ],
    "arrow-right-left": [
      ["path", { d: "m16 3 4 4-4 4" }],
      ["path", { d: "M20 7H4" }],
      ["path", { d: "m8 21-4-4 4-4" }],
      ["path", { d: "M4 17h16" }],
    ],
    sparkles: [
      [
        "path",
        {
          d: "M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z",
        },
      ],
      ["path", { d: "M20 3v4" }],
      ["path", { d: "M22 5h-4" }],
    ],
    "circle-check": [
      ["circle", { cx: "12", cy: "12", r: "10" }],
      ["path", { d: "m9 12 2 2 4-4" }],
    ],
    "triangle-alert": [
      ["path", { d: "m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" }],
      ["path", { d: "M12 9v4" }],
      ["path", { d: "M12 17h.01" }],
    ],
    "shield-alert": [
      [
        "path",
        {
          d: "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z",
        },
      ],
      ["path", { d: "M12 8v4" }],
      ["path", { d: "M12 16h.01" }],
    ],
    cloud: [["path", { d: "M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" }]],
    info: [
      ["circle", { cx: "12", cy: "12", r: "10" }],
      ["path", { d: "M12 16v-4" }],
      ["path", { d: "M12 8h.01" }],
    ],
    lock: [
      ["rect", { width: "18", height: "11", x: "3", y: "11", rx: "2", ry: "2" }],
      ["path", { d: "M7 11V7a5 5 0 0 1 10 0v4" }],
    ],
    folder: [
      [
        "path",
        {
          d: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
        },
      ],
    ],
    loader: [["path", { d: "M21 12a9 9 0 1 1-6.219-8.56" }]],
    "rotate-ccw": [
      ["path", { d: "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" }],
      ["path", { d: "M3 3v5h5" }],
    ],
  };

  function icon(name, size) {
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", String(size || 18));
    svg.setAttribute("height", String(size || 18));
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.9");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    svg.classList.add("ic");
    const defs = ICONS[name] || ICONS.info;
    for (const [tag, attrs] of defs) {
      const el = document.createElementNS(svgNS, tag);
      for (const [k, v] of Object.entries(attrs)) {
        el.setAttribute(k, v);
      }
      svg.appendChild(el);
    }
    return svg;
  }

  function hydrateIcons(root) {
    root.querySelectorAll("[data-i]").forEach(el => {
      if (el.dataset.hydrated === "1") return;
      const name = el.getAttribute("data-i");
      const size = Number(el.getAttribute("data-s")) || 18;
      el.appendChild(icon(name, size));
      el.dataset.hydrated = "1";
    });
  }

  function hydrateStatusBars(root) {
    root.querySelectorAll("[data-status]").forEach(bar => {
      if (bar.dataset.hydrated === "1") return;
      bar.innerHTML =
        '<span>9:41</span><span class="r" aria-hidden="true">' +
        '<svg width="16" height="11" viewBox="0 0 16 11" fill="currentColor"><rect x="0" y="6" width="3" height="5" rx="0.8"/><rect x="4.3" y="4" width="3" height="7" rx="0.8"/><rect x="8.6" y="2" width="3" height="9" rx="0.8"/><rect x="12.9" y="0" width="3" height="11" rx="0.8"/></svg>' +
        '<svg width="22" height="11" viewBox="0 0 22 11" fill="none"><rect x="0.5" y="0.5" width="18" height="10" rx="2.6" stroke="currentColor" stroke-opacity="0.45"/><rect x="2" y="2" width="13.5" height="7" rx="1.4" fill="currentColor"/><path d="M20 3.5v4a1.6 1.6 0 0 0 0-4z" fill="currentColor" fill-opacity="0.45"/></svg>' +
        "</span>";
      bar.dataset.hydrated = "1";
    });
  }

  function hydrateKeyboards(root) {
    root.querySelectorAll("[data-kb]").forEach(kb => {
      if (kb.dataset.hydrated === "1") return;
      const suggestion = kb.getAttribute("data-kb") || "";
      const rows = [
        ["q", "w", "e", "r", "t", "y", "u", "i", "o", "p"],
        ["a", "s", "d", "f", "g", "h", "j", "k", "l"],
        ["⇧", "z", "x", "c", "v", "b", "n", "m", "⌫"],
      ];
      const bar = document.createElement("div");
      bar.className = "kb-bar";
      bar.textContent = suggestion;
      kb.appendChild(bar);
      const wrap = document.createElement("div");
      wrap.className = "kb-rows";
      rows.forEach((keys, idx) => {
        const r = document.createElement("div");
        r.className = "kb-row";
        keys.forEach(k => {
          const btn = document.createElement("span");
          btn.className = "kb-key" + (idx === 2 && (k === "⇧" || k === "⌫") ? " w" : "");
          btn.textContent = k;
          r.appendChild(btn);
        });
        wrap.appendChild(r);
      });
      const last = document.createElement("div");
      last.className = "kb-row";
      last.innerHTML =
        '<span class="kb-key w">123</span><span class="kb-key sp">空格</span><span class="kb-key ok">确认</span>';
      wrap.appendChild(last);
      kb.appendChild(wrap);
      kb.dataset.hydrated = "1";
    });
  }

  // ── 主题与明暗切换 ──
  const htmlEl = document.documentElement;
  const familySel = document.getElementById("theme-family");
  const modeBtn = document.getElementById("theme-mode");

  function syncModeLabel() {
    modeBtn.textContent = htmlEl.getAttribute("data-mode") === "dark" ? "深色" : "浅色";
  }

  familySel.addEventListener("change", () => {
    htmlEl.setAttribute("data-theme", familySel.value);
  });

  modeBtn.addEventListener("click", () => {
    const next = htmlEl.getAttribute("data-mode") === "dark" ? "light" : "dark";
    htmlEl.setAttribute("data-mode", next);
    syncModeLabel();
  });
  syncModeLabel();

  // ── Tab 切换（记忆到 URL hash） ──
  const tabBtns = Array.from(document.querySelectorAll(".tab"));
  const scenes = Array.from(document.querySelectorAll(".scene"));

  function activateTab(key) {
    tabBtns.forEach(b => b.classList.toggle("on", b.dataset.tab === key));
    scenes.forEach(s => s.classList.toggle("on", s.dataset.scene === key));
    try {
      history.replaceState(null, "", "#" + key);
    } catch (_) {
      // file:// 环境忽略
    }
  }

  tabBtns.forEach(b => b.addEventListener("click", () => activateTab(b.dataset.tab)));
  const initialHash = location.hash.replace("#", "");
  const validTab = tabBtns.some(b => b.dataset.tab === initialHash) ? initialHash : "delete";
  activateTab(validTab);

  // 静态内容初始化
  hydrateIcons(document);
  hydrateStatusBars(document);
  hydrateKeyboards(document);

  // ── 交互试玩状态机 ──
  const INITIAL_DBS = () => [
    {
      name: "工作资料.db",
      display: "工作资料",
      version: 12,
      sizeMB: 42.6,
      incremental: false,
      sharedResources: false,
    },
    {
      name: "读书笔记.db",
      display: "读书笔记",
      version: 5,
      sizeMB: 18.2,
      incremental: true,
      sharedResources: true,
    },
    {
      name: "data.db",
      display: "data",
      version: 0,
      sizeMB: 6.8,
      incremental: false,
      sharedResources: false,
    },
  ];

  const playState = {
    databases: INITIAL_DBS(),
    active: "工作资料.db",
    policy: {
      allowCurrent: false,
      allowLast: false,
      confirmMode: "tiered", // "tiered" | "alwaysName" | "neverName"
    },
    busy: false,
    failNextDelete: false,
    overlay: null, // null | { type: "menu", db } | { type: "confirm", db, switchTo, input, deleting, error } | { type: "create", input, error }
    toastTimer: null,
  };

  const playNav = document.getElementById("play-nav");
  const playScreen = document.getElementById("play-screen");
  const playOverlay = document.getElementById("play-overlay");
  const playToast = document.getElementById("play-toast");
  const playLog = document.getElementById("play-log");
  const playNewBtn = document.getElementById("play-new-btn");
  const playBusyCheck = document.getElementById("play-busy");
  const playFailCheck = document.getElementById("play-fail");
  const playResetBtn = document.getElementById("play-reset");

  function logTrace(text, tone) {
    const line = document.createElement("div");
    line.className = "log-entry" + (tone ? " " + tone : "");
    const now = new Date();
    const ts = now.toTimeString().slice(0, 8);
    line.innerHTML = "[" + ts + "] " + text;
    playLog.prepend(line);
  }

  function showToast(text) {
    playToast.innerHTML = "";
    playToast.appendChild(icon("circle-check", 15));
    const span = document.createElement("span");
    span.textContent = text;
    playToast.appendChild(span);
    playToast.classList.remove("hidden");
    clearTimeout(playState.toastTimer);
    playState.toastTimer = setTimeout(() => {
      playToast.classList.add("hidden");
    }, 2600);
  }

  function needsNameConfirm(db) {
    if (playState.policy.confirmMode === "alwaysName") return true;
    if (playState.policy.confirmMode === "neverName") return false;
    return db.version === 0;
  }

  function canShowMore(db) {
    const isCurrent = db.name === playState.active;
    const isOnly = playState.databases.length <= 1;
    if (isOnly && !playState.policy.allowLast) return false;
    if (isCurrent && !playState.policy.allowCurrent) return false;
    return true;
  }

  function renderPlayScreen() {
    playScreen.innerHTML = "";
    playOverlay.innerHTML = "";

    const isEmpty = playState.databases.length === 0;
    playNav.classList.toggle("hidden", isEmpty);
    playNewBtn.disabled = playState.busy;

    if (isEmpty) {
      const gate = document.createElement("div");
      gate.className = "empty-gate";
      gate.innerHTML =
        '<div class="brand-mark">T</div>' +
        "<h2>创建你的数据库</h2>" +
        "<p>所有本机数据库已删除。新建一个数据库即可继续使用，或与电脑同名开启同步。</p>" +
        '<div class="gate-foot">' +
        '<button class="btn pri" id="gate-create-btn" type="button">新建数据库</button>' +
        "</div>";
      playScreen.appendChild(gate);
      gate.querySelector("#gate-create-btn").addEventListener("click", () => {
        playState.overlay = { type: "create", input: "", error: null };
        renderOverlay();
      });
      renderOverlay();
      return;
    }

    if (playState.busy) {
      const banner = document.createElement("div");
      banner.className = "banner warn";
      banner.style.margin = "6px 0 2px";
      banner.appendChild(icon("triangle-alert", 16));
      const text = document.createElement("span");
      text.innerHTML = "<b>同步 / 空间优化进行中</b>请等待当前任务结束后再切换、新建或删除数据库。";
      banner.appendChild(text);
      playScreen.appendChild(banner);
    }

    const gl = document.createElement("div");
    gl.className = "gl";
    gl.textContent = "这台手机上的数据库";
    playScreen.appendChild(gl);

    const grp = document.createElement("div");
    grp.className = "grp" + (playState.busy ? " dim" : "");

    playState.databases.forEach(db => {
      const isCurrent = db.name === playState.active;
      const row = document.createElement("div");
      row.className = "row" + (playState.busy ? " disabled" : " clickable");
      if (playState.overlay && playState.overlay.db && playState.overlay.db.name === db.name) {
        row.classList.add("selected");
      }

      const tile = document.createElement("span");
      tile.className = "tile t-tag3";
      tile.appendChild(icon("database", 17));
      row.appendChild(tile);

      const mid = document.createElement("span");
      mid.className = "mid";
      const title = document.createElement("b");
      const nameTxt = document.createElement("span");
      nameTxt.className = "name-txt";
      nameTxt.textContent = db.display;
      title.appendChild(nameTxt);
      if (isCurrent) {
        const badge = document.createElement("span");
        badge.className = "pill acc";
        badge.textContent = "正在使用";
        title.appendChild(badge);
      }
      mid.appendChild(title);

      const sub = document.createElement("span");
      sub.className = "sub";
      sub.textContent =
        db.version > 0
          ? "已同步 · 版本 " + db.version + (db.incremental ? " · 增量" : "")
          : "仅本机 · 尚未同步";
      mid.appendChild(sub);
      row.appendChild(mid);

      const end = document.createElement("span");
      end.className = "row-end";
      if (isCurrent) {
        const cb = document.createElement("span");
        cb.className = "check-bubble";
        cb.appendChild(icon("check", 13));
        end.appendChild(cb);
      }
      if (canShowMore(db)) {
        const more = document.createElement("button");
        more.type = "button";
        more.className = "more-btn";
        more.disabled = playState.busy;
        more.setAttribute("aria-label", db.display + " 的更多操作");
        more.appendChild(icon("ellipsis", 17));
        more.addEventListener("click", e => {
          e.stopPropagation();
          if (playState.busy) return;
          playState.overlay = { type: "menu", db };
          renderPlayScreen();
        });
        end.appendChild(more);
      }
      row.appendChild(end);

      row.addEventListener("click", () => {
        if (playState.busy || isCurrent) return;
        playState.active = db.name;
        logTrace("<b>set_active_database</b>(" + db.name + ") → 重载插件与查询缓存", "ok");
        showToast("已切换到「" + db.display + "」");
        renderPlayScreen();
      });

      grp.appendChild(row);
    });

    playScreen.appendChild(grp);

    const gn = document.createElement("div");
    gn.className = "gn";
    if (playState.databases.length === 1 && !playState.policy.allowLast) {
      gn.textContent =
        "至少保留一个数据库；如需清理此数据库，请先点击右上角「新建」创建其他数据库。";
    } else if (!playState.policy.allowCurrent) {
      gn.textContent =
        "要删除当前正在使用的数据库，请先点击其他数据库切换过去，再点其右侧「⋯」删除。";
    } else {
      gn.textContent = "点击行切换数据库，点右侧「⋯」打开更多操作或删除。";
    }
    playScreen.appendChild(gn);

    // 底部真实维护入口
    const activeDb = playState.databases.find(d => d.name === playState.active);
    if (activeDb) {
      const maint = document.createElement("div");
      maint.className = "maint-gap";
      const mgl = document.createElement("div");
      mgl.className = "gl";
      mgl.textContent = "当前数据库维护";
      maint.appendChild(mgl);

      const mgrp = document.createElement("div");
      mgrp.className = "grp" + (playState.busy ? " dim" : "");
      const mrow = document.createElement("div");
      mrow.className = "row";
      const mtile = document.createElement("span");
      mtile.className = "tile t-acc";
      mtile.appendChild(icon(playState.busy ? "loader" : "sparkles", 17));
      mrow.appendChild(mtile);

      const mmid = document.createElement("span");
      mmid.className = "mid";
      if (playState.busy) {
        mmid.innerHTML =
          '<b><span class="name-txt">步骤 2/4 · 重建索引</span></b>' +
          '<div class="progress-track"><div class="progress-fill" style="width:58%"></div></div>';
      } else {
        mmid.innerHTML =
          '<b><span class="name-txt">空间优化</span></b>' +
          '<span class="sub">当前 ' +
          activeDb.sizeMB.toFixed(1) +
          " MB · 上次优化 3 天前</span>";
      }
      mrow.appendChild(mmid);
      if (!playState.busy) {
        const end = document.createElement("span");
        end.className = "row-end";
        end.innerHTML = '<span class="val">检查</span>';
        end.appendChild(icon("chevron-right", 16));
        end.lastChild.classList.add("chev");
        mrow.appendChild(end);
      }
      mgrp.appendChild(mrow);
      maint.appendChild(mgrp);
      playScreen.appendChild(maint);
    }

    renderOverlay();
  }

  function renderOverlay() {
    playOverlay.innerHTML = "";
    const ov = playState.overlay;
    if (!ov) return;

    const scrim = document.createElement("div");
    scrim.className = "sheet-scrim";
    scrim.addEventListener("click", () => {
      if (ov.deleting) return;
      playState.overlay = null;
      renderPlayScreen();
    });
    playOverlay.appendChild(scrim);

    if (ov.type === "menu") {
      const db = ov.db;
      const isCurrent = db.name === playState.active;
      const sheet = document.createElement("div");
      sheet.className = "action-sheet";
      const subText =
        (db.version > 0 ? "已同步 · 版本 " + db.version : "仅本机 · 尚未同步") +
        " · 约 " +
        db.sizeMB.toFixed(1) +
        " MB";
      sheet.innerHTML =
        '<div class="grab"></div>' +
        '<div class="as-head">' +
        '<div class="as-kind">数据库</div>' +
        '<div class="as-title">' +
        db.display +
        "</div>" +
        '<div class="as-sub">' +
        subText +
        "</div></div>";

      const list = document.createElement("div");
      list.className = "as-list";

      if (!isCurrent) {
        const sw = document.createElement("button");
        sw.type = "button";
        sw.className = "as-item";
        sw.innerHTML =
          '<span class="as-chip apricot"></span>' +
          '<span class="as-mid"><span class="as-label">切换到此数据库</span>' +
          '<span class="as-desc">重新加载数据并改用此库同步</span></span>';
        sw.querySelector(".as-chip").appendChild(icon("arrow-right-left", 16));
        sw.addEventListener("click", () => {
          playState.active = db.name;
          playState.overlay = null;
          logTrace("<b>set_active_database</b>(" + db.name + ")", "ok");
          showToast("已切换到「" + db.display + "」");
          renderPlayScreen();
        });
        list.appendChild(sw);
        const sep = document.createElement("div");
        sep.className = "as-sep";
        list.appendChild(sep);
      }

      const del = document.createElement("button");
      del.type = "button";
      del.className = "as-item";
      del.innerHTML =
        '<span class="as-chip rose"></span>' +
        '<span class="as-mid"><span class="as-label danger">删除此数据库</span>' +
        '<span class="as-desc">' +
        (isCurrent ? "将先切换到其他库再永久删除本机数据" : "永久移除这台手机上的本地数据") +
        "</span></span>";
      del.querySelector(".as-chip").appendChild(icon("trash", 16));
      del.addEventListener("click", () => {
        const candidates = playState.databases.filter(d => d.name !== db.name);
        playState.overlay = {
          type: "confirm",
          db,
          switchTo: isCurrent && candidates.length ? candidates[0].name : null,
          input: "",
          deleting: false,
          error: null,
        };
        renderOverlay();
      });
      list.appendChild(del);
      sheet.appendChild(list);

      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "as-cancel";
      cancel.textContent = "取消";
      cancel.addEventListener("click", () => {
        playState.overlay = null;
        renderPlayScreen();
      });
      sheet.appendChild(cancel);
      playOverlay.appendChild(sheet);
      return;
    }

    if (ov.type === "create") {
      const sheet = document.createElement("div");
      sheet.className = "sheet";
      sheet.innerHTML =
        '<div class="grab"></div>' +
        '<div class="sheet-head"><h3>新建数据库</h3><button type="button" class="more-btn" id="c-close"></button></div>' +
        '<div class="sheet-sub">创建成功后自动切换过去。输入名称后可继续体验删除流程。</div>' +
        '<div class="field"><label for="c-input">数据库名称</label>' +
        '<div class="input-box"><input id="c-input" type="text" placeholder="例如：临时笔记" autocomplete="off" /></div>' +
        (ov.error ? '<div class="field-err">' + ov.error + "</div>" : "") +
        "</div>" +
        '<div class="btn-stack"><button class="btn pri" id="c-submit" type="button">创建并切换</button></div>';
      sheet.querySelector("#c-close").appendChild(icon("x", 18));
      const input = sheet.querySelector("#c-input");
      input.value = ov.input;
      sheet.querySelector("#c-close").addEventListener("click", () => {
        playState.overlay = null;
        renderPlayScreen();
      });
      const submitBtn = sheet.querySelector("#c-submit");
      submitBtn.disabled = !ov.input.trim();
      input.addEventListener("input", () => {
        ov.input = input.value;
        ov.error = null;
        submitBtn.disabled = !ov.input.trim();
      });
      submitBtn.addEventListener("click", () => {
        const clean = ov.input.trim().replace(/\.db$/i, "");
        if (!clean) return;
        const nextName = clean + ".db";
        if (playState.databases.some(d => d.name.toLowerCase() === nextName.toLowerCase())) {
          ov.error = "这台手机上已有同名数据库，请换一个名称";
          renderOverlay();
          return;
        }
        playState.databases.push({
          name: nextName,
          display: clean,
          version: 0,
          sizeMB: 1.2,
          incremental: false,
          sharedResources: false,
        });
        playState.active = nextName;
        playState.overlay = null;
        logTrace("<b>create_database</b>(" + nextName + ") → 建库并切换", "ok");
        showToast("已创建并切换到「" + clean + "」");
        renderPlayScreen();
      });
      playOverlay.appendChild(sheet);
      setTimeout(() => input.focus(), 0);
      return;
    }

    if (ov.type === "confirm") {
      const db = ov.db;
      const isCurrent = db.name === playState.active;
      const isLast = playState.databases.length === 1;
      const requireName = needsNameConfirm(db);
      const candidates = playState.databases.filter(d => d.name !== db.name);

      const sheet = document.createElement("div");
      sheet.className = "sheet";

      const head = document.createElement("div");
      head.className = "sheet-head";
      head.innerHTML =
        "<h3>" +
        (db.version > 0 ? "删除本机「" + db.display + "」？" : "永久删除「" + db.display + "」") +
        "</h3>";
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "more-btn";
      closeBtn.disabled = ov.deleting;
      closeBtn.appendChild(icon("x", 18));
      closeBtn.addEventListener("click", () => {
        if (ov.deleting) return;
        playState.overlay = null;
        renderPlayScreen();
      });
      head.appendChild(closeBtn);
      sheet.appendChild(head);

      const sub = document.createElement("div");
      sub.className = "sheet-sub";
      sub.textContent =
        db.version > 0
          ? "已同步 · 版本 " + db.version + " · 预计释放 " + db.sizeMB.toFixed(1) + " MB"
          : "删除操作不可撤销，不会进入「最近删除」。";
      sheet.appendChild(sub);

      if (ov.error) {
        const errBanner = document.createElement("div");
        errBanner.className = "banner danger";
        errBanner.style.marginBottom = "10px";
        errBanner.appendChild(icon("triangle-alert", 16));
        const span = document.createElement("span");
        span.innerHTML = "<b>删除未完成</b>" + ov.error;
        errBanner.appendChild(span);
        sheet.appendChild(errBanner);
      } else if (db.version === 0) {
        const b = document.createElement("div");
        b.className = "banner danger";
        b.style.marginBottom = "10px";
        b.appendChild(icon("triangle-alert", 16));
        const span = document.createElement("span");
        span.innerHTML = "<b>此数据库从未同步到云端</b>删除后这台手机上的全部内容将无法找回。";
        b.appendChild(span);
        sheet.appendChild(b);
      } else {
        const b = document.createElement("div");
        b.className = "banner info";
        b.style.marginBottom = "10px";
        b.appendChild(icon("cloud", 16));
        const span = document.createElement("span");
        span.innerHTML =
          "<b>仅删除本机副本</b>云端和其他设备的数据不受影响。尚未上传的本地修改会丢失。";
        b.appendChild(span);
        sheet.appendChild(b);
      }

      if (isCurrent && !isLast && candidates.length) {
        const swBox = document.createElement("div");
        swBox.className = "switch-preview";
        const label = document.createElement("span");
        label.textContent = "删除后切换到";
        const select = document.createElement("select");
        select.disabled = ov.deleting;
        candidates.forEach(c => {
          const opt = document.createElement("option");
          opt.value = c.name;
          opt.textContent = c.display;
          if (c.name === ov.switchTo) opt.selected = true;
          select.appendChild(opt);
        });
        select.addEventListener("change", () => {
          ov.switchTo = select.value;
        });
        swBox.appendChild(label);
        swBox.appendChild(select);
        sheet.appendChild(swBox);
      } else if (isLast) {
        const lastWarn = document.createElement("div");
        lastWarn.className = "banner warn";
        lastWarn.style.marginBottom = "10px";
        lastWarn.appendChild(icon("rotate-ccw", 16));
        const span = document.createElement("span");
        span.innerHTML = "<b>这是最后一个数据库</b>删除后应用将回到首次建库引导页。";
        lastWarn.appendChild(span);
        sheet.appendChild(lastWarn);
      }

      const impact = document.createElement("div");
      impact.className = "impact-card";
      impact.innerHTML =
        '<div class="impact-row"><span class="dot-ic danger"></span><span><b>将永久删除：</b>笔记、日记、白板、AI 对话、搜索索引及独享附件' +
        (db.sharedResources ? "（共用附件将保留给其他库）" : "") +
        "</span></div>" +
        '<div class="impact-row"><span class="dot-ic ok"></span><span><b>不受影响：</b>应用设置、插件、设备凭据与其他数据库</span></div>';
      impact.querySelector(".dot-ic.danger").appendChild(icon("trash", 14));
      impact.querySelector(".dot-ic.ok").appendChild(icon("circle-check", 14));
      sheet.appendChild(impact);

      let submitBtn;
      if (requireName) {
        const field = document.createElement("div");
        field.className = "field";
        field.innerHTML =
          "<label>输入数据库名称「" +
          db.display +
          '」以确认</label><div class="input-box"><input id="d-confirm-input" type="text" placeholder="' +
          db.display +
          '" autocomplete="off" /></div>';
        const inp = field.querySelector("input");
        inp.value = ov.input;
        inp.disabled = ov.deleting;
        inp.addEventListener("input", () => {
          ov.input = inp.value;
          const ok = ov.input.trim().toLowerCase() === db.display.toLowerCase();
          submitBtn.disabled = !ok || ov.deleting;
        });
        sheet.appendChild(field);
      }

      const actions = document.createElement("div");
      actions.className = ov.error ? "btn-row" : "btn-stack";

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = ov.error ? "btn sec" : "btn ghost";
      cancelBtn.textContent = "取消";
      cancelBtn.disabled = ov.deleting;
      cancelBtn.addEventListener("click", () => {
        playState.overlay = null;
        renderPlayScreen();
      });

      submitBtn = document.createElement("button");
      submitBtn.type = "button";
      submitBtn.className = "btn danger";
      const matchOk = !requireName || ov.input.trim().toLowerCase() === db.display.toLowerCase();
      submitBtn.disabled = ov.deleting || !matchOk;
      if (ov.deleting) {
        const sp = icon("loader", 15);
        sp.classList.add("spin");
        submitBtn.appendChild(sp);
        submitBtn.appendChild(document.createTextNode("正在删除…"));
      } else if (ov.error) {
        submitBtn.textContent = "重试删除";
      } else if (isCurrent && !isLast) {
        submitBtn.textContent = "切换并删除本机副本";
      } else if (db.version > 0) {
        submitBtn.textContent = "删除本机副本";
      } else {
        submitBtn.textContent = "永久删除「" + db.display + "」";
      }

      submitBtn.addEventListener("click", () => {
        if (ov.deleting) return;
        ov.deleting = true;
        ov.error = null;
        renderOverlay();
        logTrace("<b>delete_database</b>(" + db.name + ") · ai::lifecycle::begin_switch()");
        setTimeout(() => {
          if (playState.failNextDelete) {
            ov.deleting = false;
            ov.error = "数据库文件正被其他任务占用，原数据未受影响，请重试。";
            playState.failNextDelete = false;
            playFailCheck.checked = false;
            logTrace("<b>ABORT</b> · DB_BUSY：未修改 setting.json，原目录完整保留", "err");
            renderOverlay();
            return;
          }
          if (isCurrent && ov.switchTo) {
            logTrace("set_active_database(" + ov.switchTo + ") → 卸载旧库宿主");
            playState.active = ov.switchTo;
          } else if (isLast) {
            playState.active = "";
          }
          logTrace(
            "rename → .deleting-uuid → mutate setting.json" +
              (db.sharedResources
                ? " → replica-resources 引用>0（保留共用附件）"
                : " → remove_dir_all")
          );
          playState.databases = playState.databases.filter(d => d.name !== db.name);
          playState.overlay = null;
          const freed = db.sharedResources ? (db.sizeMB * 0.62).toFixed(1) : db.sizeMB.toFixed(1);
          logTrace("DONE · 已释放 " + freed + " MB", "ok");
          showToast("已删除「" + db.display + "」，释放 " + freed + " MB");
          renderPlayScreen();
        }, 700);
      });

      if (ov.error) {
        actions.appendChild(cancelBtn);
        actions.appendChild(submitBtn);
      } else {
        actions.appendChild(submitBtn);
        actions.appendChild(cancelBtn);
      }
      sheet.appendChild(actions);
      playOverlay.appendChild(sheet);
    }
  }

  // 右侧策略控件绑定
  function syncPolicyButtons() {
    document.querySelectorAll("[data-policy]").forEach(group => {
      const key = group.getAttribute("data-policy");
      const current = String(playState.policy[key]);
      group.querySelectorAll("button").forEach(btn => {
        btn.classList.toggle("on", btn.dataset.val === current);
      });
    });
  }

  document.querySelectorAll("[data-policy] button").forEach(btn => {
    btn.addEventListener("click", () => {
      const key = btn.closest("[data-policy]").getAttribute("data-policy");
      const val = btn.dataset.val;
      if (key === "allowCurrent" || key === "allowLast") {
        playState.policy[key] = val === "true";
      } else {
        playState.policy[key] = val;
      }
      playState.overlay = null;
      syncPolicyButtons();
      logTrace("策略切换：" + key + " = " + val);
      renderPlayScreen();
    });
  });

  playNewBtn.addEventListener("click", () => {
    if (playState.busy) return;
    playState.overlay = { type: "create", input: "", error: null };
    renderOverlay();
  });

  playBusyCheck.addEventListener("change", () => {
    playState.busy = playBusyCheck.checked;
    playState.overlay = null;
    logTrace(playState.busy ? "模拟进入同步 / 空间优化忙态（禁用操作）" : "忙态已解除");
    renderPlayScreen();
  });

  playFailCheck.addEventListener("change", () => {
    playState.failNextDelete = playFailCheck.checked;
    if (playState.failNextDelete) {
      logTrace("已启用：下一次删除将模拟文件被占用失败");
    }
  });

  playResetBtn.addEventListener("click", () => {
    playState.databases = INITIAL_DBS();
    playState.active = "工作资料.db";
    playState.busy = false;
    playState.failNextDelete = false;
    playState.overlay = null;
    playBusyCheck.checked = false;
    playFailCheck.checked = false;
    playLog.innerHTML = "";
    logTrace("已重置 3 个演示数据库（工作资料 / 读书笔记 / data）");
    renderPlayScreen();
  });

  syncPolicyButtons();
  logTrace("就绪：点非当前库右侧「⋯」试玩删除流程");
  renderPlayScreen();
})();

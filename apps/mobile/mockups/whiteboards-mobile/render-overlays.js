/* 交互浮层渲染器（手机 BottomSheet ↔ iPad 居中卡片）
 * 覆盖：新建/编辑白板、单卡更多菜单、多页可视化直达、删除影响核验、离线草稿恢复、排序与批量加标签。
 */
window.WbMockOverlays = (function () {
  const { icon } = window.WbMockIcons;
  const { renderSchematic } = window.WbMockSchematics;
  const { rankTags, elementTotal, formatRelativeTime } = window.WbMockData;

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function wrapSheet(title, subtitle, bodyHtml, extraClass = "") {
    return `
      <div class="overlay-root open">
        <div class="overlay-scrim" data-act="close-overlay"></div>
        <div class="sheet-panel ${extraClass}" role="dialog" aria-modal="true">
          <div class="sheet-handle"></div>
          <div class="sheet-head">
            <div class="sheet-head-title">
              <h3>${esc(title)}</h3>
              ${subtitle ? `<div class="sheet-head-sub">${esc(subtitle)}</div>` : ""}
            </div>
            <button class="icon-btn" data-act="close-overlay" aria-label="关闭">${icon("x", 18)}</button>
          </div>
          <div class="sheet-body scroll-y">${bodyHtml}</div>
        </div>
      </div>
    `;
  }

  function renderFormSheet(state) {
    const ov = state.overlay;
    const isEdit = ov.type === "edit";
    const knownTags = rankTags(state.boards).map(t => t.name);
    const chosen = new Set(ov.tags || []);
    const allTags = [...new Set([...knownTags, ...chosen])];

    return wrapSheet(
      isEdit ? "编辑白板信息" : "新建白板",
      isEdit ? "修改标题、简介与标签会同步到桌面端" : "创建后立即进入无限画布",
      `
        <form data-form="board-info" style="display:flex;flex-direction:column;gap:14px;">
          <div class="field-group">
            <label class="field-label">白板名称</label>
            <input class="paper-input" name="title" value="${esc(ov.title || "")}" placeholder="未命名白板" maxlength="120" />
          </div>
          <div class="field-group">
            <label class="field-label">简介（可选）</label>
            <input class="paper-input" name="description" value="${esc(ov.description || "")}" placeholder="一句话记录这块白板的主题" maxlength="160" />
          </div>
          <div class="field-group">
            <label class="field-label">标签</label>
            <div class="tag-pick-grid">
              ${allTags
                .map(
                  t => `
                <button type="button" class="filter-chip ${chosen.has(t) ? "on" : ""}"
                  data-act="toggle-form-tag" data-tag="${esc(t)}">
                  ${chosen.has(t) ? icon("check", 12, 2.5) : icon("hash", 11)}
                  <span>${esc(t)}</span>
                </button>
              `
                )
                .join("")}
            </div>
          </div>
          <div class="sheet-footer">
            <button type="button" class="btn-secondary" data-act="close-overlay">取消</button>
            <button type="submit" class="btn-primary">${isEdit ? "保存修改" : "创建并打开"}</button>
          </div>
        </form>
      `
    );
  }

  function renderActionsSheet(state) {
    const board = state.boards.find(b => b.boardId === state.overlay.boardId);
    if (!board) return "";
    const isLegacy = board.documentId === null;
    const multi = board.pages.length > 1;
    const sub = `${board.pages.length} 页 · ${elementTotal(board)} 元素 · ${formatRelativeTime(board.updateTime)}`;

    return wrapSheet(
      board.title || "未命名白板",
      sub,
      `
        <div class="action-list">
          ${
            !isLegacy
              ? `
            <button class="action-row" data-act="open-board" data-board-id="${board.boardId}" data-page-index="${board.activePageIndex || 0}">
              ${icon("open", 18)}
              <span>打开白板</span>
              <span class="action-hint">${esc(board.pages[board.activePageIndex || 0]?.name || "第 1 页")}</span>
            </button>
            ${
              multi
                ? `<button class="action-row" data-act="open-pages" data-board-id="${board.boardId}">
                    ${icon("files", 18)}
                    <span>选择要打开的页面</span>
                    <span class="action-hint">${board.pages.length} 页</span>
                  </button>`
                : ""
            }
            <div class="action-sep"></div>
            <button class="action-row" data-act="open-edit" data-board-id="${board.boardId}">
              ${icon("pencil", 18)}
              <span>编辑标题、简介与标签</span>
            </button>
            <button class="action-row" data-act="toggle-cover" data-board-id="${board.boardId}">
              ${icon(board.snapshot ? "imageOff" : "image", 18)}
              <span>${board.snapshot ? "移除自定义封面（恢复画布缩略图）" : "设为自定义封面"}</span>
            </button>
            <button class="action-row" data-act="start-batch-with" data-board-id="${board.boardId}">
              ${icon("checkSquare", 18)}
              <span>多选整理…</span>
            </button>
          `
              : `
            <div class="impact-box">
              <strong>此白板为旧版格式</strong>
              请先在桌面端打开一次完成自动升级，升级同步后即可在手机与 iPad 上完整编辑。
            </div>
          `
          }
          <div class="action-sep"></div>
          <button class="action-row danger" data-act="open-delete" data-board-id="${board.boardId}">
            ${icon("trash", 18)}
            <span>删除白板</span>
          </button>
        </div>
      `
    );
  }

  function renderPagesSheet(state) {
    const board = state.boards.find(b => b.boardId === state.overlay.boardId);
    if (!board) return "";
    return wrapSheet(
      board.title || "未命名白板",
      `共 ${board.pages.length} 页 · 点任意页面直接进入`,
      `
        <div class="page-pick-grid">
          ${board.pages
            .map(
              (p, idx) => `
            <button class="page-pick-card ${idx === (board.activePageIndex || 0) ? "active" : ""}"
              data-act="open-board" data-board-id="${board.boardId}" data-page-index="${idx}">
              <div class="wb-thumb" style="border-radius:9px;">
                ${p.elementCount > 0 && p.schematic ? renderSchematic(p.schematic) : `<div class="wb-blank-thumb">${icon("board", 16, 1.5)}</div>`}
              </div>
              <div class="page-pick-name">
                <span>${idx + 1}. ${esc(p.name)}</span>
                <small>${p.elementCount} 元素</small>
              </div>
            </button>
          `
            )
            .join("")}
        </div>
      `,
      "mode-wide"
    );
  }

  function renderDeleteSheet(state) {
    const board = state.boards.find(b => b.boardId === state.overlay.boardId);
    if (!board) return "";
    const totalEl = elementTotal(board);
    const projects = board.linkedProjects || [];
    return wrapSheet(
      "删除白板",
      board.title || "未命名白板",
      `
        <p style="font-size:13.5px;line-height:1.6;color:var(--tau-ink-2);">
          将移入「最近删除」（保留 7 天可恢复），同时包含其下 <strong>${board.pages.length} 页</strong>、共 <strong>${totalEl} 个元素</strong>。
        </p>
        ${
          projects.length > 0
            ? `
          <div class="impact-box">
            <strong>有 ${projects.length} 个项目引用了此白板</strong>
            <ul>${projects.map(p => `<li>${esc(p)}</li>`).join("")}</ul>
            删除后这些项目节点会自动解除关联，项目内其他文档不受影响。
          </div>
        `
            : ""
        }
        <div class="sheet-footer">
          <button class="btn-secondary" data-act="close-overlay">取消</button>
          <button class="btn-danger" data-act="confirm-delete" data-board-id="${board.boardId}">确认删除</button>
        </div>
      `
    );
  }

  function renderRecoverySheet(state) {
    const drafts = state.offlineDrafts;
    return wrapSheet(
      "离线共享白板草稿",
      "原稿保持不变；确认共享结束后可将本机草稿另存到白板列表",
      drafts.length === 0
        ? `<p style="font-size:13px;color:var(--tau-ink-2);padding:12px 0;">全部离线草稿已处理完成。</p>`
        : drafts
            .map(
              d => `
          <div class="recovery-card">
            <div class="recovery-card-head">
              <strong>${esc(d.title)}</strong>
              <span class="meta-pill ${d.missingAttachments ? "legacy" : "shared"}">
                ${d.missingAttachments ? "部分附件未缓存" : "完整可恢复"}
              </span>
            </div>
            <div class="recovery-card-meta">
              ${d.pages} 页 · 最近本地保存于 ${formatRelativeTime(d.updated)}
            </div>
            <div class="recovery-card-actions">
              <button class="btn-primary" style="height:34px;padding:0 12px;font-size:12.5px;"
                data-act="recover-draft" data-draft-id="${esc(d.id)}">
                ${d.receiptId ? "打开已恢复副本" : "恢复到白板列表"}
              </button>
              ${
                d.receiptId
                  ? `<button class="btn-secondary" style="height:34px;padding:0 12px;font-size:12.5px;color:var(--tau-danger);"
                      data-act="discard-draft" data-draft-id="${esc(d.id)}">清除草稿</button>`
                  : ""
              }
            </div>
          </div>
        `
            )
            .join(""),
      "mode-wide"
    );
  }

  function renderSortSheet(state) {
    const opts = [
      { id: "updated", label: "最近更新", desc: "按画布任意一页的最新修改排序" },
      { id: "created", label: "创建时间", desc: "按新建白板时间倒序" },
      { id: "title", label: "按名称", desc: "按中文拼音与字母顺序" },
    ];
    return wrapSheet(
      "排序方式",
      "",
      `
        <div class="action-list">
          ${opts
            .map(
              o => `
            <button class="action-row" data-act="set-sort-close" data-sort="${o.id}">
              <div style="flex:1;min-width:0;">
                <div style="font-weight:${state.sort === o.id ? "700" : "500"};">${o.label}</div>
                <div style="font-size:12px;color:var(--tau-ink-3);margin-top:2px;">${o.desc}</div>
              </div>
              ${state.sort === o.id ? `<span style="color:var(--tau-accent-text);">${icon("check", 18, 2.4)}</span>` : ""}
            </button>
          `
            )
            .join("")}
        </div>
      `
    );
  }

  function renderHeaderMenuSheet(state) {
    return wrapSheet(
      "白板列表",
      "",
      `
        <div class="action-list">
          <button class="action-row" data-act="batch-enter-close">
            ${icon("checkSquare", 18)}
            <span>批量选择与整理</span>
          </button>
          <button class="action-row" data-act="open-sort">
            ${icon("sort", 18)}
            <span>排序方式</span>
            <span class="action-hint">${state.sort === "updated" ? "最近更新" : state.sort === "created" ? "创建时间" : "按名称"}</span>
          </button>
          ${
            state.offlineDrafts.length > 0
              ? `<button class="action-row" data-act="open-recovery">
                  ${icon("cloudOff", 18)}
                  <span>离线白板草稿</span>
                  <span class="action-hint">${state.offlineDrafts.length} 份</span>
                </button>`
              : ""
          }
        </div>
      `
    );
  }

  function renderBatchTagSheet(state) {
    const tags = rankTags(state.boards).map(t => t.name);
    return wrapSheet(
      `为已选 ${state.batch.selected.length} 块白板添加标签`,
      "点击标签立即应用到全部选中项",
      `
        <div class="tag-pick-grid">
          ${tags
            .map(
              t => `
            <button class="filter-chip" style="height:34px;padding:0 13px;font-size:13px;"
              data-act="apply-batch-tag" data-tag="${esc(t)}">
              ${icon("tag", 13)}
              <span>${esc(t)}</span>
            </button>
          `
            )
            .join("")}
        </div>
      `
    );
  }

  function renderOverlay(state) {
    if (!state.overlay) return "";
    switch (state.overlay.type) {
      case "create":
      case "edit":
        return renderFormSheet(state);
      case "actions":
        return renderActionsSheet(state);
      case "pages":
        return renderPagesSheet(state);
      case "delete":
        return renderDeleteSheet(state);
      case "recovery":
        return renderRecoverySheet(state);
      case "sort":
        return renderSortSheet(state);
      case "header-menu":
        return renderHeaderMenuSheet(state);
      case "batch-tag":
        return renderBatchTagSheet(state);
      default:
        return "";
    }
  }

  return { renderOverlay };
})();

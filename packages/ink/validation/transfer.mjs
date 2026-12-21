export function packSheet(filter, ids, strokes, config, page, base) {
  const document = ids.document(strokes, config);
  return filter.transfer(JSON.stringify({ document, page, base }), true);
}

export function unpackSheet(filter, text) {
  return JSON.parse(filter.transfer(text.trim(), false));
}

export function exchangeDialog({ read, prepare, saveFile, close }) {
  const dialog = document.createElement("dialog");
  dialog.className = "ink-exchange";
  dialog.setAttribute("aria-label", "跨端互编");
  dialog.innerHTML = `
    <div><strong>跨端互编</strong><button type="button" data-close>关闭</button></div>
    <p>交换稿包含笔迹与编辑参数，不含原件和撤销记录。</p>
    <div><button data-copy>复制本页</button><button data-save>保存交换稿</button></div>
    <textarea rows="3" spellcheck="false" aria-label="交换稿" placeholder="在这里粘贴另一端的交换稿"></textarea>
    <input type="file" hidden>
    <div><button data-load>选择文件</button><button data-apply>检查导入</button></div>
    <p role="status"></p>`;
  const find = selector => dialog.querySelector(selector);
  const area = find("textarea");
  const status = find('[role="status"]');
  const apply = find("[data-apply]");
  let candidate,
    busy = false;
  function reset() {
    candidate = null;
    status.textContent = "";
    apply.textContent = "检查导入";
  }
  async function run(action) {
    if (busy) return;
    busy = true;
    try {
      await action();
    } catch (error) {
      reset();
      status.textContent = String(error).slice(0, 120);
    } finally {
      busy = false;
    }
  }
  area.oninput = reset;
  find("[data-close]").onclick = () => {
    if (!busy) dialog.close();
  };
  dialog.oncancel = event => {
    if (busy) event.preventDefault();
  };
  dialog.onclose = () => {
    dialog.remove();
    close();
  };
  find("[data-copy]").onclick = () =>
    run(async () => {
      reset();
      area.value = read();
      area.focus();
      area.select();
      try {
        await navigator.clipboard.writeText(area.value);
        status.textContent = "已复制，请在另一端粘贴";
      } catch {
        status.textContent = "已选中交换稿，请用系统菜单复制";
      }
    });
  find("[data-save]").onclick = () =>
    run(async () => {
      const text = read();
      const file = new File([text], "ink-lab.tauink", { type: "application/octet-stream" });
      if (saveFile) await saveFile(file);
      else {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(file);
        a.download = file.name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      }
    });
  const input = find("input");
  find("[data-load]").onclick = () => input.click();
  input.onchange = () =>
    run(async () => {
      const file = input.files[0];
      if (!file) return;
      input.value = "";
      reset();
      if (file.size > 34 * 1024 * 1024) throw Error("交换稿过大");
      area.value = await file.text();
      status.textContent = "已读取文件，请检查导入内容";
    });
  apply.onclick = () =>
    run(async () => {
      if (candidate) {
        await candidate.apply();
        dialog.close();
        return;
      }
      candidate = prepare(area.value);
      status.textContent = candidate.description;
      apply.textContent = "确认导入";
    });
  document.body.append(dialog);
  dialog.showModal();
  area.focus();
}

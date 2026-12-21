import "../../../../../packages/ink/validation/exchange.css";
import {
  exchangeDialog,
  packSheet,
  unpackSheet,
} from "../../../../../packages/ink/validation/transfer.mjs";
import { surface } from "./native.mjs";

export function exportSheet(editor, draft) {
  return packSheet(editor.filter, draft, editor.strokes, editor.config, draft.key, draft.token);
}

export function prepareImport({ editor, draft, save }, text) {
  const { page, base, document } = unpackSheet(editor.filter, text);
  if (page !== draft.key) throw Error("稿件不属于当前页面");
  if (base === null ? editor.strokes.length > 0 : base !== draft.token)
    throw Error("本机稿件已变化，请重新导出后编辑");
  const next = draft.restore(document, editor.strokes);
  // Check ordering and identity before touching the visible page or its undo stack.
  draft.diff(next.strokes, editor.config, editor.strokes);
  const token = draft.token;
  const original = editor.strokes;
  return {
    description: `将当前页的 ${original.length} 笔替换为 ${next.strokes.length} 笔，可撤销。`,
    async apply() {
      if (token !== draft.token || original !== editor.strokes) throw Error("页面已变化");
      editor.replace(next.strokes);
      await save();
    },
  };
}

export async function showExchange(context) {
  const { editor, native, draft, stop, refresh, flush, failed } = context;
  if (editor.suspended) return;
  stop();
  native.suspended = editor.suspended = true;
  const close = () => {
    native.suspended = editor.suspended = false;
    refresh();
  };
  try {
    await native.update();
    if ((await surface("metrics")).pending) throw Error("请等最后一笔确认后再互编");
    await flush();
    // A legacy file or untouched example needs a return address before leaving the device.
    if (!draft.token && editor.strokes.length) await context.save();
    exchangeDialog({
      read: () => exportSheet(editor, draft),
      prepare: text => prepareImport(context, text),
      saveFile: async file => surface("exportInk", { packet: await file.text() }),
      close,
    });
  } catch (error) {
    close();
    failed(error);
  }
}

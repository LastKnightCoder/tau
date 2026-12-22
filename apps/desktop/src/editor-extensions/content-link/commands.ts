import type { EditorCommand, EditorHotkey } from "@tau/editor";
import { mentionStores } from "./stores/createMentionPanelStore";

/** 提及面板（@）打开时的键盘管理。未命中时不拦默认 */
export const mentionCommands: EditorCommand[] = [
  {
    id: "host.content-link.mention-dismiss",
    title: "关闭提及面板",
    run: (editor, ctx) => {
      const store = mentionStores.get(editor);
      if (!store) return;
      const { mentionPanelVisible, reset } = store.getState();
      if (!mentionPanelVisible) return;
      reset();
      ctx.event?.preventDefault();
      ctx.event?.stopPropagation();
    },
  },
  {
    id: "host.content-link.mention-backspace",
    title: "提及面板删除字符",
    run: editor => {
      const store = mentionStores.get(editor);
      if (!store) return;
      const { mentionPanelVisible, inputValue, trigger, setState, reset } = store.getState();
      if (!mentionPanelVisible) return;
      if (inputValue.length <= trigger.length) {
        // 只剩触发词时，关闭面板、让字符正常删除
        reset();
        return;
      }
      // 删一个字符并更新面板位置
      setTimeout(() => {
        const selection = window.getSelection();
        if (selection && selection.rangeCount > 0) {
          const range = selection.getRangeAt(0);
          const rect = range.getBoundingClientRect();
          setState({
            inputValue: inputValue.slice(0, inputValue.length - 1),
            position: {
              x: rect.left,
              y: rect.top + rect.height,
            },
          });
        }
      }, 0);
    },
  },
  {
    id: "host.content-link.mention-next",
    title: "提及面板下一项",
    run: (editor, ctx) => {
      const store = mentionStores.get(editor);
      if (!store) return;
      const { mentionPanelVisible, setActiveIndex } = store.getState();
      if (!mentionPanelVisible) return;
      setActiveIndex(true);
      ctx.event?.preventDefault();
    },
  },
  {
    id: "host.content-link.mention-prev",
    title: "提及面板上一项",
    run: (editor, ctx) => {
      const store = mentionStores.get(editor);
      if (!store) return;
      const { mentionPanelVisible, setActiveIndex } = store.getState();
      if (!mentionPanelVisible) return;
      setActiveIndex(false);
      ctx.event?.preventDefault();
    },
  },
  {
    id: "host.content-link.mention-confirm",
    title: "提及面板确认",
    run: (editor, ctx) => {
      const store = mentionStores.get(editor);
      if (!store) return;
      const { mentionPanelVisible, selectItem, activeIndex } = store.getState();
      if (!mentionPanelVisible) return;
      selectItem(activeIndex);
      ctx.event?.preventDefault();
    },
  },
];

export const mentionHotkeys: EditorHotkey[] = [
  { key: "escape", command: "host.content-link.mention-dismiss" },
  { key: "backspace", command: "host.content-link.mention-backspace" },
  { key: "ArrowDown", command: "host.content-link.mention-next" },
  { key: "ArrowUp", command: "host.content-link.mention-prev" },
  { key: "enter", command: "host.content-link.mention-confirm" },
];

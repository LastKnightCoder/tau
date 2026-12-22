import { useLayoutEffect, useMemo } from "react";
import { useSlateStatic } from "slate-react";
import type { ExtensionLayerProps } from "@tau/editor/api";
import { createMentionPanelStore, mentionStores } from "../stores/createMentionPanelStore";
import { MentionPanelContext } from "../stores/MentionPanelContext";
import MentionPanel from "./MentionPanel";

export function MentionPanelLayer({ readOnly }: ExtensionLayerProps) {
  return readOnly ? null : <EditableMentionPanel />;
}

function EditableMentionPanel() {
  const editor = useSlateStatic();
  const store = useMemo(() => createMentionPanelStore(editor), [editor]);
  const visible = store(state => state.mentionPanelVisible);

  useLayoutEffect(() => {
    mentionStores.set(editor, store);
    return () => {
      mentionStores.delete(editor);
      store.getState().reset();
    };
  }, [editor, store]);

  if (!visible) return null;
  return (
    <MentionPanelContext.Provider value={store}>
      <MentionPanel editor={editor} />
    </MentionPanelContext.Provider>
  );
}

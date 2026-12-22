import { useMemo } from "react";
import { createStore, useStore } from "zustand";
import type { ChatInput } from "../services/aiChat/chatController";
import type { ChatDrafts } from "../features/aiChat/ChatComposer";
import type { ChatHandoff } from "../features/aiChat/ChatWorkspace";

export interface LinkedChatState {
  drafts: ChatDrafts;
  selection?: { id: string; isNew: boolean };
  select(id: string): void;
  openNew(): void;
  accepted(id: string): void;
  handoffs: Map<string, ChatHandoff>;
  promote(input: ChatInput): void;
}

function createLinkedChatStore() {
  return createStore<LinkedChatState>((set, get) => {
    let draftId: string | undefined;
    // 首次从选段进入时，关联会话可能还在加载。
    let initialInput: ChatInput | undefined;
    const select = (id: string, isNew = false) => {
      set({ selection: { id, isNew } });
      if (initialInput) {
        const input = initialInput;
        initialInput = undefined;
        get().promote(input);
      }
    };
    return {
      drafts: new Map(),
      handoffs: new Map(),
      select,
      openNew() {
        draftId ??= crypto.randomUUID();
        select(draftId, true);
      },
      accepted(id) {
        if (draftId === id) draftId = undefined;
      },
      promote(input) {
        const id = get().selection?.id;
        if (!id) {
          initialInput = input;
          return;
        }
        const handoff: ChatHandoff = {
          input,
          consume() {
            if (get().handoffs.get(id) !== handoff) return;
            const handoffs = new Map(get().handoffs);
            handoffs.delete(id);
            set({ handoffs });
          },
        };
        set({ handoffs: new Map(get().handoffs).set(id, handoff) });
      },
    };
  });
}

// 生命周期跟随来源页面，切换会话、抽屉重挂和页面保活都不应重置草稿。
export function useLinkedChatState(scope: string) {
  const store = useMemo(createLinkedChatStore, [scope]);
  return useStore(store);
}

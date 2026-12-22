import { useMemo } from "react";
import { usePageLifecycle } from "../../router";
import { getPendingAiShareImages, clearPendingAiShareImages } from "../shareIntake/shareAiHandoff";
import { ChatWorkspace, type ChatHandoff } from "./ChatWorkspace";
import type { ContentChatTarget } from "./contentChat";

export function ChatPage(props: {
  sessionId: string;
  isNew: boolean;
  prompt?: string;
  content?: ContentChatTarget;
}) {
  const { sessionId, prompt, isNew } = props;
  usePageLifecycle({ onDestroy: () => clearPendingAiShareImages(sessionId) });
  const handoff = useMemo<ChatHandoff | undefined>(() => {
    if (!prompt || !isNew) return;
    const images = getPendingAiShareImages(sessionId);
    return {
      input: { text: prompt, ...(images.length ? { images } : {}) },
      consume: () => clearPendingAiShareImages(sessionId),
    };
  }, [prompt, isNew, sessionId]);
  return (
    <div className="bg-page fixed inset-0 z-50">
      <div className="mobile-kb-screen bg-page flex flex-col">
        <ChatWorkspace
          sessionId={sessionId}
          isNew={isNew}
          content={props.content}
          handoff={handoff}
        />
      </div>
    </div>
  );
}

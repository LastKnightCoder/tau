import { lazy, Suspense, useSyncExternalStore } from "react";
import { ErrorBoundary } from "@tau/ui";
import { backgroundBoards } from "@/services/whiteboard-documents/background";
const Canvas = lazy(async () => ({
  default: (await import("./components/DocumentBoardCanvas")).DocumentBoardCanvas,
}));

export function BackgroundWhiteboards() {
  const requests = useSyncExternalStore(backgroundBoards.subscribe, backgroundBoards.snapshot);
  if (!requests.length) return null;
  return (
    <div
      aria-hidden
      inert
      style={{
        position: "fixed",
        inset: 0,
        width: 0,
        height: 0,
        overflow: "hidden",
        opacity: 0,
        pointerEvents: "none",
      }}
    >
      {requests.map(r => (
        <ErrorBoundary key={r.key} fallback={null} onError={r.fail}>
          <Suspense fallback={null}>
            <div style={{ position: "relative", width: 1024, height: 768 }}>
              <Canvas
                contentId={r.contentId}
                documentId={r.documentId}
                pageId={r.pageId}
                background={r}
              />
            </div>
          </Suspense>
        </ErrorBoundary>
      ))}
    </div>
  );
}

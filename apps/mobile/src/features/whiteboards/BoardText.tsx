import { useCallback, useEffect, useRef } from "react";
import { Editor, type EditorKit, type EditorRef } from "@tau/editor";
import { isManagedResource } from "@tau/collaboration";
import { IResourceService } from "@tau/shared/host-services";
import type { WhiteboardRichTextService } from "@tau/whiteboard/extensions";
import { mobileContentMetrics, mobileContentPlugins } from "../../app/plugins/content";
import { getMobileContentKit } from "../../services/editorKit";
import { mobileImportFromMarkdown } from "../../services/editorRegistry";
import type { MobileBoardSession } from "./session";
import { useMobileEditorToolbarController } from "../cards/editorToolbar/useMobileEditorToolbarController";

export async function prepareBoardText() {
  const kit = getMobileContentKit();
  const editor = await mobileContentPlugins.prepareEditorContracts(kit.extensions);
  return { kit, editor };
}

export function createBoardText(
  base: EditorKit,
  session: Pick<MobileBoardSession, "uploadResource" | "resolve">
): WhiteboardRichTextService {
  const resource = base.registry.get(IResourceService);
  const kit = base.extend({
    services: [
      register =>
        register(IResourceService, {
          ...resource,
          upload: async (file, options) => {
            options?.signal?.throwIfAborted();
            return session.uploadResource({ name: file.name, mime: file.type, blob: file });
          },
          remoteResourceToLocal: url =>
            isManagedResource(url) || !resource.remoteResourceToLocal
              ? session.resolve(url)
              : resource.remoteResourceToLocal(url),
        }),
    ],
  });
  return {
    kit: () => kit,
    Editor: ({ contentId: _contentId, editingContext: _context, ...props }) => (
      <Editor {...props} kit={kit} />
    ),
    countWords: content => mobileContentMetrics.count(content),
    extractText: content => mobileContentMetrics.extractText(content, kit.assembly.elementKinds),
    importMarkdown: mobileImportFromMarkdown,
  };
}

export function useBoardTextToolbar() {
  const editorRef = useRef<EditorRef | null>(null);
  const toolbar = useMobileEditorToolbarController({ editorRef });
  const { handleEditorBlur, handleEditorFocus, syncSelection, isToolbarVisible } = toolbar;
  const setEditor = useCallback(
    (editor: EditorRef | null) => {
      // 切换到插入或样式面板时正文会失焦，仍需在原编辑器的选区执行操作。
      if (!editor) return handleEditorBlur();
      editorRef.current = editor;
      handleEditorFocus();
    },
    [handleEditorBlur, handleEditorFocus]
  );

  useEffect(() => {
    if (!isToolbarVisible) return;
    document.addEventListener("selectionchange", syncSelection);
    return () => document.removeEventListener("selectionchange", syncSelection);
  }, [isToolbarVisible, syncSelection]);
  return { toolbar, setEditor };
}

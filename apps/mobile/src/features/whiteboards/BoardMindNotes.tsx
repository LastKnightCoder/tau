import { useEffect, useRef, useState } from "react";
import { useMemoizedFn } from "ahooks";
import type { createWhiteboardBinding } from "@tau/whiteboard/collaboration";
import { useNavigator } from "../../router";
import { useMobileI18n } from "../../services/i18n-react";
import { assertContentWriteContext } from "../../services/content-write-context";
import { createContent } from "../../services/tauri";
import { toast } from "../../components/toast";
import MobileConfirmDialog from "../../components/MobileConfirmDialog";
import ContentLinkPickerSheet from "../cards/editorExtensions/ContentLinkPickerSheet";
import type { MobileBoardSession } from "./session";

type Binding = ReturnType<typeof createWhiteboardBinding>;
type Target = { id: string; valid(): boolean };
type Request = Target & { mode: "select" | "unlink" };

export function BoardMindNotes({
  binding,
  session,
}: {
  binding: Binding;
  session: MobileBoardSession;
}) {
  const nav = useNavigator();
  const { t } = useMobileI18n();
  const [request, setRequest] = useState<Request | null>(null);
  const busy = useRef(false);
  const { context, client } = session;

  const link = useMemoizedFn(async (target: Target, existing?: number) => {
    if (busy.current) return;
    const current = binding.board?.captureWriteSession();
    busy.current = true;
    try {
      assertContentWriteContext(context);
      if (!target.valid()) throw new Error();
      const contentId =
        existing ??
        (await createContent(
          {
            content: [{ type: "paragraph", children: [{ type: "formatted", text: "" }] }],
          },
          context
        ));
      if (!target.valid() || !(await binding.linkEntity(target.id, "content", contentId)))
        throw new Error();
      if (!existing) {
        await client.flush();
        assertContentWriteContext(context);
        if (!client.isDisposed && current?.()) nav.push("contentDetail", { contentId });
      }
    } catch {
      toast.error(t("whiteboard.actionError"));
    } finally {
      busy.current = false;
      setRequest(null);
    }
  });

  useEffect(() => {
    const board = binding.board;
    if (!board) return;
    // 弹窗返回时原页、原节点与原关联都必须仍然有效。
    const capture = (id: string): Target | undefined => {
      const node = board.extensions?.api.getElement(id);
      if (!node || node.type !== "mind-node" || busy.current) return;
      const valid = board.captureSubmission(node);
      if (!valid()) return;
      return { id, valid: () => binding.board === board && valid() };
    };
    const select = (id: string) => {
      const target = capture(id);
      if (target) setRequest({ ...target, mode: "select" });
    };
    const unlink = (id: string) => {
      const target = capture(id);
      if (target) setRequest({ ...target, mode: "unlink" });
    };
    const create = (id: string) => {
      const target = capture(id);
      if (target && !board.extensions?.api.getElement(id)?.entity) void link(target);
    };
    board.on("tau.mind.create-note", create);
    board.on("tau.mind.select-note", select);
    board.on("tau.mind.confirm-unlink-note", unlink);
    return () => {
      board.off("tau.mind.create-note", create);
      board.off("tau.mind.select-note", select);
      board.off("tau.mind.confirm-unlink-note", unlink);
    };
  }, [binding, link]);

  if (!request) return null;
  const close = () => setRequest(null);
  if (request.mode === "select") {
    return (
      <ContentLinkPickerSheet
        open
        onClose={close}
        onSelect={item => void link(request, item.contentId)}
      />
    );
  }
  return (
    <MobileConfirmDialog
      open
      title={t("whiteboard.unlinkNote")}
      description={t("whiteboard.unlinkNoteHint")}
      onCancel={close}
      onConfirm={() => {
        try {
          assertContentWriteContext(context);
          if (!request.valid()) throw new Error();
          binding.unlinkEntity(request.id);
        } catch {
          toast.error(t("whiteboard.actionError"));
        } finally {
          close();
        }
      }}
    />
  );
}

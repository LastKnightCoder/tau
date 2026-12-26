import { useMemo, useSyncExternalStore } from "react";
import { whiteboardDocumentEntry } from "@/services/whiteboard-documents/registry";
import type { WhiteboardDocumentClient } from "@/services/whiteboard-documents/client";
import type { WhiteboardDirectoryEntry } from "@/types";
import type { SheetId } from "./components/SheetBar";

const empty = () => undefined;
const idle = () => empty;

function directory(client: WhiteboardDocumentClient | undefined) {
  if (!client || client.isDisposed || !client.doc.share.has("meta")) return;
  const { model } = client;
  const read = () => ({ title: model.title.toString(), pages: model.readPageHeaders() });
  let value = read();
  return {
    getSnapshot: () => value,
    subscribe(notify: () => void) {
      if (client.isDisposed) return empty;
      const refresh = () => {
        if (client.isDisposed) return;
        value = read();
        notify();
      };
      model.pages.observeDeep(refresh);
      model.pageOrder.observe(refresh);
      model.title.observe(refresh);
      refresh();
      return () => {
        model.pages.unobserveDeep(refresh);
        model.pageOrder.unobserve(refresh);
        model.title.unobserve(refresh);
      };
    },
  };
}

// 房间新增页在结束共享前没有个人库行号。只用原页打开租约，切页始终按逻辑身份。
export function useBoardSheets(
  board: WhiteboardDirectoryEntry | null,
  databaseName: string,
  selected?: SheetId
) {
  const initial =
    board?.whiteboardContentList.find(page => page.id === selected) ??
    board?.whiteboardContentList[0];
  const id = initial?.data.documentId;
  const entry = useMemo(
    () =>
      id && initial?.id
        ? whiteboardDocumentEntry({ databaseName, contentId: initial.id }, id)
        : undefined,
    [databaseName, id, initial?.id]
  );
  const session = useSyncExternalStore(entry?.subscribe ?? idle, entry?.getSnapshot ?? empty);
  const live = useMemo(() => directory(session?.client), [session?.client]);
  const room = useSyncExternalStore(live?.subscribe ?? idle, live?.getSnapshot ?? empty);
  return useMemo(() => {
    const headers = board?.whiteboardContentList ?? [];
    const byPage = new Map(headers.map(header => [header.data.pageId, header]));
    const pages = room
      ? room.pages.map(page => ({
          id: byPage.get(page.id)?.id ?? page.id,
          name: page.title,
          pageId: page.id,
        }))
      : headers.map(header => ({ id: header.id, name: header.name, pageId: header.data.pageId }));
    const activePage =
      pages.find(
        page => page.id === selected || (typeof selected === "string" && page.pageId === selected)
      ) ??
      pages.find(page => page.id === board?.activeWhiteboardContentId) ??
      pages[0];
    const header =
      headers.find(item => item.id === activePage?.id) ??
      (room && headers[0] && activePage
        ? {
            ...headers[0],
            name: activePage.name,
            data: { ...headers[0].data, pageId: activePage.pageId },
          }
        : undefined);
    return {
      pages,
      activePage,
      activeId: activePage?.id ?? null,
      header,
      shared: !!room,
      title: room?.title ?? board?.title ?? "",
    };
  }, [room, board, selected]);
}

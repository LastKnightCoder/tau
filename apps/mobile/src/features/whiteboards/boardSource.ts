import { openUrl } from "@tauri-apps/plugin-opener";
import type { ContentEntityReference } from "@tau/db-schema/content-identities";
import type { useNavigator } from "../../router";
import type { BoardElement } from "@tau/whiteboard";
import type { MobileBoardSession } from "./session";

export function checkedUrl(value: string) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new Error("无效链接");
  return url.href;
}

export async function openBoardSource(
  session: MobileBoardSession,
  nav: ReturnType<typeof useNavigator>,
  element: BoardElement
) {
  if (element.type === "webview") return openUrl(checkedUrl(element.url));
  const ref: ContentEntityReference | undefined = element.entity ?? element.source?.entity;
  const source = ref && (await session.source(ref));
  if (!ref || !source) throw new Error("引用不可用");
  switch (ref.kind) {
    case "whiteboard":
      if (source.documentId)
        return nav.push("whiteboard", { kind: "document", id: source.documentId });
      break;
    case "whiteboard-content":
      if (source.documentId) return nav.push("whiteboard", { kind: "page", id: String(source.id) });
      break;
    case "pdf":
      return nav.push("ebookDetail", { kind: "pdf", id: source.id });
    case "card":
      return nav.push("contentDetail", { cardId: source.id });
    case "article":
      return nav.push("articleEditor", { articleId: source.id });
    case "project-item":
      if (source.projectItemType === "white-board")
        return nav.push("whiteboard", { kind: "project", id: String(source.id) });
      if (source.projectItemType === "document" && source.contentId)
        return nav.push("projectDocEditor", { itemId: source.id, projectTitle: "" });
      break;
    case "content":
      return nav.push("contentDetail", { contentId: source.id });
    case "diary-moment":
      if (source.contentId)
        return nav.push("contentDetail", { contentId: source.contentId, fromDiary: true });
      break;
  }
  throw new Error("原文无法打开");
}

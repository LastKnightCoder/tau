import { pdfText } from "@/features/pdfs/i18n";
import { chooseBookReference, type BookReferenceIdentity } from "@tau/epub-engine/reference";
import { bindDatabaseCommands, getWindowReadConnection } from "./command-context";
import type { EbookReferenceElement } from "@/editor-extensions/ebook-ref/types";
import useSettingStore from "@/stores/useSettingStore";
import { getActivePageChatContext } from "./active-page-chat-context";
import { openPage } from "./page-navigation";

export async function navigateEbookReference(
  target: Pick<
    EbookReferenceElement,
    "databaseName" | "bookId" | "chapterIndex" | "cfi" | "annotationId"
  > &
    BookReferenceIdentity
): Promise<void> {
  const database = useSettingStore.getState().setting.database.active;
  {
    const connection = getWindowReadConnection(database);
    if (!connection) throw new Error("资料库未就绪");
    const { getEbookAnnotations, getEbookLibrary } = await import("@/commands/ebook");
    const commands = bindDatabaseCommands({ getEbookAnnotations, getEbookLibrary }, connection);
    const source = await chooseBookReference(await commands.getEbookLibrary(), target, {
      choose: pdfText("ref.choose"),
      cancel: pdfText("ref.cancel"),
    });
    if (!source && target.bookCreatedAt === undefined) return;
    if (!source) throw new Error("找不到唯一的原书");
    const matches =
      target.annotationCreatedAt === undefined
        ? []
        : (await commands.getEbookAnnotations(source.id)).filter(
            row => row.createTime === target.annotationCreatedAt
          );
    if (getWindowReadConnection(database) !== connection) throw new Error("资料库已切换");
    target = {
      ...target,
      bookId: source.id,
      cfi: matches.length === 1 ? matches[0].cfi || target.cfi : target.cfi,
      annotationId: matches.length === 1 ? matches[0].id : undefined,
    };
  }
  const active = getActivePageChatContext("ebook-detail");
  if (active?.entityId === target.bookId) {
    if (target.annotationId && active.onNavigateEbookAnnotation?.(target.annotationId)) return;
    if (
      active.onNavigateEbookCitation?.({
        bookId: target.bookId,
        chapterIndex: target.chapterIndex,
        cfi: target.cfi,
      })
    ) {
      return;
    }
  }
  await openPage("ebook-detail", {
    bookId: target.bookId,
    chapter: target.chapterIndex,
    ...(target.cfi ? { cfi: target.cfi } : {}),
    ...(target.annotationId ? { annotation: target.annotationId } : {}),
  });
}

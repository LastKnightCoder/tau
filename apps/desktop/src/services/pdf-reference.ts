import { pdfText } from "@/features/pdfs/i18n";
import { chooseBookReference, type BookReferenceIdentity } from "@tau/epub-engine/reference";
import { bindDatabaseCommands, getWindowReadConnection } from "./command-context";
import type { PdfReferenceElement } from "@/editor-extensions/pdf-ref/types";
import useSettingStore from "@/stores/useSettingStore";
import { getActivePageChatContext } from "./active-page-chat-context";
import { openPage } from "./page-navigation";

export async function navigatePdfReference(
  target: Pick<PdfReferenceElement, "databaseName" | "pdfId" | "pageNumber" | "annotationId"> &
    BookReferenceIdentity
): Promise<void> {
  const database = useSettingStore.getState().setting.database.active;
  {
    const connection = getWindowReadConnection(database);
    if (!connection) throw new Error("资料库未就绪");
    const { getPdfAnnotations, getPdfLibrary } = await import("@/commands/pdf");
    const commands = bindDatabaseCommands({ getPdfAnnotations, getPdfLibrary }, connection);
    const source = await chooseBookReference(await commands.getPdfLibrary(), target, {
      choose: pdfText("ref.choose"),
      cancel: pdfText("ref.cancel"),
    });
    if (!source && target.bookCreatedAt === undefined) return;
    if (!source) throw new Error("找不到唯一的原书");
    const matches =
      target.annotationCreatedAt === undefined
        ? []
        : (await commands.getPdfAnnotations(source.id)).filter(
            row =>
              row.createTime === target.annotationCreatedAt &&
              row.annotation.pageIndex === target.pageNumber - 1
          );
    if (getWindowReadConnection(database) !== connection) throw new Error("资料库已切换");
    target = {
      ...target,
      pdfId: source.id,
      annotationId: matches.length === 1 ? matches[0].id : undefined,
    };
  }
  const active = getActivePageChatContext("pdf-detail");
  if (active?.entityId === target.pdfId) {
    if (target.annotationId && active.onNavigatePdfAnnotation?.(target.annotationId)) return;
    if (active.onNavigatePdfCitation?.({ pdfId: target.pdfId, pageNumber: target.pageNumber }))
      return;
  }
  await openPage("pdf-detail", {
    pdfId: target.pdfId,
    page: target.pageNumber,
    ...(target.annotationId ? { annotation: target.annotationId } : {}),
  });
}

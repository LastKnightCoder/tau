/** 引用携带原件和出生信息。跨端同步可能重新分配书籍和标注的整数 ID。 */
export interface BookReferenceIdentity {
  databaseName?: string;
  librarySourceId?: string;
  bookCreatedAt?: number;
  bookHash?: string;
  annotationCreatedAt?: number;
}

export function resolveBookReference<
  T extends { createTime: number; sourceId?: string | null; contentHash?: string | null },
>(books: readonly T[], reference: BookReferenceIdentity): T | undefined {
  if (reference.bookCreatedAt === undefined) return;
  const matches = books.filter(
    book =>
      (!reference.librarySourceId || reference.librarySourceId === book.sourceId) &&
      book.createTime === reference.bookCreatedAt &&
      (!reference.bookHash || book.contentHash === reference.bookHash)
  );
  return matches.length === 1 ? matches[0] : undefined;
}

/** 缺少出生信息的旧引用只保留页码或章节，不默认选中本机同号书。 */
export async function chooseBookReference<
  T extends {
    fileName: string;
    title?: string | null;
    createTime: number;
    sourceId?: string | null;
    contentHash?: string | null;
  },
>(
  books: readonly T[],
  reference: BookReferenceIdentity,
  labels: { choose: string; cancel: string }
): Promise<T | undefined> {
  if (reference.bookCreatedAt !== undefined) return resolveBookReference(books, reference);
  const candidates = books.filter(
    book =>
      (!reference.librarySourceId || book.sourceId === reference.librarySourceId) &&
      (!reference.bookHash || book.contentHash === reference.bookHash)
  );
  if (!candidates.length) throw new Error("BOOK_SOURCE_MISSING");
  const dialog = document.createElement("dialog");
  const heading = document.createElement("h3");
  heading.textContent = labels.choose;
  dialog.setAttribute("aria-label", labels.choose);
  dialog.style.cssText =
    "margin:auto;padding:1em;border:none;border-radius:12px;max-width:min(90vw,32em);max-height:75vh;overflow:auto;color:CanvasText;background:Canvas";
  dialog.append(heading);
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = labels.cancel;
  cancel.autofocus = true;
  cancel.style.cssText = "position:sticky;top:0;background:Canvas;padding:.6em";
  const optionList = document.createElement("div");
  dialog.append(cancel, optionList);
  return new Promise((resolve, reject) => {
    let selected: T | undefined;
    cancel.onclick = () => dialog.close();
    dialog.onclose = () => {
      dialog.remove();
      resolve(selected);
    };
    for (const book of candidates) {
      const button = document.createElement("button");
      button.type = "button";
      button.style.cssText =
        "display:block;text-align:start;width:100%;padding:.8em;overflow-wrap:anywhere;border-top:1px solid GrayText";
      button.textContent = [
        book.title,
        book.fileName,
        new Date(book.createTime).toLocaleString(),
        book.contentHash?.slice(0, 12),
      ]
        .filter(Boolean)
        .join(" · ");
      button.onclick = () => {
        selected = book;
        dialog.close();
      };
      optionList.append(button);
    }
    document.body.append(dialog);
    try {
      dialog.showModal();
    } catch (error) {
      dialog.remove();
      reject(error);
    }
  });
}

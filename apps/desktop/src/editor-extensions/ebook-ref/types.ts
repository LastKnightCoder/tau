import type { BookReferenceIdentity } from "@tau/epub-engine/reference";
import type { FormattedText } from "@tau/editor";

export interface EbookReferenceElement extends BookReferenceIdentity {
  type: "ebook-ref";
  bookId: number;
  chapterIndex: number;
  cfi?: string;
  annotationId?: number;
  label?: string;
  children: FormattedText[];
}

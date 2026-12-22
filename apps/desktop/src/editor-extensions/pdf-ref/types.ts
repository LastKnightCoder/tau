import type { BookReferenceIdentity } from "@tau/epub-engine/reference";
import type { FormattedText } from "@tau/editor";

export interface PdfReferenceElement extends BookReferenceIdentity {
  type: "pdf-ref";
  pdfId: number;
  pageNumber: number;
  annotationId?: number;
  label?: string;
  children: FormattedText[];
}

import { defineElement, defineExtension } from "@tau/editor";
import { EbookRefView, PdfRefView } from "./BookRefViews";
export const mobileEbookRefExtension = defineExtension({
  id: "host.ebook-ref",
  elements: [
    defineElement({
      type: "ebook-ref",
      dataVersion: 1,
      kind: "inline",
      isVoid: true,
      render: EbookRefView,
    }),
  ],
});

export const mobilePdfRefExtension = defineExtension({
  id: "host.pdf-ref",
  elements: [
    defineElement({
      type: "pdf-ref",
      dataVersion: 1,
      kind: "inline",
      isVoid: true,
      render: PdfRefView,
    }),
  ],
});

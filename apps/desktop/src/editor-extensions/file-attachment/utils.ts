import { Editor, Path, Transforms, type BaseRange } from "slate";
import { captureInsertionSubmission, notifierOf, setOrInsertNode } from "@tau/editor/api";
import { v4 as getId } from "uuid";
import { uploadResource } from "@/hooks/useUploadResource";
import { IResourceService, type ResourceService } from "@tau/shared/host-services";
import { fileAttachmentTranslator } from "./i18n";
import type { FileAttachmentElement } from "./types";

export async function uploadFileAttachment(
  file: File,
  signal: AbortSignal,
  upload?: ResourceService["uploadAttachment"]
): Promise<FileAttachmentElement> {
  // 即使选择的是图片，文件附件也要保留原始字节和文件名。
  const reference = upload
    ? await upload(file, signal)
    : await uploadResource(file, signal, undefined, { compress: false });
  if (!reference) throw new Error("附件保存失败");
  return {
    type: "file-attachment",
    uuid: getId(),
    filePath: reference,
    fileName: file.name,
    fileSize: file.size,
    isLocal: false,
    children: [{ type: "formatted", text: "" }],
  };
}

export function insertFileAttachments(
  editor: Editor,
  range: BaseRange,
  attachments: FileAttachmentElement[]
) {
  const [first, ...rest] = attachments;
  if (!first) return;
  Editor.withoutNormalizing(editor, () => {
    Transforms.select(editor, range);
    const path = setOrInsertNode(editor, first);
    if (path && rest.length) Transforms.insertNodes(editor, rest, { at: Path.next(path) });
  });
}

export async function uploadAndInsertFileAttachments(
  editor: Editor,
  files: readonly File[]
): Promise<boolean> {
  if (!files.length) return false;
  const upload = editor.tryGetService(IResourceService)?.uploadAttachment;
  const batch = captureInsertionSubmission(editor);
  const attachments: FileAttachmentElement[] = [];
  try {
    for (const file of files) {
      if (batch.check()) return false;
      try {
        attachments.push(await uploadFileAttachment(file, batch.signal, upload));
      } catch {
        if (batch.check()) return false;
        notifierOf(editor).error(fileAttachmentTranslator.t("upload.failed", { name: file.name }));
      }
    }
    if (!attachments.length) return false;
    return (
      batch.commit(({ range }) => {
        insertFileAttachments(editor, range, attachments);
      }).status === "committed"
    );
  } finally {
    batch.dispose();
  }
}

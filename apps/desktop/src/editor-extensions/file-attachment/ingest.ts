import type { IngestContext } from "@tau/editor/api";
import { uploadAndInsertFileAttachments } from "./utils";

/** 图片、音频和视频由媒体扩展优先处理，其余拖入和粘贴的文件保存为附件。 */
export const fileAttachmentIngestSpec = {
  files: {
    accept: "*",
    run: async (ctx: IngestContext) => {
      await uploadAndInsertFileAttachments(ctx.editor, ctx.files ?? []);
    },
  },
};

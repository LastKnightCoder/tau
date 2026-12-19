import { joinText } from "../core/formula/budget";
import { defineFieldModel } from "./field-model";
import type { CellValue } from "../types";

type RichTextPluginValue = { contentId?: number; title?: string }[];

const richTextFieldModelItems = (value: CellValue): RichTextPluginValue =>
  Array.isArray(value) ? (value as RichTextPluginValue) : [];

/** 富文本字段的纯数据部分：标题文本与正文引用（与 shared 收集口径一致） */
export const richTextFieldModel = defineFieldModel({
  type: "rich-text",
  toText: (value, _column, budget) =>
    joinText(
      richTextFieldModelItems(value)
        .map(item => item?.title ?? "")
        .filter(Boolean),
      "、",
      budget
    ),
  contentRefPaths: [["value", "*", "contentId"]],
});

type ImagePluginValue = { url?: string; alt?: string }[];

const imageFieldModelItems = (value: CellValue): ImagePluginValue =>
  Array.isArray(value) ? (value as ImagePluginValue) : [];

/** 单张图片的名称：alt 文本，无 alt 时用路径末段 */
const imageItemName = (item: ImagePluginValue[number]): string => {
  if (item?.alt) return item.alt;
  const lastSegment = (item?.url ?? "").split(/[?#]/)[0].split("/").filter(Boolean).pop() ?? "";
  try {
    return decodeURIComponent(lastSegment);
  } catch {
    return lastSegment;
  }
};

/** 图片字段的纯数据部分：文件名文本（「、」连接） */
export const imageFieldModel = defineFieldModel({
  type: "image",
  resources: [{ path: "value[].url", kind: "image", alt: "alt" }],
  toText: (value, _column, budget) =>
    joinText(imageFieldModelItems(value).map(imageItemName).filter(Boolean), "、", budget),
});

type AttachmentPluginValue = { fileName?: string; filePath?: string }[];

const attachmentFieldModelItems = (value: CellValue): AttachmentPluginValue =>
  Array.isArray(value) ? (value as AttachmentPluginValue) : [];

/** 单个附件的名称：fileName，缺失时用路径末段 */
const attachmentItemName = (item: AttachmentPluginValue[number]): string => {
  if (item?.fileName) return item.fileName;
  return (item?.filePath ?? "").split(/[\\/]/).filter(Boolean).pop() ?? "";
};

/** 附件字段的纯数据部分：文件名文本（「、」连接） */
export const attachmentFieldModel = defineFieldModel({
  type: "attachment",
  resources: [{ path: "value[].filePath", kind: "file" }],
  toText: (value, _column, budget) =>
    joinText(
      attachmentFieldModelItems(value).map(attachmentItemName).filter(Boolean),
      "、",
      budget
    ),
});

export const resourceFieldModels = [richTextFieldModel, imageFieldModel, attachmentFieldModel];

import { contentResourceSlots } from "@tau/db-schema/content-resources";
import type { ColumnDef, RowData } from "../types";
import type { AnyConfigFieldModel } from "./content-refs";

export async function mapTableResources(
  columns: readonly ColumnDef[],
  rows: readonly RowData[],
  models: readonly AnyConfigFieldModel[],
  map: (reference: string, field: string, local: boolean) => Promise<string>
): Promise<RowData[]> {
  const result = structuredClone(rows) as RowData[];
  for (const column of columns) {
    const specs = models.find(model => model.type === column.type)?.resources;
    if (!specs?.length) continue;
    for (const row of result)
      for (const slot of contentResourceSlots({ value: row[column.id] }, specs))
        for (const field of [slot.field, ...(slot.spec.preview ? [slot.spec.preview] : [])]) {
          const reference = slot.owner[field];
          if (typeof reference === "string" && reference) {
            const local = column.type === "attachment" && slot.owner.isLocal === true;
            slot.owner[field] = await map(reference, field, local);
          }
        }
  }
  return result;
}

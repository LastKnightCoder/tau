import type { ContentContractDictionary } from "./content-contracts";
import { bindInlineResources } from "./inline-resources";

/** 填空节点在两端编辑器和无界面正文准备中使用同一持久契约。 */
export const flashcardBlankElementDefinition = {
  type: "flashcard-blank",
  dataVersion: 1,
  kind: "inline",
} as const;

export async function prepareQuestionResources<
  T extends { prompt?: unknown[]; detail?: unknown[]; data?: object },
>(input: T): Promise<T> {
  const result = { ...input };
  if (input.data) result.data = { ...input.data };
  const bind = async (
    owner: object,
    field: "prompt" | "detail" | "answerRich" | "explanationRich"
  ) => {
    const record = owner as Record<string, unknown>;
    const nodes = record[field];
    if (!Array.isArray(nodes)) return;
    const key = field + "Contracts";
    const bound = await bindInlineResources(
      nodes,
      record[key] as ContentContractDictionary | undefined
    );
    if (!bound.hasResources) return;
    record[field] = bound.content;
    record[key] = bound.contracts;
  };
  await Promise.all([
    bind(result, "prompt"),
    bind(result, "detail"),
    result.data && bind(result.data, "answerRich"),
    result.data && bind(result.data, "explanationRich"),
  ]);
  return result;
}

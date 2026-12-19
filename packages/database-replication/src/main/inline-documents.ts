import { mapContractDocumentResources, type ContentNode } from "@tau/collaboration";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import { bindInlineResources } from "@tau/db-schema/inline-resources";
import { inspectStoredContent } from "./content-document";
import { validateContentContractsSync } from "./content-contracts";

export interface InlineDocumentPreparation {
  content(
    nodes: readonly unknown[],
    contracts?: ContentContractDictionary
  ): Promise<{
    content: readonly unknown[];
    contracts: ContentContractDictionary;
  }>;
  resource(reference: string): Promise<string>;
  check(): void;
}

export async function prepareInlineDocumentMaterial(
  input: { content: readonly unknown[]; contracts?: ContentContractDictionary },
  access: InlineDocumentPreparation
) {
  const bound = await bindInlineResources(input.content, input.contracts);
  access.check();
  let prepared;
  try {
    const contracts = validateContentContractsSync(bound.contracts);
    inspectStoredContent(bound.content as ContentNode[], contracts);
    prepared = { content: bound.content, contracts };
  } catch {
    prepared = await access.content(bound.content, bound.contracts);
  }
  access.check();
  const mapped = await mapContractDocumentResources(
    {
      title: "",
      bannerBg: "",
      bannerPosition: "center",
      content: prepared.content as ContentNode[],
    },
    prepared.contracts,
    async reference => {
      access.check();
      const result = await access.resource(reference);
      access.check();
      return result;
    }
  );
  return { content: mapped.content, contracts: prepared.contracts };
}

/** 与旧富文本读取一致：数组按原结构保留，其余原文显示为一段文本。 */
export function readLegacyInlineDocument(raw: string | null): ContentNode[] {
  if (raw === null) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (Array.isArray(value)) return value as ContentNode[];
  } catch {
    /* 非 JSON 的旧题面仍保留为原文。 */
  }
  return [{ type: "paragraph", children: [{ type: "formatted", text: raw }] }];
}

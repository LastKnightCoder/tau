import {
  assertContentResourceUrl,
  base64ToBytes,
  isTransientContentUrl,
  mapContractDocumentResources,
  storedContentResourceLookup,
  type ContentNode,
} from "@tau/collaboration";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import { isPersistentResourceUrl } from "@tau/db-schema/content-resources";
import type { ContentDocumentStateResponse } from "./content-document-state";
import type { ContentDetailResponse } from "../types";

export function priorLibraryResources(
  head: ContentDetailResponse,
  base?: ContentDocumentStateResponse | null
) {
  return storedContentResourceLookup(() => ({
    ...head,
    checkpoint: () =>
      base && head.stateHash === base.hash
        ? { ...base, state: base64ToBytes(base.state) }
        : undefined,
  }));
}

/** 候选先冻结，异步文件读取不借用随后变化的正文或契约。 */
export async function prepareLibraryContentResources(
  content: readonly unknown[],
  contracts: ContentContractDictionary,
  access: {
    prepare(reference: string, field: string): Promise<string>;
    check(): void;
    previous?(): Promise<{
      content: readonly unknown[];
      contracts?: ContentContractDictionary | null;
    }>;
  }
) {
  const captured = structuredClone({ content, contracts });
  access.check();
  let previous: Promise<(reference: string) => boolean> | undefined;
  const value = await mapContractDocumentResources(
    {
      title: "",
      bannerBg: "",
      bannerPosition: "center",
      content: captured.content as ContentNode[],
    },
    captured.contracts,
    async (reference, field) => {
      access.check();
      if (isPersistentResourceUrl(reference)) return reference;
      if (isTransientContentUrl(reference, field)) {
        if (access.previous)
          previous ??= access
            .previous()
            .then(document => storedContentResourceLookup(() => document));
        assertContentResourceUrl(reference, field, await previous);
        access.check();
        return reference;
      }
      const mapped = await access.prepare(reference, field);
      access.check();
      return mapped;
    }
  );
  access.check();
  return { content: value.content, contracts: captured.contracts };
}

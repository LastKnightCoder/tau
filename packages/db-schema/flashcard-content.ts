import { prepareContentContract, type ContentContractDictionary } from "./content-contracts";
import {
  BUILTIN_CONTENT_RESOURCES,
  forEachContentResource,
  isPersistentResourceUrl,
} from "./content-resources";

/** 填空节点在两端编辑器和无界面正文准备中使用同一持久契约。 */
export const flashcardBlankElementDefinition = {
  type: "flashcard-blank",
  dataVersion: 1,
  kind: "inline",
} as const;

const images = { image: BUILTIN_CONTENT_RESOURCES.image };
const image = { type: "image", kind: "block", isVoid: true } as const;
const imageContracts = () =>
  Promise.all([
    prepareContentContract("tau.image", { ...image, dataVersion: 1, resources: images.image }),
    prepareContentContract("tau.image", { ...image, dataVersion: 2 }),
    // 裁剪外链图时保留原网址，裁剪结果仍是需要同步的库内文件。
    prepareContentContract("tau.image", {
      ...image,
      dataVersion: 3,
      resources: [{ path: "previewUrl", kind: "image" }],
    }),
  ]);
let prepared: ReturnType<typeof imageContracts> | undefined;

/** 编辑器换图只更新地址，保存时按实际来源重新选择附件依赖。 */
export async function prepareFlashcardImages<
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
    let found = false;
    forEachContentResource(nodes, images, () => {
      found = true;
    });
    if (!found) return;
    const content = structuredClone(nodes);
    const key = field + "Contracts";
    const contracts = { ...(record[key] as ContentContractDictionary | undefined) };
    const versions = await (prepared ??= imageContracts());
    const [local, remote, cropped] = versions;
    forEachContentResource(content, images, ({ node }) => {
      const id = node.tauContract;
      if (id !== undefined && !versions.some(version => version.id === id)) return;
      let next = local;
      if (typeof node.url === "string" && isPersistentResourceUrl(node.url)) {
        const preview = node.previewUrl;
        next =
          typeof preview === "string" && preview && !isPersistentResourceUrl(preview)
            ? cropped
            : remote;
      }
      node.tauContract = next.id;
      contracts[next.id] = next.contract;
    });
    record[field] = content;
    record[key] = contracts;
  };
  await Promise.all([
    bind(result, "prompt"),
    bind(result, "detail"),
    result.data && bind(result.data, "answerRich"),
    result.data && bind(result.data, "explanationRich"),
  ]);
  return result;
}

/** 临时编辑器用内置图片实现；保存时再根据最终地址绑定持久契约。 */
export function editableFlashcardContent<T>(content: T[], contracts?: ContentContractDictionary) {
  const draft = structuredClone(content);
  if (!contracts) return draft;
  forEachContentResource(draft, images, ({ node }) => {
    const stored = typeof node.tauContract === "string" && contracts[node.tauContract];
    if (
      stored &&
      stored.owner === "tau.image" &&
      stored.type === "image" &&
      (stored.dataVersion === 2 || stored.dataVersion === 3)
    )
      delete node.tauContract;
  });
  return draft;
}

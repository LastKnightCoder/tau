import { prepareContentContract, type ContentContractDictionary } from "./content-contracts";
import { RESOURCE_REFERENCE_PREFIX, resourceReferenceId } from "./src/replication/resources";
import {
  BUILTIN_CONTENT_RESOURCES,
  isPersistentResourceUrl,
  type ContentResourceSpec,
} from "./content-resources";

const owners = {
  image: "tau.image",
  "inline-image": "tau.inline-image",
  "video-screenshot": "host.video-screenshot",
  audio: "tau.audio",
  video: "tau.video",
  "file-attachment": "host.file-attachment",
};
type ResourceType = keyof typeof owners;

async function prepareVersions(type: ResourceType) {
  const prepare = (dataVersion: number, fields: readonly ContentResourceSpec[]) =>
    prepareContentContract(owners[type], {
      type,
      dataVersion,
      kind: type === "inline-image" ? "inline" : "block",
      isVoid: true,
      resources: fields,
    });
  const specs: readonly ContentResourceSpec[] = BUILTIN_CONTENT_RESOURCES[type];
  const [{ preview, ...primary }, attachment] = specs;
  const secondary = preview ? { path: preview, kind: primary.kind } : attachment;
  const [local, remote, secondaryOnly, primaryOnly] = await Promise.all([
    prepare(1, specs),
    prepare(2, []),
    secondary && prepare(3, [secondary]),
    secondary && prepare(4, [primary]),
  ]);
  return {
    local,
    remote,
    primaryOnly,
    secondaryOnly,
    first: primary.path,
    second: secondary?.path,
  };
}

const versions = new Map<ResourceType, ReturnType<typeof prepareVersions>>();
function versionsFor(type: ResourceType) {
  let result = versions.get(type);
  if (!result) {
    result = prepareVersions(type);
    versions.set(type, result);
  }
  return result;
}

function resourceSource(value: unknown) {
  if (value == null || value === "") return "empty";
  if (typeof value !== "string") throw new Error("资源地址无效，原文保留");
  if (isPersistentResourceUrl(value)) return "external";
  if (/^https?:\/\//i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error("资源地址无效，原文保留");
    }
    if (url.username || url.password) throw new Error("资源地址包含凭据，原文保留");
  }
  const path = value.replaceAll("\\", "/");
  if (
    /^(?:[a-z]:\/|\/|~\/|file:\/\/)/i.test(path) &&
    (/\/\.editor\/(?:remote-resources|online-media-cache|remote-video-cache|online-video-cache|resources\/cache)\/[^/]+$/i.test(
      path
    ) ||
      /\/(?:remote-resources|online-media-cache|remote-video-cache|online-video-cache)\/[a-f0-9]{32,64}(?:\.[^/]*)?$/i.test(
        path
      ))
  )
    return "cache";
  return "original";
}

const known = (id: string, group: Awaited<ReturnType<typeof prepareVersions>>) =>
  id === group.local.id ||
  id === group.remote.id ||
  id === group.secondaryOnly?.id ||
  id === group.primaryOnly?.id;

/** 只重绑内置节点的确切版本。插件和历史自定义声明仍由原契约解释。 */
export async function bindInlineResources<T>(
  nodes: readonly T[],
  supplied?: ContentContractDictionary,
  mode: "save" | "recover" = "save",
  resolve?: (
    node: Record<string, unknown>,
    path: string,
    reference: string,
    position: number
  ) => string
) {
  const content = structuredClone([...nodes]);
  const contracts: Record<string, ContentContractDictionary[string]> = { ...supplied };
  const pending: { node: Record<string, unknown>; type: ResourceType }[] = [];
  function visit(values: readonly unknown[], depth: number) {
    if (depth > 64) throw new Error("正文层级超过限制");
    for (const raw of values) {
      if (!raw || typeof raw !== "object") continue;
      const node = raw as Record<string, unknown>;
      if (!Array.isArray(node.children)) continue;
      if (typeof node.type === "string" && Object.hasOwn(owners, node.type))
        pending.push({ node, type: node.type as ResourceType });
      visit(node.children, depth + 1);
    }
  }
  visit(content, 0);
  let rebound = false;
  for (const [index, { node, type }] of pending.entries()) {
    const group = await versionsFor(type);
    const id = node.tauContract;
    if (id !== undefined && (typeof id !== "string" || !known(id, group))) continue;
    if (mode === "recover" && (typeof id !== "string" || !supplied?.[id]))
      throw new Error("原捕获缺少节点契约，保留原批次");
    if (mode === "recover" && resolve) {
      for (const path of [group.first, group.second]) {
        if (!path) continue;
        const raw = node[path];
        if (typeof raw !== "string" || !raw || isPersistentResourceUrl(raw)) continue;
        const value = resolve(node, path, raw, index + 1);
        if (value !== raw) {
          node[path] = value;
          rebound = true;
        }
      }
    }
    const original = node[group.first];
    const first = resourceSource(original);
    let second = group.second ? resourceSource(node[group.second]) : "empty";
    if (mode === "recover") {
      // 历史捕获只能改绑定，不能取回临时地址、导入旧路径或删除缓存字段。
      for (const [source, field] of [
        [first, group.first],
        [second, group.second],
      ] as const) {
        if (!field || source === "empty" || source === "external") continue;
        const value = node[field];
        if (typeof value !== "string" || !value.startsWith(RESOURCE_REFERENCE_PREFIX))
          throw new Error("原捕获含无法核验的资源地址，保留原批次");
        resourceReferenceId(value);
      }
    }
    // 裁剪结果和显式本地附件即使来自缓存目录，也可能是用户唯一保留的副本。
    if (second === "cache" && group.second) {
      if (node.cropTransform || node.isLocal === true) second = "original";
      else if (
        first === "external" ||
        (typeof original === "string" && original.startsWith(RESOURCE_REFERENCE_PREFIX))
      ) {
        delete node[group.second];
        second = "empty";
      } else throw new Error("缺少预览对应的原件，原文保留");
    }
    if (first === "cache" && node.isLocal !== true)
      throw new Error("请先保存缓存对应的原件，原文保留");
    let next = group.local;
    if (first === "external") {
      next = group.secondaryOnly && second === "original" ? group.secondaryOnly : group.remote;
    } else if (second === "external") {
      next = group.primaryOnly && first !== "empty" ? group.primaryOnly : group.remote;
    }
    if (mode === "recover") {
      const declared = supplied?.[String(id)]?.resources ?? [];
      const holds = (key: string) =>
        declared.some(spec => spec.path === key || spec.preview === key);
      if (
        (first === "empty" || holds(group.first) === (first === "original")) &&
        (!group.second || second === "empty" || holds(group.second) === (second === "original"))
      )
        continue;
    }
    rebound ||= id !== next.id;
    node.tauContract = next.id;
    contracts[next.id] ??= next.contract;
  }
  return { content, contracts, hasResources: pending.length > 0, rebound };
}

/** 临时编辑器沿用同一内置实现，保留持久节点身份，保存时再按最终地址选版本。 */
export async function inlineResourceImplementations(contracts: ContentContractDictionary) {
  const result = new Map<string, string>();
  for (const [id, contract] of Object.entries(contracts)) {
    if (
      contract.domain !== "editor-node" ||
      contract.dataVersion === 1 ||
      !Object.hasOwn(owners, contract.type)
    )
      continue;
    const group = await versionsFor(contract.type as ResourceType);
    if (known(id, group)) result.set(id, group.local.id);
  }
  return result;
}

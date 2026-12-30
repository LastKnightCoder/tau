import { createHash } from "node:crypto";
import { contentProjectionsEqual, type ContentNode } from "@tau/collaboration";
import { inspectStoredContent } from "@tau/database-replication/main/content-document";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import { validateContentContractsSync } from "@tau/db-schema/content-contracts-node";
import { createContentMetrics } from "@tau/db-schema/content-metrics";

interface StoredText {
  previous: Uint8Array;
  encoding: string;
  countRules: string;
}

function decodeContent({ previous, encoding }: StoredText): ContentNode[] {
  const decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
  return JSON.parse(decoder.decode(previous)) as ContentNode[];
}

export interface SnapshotJob extends StoredText {
  content: ContentNode[];
  unchangedCount?: number;
}

export interface PreparedSnapshot {
  count: number;
  contentChanged: boolean;
}

export function prepareSnapshot(input: SnapshotJob): PreparedSnapshot {
  const contentChanged = !contentProjectionsEqual(decodeContent(input), input.content);
  if (!contentChanged && input.unchangedCount !== undefined)
    return { count: input.unchangedCount, contentChanged };
  return {
    count: createContentMetrics(JSON.parse(input.countRules)).count(input.content),
    contentChanged,
  };
}

interface BlockChanges {
  expectedRevision: string;
  contracts: ContentContractDictionary;
  blocks: ContentNode[];
  order?: readonly string[];
}

export type BlockJob = BlockChanges & StoredText;

interface BlockRow {
  block_id: string;
  position: number;
  content: string;
  count: number;
  cost?: number;
  source?: ContentNode;
}

type Count = (content: ContentNode[]) => number;

function identities(node: ContentNode): string[] {
  const result: string[] = [];
  const visit = (value: ContentNode) => {
    if (!value.children) return;
    result.push(String(value.collabId));
    value.children.forEach(visit);
  };
  visit(node);
  return result;
}

function initialBlocks(nodes: ContentNode[], contracts: ContentContractDictionary, count: Count) {
  const { cost, costs } = inspectStoredContent(nodes, contracts);
  const rows = nodes.map((node, position) => ({
    block_id: String(node.collabId),
    source: node,
    content: JSON.stringify(node),
    position,
    count: count([node]),
    cost: costs.get(String(node.collabId)),
    nodeIds: identities(node),
  }));
  return { rows, cost };
}

/** 首次拆块和已有分块沿用同一套差量、整篇预算与修订计算。 */
export function planBlockChanges(
  value: BlockChanges,
  previousCost: number,
  countBlock: Count,
  read: (id: string) => BlockRow | undefined,
  previousOrder: () => string[]
) {
  const { blocks, contracts, order } = value;
  const inspected = inspectStoredContent(blocks, contracts);
  const ordered = order ? new Map(order.map((id, index) => [id, index])) : undefined;
  if (ordered && order && ordered.size !== order.length) throw new Error("正文块顺序包含重复身份");
  if (
    ordered &&
    (ordered.size !== blocks.length || blocks.some(node => !ordered.has(String(node.collabId))))
  )
    throw new Error("结构保存必须包含完整正文块与顺序");
  const removed = ordered ? previousOrder().filter(id => !ordered.has(id)) : [];
  const oldCost = (row: BlockRow) =>
    row.cost ?? inspectStoredContent([JSON.parse(row.content)], contracts).cost;
  let cost = previousCost;
  let delta = 0;
  const changed = blocks.flatMap(node => {
    const id = String(node.collabId);
    const old = read(id);
    const position = ordered?.get(id) ?? old?.position;
    if (position === undefined) throw new Error("新增正文块缺少顺序");
    const content = JSON.stringify(node);
    const count =
      old?.source && contentProjectionsEqual([old.source], [node]) ? old.count : countBlock([node]);
    if (!Number.isSafeInteger(count) || count < 0) throw new Error("正文块字数无效");
    if (old?.content === content && old.position === position && old.count === count) return [];
    const nodeCost = inspected.costs.get(id);
    if (nodeCost === undefined) throw new Error(`正文块成本缺失：${id}`);
    cost += nodeCost - (old ? oldCost(old) : 0);
    delta += count - (old?.count ?? 0);
    return [{ id, nodeIds: identities(node), content, count, position, update: Boolean(old) }];
  });
  for (const id of removed) {
    const old = read(id);
    if (!old) throw new Error("待删除正文块不存在");
    cost -= oldCost(old);
    delta -= old.count;
  }
  if (cost > 500_000 || cost < 0) throw new Error("正文数据超过预算");
  const changedNodeIds = new Set(changed.flatMap(block => block.nodeIds));
  const relations = inspected.relations.filter(relation => changedNodeIds.has(relation.nodeId));
  const revision = createHash("sha256")
    .update(value.expectedRevision)
    .update(JSON.stringify(changed.map(block => [block.id, block.position, block.content])))
    .update(JSON.stringify(removed))
    .update(JSON.stringify(contracts))
    .digest("hex");
  return {
    changed,
    removed,
    cost,
    delta,
    relations,
    revision,
    writtenBlocks: changed.length + removed.length,
  };
}

export type PreparedBlocks = ReturnType<typeof prepareBlocks>;

export function prepareBlocks(
  input: BlockJob,
  count: Count = createContentMetrics(JSON.parse(input.countRules)).count
) {
  const contracts = validateContentContractsSync(input.contracts);
  const initial = initialBlocks(decodeContent(input), contracts, count);
  const rows = new Map(initial.rows.map(row => [row.block_id, row]));
  const { changed, removed, cost, relations, revision, writtenBlocks } = planBlockChanges(
    { ...input, contracts },
    initial.cost,
    count,
    id => rows.get(id),
    () => [...rows.keys()]
  );
  // 首次拆块直接写入最终值，旧节点集合用于在原事务核对关系差集。
  const previousNodes = new Set<string>();
  for (const id of [...changed.map(block => block.id), ...removed]) {
    const previous = rows.get(id);
    if (previous) for (const nodeId of previous.nodeIds) previousNodes.add(nodeId);
    rows.delete(id);
  }
  const unchanged = [...rows.values()].map(({ block_id, position, content, count, nodeIds }) => ({
    id: block_id,
    position,
    content,
    count,
    nodeIds,
  }));
  const blocks = [...unchanged, ...changed].sort((a, b) => a.position - b.position);
  return { blocks, previousNodes, cost, relations, revision, writtenBlocks };
}

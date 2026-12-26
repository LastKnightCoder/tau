import type Database from "better-sqlite3";
import { physicalStatement } from "./physical-statement";

// 合法事件身份以非空 actor 开头。# 前缀的索引项只在本机待封队列内使用。
export const atomicPart = "#part:";
export const directedLinks = "#directed";

interface DiscoveryBudget {
  members: number;
  links: number;
  bytes: number;
}

interface Pending {
  scopes: string[];
  predecessors: string[];
  successors: Set<string>;
}

export interface PublicationComponent {
  members: string[];
  scopes: string[];
  predecessors: string[];
}

// 迭代 Kosaraju。正向边从前置指向后继，第二遍得到的各组已经按前置优先排列。
function orderedComponents(graph: Map<string, Pending>) {
  const reverse = new Map<string, string[]>();
  const visited = new Set<string>();
  const finished: string[] = [];
  for (const start of graph.keys()) {
    if (visited.has(start)) continue;
    const stack = [{ id: start, exit: false }];
    while (stack.length) {
      const item = stack.pop();
      if (!item) break;
      const { id } = item;
      if (item.exit) {
        finished.push(id);
        continue;
      }
      if (visited.has(id)) continue;
      visited.add(id);
      stack.push({ id, exit: true });
      for (const target of graph.get(id)?.successors ?? []) {
        const incoming = reverse.get(target) ?? [];
        incoming.push(id);
        reverse.set(target, incoming);
        if (!visited.has(target)) stack.push({ id: target, exit: false });
      }
    }
  }
  const result: PublicationComponent[] = [];
  for (const start of finished.reverse()) {
    if (!visited.delete(start)) continue;
    const members = [start],
      scopes: string[] = [],
      predecessors = new Set<string>();
    for (const id of members) {
      const event = graph.get(id);
      if (!event) throw new Error("待封事件缺失");
      for (const scope of event.scopes) scopes.push(scope);
      for (const prior of event.predecessors) predecessors.add(prior);
      for (const prior of reverse.get(id) ?? []) if (visited.delete(prior)) members.push(prior);
    }
    for (const id of members) predecessors.delete(id);
    result.push({
      members: members.sort(),
      scopes: scopes.sort(),
      predecessors: [...predecessors],
    });
  }
  return result;
}

/** 只追溯未封前置。沿反向索引查找成员仅限同作用域、同一事务分片。 */
export function publicationSchedule(
  db: Database.Database,
  seed: string,
  seen: ReadonlySet<string>,
  budget?: DiscoveryBudget
): PublicationComponent[] | undefined {
  const pending = physicalStatement(
    db,
    "SELECT 1 FROM replica_publication_pending WHERE event_id=?"
  );
  const links = physicalStatement(
    db,
    "SELECT kind,link_key FROM replica_publication_links WHERE event_id=?"
  );
  const reverse = physicalStatement(
    db,
    "SELECT event_id FROM replica_publication_links WHERE kind=? AND link_key=?",
    "value"
  );
  const spend = (value: string) =>
    !budget || (--budget.links >= 0 && (budget.bytes -= value.length * 2) >= 0);
  const graph = new Map<string, Pending>();
  const scopes = new Set<string>();
  const include = (id: string) => {
    let item = graph.get(id);
    if (!item) {
      item = { scopes: [], predecessors: [], successors: new Set() };
      graph.set(id, item);
    }
    return item;
  };
  const directed = physicalStatement(
    db,
    "SELECT 1 FROM replica_publication_links WHERE event_id=? AND kind='dependency' AND link_key=?"
  );
  if (!pending.get(seed)) return [];
  include(seed);
  for (const [id, event] of graph) {
    if (budget && --budget.members < 0) return;
    const legacy = !directed.get(id, directedLinks);
    const together = (peer: string) => {
      event.successors.add(peer);
      include(peer).successors.add(id);
    };
    for (const { kind, link_key: key } of links.iterate(id) as Iterable<{
      kind: string;
      link_key: string;
    }>) {
      if (!spend(key)) return;
      if (kind === "scope") {
        if (scopes.has(key)) continue;
        scopes.add(key);
        event.scopes.push(key);
        for (const peer of reverse.iterate("scope", key) as Iterable<string>) {
          if (!spend(peer)) return;
          together(peer);
        }
      } else if (key.startsWith(atomicPart)) {
        together(key.slice(atomicPart.length));
      } else if (!key.startsWith("#") && pending.get(key)) {
        if (legacy) {
          together(key);
          continue;
        }
        event.predecessors.push(key);
        if (!seen.has(key)) include(key).successors.add(id);
      }
    }
    // 老队列没有分片标记，仅旧成员之间保留原来的双向关系。
    if (legacy)
      for (const peer of reverse.iterate("dependency", id) as Iterable<string>) {
        if (!spend(peer)) return;
        if (!directed.get(peer, directedLinks)) together(peer);
      }
    for (const peer of reverse.iterate("dependency", atomicPart + id) as Iterable<string>) {
      if (!spend(peer)) return;
      together(peer);
    }
  }
  return orderedComponents(graph);
}

// 规划后某个前置的保存点可能回滚，不能继续封存它的后继。
export function waitingForPublication(db: Database.Database, members: readonly string[]) {
  const own = new Set(members);
  const pending = physicalStatement(
    db,
    `SELECT p.event_id FROM json_each(?) j CROSS JOIN replica_publication_links l
       ON l.event_id=j.value AND l.kind='dependency'
     CROSS JOIN replica_publication_pending p ON p.event_id=l.link_key`,
    "value"
  );
  for (const id of pending.iterate(JSON.stringify(members)) as Iterable<string>)
    if (!own.has(id)) return true;
  return false;
}

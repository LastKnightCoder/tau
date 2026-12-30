import type Database from "better-sqlite3";
import {
  assertContentResourceUrl,
  isSafeResource,
  storedContentResourceLookup,
} from "@tau/collaboration";
import {
  NODE_CONTRACT_PROPERTY,
  type ContentContractDictionary,
} from "@tau/db-schema/content-contracts";
import {
  BUILTIN_CONTENT_RESOURCES,
  collectContentResources,
  type ContentResourceDeclarations,
  contractResourceSpecs,
  contentResourceSlots,
  contentResourceValues,
} from "@tau/db-schema/content-resources";
import { RESOURCE_REFERENCE_PREFIX, resourceReferenceId } from "@tau/db-schema/replication";
import { replicaDatabaseProfile } from "../database-replication/managed";

export function hasReplicaResources(db: Database.Database): boolean {
  return replicaDatabaseProfile(db)?.tables.some(table => table.name === "resource_blobs") === true;
}

export function assertManagedResource(
  db: Database.Database,
  reference: string,
  retained?: (reference: string) => boolean
) {
  if (!reference.startsWith(RESOURCE_REFERENCE_PREFIX)) return;
  const id = resourceReferenceId(reference);
  if (!db.prepare("SELECT 1 FROM resource_blobs WHERE id=?").get(id) && !retained?.(reference))
    throw new Error("资源清单尚未准备，原正文保留");
}

const builtin: ContentResourceDeclarations = BUILTIN_CONTENT_RESOURCES;

export function localContentResourceLookup(
  read: Parameters<typeof storedContentResourceLookup>[0]
) {
  let known: ((reference: string) => boolean) | undefined;
  return (reference: string) => {
    if (!known) {
      const stored = read();
      if (stored && !stored.contracts) {
        const legacy = new Set(
          collectContentResources(stored.content, builtin).map(item => item.url)
        );
        known = value => legacy.has(value);
      } else known = storedContentResourceLookup(() => stored);
    }
    return known(reference);
  };
}

/** 本机旧正文可保留同篇缺件。同步入口只接纳已保全的引用。 */
export function assertReplicaContentResources(
  db: Database.Database,
  value: { content?: readonly unknown[]; contracts?: ContentContractDictionary },
  previous?: () => { content: readonly unknown[]; contracts?: ContentContractDictionary } | null
): void {
  const replica = hasReplicaResources(db);
  const retained =
    previous && (replica ? storedContentResourceLookup : localContentResourceLookup)(previous);
  const walk = (input: unknown) => {
    if (!input || typeof input !== "object") return;
    const node = input as Record<string, unknown>,
      id = node[NODE_CONTRACT_PROPERTY];
    const contract = typeof id === "string" ? value.contracts?.[id] : undefined;
    if (
      replica &&
      Array.isArray(node.children) &&
      (!contract || contract.type !== node.type || contract.domain !== "editor-node")
    )
      throw new Error("正文附件契约尚未准备，请通过资源准备入口重试");
    const specs = contract
      ? contractResourceSpecs(contract)
      : typeof node.type === "string" && Object.hasOwn(builtin, node.type)
        ? builtin[node.type]
        : undefined;
    for (const slot of contentResourceSlots(node, specs))
      for (const reference of contentResourceValues(slot)) {
        if (reference.startsWith(RESOURCE_REFERENCE_PREFIX)) {
          assertManagedResource(db, reference, replica ? undefined : retained);
        } else if (replica) {
          assertContentResourceUrl(reference, "", retained);
          if (reference.startsWith("tau-collab") || !isSafeResource(reference))
            throw new Error("正文附件尚未保全，请通过资源准备入口重试");
        }
      }
    if (Array.isArray(node.children)) for (const child of node.children) walk(child);
  };
  for (const node of value.content ?? []) walk(node);
}

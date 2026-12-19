import type Database from "better-sqlite3";
import type { Descendant } from "slate";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import type { ContentNode } from "@tau/collaboration";
import databaseModule from "../database";
import { contentExecutor } from "../../services/content-execution";
import { ContentDocumentTable } from "../tables/content-document";
import { localResourcePath } from "../collaboration/local-resource-path";
import { mapContractDocumentResources, storedContentResourceLookup } from "@tau/collaboration";
import { hasReplicaResources } from "./resource-input-guard";
import { prepareLibraryResourceReference } from "./resource-reference";

export async function prepareReplicaContentInput<
  T extends { content?: Descendant[]; contracts?: ContentContractDictionary; bannerBg?: string },
>(
  db: Database.Database,
  input: T,
  checkScope: () => void = () => undefined,
  previous?: () => ReturnType<typeof ContentDocumentTable.read>
): Promise<T> {
  if (!hasReplicaResources(db)) return input;
  if (db.inTransaction) throw new Error("正文资源准备不能持有业务写锁");
  const name = [...databaseModule.databases].find(([, connection]) => connection === db)?.[0];
  if (!name) throw new Error("正文资源所属资料库未连接");
  const context = databaseModule.replicaResourceContext(name);
  const check = () => {
    checkScope();
    if (
      !db.open ||
      databaseModule.getDatabase(name) !== db ||
      databaseModule.replicaResourceContext(name).locationId !== context.locationId ||
      databaseModule.replicaResourceContext(name).directory !== context.directory
    )
      throw new Error("资源准备期间资料库来源已变化，原正文保留");
  };
  check();
  const value = structuredClone(input),
    content = value.content ?? [];
  const prepared =
    value.contracts && ContentDocumentTable.problem(content, value.contracts) === null
      ? { content, contracts: value.contracts }
      : await contentExecutor.execute<{
          content: Descendant[];
          contracts: ContentContractDictionary;
        }>({ operation: "prepare-content", input: { nodes: content, contracts: value.contracts } });
  check();
  const retained = previous && storedContentResourceLookup(previous);
  const mapped = await mapContractDocumentResources(
    {
      title: "",
      bannerBg: value.bannerBg ?? "",
      bannerPosition: "center",
      content: prepared.content as ContentNode[],
    },
    prepared.contracts,
    (reference, field) =>
      prepareLibraryResourceReference(
        { db, name },
        reference,
        value => localResourcePath(value, context),
        check,
        field,
        retained
      )
  );
  check();
  return {
    ...value,
    content: mapped.content as Descendant[],
    contracts: prepared.contracts,
    ...(value.bannerBg !== undefined ? { bannerBg: mapped.bannerBg } : {}),
  };
}

export function prepareReplicaContentUpdate<
  T extends { content?: Descendant[]; contracts?: ContentContractDictionary },
>(db: Database.Database, input: T, contentId: () => number | undefined) {
  return prepareReplicaContentInput(db, input, undefined, () => {
    const id = contentId();
    return id === undefined ? null : ContentDocumentTable.read(db, id);
  });
}

export async function prepareReplicaAppearanceInput(
  db: Database.Database,
  reference: string
): Promise<string> {
  const prepared = await prepareReplicaContentInput(db, {
    content: [],
    contracts: {},
    bannerBg: reference,
  });
  return prepared.bannerBg;
}

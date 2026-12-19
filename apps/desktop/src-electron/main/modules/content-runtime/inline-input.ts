import { setImmediate } from "node:timers/promises";
import type Database from "better-sqlite3";
import type { Descendant } from "slate";
import {
  BUILTIN_CONTENT_RESOURCES,
  collectContentResources,
} from "@tau/db-schema/content-resources";
import { RESOURCE_REFERENCE_PREFIX } from "@tau/db-schema/replication";
import { bindInlineResources } from "@tau/db-schema/inline-resources";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import {
  prepareInlineDocumentMaterial,
  type InlineDocumentPreparation,
} from "@tau/database-replication/main/inline-documents";
import { prepareReplicaFileForDatabase } from "./file-source-input";
import { contentExecutor } from "../../services/content-execution";
import { replicaDatabaseProfile } from "../database-replication/managed";
import databaseModule from "../database";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";

/** 尚未启用增量同步时，只核对已托管的原件，不提前导入旧资料。 */
export async function checkInlineManifests(
  db: Database.Database,
  nodes: readonly unknown[],
  check: () => void
) {
  for (const { url } of collectContentResources(nodes, BUILTIN_CONTENT_RESOURCES)) {
    if (url.startsWith(RESOURCE_REFERENCE_PREFIX))
      await prepareReplicaFileForDatabase(db, url, check);
  }
}

export function inlineDocumentPreparation(
  db: Database.Database,
  check: () => void
): InlineDocumentPreparation {
  return {
    check,
    content: async (nodes, contracts) => {
      check();
      const value = await contentExecutor.execute<{
        content: Descendant[];
        contracts: ContentContractDictionary;
      }>({
        operation: "prepare-content",
        input: { nodes: nodes as Descendant[], contracts },
      });
      check();
      return value;
    },
    resource: reference => prepareReplicaFileForDatabase(db, reference, check),
  };
}

export type DescriptionTable = "project" | "database_item" | "vibe_learning_project";
export async function prepareReplicaDescription<
  T extends { id?: number; desc?: Descendant[]; descContracts?: ContentContractDictionary },
>(
  db: Database.Database,
  table: DescriptionTable,
  input: T,
  force = false,
  checkScope: () => void = () => undefined
): Promise<T & { descContracts?: ContentContractDictionary }> {
  if (input.desc === undefined) return input;
  const replicated =
    force ||
    replicaDatabaseProfile(db)?.tables.some(
      item => item.name === table && item.fields.some(field => field.codec === "inline-document@1")
    );
  if (db.inTransaction) throw new Error("内联描述准备不能持有业务写锁");
  const name = [...databaseModule.databases].find(([, connection]) => connection === db)?.[0];
  if (!name) throw new Error("内联描述所属资料库未连接");
  const before =
    input.id === undefined
      ? undefined
      : (db
          .prepare(
            `SELECT desc,desc_contracts,CAST(create_time AS TEXT) AS create_time FROM ${table} WHERE id=?`
          )
          .get(input.id) as { desc_contracts: string } | undefined);
  const check = () => {
    checkScope();
    if (
      !db.open ||
      databaseModule.getDatabase(name) !== db ||
      (input.id !== undefined &&
        JSON.stringify(
          db
            .prepare(
              `SELECT desc,desc_contracts,CAST(create_time AS TEXT) AS create_time FROM ${table} WHERE id=?`
            )
            .get(input.id)
        ) !== JSON.stringify(before))
    )
      throw new Error("内联描述准备期间资料库或原行已变化，请重试");
  };
  check();
  const contracts = input.descContracts ?? (before ? JSON.parse(before.desc_contracts) : undefined);
  if (!replicated) {
    const bound = await bindInlineResources(input.desc, contracts);
    if (bound.hasResources) await checkInlineManifests(db, bound.content, check);
    check();
    return bound.hasResources
      ? { ...input, desc: bound.content, descContracts: bound.contracts }
      : input;
  }
  const prepared = await prepareInlineDocumentMaterial(
    { content: input.desc, contracts },
    inlineDocumentPreparation(db, check)
  );
  check();
  return { ...input, desc: prepared.content as Descendant[], descContracts: prepared.contracts };
}

export async function prepareLegacyDescriptions(
  db: Database.Database,
  table: DescriptionTable,
  source: string,
  check: () => void
) {
  const archive = new RecoveryRowStore(db, source, new Set([table]));
  const page = db
    .prepare<
      [bigint | null, bigint | null],
      { id: bigint; desc: string | null; desc_contracts: string }
    >(`SELECT id,desc,desc_contracts FROM ${table} WHERE (? IS NULL OR id>?) ORDER BY id LIMIT 32`)
    .safeIntegers(true);
  let after: bigint | null = null;
  while (true) {
    await setImmediate();
    check();
    const rows = page.all(after, after);
    if (!rows.length) return;
    for (const row of rows) {
      after = row.id;
      check();
      if (row.id > BigInt(Number.MAX_SAFE_INTEGER))
        throw new Error("旧项目编号超出业务安全范围，原行保留");
      const input = {
        id: Number(row.id),
        desc: JSON.parse(row.desc ?? "[]") as Descendant[],
        descContracts: JSON.parse(row.desc_contracts) as ContentContractDictionary,
      };
      const prepared = await prepareReplicaDescription(db, table, input, true, check);
      const desc = JSON.stringify(prepared.desc),
        contracts = JSON.stringify(prepared.descContracts ?? {});
      if (desc === row.desc && contracts === row.desc_contracts) continue;
      db.transaction(() => {
        check();
        const current = db
          .prepare(`SELECT desc,desc_contracts FROM ${table} WHERE id=?`)
          .get(row.id) as { desc: string | null; desc_contracts: string } | undefined;
        if (current?.desc !== row.desc || current.desc_contracts !== row.desc_contracts)
          throw new Error("旧描述准备期间原行已变化，原件保留");
        archive.capture(
          { table, key: [row.id] },
          "legacy-inline-description",
          `${table}:${row.id}`
        );
        db.prepare(`UPDATE ${table} SET desc=?,desc_contracts=? WHERE id=?`).run(
          desc,
          contracts,
          row.id
        );
      })();
    }
  }
}

import { setImmediate } from "node:timers/promises";
import type Database from "better-sqlite3";
import type { Descendant } from "slate";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import { prepareFlashcardImages } from "@tau/db-schema/flashcard-content";
import {
  BUILTIN_CONTENT_RESOURCES,
  collectContentResources,
} from "@tau/db-schema/content-resources";
import { RESOURCE_REFERENCE_PREFIX } from "@tau/db-schema/replication";
import type { FlashcardReferenceInput } from "@/types";
import {
  readLegacyInlineDocument,
  prepareInlineDocumentMaterial,
} from "@tau/database-replication/main/inline-documents";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";
import { inlineDocumentPreparation } from "./inline-input";
import { prepareReplicaFileForDatabase } from "./file-source-input";
import { prepareReplicaContentInput } from "./resource-input";
import {
  replicaDatabasePhysicalConnection,
  replicaDatabaseProfile,
} from "../database-replication/managed";
import databaseModule from "../database";

type QuestionTable = "flashcards" | "vl_quiz_item";
type Input = {
  id?: number;
  prompt?: Descendant[];
  promptContracts?: ContentContractDictionary;
  detail?: Descendant[];
  detailContracts?: ContentContractDictionary;
  references?: FlashcardReferenceInput[];
  data?: {
    answerRich?: Descendant[];
    explanationRich?: Descendant[];
    answerRichContracts?: ContentContractDictionary;
    explanationRichContracts?: ContentContractDictionary;
  };
};
const fields = ["prompt", "detail"] as const;
const witness = (db: Database.Database, table: QuestionTable, id: number) =>
  db
    .prepare(
      `SELECT prompt,prompt_contracts,detail,detail_contracts,data,CAST(create_time AS TEXT) AS birth FROM ${table} WHERE id=?`
    )
    .get(id) as { prompt_contracts: string; detail_contracts: string } | undefined;

export async function prepareReplicaQuestionInput<T extends Input>(
  db: Database.Database,
  table: QuestionTable,
  input: T,
  force = false,
  checkScope: () => void = () => undefined
): Promise<T> {
  if (
    !force &&
    !replicaDatabaseProfile(db)
      ?.tables.find(item => item.name === table)
      ?.fields.some(field => field.codec === "flashcard-question@1")
  ) {
    if (table !== "flashcards") return input;
    const prepared = await prepareFlashcardImages(input);
    for (const nodes of [
      prepared.prompt,
      prepared.detail,
      prepared.data?.answerRich,
      prepared.data?.explanationRich,
    ]) {
      if (!nodes) continue;
      for (const { url } of collectContentResources(nodes, BUILTIN_CONTENT_RESOURCES)) {
        if (url.startsWith(RESOURCE_REFERENCE_PREFIX))
          await prepareReplicaFileForDatabase(db, url, checkScope);
      }
    }
    return prepared;
  }
  if (db.inTransaction) throw new Error("题目内联正文准备不能持有业务写锁");
  const physical = replicaDatabasePhysicalConnection(db);
  const name = [...databaseModule.databases].find(
    ([, connection]) => replicaDatabasePhysicalConnection(connection) === physical
  )?.[0];
  if (!name) throw new Error("题目所属资料库未连接");
  const id = "id" in input ? input.id : undefined;
  const before = id === undefined ? undefined : witness(db, table, id);
  const check = () => {
    checkScope();
    const current = databaseModule.getDatabase(name);
    if (
      !db.open ||
      !current ||
      replicaDatabasePhysicalConnection(current) !== physical ||
      (id !== undefined && JSON.stringify(witness(db, table, id)) !== JSON.stringify(before))
    )
      throw new Error("题目准备期间原行或资料库已变化，请重试");
  };
  check();
  if (table === "flashcards") input = await prepareFlashcardImages(input);
  const result = structuredClone(input);
  for (const field of fields) {
    const content = input[field] ?? (id === undefined && field === "detail" ? [] : undefined);
    if (content === undefined) continue;
    const property = field === "prompt" ? "promptContracts" : "detailContracts";
    const column = field === "prompt" ? "prompt_contracts" : "detail_contracts";
    const prepared = await prepareInlineDocumentMaterial(
      {
        content,
        contracts:
          input[property] ??
          (before ? (JSON.parse(before[column]) as ContentContractDictionary) : undefined),
      },
      inlineDocumentPreparation(db, check)
    );
    Object.assign(result, {
      [field]: prepared.content as Descendant[],
      [property]: prepared.contracts,
    });
  }
  if (result.data) result.data = await prepareQuestionRichData(db, result.data, check);
  if (input.references)
    result.references = await Promise.all(
      input.references.map(async reference => {
        if (reference.refType !== "custom" || !reference.customContent) return reference;
        const prepared = await prepareReplicaContentInput(
          db,
          { content: reference.customContent, contracts: reference.contracts },
          check
        );
        return { ...reference, customContent: prepared.content, contracts: prepared.contracts };
      })
    );
  check();
  return result;
}

export async function prepareLegacyQuestionText(
  db: Database.Database,
  table: QuestionTable,
  source: string,
  check: () => void
) {
  const archive = new RecoveryRowStore(db, source, new Set([table]));
  let after = 0n;
  while (true) {
    await setImmediate();
    check();
    const rows = db
      .prepare(
        `SELECT id,prompt,prompt_contracts,detail,detail_contracts,data,CAST(prompt AS BLOB) prompt_bytes,CAST(detail AS BLOB) detail_bytes FROM ${table} WHERE id>? ORDER BY id LIMIT 64`
      )
      .safeIntegers(true)
      .all(after) as {
      id: bigint;
      data: string;
      prompt: string;
      prompt_contracts: string;
      detail: string | null;
      prompt_bytes: Uint8Array;
      detail_bytes: Uint8Array | null;
      detail_contracts: string;
    }[];
    if (!rows.length) return;
    for (const row of rows) {
      check();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      decoder.decode(row.prompt_bytes);
      if (row.detail_bytes !== null) decoder.decode(row.detail_bytes);
      if (row.id > BigInt(Number.MAX_SAFE_INTEGER))
        throw new Error("题目编号超过业务安全范围，原件保留");
      const prepared = await prepareReplicaQuestionInput(
        db,
        table,
        {
          id: Number(row.id),
          prompt: readLegacyInlineDocument(row.prompt) as Descendant[],
          detail: readLegacyInlineDocument(row.detail) as Descendant[],
          promptContracts: JSON.parse(row.prompt_contracts),
          detailContracts: JSON.parse(row.detail_contracts),
          data: JSON.parse(row.data),
        },
        true,
        check
      );
      const values = [
        JSON.stringify(prepared.prompt),
        JSON.stringify(prepared.promptContracts),
        JSON.stringify(prepared.detail),
        JSON.stringify(prepared.detailContracts),
        JSON.stringify(prepared.data),
      ];
      if (
        values.every(
          (value, index) =>
            value ===
            [row.prompt, row.prompt_contracts, row.detail, row.detail_contracts, row.data][index]
        )
      ) {
        after = row.id;
        continue;
      }
      db.transaction(() => {
        check();
        const current = db
          .prepare(
            `SELECT prompt,prompt_contracts,detail,detail_contracts,data FROM ${table} WHERE id=?`
          )
          .get(row.id);
        if (
          JSON.stringify(current) !==
          JSON.stringify({
            prompt: row.prompt,
            prompt_contracts: row.prompt_contracts,
            detail: row.detail,
            detail_contracts: row.detail_contracts,
            data: row.data,
          })
        )
          throw new Error("旧题目准备期间原行已变化，原件保留");
        archive.capture({ table, key: [row.id] }, "legacy-inline-question", `${table}:${row.id}`);
        db.prepare(
          `UPDATE ${table} SET prompt=?,prompt_contracts=?,detail=?,detail_contracts=?,data=? WHERE id=?`
        ).run(...values, row.id);
      })();
      after = row.id;
    }
  }
}

async function prepareQuestionRichData<T extends NonNullable<Input["data"]>>(
  db: Database.Database,
  input: T,
  check: () => void
): Promise<T> {
  const result = structuredClone(input);
  for (const field of ["answerRich", "explanationRich"] as const) {
    const nodes = input[field];
    if (nodes === undefined) continue;
    const property = field === "answerRich" ? "answerRichContracts" : "explanationRichContracts";
    const prepared = await prepareInlineDocumentMaterial(
      { content: nodes, contracts: input[property] },
      inlineDocumentPreparation(db, check)
    );
    Object.assign(result, { [field]: prepared.content, [property]: prepared.contracts });
  }
  return result;
}

import { createHash } from "../crypto";
import { readIsolation, UnresolvedCapture, type CaptureDependencies } from "../capture-isolation";
import type Database from "better-sqlite3";
import { inlineDocumentReferences, readReplicaJson } from "@tau/collaboration/replication";
import { bindInlineResources } from "@tau/db-schema/inline-resources";
import { readObject, type ReplicationProfile } from "@tau/db-schema/replication";
import type { CapturedRow, NativeScalar } from "../driver";
import { validateContentContractsSync } from "./content-contracts";

const documents = {
  project: "inline-document@1",
  database_item: "inline-document@1",
  vibe_learning_project: "inline-document@1",
  flashcards: "flashcard-question@1",
  vl_quiz_item: "flashcard-question@1",
  pdf_annotations: "inline-notes@1",
  ebook_annotations: "inline-notes@1",
} as const;

type Patch = { table: string; id: bigint; cells: { column: string; raw: string; bound: string }[] };

function decimal(token: string) {
  const [mantissa, exponent = "0"] = token.split(/[eE]/);
  const [whole, fraction = ""] = mantissa.replace(/^-/, "").split(".");
  const digits = (whole + fraction).replace(/^0+/, "");
  if (!digits) return "0";
  const significant = digits.replace(/0+$/, "");
  const scale = Number(exponent) - fraction.length + digits.length - significant.length;
  return (token.startsWith("-") ? "-" : "") + significant + "e" + scale;
}

// 旧端可能写入 1.0 或 1e-6。仅允许十进制等值的拼写差异，重复键和精度损失仍拒绝。
function preserveNumbers(compact: string, original: string, bound: string): string {
  if (compact === original) return bound;
  const invalid = new Error("内联捕获不能无损重写，保留原批次");
  const tokens = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  const normalized = compact.replace(tokens, token => {
    if (token.startsWith('"')) return token;
    const canonical = JSON.stringify(Number(token));
    if (token !== canonical && decimal(token) !== decimal(canonical)) throw invalid;
    return canonical;
  });
  if (normalized !== original) throw invalid;

  // 新增契约也含数字，按原字段位置取字面量，不能按数字出现的先后顺序替换。
  const literals = JSON.parse(
    compact.replace(tokens, token => (token.startsWith('"') ? token : JSON.stringify(token)))
  );
  function encode(value: unknown, raw: unknown): string {
    if (raw === undefined) return JSON.stringify(value);
    if (typeof value === "number") {
      if (typeof raw !== "string" || Number(raw) !== value) throw invalid;
      return raw;
    }
    if (Array.isArray(value) && Array.isArray(raw))
      return "[" + value.map((item, i) => encode(item, raw[i])).join(",") + "]";
    if (value && typeof value === "object") {
      const fields = readObject(raw);
      return (
        "{" +
        Object.entries(value)
          .map(
            ([key, item]) =>
              JSON.stringify(key) +
              ":" +
              encode(item, Object.hasOwn(fields, key) ? fields[key] : undefined)
          )
          .join(",") +
        "}"
      );
    }
    return JSON.stringify(value);
  }
  const result = encode(JSON.parse(bound), literals);
  if (JSON.stringify(readReplicaJson(result)) !== bound) throw invalid;
  return result;
}

async function bind(
  owner: Record<string, unknown>,
  name: string,
  dictionary: string,
  resolve: Parameters<typeof bindInlineResources>[3]
) {
  const nodes = owner[name];
  if (nodes == null) return false;
  if (!Array.isArray(nodes)) throw new Error("捕获的内联正文无效");
  const contracts = validateContentContractsSync(owner[dictionary]);
  const bound = await bindInlineResources(nodes, contracts, "recover", resolve);
  if (!bound.rebound) return false;
  inlineDocumentReferences(bound);
  owner[name] = bound.content;
  owner[dictionary] = bound.contracts;
  return true;
}

function apply(db: Database.Database, patches: Patch[], restore: boolean) {
  for (const { table, id, cells } of patches) {
    const update = cells.map(cell => cell.column + "=?").join(",");
    const match = cells.map(cell => cell.column + " IS ?").join(" AND ");
    const result = db
      .prepare(`UPDATE ${table} SET ${update} WHERE id=? AND ${match}`)
      .run(
        ...cells.map(cell => (restore ? cell.raw : cell.bound)),
        id,
        ...cells.map(cell => (restore ? cell.bound : cell.raw))
      );
    if (Number(result.changes) !== 1) throw new Error("内联资源捕获前值已变化，保留原批次");
  }
}

/** 同一行的下一笔变化仍以旧端原文为前值。仅在规划副本的单笔捕获事务内还原并重绑。 */
function create(db: Database.Database, profile: ReplicationProfile, scan?: CaptureDependencies) {
  const saved = readIsolation(db);
  const has = db.prepare("SELECT 1 FROM resource_blobs WHERE id=?");
  const prior = new Map<string, Patch>();
  const tables = new Map(
    profile.tables
      .filter(table => Object.hasOwn(documents, table.name))
      .map(table => [table.name, table])
  );
  return async (changes: readonly CapturedRow[], batch: string) => {
    const before: Patch[] = [],
      after: Patch[] = [];
    for (const change of changes) {
      const table = tables.get(change.table);
      if (!table) continue;
      const codec = documents[table.name as keyof typeof documents];
      if (!table.fields.some(field => field.codec === codec)) continue;
      const id = (change.operation === "insert" ? change.newValues : change.oldValues)[0];
      if (typeof id !== "bigint" || table.columns[0]?.name !== "id" || !change.primaryKey[0])
        throw new Error("内联捕获缺少行身份");
      const key = table.name + ":" + id;
      const previous = prior.get(key);
      if (previous) {
        before.push(previous);
        prior.delete(key);
      }
      if (change.operation === "delete") continue;
      const rebind = (
        owner: Record<string, unknown>,
        name: string,
        dictionary: string,
        field = name
      ) =>
        bind(owner, name, dictionary, (node, path, reference, position) => {
          const managed = /^tau-resource:([a-f0-9]{64})$/.exec(reference)?.[1];
          if (
            managed &&
            (has.get(managed) ||
              changes.some(
                c =>
                  c.table === "resource_blobs" &&
                  c.operation === "insert" &&
                  c.newValues[0] === managed
              ))
          )
            return reference;
          if (typeof node.collabId !== "string" || !node.collabId)
            throw new Error("内联资源缺少稳定身份，原批次保留");
          const issue = {
            batch,
            position,
            table: table.name,
            row: String(id),
            field,
            node: node.collabId,
            kind: String(node.type),
            path,
            hash: createHash("sha256").update(reference).digest("hex"),
            expected: managed,
          };
          const decision = saved?.issues.find(
            item =>
              item.batch === batch &&
              item.table === table.name &&
              item.row === issue.row &&
              item.field === field &&
              item.node === issue.node &&
              item.path === path &&
              item.hash === issue.hash
          );
          if (!decision?.replacement) throw new UnresolvedCapture(issue);
          scan?.supply(batch, decision.replacement);
          return decision.replacement;
        });
      const cells: Patch["cells"] = [];
      let current: Record<string, NativeScalar> | undefined;
      const prepare = async (
        columns: string[],
        bind: (value: Record<string, unknown>) => Promise<boolean>
      ) => {
        const indices = columns.map(column =>
          table.columns.findIndex(item => item.name === column)
        );
        // 仅改标题等无关列时，这些原值仍属于先前经确认的那次补件。
        if (indices.every(index => change.newValues[index] === undefined)) {
          if (previous) cells.push(...previous.cells.filter(cell => columns.includes(cell.column)));
          return;
        }
        const raw = columns.map((column, i) => {
          const value = change.newValues[indices[i]];
          if (value !== undefined) return value;
          const old = previous?.cells.find(cell => cell.column === column);
          if (old) return old.raw;
          current ??= db
            .prepare(`SELECT * FROM ${table.name} WHERE id=?`)
            .safeIntegers(true)
            .get(id) as Record<string, NativeScalar>;
          return current[column];
        });
        if (!raw.some(value => typeof value === "string" && value.includes("tauContract"))) return;
        const value = Object.fromEntries(
          columns.map((column, i) => {
            const text = raw[i];
            return [column, typeof text === "string" ? readReplicaJson(text) : text];
          })
        );
        const original = columns.map(column => JSON.stringify(value[column]));
        if (!(await bind(value))) return;
        for (const [i, column] of columns.entries()) {
          const bound = JSON.stringify(value[column]);
          if (bound === original[i]) continue;
          const text = raw[i];
          if (typeof text !== "string") throw new Error("内联捕获不能无损重写，保留原批次");
          const compact = db.prepare("SELECT json(?)").pluck().get(text) as string;
          cells.push({ column, raw: text, bound: preserveNumbers(compact, original[i], bound) });
        }
      };
      if (codec === "inline-notes@1") {
        await prepare(["notes"], async ({ notes }) => {
          if (!Array.isArray(notes)) throw new Error("捕获的批注列表无效");
          let updated = false;
          for (const [index, note] of notes.entries())
            if (await rebind(readObject(note), "note", "contracts", "notes." + index))
              updated = true;
          return updated;
        });
      } else if (codec === "inline-document@1") {
        await prepare(["desc", "desc_contracts"], value => rebind(value, "desc", "desc_contracts"));
      } else {
        for (const name of ["prompt", "detail"])
          await prepare([name, name + "_contracts"], value =>
            rebind(value, name, name + "_contracts")
          );
        await prepare(["data"], async ({ data }) => {
          const owner = readObject(data);
          const answer = await rebind(owner, "answerRich", "answerRichContracts");
          return (await rebind(owner, "explanationRich", "explanationRichContracts")) || answer;
        });
      }
      if (cells.length) {
        const patch = { table: table.name, id, cells };
        if (!scan) prior.set(key, patch);
        after.push(patch);
      }
    }
    if (before.length || after.length)
      return { restore: () => apply(db, before, true), normalize: () => apply(db, after, false) };
  };
}
export const inlineCaptureRecovery = { tables: Object.keys(documents), create };

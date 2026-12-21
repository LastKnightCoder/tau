import type Database from "better-sqlite3";

// 按连接和返回形态复用语句，避免同步回放时原生语句积压到下一轮事件循环。
const physicalStatements = new WeakMap<Database.Database, Map<string, Database.Statement>>();
export function physicalStatement(
  db: Database.Database,
  sql: string,
  mode: "object" | "value" | "array" = "object"
): Database.Statement {
  let statements = physicalStatements.get(db);
  if (!statements) {
    statements = new Map();
    physicalStatements.set(db, statements);
  }
  const key = mode + ":" + sql;
  let statement = statements.get(key);
  if (!statement || statement.busy) {
    statement = db.prepare(sql).safeIntegers(true);
    if (mode === "value") statement.pluck();
    if (mode === "array") statement.raw();
  } else statements.delete(key);
  statements.set(key, statement);
  while (statements.size > 256) {
    const first = statements.keys().next().value;
    if (first === undefined) break;
    statements.delete(first);
  }
  return statement;
}

import { createHash } from "node:crypto";

const digest = (text, algorithm = "sha256") => createHash(algorithm).update(text).digest("hex");

// 主库哈希沿用 schema_meta 的算法。完整材料还包含不参与同步指纹的本机表和策略。
export function schemaSource({ main, replica, migrations }, compiled, canonicalJson) {
  return {
    sql: digest(main, "sha1"),
    replicaSql: digest(replica, "sha1"),
    material: digest(canonicalJson(compiled)),
    migrations: digest(migrations),
  };
}

function previousTable(baseline, current) {
  if (baseline.schemaRevision === current.schemaRevision) return baseline.previous;
  if (
    !baseline.source ||
    baseline.protocolEpoch !== current.protocolEpoch ||
    baseline.schemaRevision + 1 !== current.schemaRevision
  )
    return;
  const added = baseline.profile.tables.filter(
    old =>
      current.profile.tables.find(table => table.name === old.name)?.columns.length ===
      old.columns.length + 1
  );
  if (added.length !== 1) return;
  const [old] = added;
  return {
    protocolEpoch: baseline.protocolEpoch,
    revision: baseline.schemaRevision,
    profile: baseline.profile.hash,
    ...baseline.source,
    table: old.name,
    definition: old.sql,
  };
}

// 仅还原一条完整建表语句。其他对象、初始数据和副本 SQL 的任何额外改动都会使旧摘要不符。
function restore(sql, table, previous) {
  const declaration = value => value.replace(/^CREATE TABLE /, "CREATE TABLE IF NOT EXISTS ");
  return sql.replace(declaration(table.sql), () => declaration(previous.definition));
}

// 连续升级的建表文本取决于最初建库的版本。只替换 SQLite 实际产生且词法一致的写法。
function columnFormats(columns, current, step, Database, compiler, catalog) {
  const forms = new Map();
  const formats = {};
  const definitions = {};
  const db = new Database(":memory:");
  try {
    // 日历地点列早于加列清单，两端旧迁移均用 ALTER 添加。只接纳 SQLite 复现的同义建表文本。
    for (const name of ["calendar_event", "calendar_event_records"]) {
      const sql =
        columns.find(item => item.table === name)?.previousSql ??
        catalog.find(table => table.name === name)?.sql;
      if (!sql || !/,\s*location TEXT\s*\)$/.test(sql)) continue;
      db.exec(sql);
      db.exec(`ALTER TABLE ${name} DROP COLUMN location`);
      db.exec(`ALTER TABLE ${name} ADD COLUMN location TEXT`);
      const variant = db
        .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?")
        .pluck()
        .get(name);
      db.exec(`DROP TABLE ${name}`);
      if (
        compiler.canonicalJson(compiler.canonicalSql(variant)) !==
        compiler.canonicalJson(compiler.canonicalSql(sql))
      )
        continue;
      if (columns.some(item => item.table === name)) forms.set(name, new Set([variant]));
      else if (variant !== sql) formats[variant] = sql;
    }
    for (const { table, column, type, previousSql } of columns) {
      const sources = forms.get(table) ?? new Set();
      sources.add(previousSql);
      const results = new Set();
      for (const source of sources) {
        if (
          compiler.canonicalJson(compiler.canonicalSql(source)) !==
          compiler.canonicalJson(compiler.canonicalSql(previousSql))
        )
          continue;
        if (table === step?.table && column === step.column && source !== previousSql)
          formats[source] = previousSql;
        db.exec(source);
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
        results.add(
          db
            .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?")
            .pluck()
            .get(table)
        );
        db.exec(`DROP TABLE ${table}`);
      }
      forms.set(table, results);
    }
    for (const [name, variants] of forms) {
      const sql = current.profile.tables.find(table => table.name === name).sql;
      // 旧库重建自增主键会给表名补引号，完整迁移只比对括号起的定义（含表级约束）。
      const body = value => value.slice(value.indexOf("("));
      const accepted = new Set([body(sql)]);
      for (const variant of variants) {
        if (
          variant !== sql &&
          compiler.canonicalJson(compiler.canonicalSql(variant)) ===
            compiler.canonicalJson(compiler.canonicalSql(sql))
        ) {
          formats[variant] = sql;
          accepted.add(body(variant));
        }
      }
      definitions[name] = [...accepted];
    }
    return { formats, definitions };
  } finally {
    db.close();
  }
}

export function nullableColumns(baseline, current, step, Database, compiler, catalog) {
  const history = (baseline.nullableColumns ?? []).filter(({ table, column, type }) => {
    const field = current.profile.tables
      .find(item => item.name === table)
      ?.columns.find(item => item.name === column);
    return (
      field &&
      field.type === type &&
      !field.notNull &&
      !field.primaryKey &&
      field.defaultValue === null
    );
  });
  if (step) {
    const { table, column, type, previousSql } = step;
    if (!history.some(item => item.table === table && item.column === column))
      history.push({ table, column, type, previousSql });
  }
  const { formats, definitions } = columnFormats(
    history,
    current,
    step,
    Database,
    compiler,
    catalog
  );
  return {
    history,
    manifest: {
      sql: current.source.sql,
      columns: history.map(({ table, column, type }) => ({ table, column, type })),
      definitions,
      step: step ? { ...step, formats } : null,
    },
  };
}

export async function nullableUpgrade(baseline, current, sources, Database, compiler) {
  const previous = previousTable(baseline, current);
  if (
    !previous ||
    previous.protocolEpoch !== current.protocolEpoch ||
    previous.revision + 1 !== current.schemaRevision
  )
    return;
  const table = current.profile.tables.find(item => item.name === previous.table);
  if (
    !table ||
    table.identity !== "allocated" ||
    table.slotKey ||
    table.appendOnly ||
    table.chunkedBlob
  )
    return;
  const column = table.columns.at(-1);
  const identifier = /^[a-zA-Z_][a-zA-Z_0-9]*$/;
  if (
    !column ||
    column.notNull ||
    column.primaryKey ||
    column.defaultValue !== null ||
    !identifier.test(table.name) ||
    !identifier.test(column.name) ||
    !/^(TEXT|INTEGER|REAL|BLOB|NUMERIC)$/.test(column.type)
  )
    return;
  const { canonicalJson, compile, assertReplicaProtocolEpoch } = compiler;
  const field = table.fields.find(item => item.id === column.name);
  if (
    !field ||
    canonicalJson(field) !== canonicalJson({ id: column.name, columns: [column.name] }) ||
    !table.groups.some(group => group.length === 1 && group[0] === column.name)
  )
    return;
  const original = restore(sources.replica, table, previous);
  if (
    digest(original, "sha1") !== previous.replicaSql ||
    digest(restore(sources.main, table, previous), "sha1") !== previous.sql
  )
    return;

  if (current.source.migrations !== previous.migrations) return;

  const database = new Database(":memory:");
  try {
    database.defaultSafeIntegers();
    database.exec(original);
    const old = await compile(database);
    const before = old.tables.find(item => item.name === table.name);
    if (
      !before ||
      before.sql !== previous.definition ||
      before.columns.some(item => item.name === column.name) ||
      before.columns.length + 1 !== table.columns.length ||
      old.hash !== previous.profile ||
      digest(canonicalJson(old)) !== previous.material ||
      assertReplicaProtocolEpoch({ protocolEpoch: previous.protocolEpoch, profile: old }, current)
        .kind !== "additive"
    )
      return;
    database.exec(`ALTER TABLE ${table.name} ADD COLUMN ${column.name} ${column.type}`);
    const migrated = await compile(database);
    if (migrated.hash !== current.profile.hash) return;
    // SQLite 追加列时会改变空白。只允许该表 DDL 的排版不同，完整定义的其余部分必须逐字一致。
    const migratedTable = migrated.tables.find(item => item.name === table.name);
    if (
      !migratedTable ||
      canonicalJson(compiler.canonicalSql(migratedTable.sql)) !==
        canonicalJson(compiler.canonicalSql(table.sql))
    )
      return;

    migratedTable.sql = table.sql;
    migrated.definition.catalog.find(item => item.name === table.name).sql = table.sql;
    if (digest(canonicalJson(migrated)) !== current.source.material) return;
    return {
      previous,
      step: {
        desktop:
          !!previous.desktopMigrations &&
          previous.desktopMigrations === current.source.desktopMigrations,
        protocolEpoch: current.protocolEpoch,
        from: { revision: previous.revision, sql: previous.sql, profile: previous.profile },
        to: {
          revision: current.schemaRevision,
          sql: current.source.sql,
          profile: migrated.hash,
          material: current.source.material,
        },
        table: table.name,
        column: column.name,
        type: column.type,
        previousSql: before.sql,
      },
    };
  } finally {
    database.close();
  }
}

use rusqlite::Connection;
use std::sync::LazyLock;

#[derive(serde::Deserialize)]
pub(super) struct NullableColumn {
    pub table: String,
    pub column: String,
    #[serde(rename = "type")]
    pub kind: String,
}

#[derive(serde::Deserialize)]
pub(super) struct Manifest {
    pub sql: String,
    pub columns: Vec<NullableColumn>,
    definitions: std::collections::BTreeMap<String, Vec<String>>,
}

pub(super) static MANIFEST: LazyLock<Manifest> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../../packages/db-schema/schema/nullable-upgrade.generated.json"
    ))
    .expect("主库加列清单格式错误")
});

fn matches_definition(actual: &str, expected: &str) -> bool {
    if actual == expected {
        return true;
    }
    // 只放宽简单建表语句的词间空白。含引号、表达式或注释的定义仍须精确匹配。
    static TOKEN: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"[A-Za-z0-9_]+|[^ \t\r\n\x0c]").unwrap());
    expected
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b.is_ascii_whitespace() || b"_,()".contains(&b))
        && TOKEN
            .find_iter(actual)
            .map(|m| m.as_str())
            .eq(TOKEN.find_iter(expected).map(|m| m.as_str()))
}

pub(super) fn nullable_column_conflict(conn: &Connection) -> rusqlite::Result<Option<String>> {
    // table_xinfo 不含 CHECK 等约束，须同时核对清单中的完整表定义。
    let mut statement = conn.prepare_cached(
        "SELECT substr(s.sql,instr(s.sql,'(')),
                CASE WHEN s.sql IS NULL THEN 'missing_table'
                     WHEN p.name IS NULL THEN 'missing_column'
                     WHEN upper(p.type)<>?3 THEN 'type'
                     WHEN p.[notnull]<>0 THEN 'not_null'
                     WHEN p.dflt_value IS NOT NULL THEN 'default'
                     WHEN p.pk<>0 THEN 'primary_key'
                     WHEN p.hidden<>0 THEN 'hidden' END
         FROM (SELECT 1)
         LEFT JOIN main.sqlite_schema s ON s.type='table' AND s.name=?1
         LEFT JOIN pragma_table_xinfo(?1,'main') p ON p.name=?2",
    )?;
    for field in &MANIFEST.columns {
        let table = &field.table;
        let column = &field.column;
        let (actual, reason): (Option<String>, Option<String>) = statement
            .query_row([table, column, &field.kind], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })?;
        if reason.is_none()
            && MANIFEST.definitions.get(table).is_some_and(|definitions| {
                definitions
                    .iter()
                    .any(|sql| matches_definition(actual.as_deref().unwrap_or_default(), sql))
            })
        {
            continue;
        }
        let reason = reason.as_deref().unwrap_or("table_definition");
        return Ok(Some(format!(
            "table={table} column={column} reason={reason}"
        )));
    }
    Ok(None)
}

pub(crate) fn nullable_columns_ready(conn: &Connection) -> rusqlite::Result<bool> {
    Ok(nullable_column_conflict(conn)?.is_none())
}

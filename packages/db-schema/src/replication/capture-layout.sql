-- 保存写入当时的列序、主键和建表依据。只读捕获范围，不扫描用户行。
SELECT json_group_array(json_array(name, sql, json(columns)))
FROM (
  SELECT t.name, t.sql, (
    SELECT json_group_array(json_array(p.name, p.type, p."notnull", p.dflt_value, p.pk, p.hidden))
    FROM pragma_table_xinfo(t.name, 'main') AS p
  ) AS columns
  FROM main.sqlite_schema AS t
  WHERE t.type='table' AND t.name IN (SELECT value FROM json_each(?))
  ORDER BY t.name COLLATE BINARY
)

-- 只为当前物理外键查找显式父键。列名取自父表，复合键按列集合与现有主键、完整唯一索引对照。
WITH refs AS (
  SELECT child.name AS child, parent.name AS owner, json_group_array(col.name ORDER BY col.name) AS fields
  FROM main.sqlite_schema AS child
  JOIN pragma_foreign_key_list(child.name, 'main') AS fk
  JOIN main.sqlite_schema AS parent ON parent.name = fk."table" COLLATE NOCASE
  LEFT JOIN pragma_table_xinfo(parent.name, 'main') AS col ON col.name = fk."to" COLLATE NOCASE
  WHERE child.type='table' AND parent.type='table'
    AND parent.name IN (SELECT value FROM json_each(?))
  GROUP BY child.name, fk.id
  HAVING count(*) = count(col.name)
)
SELECT min(child) AS child, owner, fields,
       EXISTS (
         SELECT 1 FROM pragma_index_list(refs.owner, 'main') AS i
         WHERE i."unique"=1 AND i.partial=0 AND fields = (
           SELECT json_group_array(name ORDER BY name) FROM pragma_index_xinfo(i.name, 'main') WHERE "key"=1
         )
       ) AS indexed
FROM refs
WHERE fields <> (
  SELECT json_group_array(name ORDER BY name) FROM pragma_table_xinfo(refs.owner, 'main') WHERE pk>0
)
GROUP BY owner, fields
ORDER BY indexed

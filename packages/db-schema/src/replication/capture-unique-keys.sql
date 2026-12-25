-- 外键父键只能由覆盖完整列的非部分唯一索引提供。仅封存结构，不重放 sqlite_schema 中的 SQL。
SELECT json_group_array(json_array(owner, name, json(fields)))
FROM (
  SELECT t.name AS owner, i.name,
    (SELECT json_group_array(json_array(name, coll, "desc"))
     FROM (SELECT name, coll, "desc" FROM pragma_index_xinfo(i.name, 'main') WHERE "key"=1 ORDER BY seqno)) AS fields
  FROM main.sqlite_schema AS t JOIN pragma_index_list(t.name, 'main') AS i
  WHERE t.type='table' AND i.origin='c' AND i."unique"=1 AND i.partial=0
    AND NOT EXISTS (SELECT 1 FROM pragma_index_xinfo(i.name, 'main') WHERE "key"=1 AND cid<0)
  ORDER BY t.name,i.name
)

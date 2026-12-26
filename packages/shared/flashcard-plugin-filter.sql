WHERE (json_extract(:query, '$.deckId') IS NULL OR deck_id = json_extract(:query, '$.deckId'))
  AND (COALESCE(json_array_length(:query, '$.statuses'), 0) = 0
       OR COALESCE(status, 'new') IN (SELECT value FROM json_each(:query, '$.statuses')))
  AND (COALESCE(json_extract(:query, '$.tag'), '') = ''
       OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(tags) THEN tags ELSE '[]' END)
                  WHERE value = json_extract(:query, '$.tag')))
  AND (COALESCE(json_extract(:query, '$.search'), '') = ''
       OR EXISTS (SELECT 1 FROM json_tree(CASE WHEN json_valid(prompt) THEN prompt ELSE json_quote(prompt) END)
                  WHERE (key = 'text' OR key IS NULL) AND type = 'text'
                    AND instr(lower(atom), lower(json_extract(:query, '$.search'))) > 0)
       OR EXISTS (SELECT 1 FROM json_tree(CASE WHEN json_valid(detail) THEN detail ELSE json_quote(detail) END)
                  WHERE (key = 'text' OR key IS NULL) AND type = 'text'
                    AND instr(lower(atom), lower(json_extract(:query, '$.search'))) > 0)
       OR instr(lower(json_extract(CASE WHEN json_valid(data) THEN data ELSE '{}' END, '$.answer')),
                lower(json_extract(:query, '$.search'))) > 0)
ORDER BY update_time DESC, id DESC
LIMIT COALESCE(json_extract(:query, '$.limit'), -1)

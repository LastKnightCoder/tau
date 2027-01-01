-- 清单登记早于业务提交。覆盖同步只发送已被持有的原件，本机回执和缓存不能证明用户已保存附件。
WITH documents(payload) AS (
  SELECT content FROM contents
  UNION ALL SELECT content FROM content_document_blocks
  UNION ALL SELECT payload FROM content_document_intents
  UNION ALL SELECT rows FROM data_tables
  UNION ALL SELECT resources FROM whiteboard_documents
  UNION ALL SELECT snapshot FROM whiteboard_documents
  UNION ALL SELECT data FROM white_board_contents
  UNION ALL SELECT meta_info FROM audio_note_sources
  UNION ALL SELECT meta_info FROM video_notes
  UNION ALL SELECT weather FROM diary_entries
  UNION ALL SELECT mood FROM diary_entries
  UNION ALL SELECT "desc" FROM project
  UNION ALL SELECT "desc" FROM database_item
  UNION ALL SELECT "desc" FROM vibe_learning_project
  UNION ALL SELECT notes FROM pdf_annotations
  UNION ALL SELECT area_data FROM pdf_annotations
  UNION ALL SELECT notes FROM ebook_annotations
  UNION ALL SELECT prompt FROM flashcards
  UNION ALL SELECT detail FROM flashcards
  UNION ALL SELECT data FROM flashcards
  UNION ALL SELECT prompt FROM vl_quiz_item
  UNION ALL SELECT detail FROM vl_quiz_item
  UNION ALL SELECT data FROM vl_quiz_item
  UNION ALL SELECT material FROM chat_session_records
  UNION ALL SELECT data FROM plugin_records
  UNION ALL SELECT meta FROM plugin_entities
  UNION ALL SELECT payload FROM plugin_operations
  UNION ALL SELECT item.atom FROM plugin_table_deletions d,json_tree(d.payload) item
    WHERE item.type='text' AND item.key IN ('rows','desc') AND json_valid(item.atom)
  UNION ALL SELECT input_value FROM plugin_create_receipts
  UNION ALL SELECT value FROM plugin_kv
),
refs(reference) AS (
  SELECT url FROM web_link
  UNION ALL SELECT file_path FROM pdfs
  UNION ALL SELECT remote_url FROM pdfs
  UNION ALL SELECT file_path FROM ebooks
  UNION ALL SELECT remote_url FROM ebooks
  UNION ALL SELECT banner_bg FROM articles
  UNION ALL SELECT coalesce(cover_ref,imported_cover_ref,snapshot) FROM white_boards
  UNION ALL SELECT cover_path FROM video_notes
  UNION ALL SELECT source_path FROM transcriptions
  UNION ALL SELECT original_path FROM vibe_learning_resources
  UNION ALL SELECT markdown_resource FROM vibe_learning_resources
  UNION ALL SELECT thumbnail_resource FROM vibe_learning_resources
  UNION ALL SELECT value FROM plugin_kv
  UNION ALL SELECT item.atom FROM documents d,
    json_tree(CASE WHEN instr(d.payload,'tau-resource:') AND json_valid(d.payload) THEN d.payload END) item
    WHERE item.type='text' AND item.key IS NOT 'text'
),
held(id) AS (
  SELECT substr(reference,14) FROM refs WHERE reference GLOB 'tau-resource:*' AND length(reference)=77
  UNION ALL SELECT item.value FROM content_history_resources h, json_each(h.data,'$.resources') item
  UNION ALL SELECT json_extract(item.value,'$.id') FROM vibe_learning_resources v,
    json_each(CASE WHEN json_valid(v.markdown_images) THEN v.markdown_images END,'$.images') item
    WHERE item.type='object'
  UNION ALL SELECT metadata_blob_id FROM chat_session_file_archives
  UNION ALL SELECT file_blob_id FROM chat_session_file_archives
  UNION ALL SELECT staged_blob_id FROM chat_session_file_archives
  UNION ALL SELECT backup_blob_id FROM chat_session_file_archives
  UNION ALL SELECT backup_metadata_blob_id FROM chat_session_file_archives
  -- 宿主从独立草稿、协同状态和历史载荷还原的引用。
  UNION ALL SELECT value FROM json_each(?)
)
SELECT b.id FROM resource_blobs b
WHERE NOT EXISTS (SELECT 1 FROM replica_state)
  AND json_type(b.manifest,'$.chunks')='array'
  AND NOT EXISTS (SELECT 1 FROM resource_sync_blacklist s WHERE s.resource_id=b.id)
  AND b.id IN (SELECT id FROM held)

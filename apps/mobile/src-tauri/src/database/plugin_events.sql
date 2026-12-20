CREATE TEMP TRIGGER IF NOT EXISTS pe_cards_ins AFTER INSERT ON main.cards
WHEN 1
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'card',CAST(NEW.id AS TEXT),'created',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_cards_upd AFTER UPDATE ON main.cards
WHEN (1)
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'card',CAST(NEW.id AS TEXT),'updated',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1 OR (1);
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_cards_del AFTER DELETE ON main.cards
WHEN 1
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'card',CAST(OLD.id AS TEXT),'deleted',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_articles_ins AFTER INSERT ON main.articles
WHEN NOT (NEW.is_delete=1)
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'article',CAST(NEW.id AS TEXT),'created',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_articles_upd AFTER UPDATE ON main.articles
WHEN (1)
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'article',CAST(NEW.id AS TEXT),CASE WHEN NEW.is_delete=1 THEN 'deleted' WHEN OLD.is_delete=1 THEN 'created' ELSE 'updated' END,NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE NOT (NEW.is_delete=1) OR (NOT (OLD.is_delete=1));
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_articles_del AFTER DELETE ON main.articles
WHEN NOT (OLD.is_delete=1)
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'article',CAST(OLD.id AS TEXT),'deleted',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_project_item_ins AFTER INSERT ON main.project_item
WHEN (NEW.ref_type IS NULL OR NEW.ref_type IN ('','content'))
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'document',CAST(NEW.id AS TEXT),'created',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_project_item_upd AFTER UPDATE ON main.project_item
WHEN (1)
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'document',CAST(NEW.id AS TEXT),'updated',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE (NEW.ref_type IS NULL OR NEW.ref_type IN ('','content')) OR ((OLD.ref_type IS NULL OR OLD.ref_type IN ('','content')));
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_project_item_del AFTER DELETE ON main.project_item
WHEN (OLD.ref_type IS NULL OR OLD.ref_type IN ('','content'))
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'document',CAST(OLD.id AS TEXT),'deleted',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_white_boards_ins AFTER INSERT ON main.white_boards
WHEN 1
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'whiteboard',CAST(NEW.id AS TEXT),'created',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_white_boards_upd AFTER UPDATE ON main.white_boards
WHEN (OLD.title IS NOT NEW.title OR OLD.description IS NOT NEW.description OR OLD.tags IS NOT NEW.tags OR OLD.white_board_content_ids IS NOT NEW.white_board_content_ids OR OLD.update_time IS NOT NEW.update_time)
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'whiteboard',CAST(NEW.id AS TEXT),'updated',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1 OR (1);
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_white_boards_del AFTER DELETE ON main.white_boards
WHEN 1
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'whiteboard',CAST(OLD.id AS TEXT),'deleted',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_project_ins AFTER INSERT ON main.project
WHEN 1
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'project',CAST(NEW.id AS TEXT),'created',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_project_upd AFTER UPDATE ON main.project
WHEN (OLD.title IS NOT NEW.title OR OLD.archived IS NOT NEW.archived OR OLD.pinned IS NOT NEW.pinned OR OLD.children IS NOT NEW.children OR OLD.update_time IS NOT NEW.update_time)
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'project',CAST(NEW.id AS TEXT),'updated',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1 OR (1);
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_project_del AFTER DELETE ON main.project
WHEN 1
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'project',CAST(OLD.id AS TEXT),'deleted',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_vibe_learning_project_ins AFTER INSERT ON main.vibe_learning_project
WHEN 1
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'notebook',CAST(NEW.id AS TEXT),'created',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_vibe_learning_project_upd AFTER UPDATE ON main.vibe_learning_project
WHEN (OLD.title IS NOT NEW.title OR OLD.archived IS NOT NEW.archived OR OLD.pinned IS NOT NEW.pinned OR OLD.update_time IS NOT NEW.update_time)
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'notebook',CAST(NEW.id AS TEXT),'updated',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1 OR (1);
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_vibe_learning_project_del AFTER DELETE ON main.vibe_learning_project
WHEN 1
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'notebook',CAST(OLD.id AS TEXT),'deleted',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_excerpt_ins AFTER INSERT ON main.excerpt
WHEN NOT (NEW.is_deleted=1)
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'material',CAST('excerpt:'||NEW.id AS TEXT),'created',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_excerpt_upd AFTER UPDATE ON main.excerpt
WHEN (1)
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'material',CAST('excerpt:'||NEW.id AS TEXT),CASE WHEN NEW.is_deleted=1 THEN 'deleted' WHEN OLD.is_deleted=1 THEN 'created' ELSE 'updated' END,NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE NOT (NEW.is_deleted=1) OR (NOT (OLD.is_deleted=1));
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_excerpt_del AFTER DELETE ON main.excerpt
WHEN NOT (OLD.is_deleted=1)
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'material',CAST('excerpt:'||OLD.id AS TEXT),'deleted',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_pdf_annotations_ins AFTER INSERT ON main.pdf_annotations
WHEN 1
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'material',CAST('pdf-annotation:'||NEW.id AS TEXT),'created',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_pdf_annotations_upd AFTER UPDATE ON main.pdf_annotations
WHEN (1)
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'material',CAST('pdf-annotation:'||NEW.id AS TEXT),'updated',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1 OR (1);
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_pdf_annotations_del AFTER DELETE ON main.pdf_annotations
WHEN 1
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'material',CAST('pdf-annotation:'||OLD.id AS TEXT),'deleted',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_web_clip_ins AFTER INSERT ON main.web_clip
WHEN 1
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'material',CAST('web-clip:'||NEW.id AS TEXT),'created',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_web_clip_upd AFTER UPDATE ON main.web_clip
WHEN (1)
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'material',CAST('web-clip:'||NEW.id AS TEXT),'updated',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1 OR (1);
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_web_clip_del AFTER DELETE ON main.web_clip
WHEN 1
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'material',CAST('web-clip:'||OLD.id AS TEXT),'deleted',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_chat_session_ins AFTER INSERT ON main.chat_session
WHEN NEW.scope IN ('main-chat','pdf-chat','video-note-chat','vibe-learning-chat')
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'chat',CAST(NEW.id AS TEXT),'created',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_chat_session_upd AFTER UPDATE ON main.chat_session
WHEN (OLD.title IS NOT NEW.title OR OLD.archived IS NOT NEW.archived OR OLD.message_count IS NOT NEW.message_count OR OLD.update_time IS NOT NEW.update_time)
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'chat',CAST(NEW.id AS TEXT),'updated',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE NEW.scope IN ('main-chat','pdf-chat','video-note-chat','vibe-learning-chat') OR (OLD.scope IN ('main-chat','pdf-chat','video-note-chat','vibe-learning-chat'));
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_chat_session_del AFTER DELETE ON main.chat_session
WHEN OLD.scope IN ('main-chat','pdf-chat','video-note-chat','vibe-learning-chat')
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'chat',CAST(OLD.id AS TEXT),'deleted',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_plugin_entities_ins AFTER INSERT ON main.plugin_entities
WHEN NOT (NEW.orphaned_time IS NOT NULL)
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'entity',CAST(NEW.id AS TEXT),'created',NEW.plugin_id,NEW.kind,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_plugin_entities_upd AFTER UPDATE ON main.plugin_entities
WHEN (OLD.title IS NOT NEW.title OR OLD.meta IS NOT NEW.meta OR OLD.update_time IS NOT NEW.update_time OR OLD.orphaned_time IS NOT NEW.orphaned_time)
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'entity',CAST(NEW.id AS TEXT),CASE WHEN NEW.orphaned_time IS NOT NULL THEN 'deleted' WHEN OLD.orphaned_time IS NOT NULL THEN 'created' ELSE 'updated' END,NEW.plugin_id,NEW.kind,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE NOT (NEW.orphaned_time IS NOT NULL) OR (NOT (OLD.orphaned_time IS NOT NULL));
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_plugin_entities_del AFTER DELETE ON main.plugin_entities
WHEN NOT (OLD.orphaned_time IS NOT NULL)
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'entity',CAST(OLD.id AS TEXT),'deleted',OLD.plugin_id,OLD.kind,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_plugin_records_ins AFTER INSERT ON main.plugin_records
WHEN NOT (NEW.orphaned_time IS NOT NULL)
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'record',CAST(NEW.id AS TEXT),'created',NEW.plugin_id,NEW.collection,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_plugin_records_upd AFTER UPDATE ON main.plugin_records
WHEN (OLD.data IS NOT NEW.data OR OLD.update_time IS NOT NEW.update_time OR OLD.orphaned_time IS NOT NEW.orphaned_time)
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'record',CAST(NEW.id AS TEXT),CASE WHEN NEW.orphaned_time IS NOT NULL THEN 'deleted' WHEN OLD.orphaned_time IS NOT NULL THEN 'created' ELSE 'updated' END,NEW.plugin_id,NEW.collection,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE NOT (NEW.orphaned_time IS NOT NULL) OR (NOT (OLD.orphaned_time IS NOT NULL));
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_plugin_records_del AFTER DELETE ON main.plugin_records
WHEN NOT (OLD.orphaned_time IS NOT NULL)
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'record',CAST(OLD.id AS TEXT),'deleted',OLD.plugin_id,OLD.collection,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_plugin_links_insert AFTER INSERT ON main.plugin_links
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'entity',CAST(NEW.from_id AS TEXT),'updated',NEW.plugin_id,(SELECT kind FROM plugin_entities WHERE id=NEW.from_id),CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_vibe_learning_resources_insert AFTER INSERT ON main.vibe_learning_resources
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'notebook',CAST(NEW.project_id AS TEXT),'updated',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_plugin_links_update AFTER UPDATE ON main.plugin_links
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'entity',CAST(NEW.from_id AS TEXT),'updated',NEW.plugin_id,(SELECT kind FROM plugin_entities WHERE id=NEW.from_id),CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_vibe_learning_resources_update AFTER UPDATE ON main.vibe_learning_resources
WHEN OLD.name IS NOT NEW.name OR OLD.resource_type IS NOT NEW.resource_type OR OLD.source_type IS NOT NEW.source_type OR OLD.source_meta_info IS NOT NEW.source_meta_info OR OLD.file_size IS NOT NEW.file_size OR OLD.duration IS NOT NEW.duration OR OLD.sort_index IS NOT NEW.sort_index
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'notebook',CAST(NEW.project_id AS TEXT),'updated',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_plugin_links_delete AFTER DELETE ON main.plugin_links
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'entity',CAST(OLD.from_id AS TEXT),'updated',OLD.plugin_id,(SELECT kind FROM plugin_entities WHERE id=OLD.from_id),CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_vibe_learning_resources_delete AFTER DELETE ON main.vibe_learning_resources
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'notebook',CAST(OLD.project_id AS TEXT),'updated',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_contents_upd AFTER UPDATE OF content,update_time ON main.contents
WHEN OLD.content IS NOT NEW.content OR NEW.content IS NULL
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'card',CAST(e.id AS TEXT),'updated',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END FROM cards e WHERE e.content_id=NEW.id AND 1;
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'article',CAST(e.id AS TEXT),'updated',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END FROM articles e WHERE e.content_id=NEW.id AND e.is_delete=0;
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'document',CAST(e.id AS TEXT),'updated',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END FROM project_item e WHERE e.content_id=NEW.id AND (e.ref_type IS NULL OR e.ref_type IN ('','content'));
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'entity',CAST(e.id AS TEXT),'updated',e.plugin_id,e.kind,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END FROM plugin_entities e WHERE e.content_id=NEW.id AND e.orphaned_time IS NULL;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_pomodoro_presets_ins AFTER INSERT ON main.pomodoro_presets
WHEN NEW.deletion_key IS NULL
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'pomodoro-preset',CAST(NEW.id AS TEXT),'created',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_pomodoro_presets_upd AFTER UPDATE ON main.pomodoro_presets
WHEN OLD.deletion_key IS NULL OR NEW.deletion_key IS NULL
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'pomodoro-preset',CAST(NEW.id AS TEXT),CASE WHEN NEW.deletion_key IS NOT NULL THEN 'deleted' WHEN OLD.deletion_key IS NOT NULL THEN 'created' ELSE 'updated' END,NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1 OR (1);
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_pomodoro_presets_del AFTER DELETE ON main.pomodoro_presets
WHEN OLD.deletion_key IS NULL
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'pomodoro-preset',CAST(OLD.id AS TEXT),'deleted',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_pomodoro_sessions_ins AFTER INSERT ON main.pomodoro_sessions
WHEN 1
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'pomodoro-session',CAST(NEW.id AS TEXT),'created',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_pomodoro_sessions_upd AFTER UPDATE ON main.pomodoro_sessions
WHEN (1)
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'pomodoro-session',CAST(NEW.id AS TEXT),'updated',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1 OR (1);
END;

CREATE TEMP TRIGGER IF NOT EXISTS pe_pomodoro_sessions_del AFTER DELETE ON main.pomodoro_sessions
WHEN 1
BEGIN
  INSERT INTO plugin_event_log(domain,entity_id,action,owner,subtype,origin,plugin_id) SELECT 'pomodoro-session',CAST(OLD.id AS TEXT),'deleted',NULL,NULL,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=1 THEN 'sync' ELSE 'app' END,CASE WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 THEN (SELECT plugin_id FROM tau_plugin_event_context WHERE id=1) END WHERE 1;
END;

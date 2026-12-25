-- 仅在宿主已备份且持有本库排他权时执行。保留安装守卫、业务身份、正文和文件回执。
DELETE FROM replica_payload_chunks;
DELETE FROM replica_field_objects;
DELETE FROM replica_resource_gc_releases;
DELETE FROM replica_resource_gc_fences;
DELETE FROM replica_rollup_frames;
DELETE FROM replica_rollup_state;
DELETE FROM replica_resource_cache;
DELETE FROM replica_peer_counter;
DELETE FROM replica_peer_records;
DELETE FROM replica_reference_targets;
DELETE FROM replica_reference_index_state;
DELETE FROM replica_reference_index;
DELETE FROM replica_unknown_state;
DELETE FROM replica_schema_versions;
DELETE FROM replica_capture_parts;
DELETE FROM replica_capture_batches;
DELETE FROM replica_capture_state;
DELETE FROM replica_publication_disputes;
DELETE FROM replica_publication_links;
DELETE FROM replica_publication_pending;
DELETE FROM replica_publication_members;
DELETE FROM replica_publications;
DELETE FROM replica_row_origins;
DELETE FROM replica_reference_basis;
DELETE FROM replica_identity;
DELETE FROM replica_rows;
DELETE FROM replica_applications;
DELETE FROM replica_outbox;
DELETE FROM replica_inbox;
DELETE FROM replica_events;
DELETE FROM replica_state;
DELETE FROM schema_meta WHERE key IN ('replica_registration_generation','replica_plugin_local_readonly','replica:profile-path',
  'replica:pending-upgrade','replica:mobile-pending-upgrade','replica:layout-prefix')
  OR key GLOB 'replica:capture-layout:*'
  OR key GLOB 'replica:definition:*' OR key GLOB 'replica:compiled:*';

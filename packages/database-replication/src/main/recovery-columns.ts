import type { RecoveryHeader, RecoveryStorageClass } from "@tau/db-schema/recovery";

type Kind = Exclude<RecoveryStorageClass, "null">;
type Layout = Partial<Record<Kind, string>> & { key?: string; optional?: string };

// 原行格式独立于今天的表结构。新增列须先核实是否含附件，不能因当前库也有该列就自动放行。
const calendar: Layout = {
  integer:
    "id create_time update_time calendar_id detail_content_id start_date end_date start_time end_time all_day todo_item_id start_utc_ms end_utc_ms",
  text: "title color start_time_zone end_time_zone location",
};
const layouts: Record<string, Layout> = {
  content_documents: {
    key: "content_id",
    integer: "content_id format_version state_established",
    text: "document_id contract_ids revision migration_operation_id migration_receipt",
  },
  content_document_states: {
    key: "content_id",
    integer: "content_id",
    text: "projection_revision state_hash",
    blob: "state",
  },
  content_document_blocks: {
    key: "content_id block_id",
    integer: "content_id position count",
    text: "block_id content",
  },
  content_document_node_blocks: {
    key: "content_id node_id",
    integer: "content_id",
    text: "node_id block_id",
  },
  content_document_block_counts: { key: "content_id", integer: "content_id", text: "rules" },
  todo_recurrence: {
    integer:
      "id todo_item_id interval month_day year_month year_day exclude_holidays start_date end_date create_time update_time max_occurrences",
    text: "type weekdays",
  },
  todo_recurrence_completion: {
    integer: "id recurrence_id scheduled_date completed_at skipped create_time",
  },
  todo_recurrence_history: {
    key: "series_id",
    text: "series_id effective_date rule_json",
    integer: "todo_item_id todo_created_at create_time rule_create_time rule_update_time",
  },
  todo_occurrence_override: {
    key: "todo_item_id todo_created_at series_id occurrence_date",
    integer: "todo_item_id todo_created_at update_time",
    text: "series_id occurrence_date state_json",
  },
  todo_schedule_occurrence: {
    key: "calendar_event_id",
    integer: "calendar_event_id",
    text: "series_id occurrence_date",
  },
  todo_calendar_mapping: {
    integer: "id todo_item_id calendar_event_id recurrence_date create_time",
    text: "sync_type",
  },
  articles: {
    integer: "id create_time update_time is_top is_delete content_id podcast_id count",
    text: "title author tags links banner_bg banner_position content",
    optional: "podcast_id count content",
  },
  cards: {
    integer: "id create_time update_time content_id is_top podcast_id count",
    text: "tags links category content",
    optional: "podcast_id count links category content",
  },
  project_item: {
    integer: "id create_time update_time ref_id content_id white_board_content_id podcast_id count",
    text: "title children parents projects ref_type project_item_type tags content white_board_data",
    optional: "podcast_id count tags content white_board_data",
  },
  data_tables: {
    integer: "id create_time update_time active_view_id ref_count",
    text: "columns rows",
  },
  doc_task_group_names: {
    key: "group_id group_created_at title",
    integer: "group_id group_created_at",
    text: "title",
  },
  entity_identities: {
    key: "entity_kind entity_id",
    text: "entity_kind entity_id",
    integer: "local_id created_at retired_at",
  },
  walk_daily_decks: { key: "date", text: "date items", integer: "cursor create_time update_time" },
  walk_visits: {
    key: "kind entity_id",
    text: "kind",
    integer: "entity_id last_seen_time seen_count muted create_time update_time",
  },
  web_view_preference: { key: "project_item_id", integer: "project_item_id preferred_content_id" },
  calendar_event: calendar,
  calendar_event_records: calendar,
  calendar_event_origins: { key: "calendar_event_id", integer: "calendar_event_id", text: "kind" },
  pomodoro_calendar_mapping: { integer: "id pomodoro_session_id calendar_event_id create_time" },
  contents: { integer: "id create_time update_time count ref_count", text: "content" },
  flashcards: {
    integer:
      "id deck_id due_time last_review_time review_count create_time update_time suspended source_quiz_item_id",
    text: "type prompt prompt_contracts detail detail_contracts data tags difficulty status reference_summary schedule_seed schedule_srs",
    real: "memory_stability memory_difficulty",
    optional: "schedule_srs",
  },
  vl_quiz_item: {
    integer: "id quiz_set_id sort_order create_time update_time",
    text: "type prompt prompt_contracts detail detail_contracts data tags difficulty",
  },
  project: {
    integer:
      "id create_time update_time archived pinned data_table_id last_open_time last_open_item_id",
    text: "title desc desc_contracts children project_type",
  },
  database_item: {
    integer: "id create_time update_time archived pinned data_table_id last_open_time",
    text: "title desc desc_contracts",
  },
  vibe_learning_project: {
    integer: "id create_time update_time archived pinned last_open_time last_open_item_id",
    text: "title desc desc_contracts last_open_kind",
  },
  diary_entries: {
    integer: "id content_id word_count create_time update_time",
    text: "type date weather mood tags",
  },
  video_notes: {
    integer:
      "id create_time update_time auto_complete_suppressed duration_ms last_position_ms last_open_time",
    text: "meta_info description transcript transcript_segments transcript_word_segments summary highlights insights speakers title tags watch_status prev_watch_status author venue memo cover_path content_hash",
    optional:
      "title tags watch_status prev_watch_status auto_complete_suppressed author venue memo duration_ms last_position_ms last_open_time cover_path content_hash",
  },
  audio_note_sources: {
    integer:
      "id create_time update_time duration_ms auto_complete_suppressed last_position_ms last_open_time",
    text: "meta_info transcript transcript_segments transcript_word_segments speakers insights title tags watch_status prev_watch_status author venue memo content_hash",
    optional:
      "title tags watch_status prev_watch_status auto_complete_suppressed author venue memo last_position_ms last_open_time content_hash",
  },
  web_link: { integer: "id create_time update_time", text: "title url source_type" },
  resource_sync_blacklist: {
    integer: "id create_time update_time",
    text: "file_name resource_id",
    optional: "resource_id",
  },
  transcriptions: {
    integer: "id source_id create_time update_time ref_count",
    text: "source_type source_path text language model_size segments word_segments",
    real: "language_probability duration processing_time",
  },
  pdfs: {
    integer: "id create_time update_time is_local page_count last_open_time last_page pub_year",
    text: "tags content category file_name file_path remote_url title reading_status author venue summary doi content_hash",
  },
  ebooks: {
    integer: "id create_time update_time is_local pub_year last_open_time chapter_count",
    text: "format file_name file_path remote_url title author publisher isbn language summary tags reading_status last_cfi last_chapter_title cover_path content_hash parse_options",
    real: "progress",
  },
  pdf_annotations: {
    integer: "id create_time update_time pdf_id page_num",
    text: "annotation_payload color notes type area_data annotation_key",
  },
  ebook_annotations: {
    integer: "id create_time update_time book_id spine_index",
    text: "cfi chapter_title quote_text quote_context color style notes",
    real: "progress",
  },
  vibe_learning_resources: {
    integer:
      "id project_id sort_index create_time update_time source_content_id file_size duration",
    text: "name original_path markdown_path markdown_resource thumbnail_resource resource_type source_type source_meta_info transcript_segments markdown_images",
    optional: "markdown_images",
  },
  pdf_bookmarks: { integer: "id create_time update_time pdf_id", text: "bookmark_payload" },
  plugin_operations: {
    integer: "id create_time restored_time",
    text: "plugin_id action entity entity_id title payload",
  },
  task_assistant_operation: {
    text: "id batch_id request_id execution_origin tool_name request_hash request_json conversation_key status phase before_json after_json result_json error_json",
    integer: "create_time update_time undo_until",
  },
  content_history_versions: {
    key: "document_id sequence",
    integer: "sequence checkpoint retired",
    text: "document_id version_key previous_key target_key metadata payload_codec",
    blob: "payload",
  },
  plugin_entities: {
    integer: "id content_id create_time update_time orphaned_time",
    text: "plugin_id kind key title meta storage_contract",
  },
  plugin_records: {
    text: "id plugin_id collection data storage_contract",
    integer: "create_time update_time orphaned_time",
  },
};

const shapes = new Map(
  Object.entries(layouts).map(([name, layout]) => {
    const columns = new Map<string, Kind>();
    for (const kind of ["integer", "real", "text", "blob"] as const)
      for (const column of layout[kind]?.split(" ") ?? []) columns.set(column, kind);
    const optional = new Set(layout.optional?.split(" "));
    const required = [...columns.keys()].filter(column => !optional.has(column));
    return [name, { columns, required, key: (layout.key ?? "id").split(" ") }] as const;
  })
);

export function knownRecoveryColumns(header: RecoveryHeader): boolean {
  const shape = shapes.get(header.table);
  if (!shape) return false;
  const seen = new Set<string>();
  for (const column of header.columns) {
    const kind = shape.columns.get(column.name);
    const key = shape.key.indexOf(column.name) + 1;
    if (
      !kind ||
      column.hidden !== 0 ||
      column.primaryKey !== key ||
      column.declaration.toLowerCase() !== kind ||
      (column.storage === "null" ? key !== 0 : column.storage !== kind)
    )
      return false;
    seen.add(column.name);
  }
  return shape.required.every(column => seen.has(column));
}

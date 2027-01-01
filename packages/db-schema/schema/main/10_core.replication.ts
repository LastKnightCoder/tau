import type { MainReplicationDeclarations } from "../../main-replication";
import { sqlValue, type TablePolicy, type JsonReferenceDefinition } from "../../replication";

export const insightEntityTables = {
  card: "cards",
  article: "articles",
  "project-item": "project_item",
  project_item: "project_item",
  "diary-moment": "diary_segments",
  "plugin-entity": "plugin_entities",
} as const;
const endpointReferences = (path: readonly string[]): JsonReferenceDefinition[] => [
  { path: [...path, "contentId"], targetTable: "contents", required: false },
  {
    path: [...path, "ref", "id"],
    targetTable: "cards",
    required: false,
    discriminator: "kind",
    variants: insightEntityTables,
  },
];
export const contentInsightSqlReferences = [
  { column: 0, definitions: endpointReferences(["marks", "*", "target"]) },
];
export const knowledgeInsightSqlReferences = [
  {
    column: 0,
    definitions: [
      ...endpointReferences(["marks", "*", "ends", "*"]),
      ...endpointReferences(["refs", "*"]),
      { path: ["home", "projectId"], targetTable: "project", required: false },
      { path: ["marks", "*", "under"], targetTable: "project_item", required: false },
      {
        path: ["marks", "*", "prompts", "*", "sessionId"],
        targetTable: "chat_session",
        required: false,
      },
      { path: ["dismissed", "*", "under"], targetTable: "project_item", required: false },
      { path: ["dismissed", "*", "contents", "*"], targetTable: "contents", required: false },
    ],
  },
  { column: 2, definitions: [{ path: ["*", "0"], targetTable: "contents", required: false }] },
] satisfies { column: number; definitions: JsonReferenceDefinition[] }[];
const insightTargets = (groups: readonly { definitions: readonly JsonReferenceDefinition[] }[]) =>
  [
    ...new Set(
      groups.flatMap(group =>
        group.definitions.flatMap(definition =>
          definition.variants
            ? Object.values(definition.variants).filter((table): table is string => table !== null)
            : [definition.targetTable]
        )
      )
    ),
  ].map(targetTable => ({ targetTable, required: false }));
export const contentInsightReplicationPolicy = {
  identity: "natural",
  references: [{ columns: ["content_id"], targetTable: "contents", targetColumns: ["id"] }],
  codecGroups: [
    {
      columns: ["result", "schema_ver", "text_digest", "model", "update_time"],
      codec: "content-insights@1",
      references: insightTargets(contentInsightSqlReferences),
    },
  ],
} satisfies TablePolicy;
export const knowledgeInsightReplicationPolicy = {
  references: [
    {
      columns: ["parent_id"],
      targetTable: "knowledge_ai_insights",
      targetColumns: ["id"],
      required: false,
    },
    { columns: ["project_id"], targetTable: "project", targetColumns: ["id"], required: false },
  ],
  codecGroups: [
    {
      columns: [
        "result",
        "overview",
        "members",
        "label",
        "increments",
        "model",
        "update_time",
        "scope",
      ],
      codec: "knowledge-insights@1",
      references: insightTargets(knowledgeInsightSqlReferences),
    },
  ],
} satisfies TablePolicy;

export const workspacePreferenceSetKeys = ["features.disabled"] as const;
export const workspacePreferenceReplicationPolicy = {
  identity: "natural",
  codecs: { value: "workspace-preference@1" },
} satisfies TablePolicy;

export const statisticReplicationPolicy = {
  identity: "keyed",
  identityKey: ["date", "statistic_type"],
  codecs: { content: "json-value@1" },
} satisfies TablePolicy;

export const collaborationBindingReplicationPolicy = {
  identity: "natural",
  references: [
    { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"] },
    {
      columns: ["source_id"],
      targetTable: "contents",
      targetColumns: ["id"],
      required: false,
      discriminator: "source_type",
      variants: {
        content: "contents",
        card: "cards",
        article: "articles",
        "project-item": "project_item",
      },
    },
  ],
  codecs: { content_created_at: "content-birth@1" },
  triggerRoles: {
    dc_task_source_collaboration_bindings_insert: "notification",
    dc_task_source_collaboration_bindings_update: "notification",
    dc_task_source_collaboration_bindings_delete: "notification",
  },
  atomicGroups: [
    ["content_created_at", "server_url", "document_id", "source_type", "source_id", "source_title"],
  ],
} satisfies TablePolicy;

export const whiteboardPageReplicationPolicy = {
  slotKey: "page_key",
  codecs: { name: "whiteboard-page-value@1", data: "whiteboard-page-value@1" },
  columnScopes: {
    ref_count: "projection",
    img_url: "local",
  },
  triggerRoles: { trg_entity_identity_white_board_contents_delete: "fact" },
} satisfies TablePolicy;

export const whiteboardDirectoryReplicationPolicy = {
  references: [
    {
      columns: ["document_id"],
      targetTable: "whiteboard_documents",
      targetColumns: ["document_id"],
      emptyValues: [[sqlValue(null)]],
    },
  ],
  codecs: {
    tags: "set@1",
    title: "whiteboard-directory-value@1",
    snapshot: "whiteboard-directory-value@1",
    cover_ref: "resource-appearance@1",
    imported_cover_ref: "resource-appearance@1",
    white_board_content_ids: "whiteboard-directory-pages@1",
  },
  codecReferences: {
    cover_ref: [{ targetTable: "resource_blobs", required: true }],
    imported_cover_ref: [{ targetTable: "resource_blobs", required: true }],
    white_board_content_ids: [
      { targetTable: "white_board_contents", required: true, retains: true },
    ],
  },
  columnScopes: {
    active_white_board_content_id: "local",
  },
  triggerRoles: {
    trg_entity_identity_white_boards_delete: "fact",
    linked_tags_white_boards_update: "fact",
  },
} satisfies TablePolicy;

export const cardReplicationPolicy = {
  references: [
    {
      columns: ["content_id"],
      targetTable: "contents",
      targetColumns: ["id"],
      retains: true,
      emptyValues: [[sqlValue(null)]],
    },
  ],
  codecs: { tags: "set@1" },
  triggerRoles: {
    dc_task_source_cards_insert: "notification",
    dc_task_source_cards_update: "notification",
    dc_task_source_cards_delete: "notification",
    trg_entity_identity_cards_delete: "fact",
    linked_tags_cards_insert: "fact",
    linked_tags_cards_update: "fact",
    linked_tags_cards_identity: "fact",
  },
} satisfies TablePolicy;

export const articleReplicationPolicy = {
  references: [
    {
      columns: ["content_id"],
      targetTable: "contents",
      targetColumns: ["id"],
      retains: true,
      emptyValues: [[sqlValue(null)]],
    },
  ],
  codecs: { tags: "set@1", banner_bg: "resource-appearance@1" },
  codecReferences: { banner_bg: [{ targetTable: "resource_blobs", required: true }] },
  columnScopes: { title: "projection" },
  columnDefaults: { title: sqlValue("") },
  triggerRoles: {
    dc_task_source_articles_insert: "notification",
    dc_task_source_articles_update: "notification",
    dc_task_source_articles_delete: "notification",
    trg_entity_identity_articles_delete: "fact",
    content_article_title_intent: "projection",
    content_article_initial_title_intent: "projection",
    linked_tags_articles_insert: "fact",
    linked_tags_articles_update: "fact",
    linked_tags_articles_identity: "fact",
  },
} satisfies TablePolicy;

const mediaSourceReplicationPolicy = {
  codecs: { meta_info: "resource-source@1", speakers: "json-object@1", tags: "set@1" },
  codecReferences: { meta_info: [{ targetTable: "resource_blobs", required: true }] },
  atomicGroups: [
    ["transcript", "transcript_segments", "transcript_word_segments"],
    ["watch_status", "prev_watch_status", "auto_complete_suppressed"],
  ],
} satisfies TablePolicy;
export const videoSourceReplicationPolicy = {
  ...mediaSourceReplicationPolicy,
  codecs: { ...mediaSourceReplicationPolicy.codecs, cover_path: "resource-appearance@1" },
  codecReferences: {
    ...mediaSourceReplicationPolicy.codecReferences,
    cover_path: [{ targetTable: "resource_blobs", required: true }],
  },
  triggerRoles: { trg_entity_identity_video_notes_delete: "fact" },
} satisfies TablePolicy;
export const audioSourceReplicationPolicy = {
  ...mediaSourceReplicationPolicy,
  columnScopes: { duration_ms: "local" },
  triggerRoles: { trg_entity_identity_audio_note_sources_delete: "fact" },
} satisfies TablePolicy;

export const pdfReplicationPolicy = {
  columnScopes: { page_count: "local" },
  codecs: { tags: "set@1" },
  triggerRoles: { trg_entity_identity_pdfs_delete: "fact" },
  codecGroups: [
    {
      columns: ["file_path", "is_local", "remote_url"],
      codec: "resource-source@2",
      references: [{ targetTable: "resource_blobs", required: true }],
    },
  ],
} satisfies TablePolicy;
export const ebookReplicationPolicy = {
  codecs: { tags: "set@1" },
  codecGroups: [
    {
      columns: ["file_path", "is_local", "remote_url"],
      codec: "resource-source@2",
      references: [{ targetTable: "resource_blobs", required: true }],
    },
  ],
  atomicGroups: [
    ["format", "parse_options"],
    ["last_cfi", "last_chapter_title", "progress"],
  ],
  columnScopes: { chapter_count: "local", cover_path: "local" },
} satisfies TablePolicy;
export const ebookAnnotationReplicationPolicy = {
  references: [
    { columns: ["book_id"], targetTable: "ebooks", targetColumns: ["id"], retains: true },
  ],
  atomicGroups: [
    ["book_id", "cfi", "spine_index", "chapter_title", "progress", "quote_text", "quote_context"],
  ],
  codecs: { notes: "inline-notes@1" },
  codecReferences: {
    notes: [
      { targetTable: "resource_blobs", required: true },
      { targetTable: "entity_identities", required: false },
    ],
  },
} satisfies TablePolicy;
export const ebookBookmarkReplicationPolicy = {
  references: [
    { columns: ["book_id"], targetTable: "ebooks", targetColumns: ["id"], retains: true },
  ],
  atomicGroups: [["book_id", "cfi", "spine_index", "chapter_title", "excerpt", "progress"]],
} satisfies TablePolicy;

export const pdfAnnotationReplicationPolicy = {
  slotKey: "annotation_key",
  references: [{ columns: ["pdf_id"], targetTable: "pdfs", targetColumns: ["id"], retains: true }],
  atomicGroups: [["pdf_id", "page_num", "annotation_payload", "type", "area_data"]],
  codecs: { notes: "inline-notes@1", area_data: "area-capture@1" },
  codecReferences: {
    notes: [
      { targetTable: "resource_blobs", required: true },
      { targetTable: "entity_identities", required: false },
    ],
    area_data: [{ targetTable: "resource_blobs", required: true }],
  },
} satisfies TablePolicy;
export const pdfBookmarkReplicationPolicy = {
  references: [{ columns: ["pdf_id"], targetTable: "pdfs", targetColumns: ["id"], retains: true }],
  atomicGroups: [["pdf_id", "bookmark_payload"]],
} satisfies TablePolicy;

export const dailyNoteReplicationPolicy = {
  references: [
    { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"], retains: true },
  ],
} satisfies TablePolicy;
export const diaryEntryReplicationPolicy = {
  identity: "keyed",
  identityKey: ["date"],
  references: [
    { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"], retains: true },
  ],
  codecs: { weather: "resource-source@1", mood: "resource-source@1" },
  codecReferences: {
    weather: [{ targetTable: "resource_blobs", required: true }],
    mood: [{ targetTable: "resource_blobs", required: true }],
  },
  columnScopes: { word_count: "projection" },
  atomicGroups: [["type", "date"]],
  triggerRoles: {
    dc_task_source_diary_entries_insert: "notification",
    dc_task_source_diary_entries_update: "notification",
    dc_task_source_diary_entries_delete: "notification",
  },
} satisfies TablePolicy;
export const diarySegmentReplicationPolicy = {
  references: [
    { columns: ["diary_id"], targetTable: "diary_entries", targetColumns: ["id"] },
    { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"], retains: true },
  ],
  atomicGroups: [["diary_id", "content_id"]],
  triggerRoles: {
    dc_task_source_diary_segments_insert: "notification",
    dc_task_source_diary_segments_update: "notification",
    dc_task_source_diary_segments_delete: "notification",
    trg_entity_identity_diary_segments_delete: "fact",
  },
} satisfies TablePolicy;

export default {
  white_board_contents: {
    localScope: { owned: true },
    policy: whiteboardPageReplicationPolicy,
  },
  contents: {
    localScope: { owned: true },
    policy: {
      columnScopes: { content: "projection", count: "projection", ref_count: "projection" },
      triggerRoles: {
        content_document_blocks_reset: "projection",
        dc_contents_update: "notification",
        dc_contents_delete: "notification",
        dc_task_contents_insert: "notification",
        dc_task_contents_update: "notification",
        dc_task_contents_split: "notification",
        dc_task_contents_delete: "notification",
        dc_task_content_identity: "notification",
        trg_entity_identity_contents_delete: "projection",
        trg_document_reminder_delivery_cleanup: "projection",
      },
    },
  },
  content_ai_meta: {
    policy: {
      identity: "natural",
      references: [{ columns: ["content_id"], targetTable: "contents", targetColumns: ["id"] }],
      atomicGroups: [["schema_ver", "text_digest", "meta", "model"]],
      triggerRoles: {
        dc_task_source_content_ai_meta_insert: "notification",
        dc_task_source_content_ai_meta_update: "notification",
        dc_task_source_content_ai_meta_delete: "notification",
      },
    },
  },
  content_ai_insights: {
    policy: contentInsightReplicationPolicy,
  },
  content_pending_releases: { policy: { scope: "local" } },
  compose_boards: {
    policy: {
      identity: "natural",
      references: [
        { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"] },
        {
          columns: ["page_id"],
          targetTable: "white_board_contents",
          targetColumns: ["id"],
          retains: true,
        },
      ],
      codecs: { dismissed: "set@1" },
      jsonReferences: {
        dismissed: [
          {
            path: ["*"],
            keyPrefix: true,
            targetTable: "cards",
            required: false,
            variants: {
              card: "cards",
              article: "articles",
              "project-item": "project_item",
              "diary-moment": "diary_segments",
              "plugin-entity": "plugin_entities",
            },
          },
        ],
      },
    },
  },
  knowledge_ai_insights: {
    policy: knowledgeInsightReplicationPolicy,
  },
  white_board_content_pending_releases: { policy: { scope: "local" } },
  white_boards: {
    policy: whiteboardDirectoryReplicationPolicy,
  },
  cards: {
    policy: cardReplicationPolicy,
  },
  articles: {
    policy: articleReplicationPolicy,
  },
  collaboration_bindings: {
    policy: collaborationBindingReplicationPolicy,
  },
  pdfs: { policy: pdfReplicationPolicy },
  ebooks: { policy: ebookReplicationPolicy },
  ebook_annotations: { policy: ebookAnnotationReplicationPolicy },
  ebook_bookmarks: { policy: ebookBookmarkReplicationPolicy },
  pdf_annotations: { policy: pdfAnnotationReplicationPolicy },
  pdf_bookmarks: { policy: pdfBookmarkReplicationPolicy },
  pdf_ink_strokes: {
    policy: {
      identity: "natural",
      references: [
        { columns: ["pdf_id"], targetTable: "pdfs", targetColumns: ["id"], retains: true },
      ],
      atomicGroups: [
        ["pdf_id", "source_hash", "page_num", "create_time", "ink"],
        // 旧端平移和新端的相似变换可独立合并，缩放、旋转和中心补偿同存 transform。
        ["dx", "dy", "placement"],
      ],
    },
  },
  pdf_ink_erasures: {
    policy: {
      identity: "natural",
      references: [
        {
          columns: ["stroke_id"],
          targetTable: "pdf_ink_strokes",
          targetColumns: ["stroke_id"],
          retains: true,
        },
      ],
      atomicGroups: [["stroke_id", "mask"]],
    },
  },
  pdf_ink_operations: { policy: { scope: "local" } },
  daily_notes: {
    policy: dailyNoteReplicationPolicy,
  },
  diary_entries: {
    policy: diaryEntryReplicationPolicy,
  },
  diary_segments: {
    policy: diarySegmentReplicationPolicy,
  },
  diary_tag_settings: { policy: {} },
  home_panel_layout: { policy: {} },
  workspace_preferences: { policy: workspacePreferenceReplicationPolicy },
  operation: { policy: { scope: "local" } },
  operation_daily_actor_counts: {
    policy: { identity: "natural", atomicGroups: [["count", "update_time"]] },
  },
  operation_daily_local_buckets: { policy: { scope: "local" } },
  statistic: { policy: statisticReplicationPolicy },
  video_note_item: {
    policy: {
      columnScopes: { title: "projection" },
      columnDefaults: { title: sqlValue("") },
      triggerRoles: {
        content_video_title_intent: "projection",
        content_video_initial_title_intent: "projection",
      },
      references: [
        { columns: ["video_note_id"], targetTable: "video_notes", targetColumns: ["id"] },
        { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"], retains: true },
      ],
    },
  },
  video_notes: {
    policy: videoSourceReplicationPolicy,
  },
  audio_note_sources: {
    policy: audioSourceReplicationPolicy,
  },
  audio_note_entries: {
    policy: {
      columnScopes: { title: "projection" },
      columnDefaults: { title: sqlValue("") },
      triggerRoles: {
        content_audio_title_intent: "projection",
        content_audio_initial_title_intent: "projection",
      },
      references: [
        { columns: ["source_id"], targetTable: "audio_note_sources", targetColumns: ["id"] },
        { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"], retains: true },
      ],
    },
  },
} satisfies MainReplicationDeclarations;

import type { MainReplicationDeclarations } from "../../main-replication";
import { sqlValue, type TablePolicy, type JsonReferenceDefinition } from "../../replication";

export const flashcardSourceReferences: readonly JsonReferenceDefinition[] = [
  {
    path: ["sourceAnchor", "entityId"],
    targetTable: "cards",
    discriminator: "entityKind",
    variants: {
      card: "cards",
      article: "articles",
      "project-item": "project_item",
      "diary-moment": "diary_segments",
      "video-note-item": "video_note_item",
      "audio-note-item": "audio_note_entries",
    },
    required: false,
  },
  {
    path: ["sourceAnchor", "materialId"],
    targetTable: "pdf_annotations",
    discriminator: "materialKind",
    variants: { "pdf-annotation": "pdf_annotations", "web-clip": "web_clip", excerpt: "excerpt" },
    required: false,
  },
  { path: ["sourceAnchor", "pdfId"], targetTable: "pdfs", required: false },
];
const flashcardQuestionReferences = [
  { targetTable: "resource_blobs", required: true },
  { targetTable: "entity_identities", required: false },
  ...[
    ...new Set(
      flashcardSourceReferences.flatMap(reference =>
        reference.variants
          ? Object.values(reference.variants).filter((value): value is string => value !== null)
          : [reference.targetTable]
      )
    ),
  ].map(targetTable => ({ targetTable, required: false })),
];

export const flashcardQuestionColumns = [
  "type",
  "prompt",
  "prompt_contracts",
  "detail",
  "detail_contracts",
  "data",
  "difficulty",
] as const;

const learningNoteTargets: Readonly<Record<string, string | null>> = {
  card: "cards",
  article: "articles",
  "project-item": "project_item",
  "diary-entry": "diary_entries",
  "diary-moment": "diary_segments",
  note: "vl_note",
  outline: "vl_note",
  highlights: "vl_note",
  mindmap: "vl_note",
  ppt: "vl_note",
  report: "vl_note",
};
const learningMaterialTargets: Readonly<Record<string, string | null>> = {
  excerpt: "excerpt",
  "pdf-annotation": "pdf_annotations",
  "ebook-annotation": "ebook_annotations",
  "web-clip": "web_clip",
};

export const vibeLearningResourceReplicationPolicy = {
  references: [
    { columns: ["project_id"], targetTable: "vibe_learning_project", targetColumns: ["id"] },
    {
      columns: ["source_content_id"],
      targetTable: "contents",
      targetColumns: ["id"],
      retains: true,
    },
  ],
  codecGroups: [
    {
      columns: ["original_path", "source_type"],
      codec: "learning-source@1",
      references: [{ targetTable: "resource_blobs", required: true }],
    },
  ],
  codecs: { markdown_resource: "resource-source@1", thumbnail_resource: "resource-source@1" },
  codecReferences: {
    markdown_resource: [{ targetTable: "resource_blobs", required: true }],
    thumbnail_resource: [{ targetTable: "resource_blobs", required: true }],
  },
  jsonReferences: {
    markdown_images: [
      { path: ["images", "*", "id"], targetTable: "resource_blobs", required: true },
    ],
    source_meta_info: [
      {
        path: ["originalId"],
        targetTable: "cards",
        discriminator: "type",
        variants: learningNoteTargets,
        required: false,
      },
      {
        path: ["refs", "*", "id"],
        targetTable: "excerpt",
        discriminator: "kind",
        variants: learningMaterialTargets,
        required: false,
      },
      { path: ["pdfId"], targetTable: "pdfs", required: false },
    ],
  },
  atomicGroups: [
    [
      "original_path",
      "resource_type",
      "file_size",
      "duration",
      "source_type",
      "source_meta_info",
      "transcript_segments",
      "source_content_id",
      "thumbnail_resource",
    ],
  ],
  columnScopes: { markdown_path: "local" },
} satisfies TablePolicy;

export const vibeLearningNoteReplicationPolicy = {
  references: [
    { columns: ["project_id"], targetTable: "vibe_learning_project", targetColumns: ["id"] },
    { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"], retains: true },
  ],
  atomicGroups: [["type", "content_id"]],
} satisfies TablePolicy;

export const vibeLearningQuizSetReplicationPolicy = {
  references: [
    { columns: ["project_id"], targetTable: "vibe_learning_project", targetColumns: ["id"] },
  ],
  jsonReferences: {
    resource_ids: [{ path: ["*"], targetTable: "vibe_learning_resources", required: false }],
  },
} satisfies TablePolicy;

export const vibeLearningQuizItemReplicationPolicy = {
  references: [{ columns: ["quiz_set_id"], targetTable: "vl_quiz_set", targetColumns: ["id"] }],
  codecGroups: [
    {
      columns: [
        "type",
        "prompt",
        "prompt_contracts",
        "detail",
        "detail_contracts",
        "data",
        "difficulty",
      ],
      codec: "flashcard-question@1",
      references: flashcardQuestionReferences,
    },
  ],
  codecs: { tags: "set@1" },
} satisfies TablePolicy;

export const vibeLearningQuizRecordReplicationPolicy = {
  references: [
    { columns: ["quiz_set_id"], targetTable: "vl_quiz_set", targetColumns: ["id"] },
    { columns: ["project_id"], targetTable: "vibe_learning_project", targetColumns: ["id"] },
  ],
  jsonReferences: {
    answers: [{ path: ["*", "itemId"], targetTable: "vl_quiz_item", required: false }],
  },
  atomicGroups: [
    [
      "quiz_set_id",
      "project_id",
      "score",
      "correct_count",
      "total_count",
      "answers",
      "duration",
      "create_time",
    ],
  ],
} satisfies TablePolicy;

export const excerptReplicationPolicy = {
  identity: "keyed",
  identityKey: ["source_type", "external_id"],
  atomicGroups: [["source_key", "quote", "anchor", "location", "url", "source_time"]],
} as const;

export const webPageReplicationPolicy = {
  identity: "natural",
  atomicGroups: [["host", "page_title"]],
} as const;

export const wereadNotebookReplicationPolicy = {
  identity: "natural",
  atomicGroups: [
    ["chapter_highlights", "note_count", "bookmark_count", "synckey_highlights"],
    ["book_review", "review_count", "synckey_reviews"],
    [
      "reading_progress",
      "reading_time",
      "reading_book_date",
      "finished_date",
      "marked_status",
      "total_read_day",
      "continue_read_days",
      "reading_status",
      "last_read_date",
      "synckey_progress",
    ],
  ],
} as const;

export const walkTargetTables = {
  card: "cards",
  article: "articles",
  "project-item": "project_item",
  "diary-moment": "diary_segments",
  "pdf-annotation": "pdf_annotations",
  "ebook-annotation": "ebook_annotations",
} as const;
export const walkVisitsReplicationPolicy = {
  identity: "natural",
  references: [
    {
      columns: ["entity_id"],
      targetTable: "cards",
      targetColumns: ["id"],
      discriminator: "kind",
      variants: walkTargetTables,
      required: false,
    },
  ],
  codecs: { seen_count: "counter-zero@1", last_seen_time: "max-integer@1", muted: "max-integer@1" },
} satisfies TablePolicy;
export const walkDailyDeckReplicationPolicy = {
  identity: "natural",
  jsonReferences: {
    items: [
      {
        path: ["*", "ref", "id"],
        targetTable: "cards",
        discriminator: "kind",
        variants: walkTargetTables,
        required: false,
      },
    ],
  },
  atomicGroups: [["items", "cursor", "update_time"]],
} satisfies TablePolicy;

export default {
  walk_visits: {
    legacyReferences: walkVisitsReplicationPolicy.references,
    policy: walkVisitsReplicationPolicy,
  },
  walk_daily_decks: {
    legacyCollections: [{ column: "items", cursor: "cursor" }],
    policy: walkDailyDeckReplicationPolicy,
  },
  flashcard_decks: {
    policy: {
      atomicGroups: [["meta"]],
      jsonReferences: {
        meta: [{ path: ["parentId"], targetTable: "flashcard_decks", required: false }],
      },
    },
  },
  flashcards: {
    storage: "flashcards",
    policy: {
      references: [
        { columns: ["deck_id"], targetTable: "flashcard_decks", targetColumns: ["id"] },
        { columns: ["source_quiz_item_id"], targetTable: "vl_quiz_item", targetColumns: ["id"] },
      ],
      codecGroups: [
        {
          columns: flashcardQuestionColumns,
          codec: "flashcard-question@1",
          references: flashcardQuestionReferences,
        },
      ],
      atomicGroups: [["schedule_seed"]],
      codecs: { tags: "set@1" },
      columnScopes: {
        schedule_srs: "projection",
        due_time: "projection",
        last_review_time: "projection",
        review_count: "projection",
        memory_stability: "projection",
        memory_difficulty: "projection",
        status: "projection",
        reference_summary: "projection",
      },
      columnDefaults: { due_time: sqlValue(0n) },
    },
  },
  flashcard_reviews: {
    policy: {
      atomicGroups: [
        [
          "card_id",
          "deck_id",
          "rating",
          "review_time",
          "interval",
          "stability",
          "difficulty",
          "notes",
          "schedule_version",
        ],
      ],
    },
  },
  flashcard_references: {
    policy: {
      references: [
        { columns: ["card_id"], targetTable: "flashcards", targetColumns: ["id"] },
        { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"], retains: true },
      ],
      atomicGroups: [["content_id", "ref_type", "title"]],
    },
  },
  vibe_learning_resources: {
    policy: vibeLearningResourceReplicationPolicy,
  },
  vl_note: {
    policy: vibeLearningNoteReplicationPolicy,
  },
  vl_quiz_set: {
    policy: vibeLearningQuizSetReplicationPolicy,
  },
  vl_quiz_item: {
    policy: vibeLearningQuizItemReplicationPolicy,
  },
  vl_quiz_record: {
    policy: vibeLearningQuizRecordReplicationPolicy,
  },
  excerpt: {
    policy: excerptReplicationPolicy,
  },
  excerpt_provider: { policy: { identity: "natural" } },
  web_page: {
    policy: webPageReplicationPolicy,
  },
  weread_notebook: { policy: wereadNotebookReplicationPolicy },
  weread_config: { policy: { scope: "local" } },
  todo_group: {
    policy: {
      slotKey: "system_type",
      atomicGroups: [["is_system", "system_type"]],
      triggerRoles: {
        trg_entity_identity_todo_group_delete: "fact",
        dc_task_group_delete: "notification",
        dc_task_group_insert: "notification",
        dc_task_group_update: "notification",
        dc_todo_group_delete: "notification",
        dc_todo_group_insert: "notification",
        dc_todo_group_update: "notification",
        trg_plugin_create_todo_list_delete: "fact",
      },
    },
  },
  todo_item: {
    policy: {
      slotKey: "document_task_origin",
      references: [
        { columns: ["group_id"], targetTable: "todo_group", targetColumns: ["id"] },
        { columns: ["parent_id"], targetTable: "todo_item", targetColumns: ["id"] },
        {
          columns: ["description_content_id"],
          targetTable: "contents",
          targetColumns: ["id"],
          retains: true,
          emptyValues: [[sqlValue(0n)]],
        },
      ],
      hierarchy: { parent: "parent_id", partition: ["group_id"] },
      atomicGroups: [
        ["is_completed", "completed_at"],
        ["group_id", "parent_id", "sort_index"],
        ["type", "start_at", "due_at", "remind_before"],
      ],
      codecs: { tags: "set@1" },
      triggerRoles: {
        trg_todo_reminder_delivery_cleanup: "projection",
        dc_todo_item_delete: "notification",
        dc_todo_item_insert: "notification",
        dc_todo_item_meta_update: "notification",
        dc_todo_item_update: "notification",
        trg_item_reminder_todo_delete: "fact",
        trg_item_reminder_todo_reset: "fact",
        trg_plugin_create_todo_delete: "fact",
      },
    },
  },
  todo_note_link: {
    policy: {
      slotKey: "document_task_origin",
      references: [
        { columns: ["todo_id"], targetTable: "todo_item", targetColumns: ["id"] },
        { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"], retains: true },
      ],
      atomicGroups: [["title", "type"]],
      triggerRoles: {
        dc_todo_note_link_delete: "notification",
        dc_todo_note_link_insert: "notification",
        dc_todo_note_link_update: "notification",
      },
    },
  },
  doc_task_settings: {
    policy: {
      identity: "keyed",
      identityKey: ["content_id", "task_id", "kind"],
      references: [
        { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"] },
        {
          columns: ["todo_item_id"],
          targetTable: "todo_item",
          targetColumns: ["id"],
          required: false,
        },
      ],
      atomicGroups: [["todo_item_id", "create_time"]],
      triggerRoles: {
        dc_task_source_doc_task_settings_insert: "notification",
        dc_task_source_doc_task_settings_update: "notification",
        dc_task_source_doc_task_settings_delete: "notification",
      },
    },
  },
  doc_task_group_names: {
    legacyReferences: [
      {
        columns: ["group_id", "group_created_at"],
        targetTable: "todo_group",
        targetColumns: ["id", "create_time"],
      },
    ],
    policy: {
      identity: "natural",
      references: [
        {
          columns: ["group_id", "group_created_at"],
          targetTable: "todo_group",
          targetColumns: ["id", "create_time"],
          required: false,
        },
      ],
    },
  },
  todo_recurrence: { policy: { scope: "projection" } },
  todo_recurrence_completion: { policy: { scope: "projection" } },
  todo_calendar_mapping: { policy: { scope: "projection" } },
  calendar_group: {
    policy: {
      slotKey: "system_key",
      references: [
        { columns: ["parent_group_id"], targetTable: "calendar_group", targetColumns: ["id"] },
      ],
      hierarchy: { parent: "parent_group_id" },
      atomicGroups: [["parent_group_id", "order_index"]],
      triggerRoles: {
        dc_calendar_group_delete: "notification",
        dc_calendar_group_insert: "notification",
        dc_calendar_group_update: "notification",
      },
    },
  },
  calendar: {
    policy: {
      slotKey: "system_key",
      references: [
        { columns: ["group_id"], targetTable: "calendar_group", targetColumns: ["id"] },
        {
          columns: ["description_content_id"],
          targetTable: "contents",
          retains: true,
          targetColumns: ["id"],
          emptyValues: [[sqlValue(0n)]],
        },
      ],
      atomicGroups: [["group_id", "order_index"]],
      triggerRoles: {
        dc_calendar_delete: "notification",
        dc_calendar_insert: "notification",
        dc_calendar_update: "notification",
        trg_plugin_create_calendar_delete: "fact",
      },
    },
  },
  calendar_event: { policy: { scope: "projection" } },
  // deletion_key 独立同步，远端改名或归档不会复活已删除的预设。
  pomodoro_presets: {
    policy: {
      atomicGroups: [
        ["mode", "duration_min", "rounds", "break_min", "long_break_min", "auto_advance"],
      ],
    },
  },
  pomodoro_sessions: {
    policy: {
      codecs: { calendar_plan: "pomodoro-history@1" },
      jsonReferences: {
        calendar_plan: [
          {
            path: ["*", "eventId"],
            targetTable: "calendar_event_records",
            relation: {
              table: "pomodoro_calendar_mapping",
              owner: "pomodoro_session_id",
              target: "calendar_event_id",
            },
          },
        ],
      },
      references: [
        { columns: ["preset_id"], targetTable: "pomodoro_presets", targetColumns: ["id"] },
        {
          columns: ["bound_event_id"],
          targetTable: "calendar_event_records",
          targetColumns: ["id"],
          required: false,
        },
        {
          columns: ["bound_todo_id"],
          targetTable: "todo_item",
          targetColumns: ["id"],
          required: false,
        },
      ],
      atomicGroups: [
        [
          "start_time",
          "end_time",
          "expected_ms",
          "focus_ms",
          "pause_total_ms",
          "pause_count",
          "pauses",
          "status",
          "calendar_plan",
        ],
        ["bound_event_id", "bound_todo_id", "bound_title"],
        ["cycle_id", "cycle_round"],
      ],
    },
  },
  pomodoro_calendar_mapping: {
    policy: {
      unique: [["calendar_event_id"]],
      identity: "keyed",
      identityKey: ["pomodoro_session_id", "calendar_event_id"],
      references: [
        {
          columns: ["pomodoro_session_id"],
          targetTable: "pomodoro_sessions",
          targetColumns: ["id"],
        },
        {
          columns: ["calendar_event_id"],
          targetTable: "calendar_event_records",
          targetColumns: ["id"],
        },
      ],
      triggerRoles: {
        trg_calendar_pomodoro_record_guard: "guard",
        trg_calendar_pomodoro_record_update_guard: "guard",
        trg_calendar_pomodoro_record_source: "projection",
        trg_calendar_pomodoro_record_update: "projection",
      },
    },
  },
} satisfies MainReplicationDeclarations;

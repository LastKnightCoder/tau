import { completeProjectReferences } from "./content-resource-fixture";
// @vitest-environment node
import { chatSessionOwnerTables } from "@tau/db-schema/schema/main/20_content.replication.ts";
import { expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import Database from "better-sqlite3";
import * as Y from "yjs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  readFileSync,
  statSync,
  writeFileSync,
  mkdirSync,
  renameSync,
  readdirSync,
  rmSync,
  existsSync,
  copyFileSync,
} from "node:fs";
import { parseSessionFile, projectSessionMessages } from "@tau/ai/session";
import { createHash, randomUUID } from "node:crypto";
import {
  createInitialNodeDocument,
  readNodeDocument,
  readDocumentIdentity,
  base64ToBytes,
  type ContentNode,
} from "@tau/collaboration";
import { inlineDocumentReferences } from "@tau/collaboration/replication";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { ContentDocumentTable } from "../../main/modules/tables/content-document";
import {
  LibraryHistory,
  captureLibraryHistory,
} from "../../main/modules/content-runtime/library-history";
import { CollaborationLocalStore } from "../../main/modules/collaboration/local-store";
import { HistoryResourceSets } from "../../main/modules/content-runtime/history-resources";
import { nativeCaptureTail, nativeResourcePort } from "./native-resource-port";
import { prepareLibraryContentResources } from "../../../../mobile/src/services/library-content-resources";
import {
  ContentSaveSnapshot,
  normalizeContentStateRead,
  type ContentStateReadResponse,
} from "../../../../mobile/src/services/content-document-state";
import type { ContentDetailResponse } from "../../../../mobile/src/types";
import { requestMobileReplicaRegistration } from "../../../../mobile/src/services/replica-registration";
import { setActiveDatabase } from "../../../../mobile/src/services/database-runtime";
import { ReplicaRegistrations } from "@tau/database-replication/registration";
import { noteValidationPolicies } from "../../main/modules/database-replication/content-validation";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { projectSessionLog } from "@tau/database-replication/main/session-log";
import { readPluginStorageReadiness } from "@tau/database-replication/main/plugin-storage-values";
import { readSessionLog, type SessionLogRecord } from "@tau/collaboration/replication";
import {
  compileReplicationProfile,
  decodeReplicaEvent,
  replicaMetadataPolicies,
  resourceReferenceId,
  resourceValueReference,
} from "@tau/db-schema/replication";
import { ensureMainSchema } from "../../main/modules/main-schema";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import { mobilePdfSessionSync } from "../../../../mobile/src/services/replica-session-preparation";
import { mainReplicaCaptureTables } from "@tau/database-replication/main/storage";
import { mainReplicaBootstrapPreparation } from "@tau/database-replication/main/preparation";
import { ReplicaStore } from "@tau/database-replication/store";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import { CapturedSourcePlanner } from "@tau/database-replication/captured-source";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { prepareReplicaBootstrap } from "@tau/database-replication/bootstrap";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";

const hash = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
it("移动普通登记保全旧批注与跨页PDF对话，丢确认重试和后继分支只追加记录", async () => {
  const directory = resolve("../../output/replica-business/mobile-pdf-annotation", randomUUID()),
    file = join(directory, "library.db"),
    capture = join(directory, "resources", "original.png"),
    bytes = Buffer.from([137, 80, 78, 71, 0, 255, 128]),
    pdfPath = join(directory, "resources", "original.pdf"),
    pdfBytes = Buffer.from("%PDF-1.7\nlegacy mobile original\0");
  mkdirSync(join(directory, "resources"), { recursive: true });
  writeFileSync(capture, bytes);
  writeFileSync(pdfPath, pdfBytes);
  const db = new Database(file);
  db.exec(schema);
  db.exec(
    "INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1);INSERT INTO pdfs(id,create_time,update_time,is_local)VALUES(7,1,2,1)"
  );
  db.prepare("UPDATE pdfs SET file_path=? WHERE id=7").run(pdfPath);
  db.prepare(
    "INSERT INTO video_notes(id,create_time,update_time,meta_info,speakers,cover_path)VALUES(7,1,2,?,'{}',?)"
  ).run(JSON.stringify({ type: "remote", url: "https://example.org/video.mp4" }), capture);
  const external = "https://cdn.example.org/shared/image.png";
  const linkedMedia = [
    { type: "image", url: external, previewUrl: capture },
    { type: "video-screenshot", url: external },
    { type: "audio", src: external },
    { type: "video", src: external },
    { type: "file-attachment", filePath: external, localFilePath: capture, isLocal: true },
  ].map(node => ({ ...node, children: [{ text: "" }] }));
  const descriptionRows = JSON.stringify([
    { type: "paragraph", children: [{ text: "旧项目说明", bold: true }] },
    { type: "image", url: capture, children: [{ text: "" }] },
    ...linkedMedia,
  ]);
  for (const [index, table] of ["project", "database_item", "vibe_learning_project"].entries())
    db.prepare(
      `INSERT INTO ${table}(id,title,desc,create_time,update_time)VALUES(?,'旧描述',?,9007199254740993,2)`
    ).run(index + 7, descriptionRows);

  const clozeRows = JSON.stringify([
    {
      type: "paragraph",
      children: [
        { text: "旧填空" },
        { type: "flashcard-blank", id: "blank-1", children: [{ text: "答案" }] },
      ],
    },
  ]);
  // 旧版启用同步时曾把整个答案或解析数组塞进单个文本节点。
  const richData = JSON.stringify({
    answerRich: [{ type: "paragraph", children: [{ text: "答案", bold: true }] }],
    explanationRich: [{ type: "paragraph", children: [{ text: "解析", italic: true }] }],
  });
  db.exec("INSERT INTO flashcard_decks(id,name,create_time,update_time)VALUES(7,'旧牌组',1,2)");
  for (const [id, type, prompt] of [
    [71, "qa", descriptionRows],
    [72, "cloze", clozeRows],
  ] as const)
    db.prepare(
      "INSERT INTO flashcards(id,deck_id,type,prompt,detail,data,due_time,create_time,update_time)VALUES(?,7,?,?,?,?,1,9007199254740993,2)"
    ).run(id, type, prompt, "原始补充说明", type === "qa" ? richData : "{}");

  const convertedPath = "vibe-learning/library/9/original.md";
  mkdirSync(join(directory, "vibe-learning/library/9"), { recursive: true });
  const convertedBytes = Buffer.from("# 旧转换\r\n中文🙂\r\n");
  writeFileSync(join(directory, convertedPath), convertedBytes);
  db.prepare(
    "INSERT INTO vibe_learning_resources(id,project_id,create_time,update_time,name,original_path,resource_type,source_type,source_meta_info,markdown_path)VALUES(71,9,9007199254740993,2,'旧学习原件',?,'image','local',?,?)"
  ).run(capture, JSON.stringify({ thumbnail: capture }), convertedPath);
  db.exec(
    "INSERT INTO vl_quiz_set(id,project_id,name,resource_ids,create_time,update_time)VALUES(81,9,'旧测验','[71]',1,2)"
  );
  db.prepare(
    "INSERT INTO vl_quiz_item(id,quiz_set_id,type,prompt,detail,data,create_time,update_time)VALUES(91,81,'qa',?,'旧题补充',?,9007199254740993,2)"
  ).run(descriptionRows, richData);

  const tableRows = JSON.stringify([
    { id: "row", image: [{ id: "asset", url: capture, alt: "旧表格图" }] },
    { id: "linked", image: [{ id: "remote", url: external }] },
  ]);
  db.prepare(
    "INSERT INTO data_tables(id,create_time,update_time,columns,rows)VALUES(7,9007199254740993,2,?,?)"
  ).run(JSON.stringify([{ id: "image", title: "图", type: "image" }]), tableRows);
  for (let id = 8; id < 25; id++)
    db.prepare(
      "INSERT INTO pdfs(id,create_time,update_time,is_local,file_path)VALUES(?,1,2,1,?)"
    ).run(id, pdfPath);
  db.exec(
    "INSERT INTO pdfs(id,create_time,update_time,is_local,file_path,remote_url)VALUES(90,1,2,0,'','https://example.test/historical.pdf')"
  );
  const missingOriginal = db.prepare("SELECT * FROM pdfs WHERE id=90").safeIntegers(true).get();
  db.prepare("INSERT INTO schema_meta VALUES('main_schema_version',?,1)").run(
    String(SCHEMA_REVISION)
  );
  db.prepare(
    'INSERT INTO pdf_annotations(id,create_time,update_time,pdf_id,page_num,annotation_payload,notes,area_data)VALUES(1,9007199254740993,2,7,0,\'{"id":"old-engine"}\',?,?)'
  ).run(
    JSON.stringify([
      {
        id: "old-note",
        note: [
          { type: "paragraph", children: [{ text: "旧移动笔记", bold: true }] },
          { type: "image", url: capture, children: [{ text: "" }] },
          {
            type: "paragraph",
            children: [
              { text: "" },
              { type: "inline-image", url: external, children: [{ text: "" }] },
              { text: "" },
            ],
          },
        ],
      },
    ]),
    JSON.stringify({ captureUrl: capture })
  );
  const before = db.prepare("SELECT * FROM pdf_annotations").safeIntegers(true).get();
  const sessionPath = join(directory, "sessions/library/old.jsonl");
  mkdirSync(join(directory, "sessions/library"), { recursive: true });
  const sessionLines = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: "pdf-session",
      timestamp: "2026-12-03T00:00:00Z",
      cwd: "/original/workspace",
    }),
  ];
  for (let index = 0; index < 130; index++)
    sessionLines.push(
      JSON.stringify({
        type: "message",
        id: `entry-${index}`,
        parentId: index ? `entry-${index - 1}` : null,
        timestamp: "2026-12-03T00:00:01Z",
        message: { role: "user", content: index === 7 ? "文🙂".repeat(28000) : `问题${index}` },
      })
    );
  sessionLines.push(
    JSON.stringify({
      type: "custom",
      customType: "desktop-display",
      id: "display",
      parentId: "entry-129",
      timestamp: "2026-12-03T00:00:02Z",
      data: {
        inputId: "external-input",
        modelText: "问题",
        content: [
          { type: "file", file: capture, fileName: "original.png" },
          { type: "file", file: external, fileName: "linked.png" },
        ],
      },
    })
  );
  sessionLines.push(
    JSON.stringify({
      type: "context_edit",
      id: "omit",
      parentId: "display",
      targetId: "entry-0",
      replacement: null,
      timestamp: "2026-12-03T00:00:03Z",
    })
  );
  const sessionBytes = Buffer.from(`\r\n${sessionLines.join("\r\n")}\r\n\r\n`);
  writeFileSync(sessionPath, sessionBytes);
  db.exec(
    "INSERT INTO chat_session(id,scope,domain_ref,session_file,cwd,title,create_time,update_time)VALUES('pdf-session','pdf-chat','7','old.jsonl','/original/workspace',x'FF0080',9007199254740993,2)"
  );
  const sessionRow = db.prepare("SELECT * FROM chat_session").safeIntegers(true).get() as Record<
    string,
    unknown
  >;
  db.exec(
    "INSERT INTO chat_session(id,scope,session_file,cwd,create_time,update_time) VALUES('unavailable','main-chat','unavailable.jsonl','',1,2)"
  );
  db.close();
  const openPort = () =>
    nativeResourcePort(directory, join(directory, "native.log"), {
      test: "database::capture::tests::native_capture_ports",
      environment: { TAU_NATIVE_CAPTURE_DB: file },
      marker: "TAU_NATIVE_CAPTURE_REPLY:",
    });
  let port = openPort();
  const values = new Map<string, string>(),
    registrations = new ReplicaRegistrations({
      read: async key => values.get(key),
      compare: async (key, expected, value) => {
        if (values.get(key) !== expected) return false;
        values.set(key, value);
        return true;
      },
    }),
    names: Record<string, string> = {
      replica_registration_observe: "registrationObserve",
      replica_registration_prepare: "registrationPrepare",
      replica_pdf_annotations: "pdfAnnotations",
      replica_pdf_sources: "pdfSources",
      replica_file_sources: "fileSources",
      replica_pdf_sessions: "pdfSessions",
      library_resource: "libraryResource",
      read_content_preparation_page: "preparationPage",
    };
  setActiveDatabase("library");
  let commits = 0,
    loseCommitAck = true;
  try {
    const input = {
      context: { database: "library", generation: "generation", version: 0 },
      check: () => undefined,
      enrollment: { initialization: "create" as const, providerId: "test.storage" },
      registrations,
      transport: async <T>(command: string, args?: Record<string, unknown>) => {
        if (!names[command]) throw new Error(`unexpected native command ${command}`);
        const result = await port.request<T>({
          action: names[command],
          ...(["library_resource", "read_content_preparation_page"].includes(command)
            ? { payload: args?.payload }
            : { request: args?.payload }),
          ...(command === "replica_registration_observe" ? (args?.payload as object) : {}),
        });
        if (
          command === "replica_pdf_sessions" &&
          (args?.payload as { request?: { action: string } } | undefined)?.request?.action ===
            "commit" &&
          ++commits === 2 &&
          loseCommitAck
        ) {
          loseCommitAck = false;
          throw new Error("session commit acknowledgement lost");
        }
        return result;
      },
      policies: (catalog: Parameters<typeof noteValidationPolicies>[0]) => {
        const policies = noteValidationPolicies(catalog, false, true),
          audit = auditMainReplicationCatalog(catalog);
        for (const name of [
          "pdfs",
          "video_notes",
          "pdf_annotations",
          "pdf_bookmarks",
          "chat_session",
          "chat_session_records",
          "chat_session_file_archives",
          "recovery_records",
          "recovery_record_parts",
          "data_tables",
          "data_table_views",
          "data_table_queries",
          "flashcard_decks",
          "flashcards",
          "flashcard_reviews",
          "flashcard_references",
          "vibe_learning_resources",
          "vl_note",
          "vl_quiz_set",
          "vl_quiz_item",
          "vl_quiz_record",
        ])
          policies[name] = audit.policies[name];
        for (const name of ["chat_group", ...Object.values(chatSessionOwnerTables)])
          if ((policies[name]?.scope ?? "fact") !== "fact")
            policies[name] = { triggerRoles: audit.policies[name].triggerRoles };
        for (const table of ["project", "project_item", "database_item", "vibe_learning_project"])
          policies[table] = audit.policies[table];
        completeProjectReferences(policies, catalog, [
          "project",
          "project_item",
          "database_item",
          "vibe_learning_project",
          "flashcards",
        ]);
        return policies;
      },
    };
    await expect(requestMobileReplicaRegistration(input)).rejects.toThrow(
      "session commit acknowledgement lost"
    );
    const interrupted = new Database(file, { readonly: true });
    const migratedRows = JSON.parse(
      interrupted.prepare("SELECT rows FROM data_tables WHERE id=7").pluck().get() as string
    );
    expect(migratedRows[0].image[0].url).toMatch(/^tau-resource:/);
    expect(migratedRows[1].image[0].url).toBe(external);
    expect(interrupted.prepare("SELECT cover_path FROM video_notes WHERE id=7").pluck().get()).toBe(
      migratedRows[0].image[0].url
    );
    expect(
      interrupted
        .prepare("SELECT count(*) FROM recovery_records WHERE table_name='data_tables'")
        .pluck()
        .get()
    ).toBe(1);
    for (const table of ["project", "database_item", "vibe_learning_project"]) {
      const migrated = interrupted.prepare(`SELECT desc,desc_contracts FROM ${table}`).get() as {
        desc: string;
        desc_contracts: string;
      };
      expect(JSON.parse(migrated.desc)[0].children[0]).toEqual({ text: "旧项目说明", bold: true });
      expect(JSON.parse(migrated.desc)[1].url).toMatch(/^tau-resource:/);
      const content = JSON.parse(migrated.desc);
      const contracts = JSON.parse(migrated.desc_contracts);
      expect(content.slice(2)).toMatchObject([
        { url: external, previewUrl: content[1].url },
        { url: external },
        { src: external },
        { src: external },
        { filePath: external, localFilePath: content[1].url },
      ]);
      for (const node of [content[2], content[6]]) {
        expect(inlineDocumentReferences({ content: [node], contracts })).toEqual([
          resourceValueReference(content[1].url),
        ]);
      }
      expect(inlineDocumentReferences({ content: content.slice(3, 6), contracts })).toEqual([]);
      const originalId = interrupted
        .prepare("SELECT id FROM recovery_records WHERE table_name=?")
        .pluck()
        .get(table) as string;
      const archived = new (
        await import("@tau/database-replication/recovery-rows")
      ).RecoveryRowStore(interrupted, "library", new Set([table])).read(originalId);
      expect(
        archived.values[archived.header.columns.findIndex(column => column.name === "desc")]
      ).toEqual({ type: "text", bytes: new Uint8Array(Buffer.from(descriptionRows)) });
    }
    const learning = interrupted
      .prepare(
        "SELECT original_path,thumbnail_resource,markdown_resource FROM vibe_learning_resources WHERE id=71"
      )
      .get() as { original_path: string; thumbnail_resource: string; markdown_resource: string };
    expect(learning.original_path).toMatch(/^tau-resource:/);
    expect(learning.thumbnail_resource).toBe(learning.original_path);
    const convertedFile = interrupted
      .prepare("SELECT file_path FROM resource_local_files WHERE blob_id=?")
      .pluck()
      .get(resourceReferenceId(learning.markdown_resource)) as string;
    expect(readFileSync(convertedFile)).toEqual(convertedBytes);
    const quiz = interrupted
      .prepare("SELECT prompt,prompt_contracts,detail FROM vl_quiz_item WHERE id=91")
      .get() as { prompt: string; prompt_contracts: string; detail: string };
    expect(JSON.parse(quiz.prompt)[1].url).toBe(learning.original_path);
    expect(JSON.parse(quiz.prompt)[2].url).toBe(external);
    expect(JSON.parse(quiz.detail)[0].children[0].text).toBe("旧题补充");
    for (const table of ["flashcards", "vl_quiz_item"]) {
      const data = JSON.parse(
        interrupted.prepare(`SELECT data FROM ${table} WHERE type='qa'`).pluck().get() as string
      );
      expect(data).toMatchObject(JSON.parse(richData));
      for (const field of ["answerRich", "explanationRich"])
        expect(data[field + "Contracts"][data[field][0].tauContract].type).toBe("paragraph");
    }
    const oldQuiz = new (await import("@tau/database-replication/recovery-rows")).RecoveryRowStore(
      interrupted,
      "library",
      new Set(["vl_quiz_item"])
    );
    const originals = (
      interrupted
        .prepare("SELECT id FROM recovery_records WHERE table_name='vl_quiz_item'")
        .all() as { id: string }[]
    ).map(row => oldQuiz.read(row.id));
    expect(
      originals.map(original => {
        const value = original.values[
          original.header.columns.findIndex(column => column.name === "prompt")
        ] as { type: "text"; bytes: Uint8Array };
        return Buffer.from(value.bytes).toString();
      })
    ).toContain(descriptionRows);
    const prefix = interrupted
      .prepare("SELECT id,material FROM chat_session_records ORDER BY id")
      .all() as { id: string; material: string }[];
    const flashcards = interrupted
      .prepare("SELECT prompt,prompt_contracts,detail FROM flashcards ORDER BY id")
      .all() as { prompt: string; prompt_contracts: string; detail: string }[];
    expect(JSON.parse(flashcards[0].prompt)[1].url).toMatch(/^tau-resource:/);
    expect(JSON.parse(flashcards[0].prompt)[2].url).toBe(external);
    const cloze = JSON.parse(flashcards[1].prompt)[0].children[1];
    expect(cloze.children).toEqual([{ text: "答案" }]);
    expect(JSON.parse(flashcards[1].prompt_contracts)[cloze.tauContract].type).toBe(
      "flashcard-blank"
    );
    expect(JSON.parse(flashcards[0].detail)[0].children[0].text).toBe("原始补充说明");
    const rawFlashcards = new (
      await import("@tau/database-replication/recovery-rows")
    ).RecoveryRowStore(interrupted, "library", new Set(["flashcards"]));
    const preservedPrompts: string[] = [];
    for (const row of interrupted
      .prepare("SELECT id FROM recovery_records WHERE table_name='flashcards'")
      .all() as { id: string }[]) {
      const original = rawFlashcards.read(row.id);
      expect(
        original.values[original.header.columns.findIndex(column => column.name === "prompt")]
      ).toMatchObject({ type: "text" });
      const raw = original.values[
        original.header.columns.findIndex(column => column.name === "prompt")
      ] as { type: "text"; bytes: Uint8Array };
      preservedPrompts.push(Buffer.from(raw.bytes).toString());
    }
    expect(preservedPrompts).toEqual(expect.arrayContaining([descriptionRows, clozeRows]));
    interrupted.close();
    expect(prefix.length).toBeGreaterThan(0);
    const prefixLog = readSessionLog(
      Object.fromEntries(prefix.map(row => [row.id, JSON.parse(row.material)]))
    );
    for (const record of Object.values(prefixLog))
      for (const target of [
        ...Object.values(record.links),
        ...(record.parent ? [record.parent] : []),
      ])
        expect(prefixLog[target]?.kind).toBe("entry");
    expect(readFileSync(sessionPath)).toEqual(sessionBytes);
    await port.close();
    port = openPort();
    let missing = 0;
    const registered = await requestMobileReplicaRegistration({
      ...input,
      onMissingSession: () => {
        missing++;
      },
    });
    expect(missing).toBe(1);
    expect(existsSync(join(directory, "sessions/library/unavailable.jsonl"))).toBe(false);
    const current = new Database(file, { readonly: true });
    try {
      expect(current.prepare("SELECT * FROM pdfs WHERE id=90").safeIntegers(true).get()).toEqual(
        missingOriginal
      );
      const record = current.prepare("SELECT * FROM pdf_annotations").safeIntegers(true).get() as {
          notes: string;
          area_data: string;
          create_time: bigint;
        },
        notes = JSON.parse(record.notes);
      const materials = () =>
        current.prepare("SELECT id,material FROM chat_session_records ORDER BY id").all() as {
          id: string;
          material: string;
        }[];
      expect(
        current
          .prepare("SELECT session_file FROM chat_session WHERE id='unavailable'")
          .pluck()
          .get()
      ).toBe("unavailable.jsonl");
      expect(
        current.prepare("SELECT id FROM chat_session_records WHERE session_id='unavailable'").all()
      ).toEqual([]);
      const accepted = materials();
      const log = readSessionLog(
        Object.fromEntries(accepted.map(row => [row.id, JSON.parse(row.material)]))
      );
      const read = (reference: string) =>
        readFileSync(
          current
            .prepare("SELECT file_path FROM resource_local_files WHERE blob_id=?")
            .pluck()
            .get(resourceReferenceId(reference)) as string
        );
      const entries = Object.entries(log).filter(([, record]) => record.kind === "entry");
      expect(entries.map(([, record]) => record.nativeId).sort()).toEqual(
        sessionLines
          .slice(1)
          .map(line => (JSON.parse(line) as { id: string }).id)
          .sort()
      );
      for (const line of sessionLines) {
        const original = JSON.parse(line) as { id: string; type: string };
        const match = Object.values(log).find(
          record =>
            record.kind === (original.type === "session" ? "header" : "entry") &&
            record.nativeId === original.id
        );
        if (!match) throw new Error("prepared original line missing");
        expect(
          typeof match.line === "string" ? Buffer.from(match.line) : read(match.line.blob)
        ).toEqual(Buffer.from(line + "\r"));
      }
      expect(Object.values(log)).toHaveLength(sessionLines.length);
      const display = entries.find(([, record]) => record.nativeId === "display")?.[1];
      if (!display) throw new Error("prepared display record missing");
      expect(read(display.assets["data.content.0.file"])).toEqual(bytes);
      expect(display.assets).not.toHaveProperty(["data.content.1.file"]);
      expect(display.unverifiedAssets).toEqual(["data.content.0.file"]);
      const first = entries.find(([, record]) => record.nativeId === "entry-0")?.[0];
      const omission = entries.find(([, record]) => record.nativeId === "omit")?.[1];
      if (!first || !omission) throw new Error("prepared history reference missing");
      expect(omission.links.targetId).toBe(first);
      for (const prior of prefix) expect(accepted.find(row => row.id === prior.id)).toEqual(prior);
      expect(current.prepare("SELECT * FROM chat_session").safeIntegers(true).get()).toEqual(
        sessionRow
      );
      expect(readFileSync(sessionPath)).toEqual(sessionBytes);
      expect(record.create_time).toBe(9007199254740993n);
      expect(notes[0].note[0].children).toEqual([{ text: "旧移动笔记", bold: true }]);
      expect(JSON.parse(record.area_data).captureUrl).toBe(notes[0].note[1].url);
      expect(notes[0].note[2].children[1]).toMatchObject({ type: "inline-image", url: external });
      const reference = notes[0].note[1].url;
      const original = current
        .prepare("SELECT id FROM recovery_records WHERE table_name='pdf_annotations'")
        .pluck()
        .get() as string;
      const archive = new (
        await import("@tau/database-replication/recovery-rows")
      ).RecoveryRowStore(current, "library", new Set(["pdf_annotations"])).read(original);
      expect(
        archive.values[archive.header.columns.findIndex(column => column.name === "notes")]
      ).toEqual({
        type: "text",
        bytes: new Uint8Array(Buffer.from((before as { notes: string }).notes)),
      });
      expect(readFileSync(capture)).toEqual(bytes);
      const pdfReference = current
        .prepare("SELECT file_path FROM pdfs WHERE id=7")
        .pluck()
        .get() as string;
      expect(pdfReference).toMatch(/^tau-resource:[0-9a-f]{64}$/);
      const pdfOriginalId = current
          .prepare("SELECT id FROM recovery_records WHERE table_name='pdfs'")
          .pluck()
          .get() as string,
        pdfOriginal = new (
          await import("@tau/database-replication/recovery-rows")
        ).RecoveryRowStore(current, "library", new Set(["pdfs"])).read(pdfOriginalId);
      expect(
        pdfOriginal.values[
          pdfOriginal.header.columns.findIndex(column => column.name === "file_path")
        ]
      ).toEqual({ type: "text", bytes: new Uint8Array(Buffer.from(pdfPath)) });
      expect(readFileSync(pdfPath)).toEqual(pdfBytes);
      const preparedPdfs = current
          .prepare("SELECT * FROM pdfs ORDER BY id")
          .safeIntegers(true)
          .all(),
        preparedManifests = current.prepare("SELECT * FROM resource_blobs ORDER BY id").all();
      expect(reference).toMatch(/^tau-resource:[0-9a-f]{64}$/);
      const again = await requestMobileReplicaRegistration(input);
      expect(again.actor).toBe(registered.actor);
      expect(current.prepare("SELECT * FROM pdfs ORDER BY id").safeIntegers(true).all()).toEqual(
        preparedPdfs
      );
      expect(current.prepare("SELECT * FROM resource_blobs ORDER BY id").all()).toEqual(
        preparedManifests
      );
      expect(current.prepare("SELECT * FROM pdf_annotations").safeIntegers(true).get()).toEqual(
        record
      );
      expect(materials()).toEqual(accepted);
      const appended = JSON.stringify({
        type: "message",
        id: "later-branch",
        parentId: "entry-0",
        timestamp: "2026-12-03T00:00:04Z",
        message: { role: "user", content: "后继分支" },
      });
      const valid = Buffer.concat([sessionBytes, Buffer.from(appended + "\n")]);
      writeFileSync(sessionPath, valid);
      await requestMobileReplicaRegistration(input);
      expect(
        materials()
          .filter(row => !accepted.some(old => old.id === row.id))
          .map(row => (JSON.parse(row.material) as { nativeId: string }).nativeId)
      ).toEqual(["later-branch"]);
      for (const prior of accepted)
        expect(materials().find(row => row.id === prior.id)).toEqual(prior);
      const validRecords = materials();
      writeFileSync(sessionPath, Buffer.concat([valid, Buffer.from('{"type":')]));
      await expect(requestMobileReplicaRegistration(input)).rejects.toThrow("尾部未完成");
      expect(materials()).toEqual(validRecords);
      expect(readFileSync(sessionPath)).toEqual(Buffer.concat([valid, Buffer.from('{"type":')]));
      writeFileSync(sessionPath, valid);
      const owner = new Database(file, { readonly: true });
      const livePolicies = input.policies(readReplicationCatalog(owner));
      const profile = await compileReplicationProfile(
        readReplicationCatalog(owner),
        { ...livePolicies, ...replicaMetadataPolicies },
        async bytes => hash(bytes)
      );
      owner.close();
      const limits = { maxBytes: 16 * 1024 * 1024, maxMutations: 100000, maxDependencies: 100000 };
      const configuration = {
        sourceId: "library",
        generation: "generation",
        epoch: "live",
        actor: "mobile",
        profileHash: profile.hash,
        tables: mainReplicaCaptureTables(livePolicies),
      };
      const scope = { database: "library", configuration };
      await prepareReplicaBootstrap(
        { configuration, policies: livePolicies, codecs: desktopReplicaCodecs },
        {
          check: () => undefined,
          preparation: mainReplicaBootstrapPreparation("library", livePolicies),
          observe: async () => {
            const value = await port.request<
              { status: "ready" } | { status: "snapshot"; stamp: string; image: string }
            >({ action: "bootstrapObserve", scope });
            return value.status === "ready"
              ? value
              : { ...value, image: Buffer.from(value.image, "base64") };
          },
          createDriver: async image => new ReplicaDriver({}, Buffer.from(image)),
          commit: input =>
            port.request({
              action: "bootstrapCommit",
              scope,
              ...input,
              bytes: Buffer.from(input.bytes).toString("base64"),
            }),
        }
      );
      const baseline = await port.request<{ stamp: string; image: string }>({ action: "snapshot" });
      const created = await port.request<{ revision: string; row: { sessionFile: string } }>({
        action: "aiSession",
        method: "create",
        input: {
          id: "live-pdf",
          scope: "pdf-chat",
          domainRef: "7",
          header: {
            type: "session",
            version: 3,
            id: "live-pdf",
            timestamp: "2026-12-03T00:00:00Z",
            cwd: "",
          },
        },
      });
      await port.request({
        action: "aiSession",
        method: "commit",
        input: {
          sessionId: "live-pdf",
          operationId: "live-input",
          expectedRevision: created.revision,
          entries: [
            {
              type: "message",
              id: "live-entry",
              parentId: null,
              timestamp: "2026-12-03T00:00:01Z",
              message: { role: "user", content: "原生实际追加" },
            },
          ],
        },
      });
      const livePath = join(directory, "sessions/library", created.row.sessionFile),
        liveBytes = readFileSync(livePath);
      let receivedRecordPages = 0,
        liveRecordPages = 0,
        sessionBegins = 0,
        sessionTargets = 0,
        sessionPages = 0,
        sessionInstalls = 0;
      const observations = {};
      const openSessions = () =>
        mobilePdfSessionSync(
          { database: "library", configuration },
          () => undefined,
          async <T>(command: string, args: { payload: unknown }) => {
            const request = (args.payload as { request?: { action: string; id?: string } }).request;
            if (command === "replica_pdf_sessions" && request?.action === "page") sessionPages++;
            if (command === "replica_pdf_sessions" && request?.action === "install")
              sessionInstalls++;
            if (command === "replica_pdf_sessions" && request?.action === "records")
              receivedRecordPages++;
            if (request?.action === "records" && request.id === "live-pdf") liveRecordPages++;
            if (command === "replica_pdf_sessions" && request?.action === "begin") sessionBegins++;
            if (command === "replica_pdf_sessions" && request?.action === "target")
              sessionTargets++;
            return input.transport<T>(command, args);
          },
          undefined,
          undefined,
          observations
        );
      const liveSync = openSessions();
      const captureLive = liveSync.capture;
      await port.request({
        action: "unmanaged",
        sql: "CREATE TEMP TRIGGER reject_live_session BEFORE INSERT ON chat_session_records WHEN NEW.session_id='live-pdf' BEGIN SELECT RAISE(ABORT,'live material failure');END",
      });
      await expect(captureLive()).rejects.toThrow("live material failure");
      expect(readFileSync(livePath)).toEqual(liveBytes);
      expect(
        current.prepare("SELECT id FROM chat_session_records WHERE session_id='live-pdf'").all()
      ).toEqual([]);
      const queued = current
        .prepare("SELECT * FROM replica_capture_parts ORDER BY batch_id,part")
        .all() as { batch_id: number; part: number }[];
      expect(queued.length).toBeGreaterThan(0);
      await expect(
        mobilePdfSessionSync(
          { database: "library", configuration: { ...configuration, actor: "stale" } },
          () => undefined,
          input.transport
        ).capture()
      ).rejects.toThrow("CONFLICT");
      expect(
        current.prepare("SELECT * FROM replica_capture_parts ORDER BY batch_id,part").all()
      ).toEqual(queued);
      await port.request({ action: "unmanaged", sql: "DROP TRIGGER reject_live_session" });
      expect(await captureLive()).toBeGreaterThan(0);
      const liveLog = readSessionLog(
        Object.fromEntries(
          (
            current
              .prepare("SELECT id,material FROM chat_session_records WHERE session_id='live-pdf'")
              .all() as { id: string; material: string }[]
          ).map(row => [row.id, JSON.parse(row.material)])
        )
      );
      const liveLines = liveBytes.toString().split("\n").filter(Boolean);
      for (const record of Object.values(liveLog)) {
        expect(record.line).toBe(record.kind === "header" ? liveLines[0] : liveLines[1]);
      }
      const indexed = materials(),
        queue = current
          .prepare("SELECT * FROM replica_capture_parts ORDER BY batch_id,part")
          .all() as { batch_id: number; part: number }[];
      for (const part of queued)
        expect(queue.find(row => row.batch_id === part.batch_id && row.part === part.part)).toEqual(
          part
        );
      expect(await captureLive()).toBe(0);
      expect(materials()).toEqual(indexed);
      expect(
        current.prepare("SELECT * FROM replica_capture_parts ORDER BY batch_id,part").all()
      ).toEqual(queue);
      const convertCaptured = async () => {
        const planner = new CapturedSourcePlanner(
          {
            check: () => undefined,
            observe: () => port.request({ action: "observe", scope }),
            tail: input => nativeCaptureTail(port, configuration, input),
            snapshot: async () => {
              const value = await port.request<{ stamp: string; image: string }>({
                action: "snapshot",
              });
              return { ...value, image: Buffer.from(value.image, "base64") };
            },
            inverse: async receipt =>
              Buffer.from(
                await port.request<string>({ action: "inverse", scope, receipt }),
                "base64"
              ),
            commit: input =>
              port.request({
                action: "convert",
                scope,
                ...input,
                bytes: Buffer.from(input.bytes).toString("base64"),
              }),
          },
          {
            configuration,
            policies: livePolicies,
            codecs: desktopReplicaCodecs,
            createDriver: bytes => new ReplicaDriver({}, Buffer.from(bytes)),
          }
        );
        try {
          for (;;) {
            const result = await planner.convert();
            if (result.status === "idle" || (result.status === "committed" && !result.pending))
              break;
          }
        } finally {
          await planner.close();
        }
      };
      await convertCaptured();
      const events = current
        .prepare("SELECT payload FROM replica_events")
        .pluck()
        .all() as Buffer[];
      expect(events.length).toBeGreaterThan(0);
      for (const payload of events)
        for (const mutation of decodeReplicaEvent(payload, profile, limits).mutations)
          if (mutation.row.table === "chat_session_records")
            for (const old of validRecords) expect(mutation.row.key.includes(old.id)).toBe(false);
      expect(
        current
          .prepare("SELECT id FROM recovery_records WHERE table_name='pdf_annotations'")
          .pluck()
          .all()
      ).toEqual([original]);

      const pdfRequest = <T>(request: object) =>
        input.transport<T>("replica_pdf_sessions", {
          payload: {
            scope: { database: "library", generation: "generation" },
            source: configuration.sourceId,
            capture: configuration,
            request,
          },
        });
      const small = entries.find(([, record]) => record.nativeId === "entry-0")?.[1];
      const large = entries.find(([, record]) => record.nativeId === "entry-7")?.[1];
      if (!small || !large) throw new Error("原件预算边界夹具缺失");
      expect(small.line).toBe(sessionLines[1] + "\r");
      if (typeof large.line === "string") throw new Error("超大原行没有溢出");
      const referenceId = large.line.blob;
      const paged = await pdfRequest<{ chunks: unknown[] }>({
        action: "resource",
        reference: referenceId,
      });
      expect(read(referenceId).length).toBeGreaterThan(64 * 1024);
      const parts: Buffer[] = [];
      for (let part = 0; part < paged.chunks.length; part++)
        parts.push(
          Buffer.from(
            await pdfRequest<string>({ action: "resource", reference: referenceId, part }),
            "base64"
          )
        );
      expect(Buffer.concat(parts)).toEqual(read(referenceId));
      let corrupted = false;
      const damaged = mobilePdfSessionSync(
        { database: "library", configuration },
        () => undefined,
        async <T>(command: string, args: { payload: unknown }) => {
          const request = (args.payload as { request?: { action: string; part?: number } }).request;
          const value = await input.transport<T>(command, args);
          if (
            !corrupted &&
            command === "replica_pdf_sessions" &&
            request?.action === "resource" &&
            request.part === 0 &&
            typeof value === "string"
          ) {
            const bytes = Buffer.from(value, "base64");
            corrupted = true;
            bytes[0] ^= 1;
            return bytes.toString("base64") as T;
          }
          return value;
        }
      );
      const originalMaterials = materials();
      await expect(damaged.receive()).rejects.toThrow("分片校验失败");
      expect(corrupted).toBe(true);
      expect(materials()).toEqual(originalMaterials);
      const info = () =>
        port.request<{ revision: string; row: Record<string, unknown> }>({
          action: "aiSession",
          method: "info",
          id: "live-pdf",
        });
      await port.request({
        action: "aiSession",
        method: "commit",
        input: {
          sessionId: "live-pdf",
          operationId: "remote-successor",
          expectedRevision: (await info()).revision,
          entries: [
            {
              type: "message",
              id: "remote-question",
              output: "大".repeat(24000),
              parentId: "live-entry",
              timestamp: "2026-12-03T00:00:02Z",
              message: { role: "user", content: "接收的新问题" },
            },
          ],
        },
      });
      expect(await captureLive()).toBe(1);
      const receivedMaterials = materials();
      await convertCaptured();
      const publishedBeforeReceive = current
        .prepare("SELECT id,payload FROM replica_events ORDER BY id")
        .all();
      const activity = current
        .prepare("SELECT update_time FROM chat_session WHERE id='live-pdf'")
        .get();
      // 目标仅有旧文件前缀，原件事实已到达；复用同一原生端口检验文件接收。
      writeFileSync(livePath, liveBytes);
      const successor = receivedMaterials
        .map(row => JSON.parse(row.material) as SessionLogRecord)
        .find(record => record.nativeId === "remote-question");
      if (!successor || typeof successor.line === "string") throw new Error("远端后继溢出原件缺失");
      const delayedId = resourceReferenceId(successor.line.blob);
      await port.request({
        action: "unmanaged",
        sql: `CREATE TEMP TABLE delayed_session_resource AS SELECT * FROM resource_local_files WHERE blob_id='${delayedId}';DELETE FROM resource_local_files WHERE blob_id='${delayedId}'`,
      });
      const beforeWaiting = liveRecordPages;
      expect(await pdfRequest({ action: "target", id: "live-pdf" })).toMatchObject({
        resourcesReady: false,
      });
      await liveSync.receive();
      await liveSync.receive();
      expect(liveRecordPages).toBe(beforeWaiting);
      expect(readFileSync(livePath)).toEqual(liveBytes);
      expect(materials()).toEqual(receivedMaterials);
      await port.request({
        action: "unmanaged",
        sql: "INSERT INTO resource_local_files SELECT * FROM delayed_session_resource;DROP TABLE delayed_session_resource",
      });
      expect(await pdfRequest({ action: "target", id: "live-pdf" })).toMatchObject({
        resourcesReady: true,
      });
      const stage = await pdfRequest<{ leaseId: string; uploadId: string }>({
        action: "stageOpen",
      });
      await port.request({ action: "aiRun", leaseId: stage.leaseId, active: true });
      await liveSync.receive();
      const busyAttempts = sessionInstalls;
      // 租约忙不会改变来源材料，仍须在下一轮重试，不能记作已成功巡视。
      await liveSync.receive();
      expect(sessionInstalls).toBeGreaterThan(busyAttempts);
      expect(readFileSync(livePath)).toEqual(liveBytes);
      await port.request({ action: "aiRun", leaseId: stage.leaseId, active: false });
      const stableFile = await pdfRequest<{ revision: string }>({
        action: "target",
        id: "live-pdf",
      });
      await pdfRequest({
        action: "stageWrite",
        ...stage,
        offset: 0,
        data: liveBytes.toString("base64"),
      });
      expect(
        await pdfRequest({
          action: "install",
          id: "live-pdf",
          revision: stableFile.revision,
          recordsRevision: "0".repeat(64),
          ...stage,
        })
      ).toEqual({ applied: false });
      expect(readFileSync(livePath)).toEqual(liveBytes);
      await pdfRequest({ action: "stageClose", ...stage });

      await port.request({
        action: "unmanaged",
        sql: "UPDATE chat_session SET message_count=1 WHERE id='live-pdf';CREATE TEMP TRIGGER reject_received_count BEFORE UPDATE OF message_count ON chat_session WHEN NEW.id='live-pdf' BEGIN SELECT RAISE(ABORT,'received projection failure');END",
      });
      await expect(liveSync.receive()).rejects.toThrow("received projection failure");
      const receivedBytes = readFileSync(livePath);
      expect(receivedBytes.subarray(0, liveBytes.length)).toEqual(liveBytes);
      expect(
        projectSessionMessages(parseSessionFile(receivedBytes.toString()))
          .filter(message => message.role === "user")
          .map(message => message.content)
      ).toEqual(["原生实际追加", "接收的新问题"]);
      await port.request({ action: "unmanaged", sql: "DROP TRIGGER reject_received_count" });
      await port.request({
        action: "unmanaged",
        sql: "CREATE TEMP TABLE received_parent(id INTEGER PRIMARY KEY);CREATE TEMP TABLE received_child(parent INTEGER REFERENCES received_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER reject_received_commit AFTER UPDATE OF message_count ON chat_session WHEN NEW.id='live-pdf' BEGIN INSERT INTO received_child VALUES(999);END",
      });
      await expect(liveSync.receive()).rejects.toThrow("FOREIGN KEY constraint failed");
      expect(readFileSync(livePath)).toEqual(receivedBytes);
      expect(
        current.prepare("SELECT message_count FROM chat_session WHERE id='live-pdf'").get()
      ).toEqual({ message_count: 1 });
      await port.request({
        action: "unmanaged",
        sql: "DROP TRIGGER reject_received_commit;DROP TABLE received_child;DROP TABLE received_parent",
      });
      expect(await liveSync.receive()).toBeGreaterThan(0);
      expect(
        current.prepare("SELECT message_count FROM chat_session WHERE id='live-pdf'").get()
      ).toEqual({ message_count: 2 });
      expect(
        current.prepare("SELECT update_time FROM chat_session WHERE id='live-pdf'").get()
      ).toEqual(activity);
      expect(
        current
          .prepare("SELECT * FROM chat_session WHERE id='pdf-session'")
          .safeIntegers(true)
          .get()
      ).toEqual({ ...sessionRow, message_count: 2n });
      expect(readFileSync(sessionPath)).toEqual(valid);
      expect(await captureLive()).toBe(0);
      expect(materials()).toEqual(receivedMaterials);
      await convertCaptured();
      expect(current.prepare("SELECT id,payload FROM replica_events ORDER BY id").all()).toEqual(
        publishedBeforeReceive
      );
      const stableRecordPages = receivedRecordPages;
      const stableBegins = sessionBegins,
        stableTargets = sessionTargets;
      expect(stableRecordPages).toBeGreaterThan(0);
      expect(await captureLive()).toBe(0);
      expect(await liveSync.receive()).toBe(0);
      expect(receivedRecordPages).toBe(stableRecordPages);
      expect(sessionBegins).toBe(stableBegins);
      expect(sessionTargets).toBe(stableTargets);
      const stablePages = sessionPages;
      expect(await captureLive()).toBe(0);
      expect(await liveSync.receive()).toBe(0);
      // 回到前台重新建立网络会话时，已确认且输入未变的聊天记录不应重新翻页。
      const resumedSessions = openSessions();
      await resumedSessions.capture();
      await resumedSessions.receive();
      expect(sessionPages).toBe(stablePages);

      // 冷重开不能重读所有历史，单条计数失真仍要按原件修复。
      const storage = new Map<string, string>();
      const reread = new Set<string>();
      const reopen = () =>
        mobilePdfSessionSync(
          scope,
          () => undefined,
          async <T>(command: string, args: { payload: unknown }) => {
            const request = (args.payload as { request?: { action: string; id?: string } }).request;
            if (request?.action === "records" && request.id) reread.add(request.id);
            return input.transport<T>(command, args);
          },
          undefined,
          undefined,
          { persistent: true }
        );
      vi.stubGlobal("window", {
        localStorage: { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) },
      });
      try {
        await reopen().receive();
        expect(reread.has("live-pdf")).toBe(true);
        expect(reread.has("pdf-session")).toBe(true);
        reread.clear();
        await reopen().receive();
        expect(reread.size).toBe(0);
        await port.request({
          action: "unmanaged",
          sql: "UPDATE chat_session SET message_count=0 WHERE id='live-pdf'",
        });
        await reopen().receive();
        expect(reread).toEqual(new Set(["live-pdf"]));
        expect(
          current.prepare("SELECT message_count FROM chat_session WHERE id='live-pdf'").get()
        ).toEqual({ message_count: 2 });
        reread.clear();
        for (const key of storage.keys()) storage.set(key, "[]");
        await reopen().receive();
        expect(reread.has("pdf-session")).toBe(true);
      } finally {
        vi.unstubAllGlobals();
      }

      const noChangeBefore = statSync(livePath);
      let confirmed: unknown;
      const coldReceiver = mobilePdfSessionSync(
        scope,
        () => undefined,
        async <T>(command: string, args: { payload: unknown }) => {
          const reply = await input.transport<T>(command, args);
          const request = (args.payload as { request?: { action: string; id?: string } }).request;
          if (request?.action === "confirm" && request.id === "live-pdf") confirmed = reply;
          return reply;
        }
      );
      await coldReceiver.receive();
      expect(confirmed).toMatchObject({ applied: true, changed: false });
      const noChangeAfter = statSync(livePath);
      expect({
        ino: noChangeAfter.ino,
        mtime: noChangeAfter.mtimeMs,
        ctime: noChangeAfter.ctimeMs,
      }).toEqual({
        ino: noChangeBefore.ino,
        mtime: noChangeBefore.mtimeMs,
        ctime: noChangeBefore.ctimeMs,
      });

      renameSync(livePath, `${livePath}.owned-before-receive`);
      expect(await liveSync.receive()).toBeGreaterThan(0);
      const cold = parseSessionFile(readFileSync(livePath, "utf8"));
      expect(
        projectSessionMessages(cold)
          .filter(message => message.role === "user")
          .map(message => message.content)
      ).toEqual(["原生实际追加", "接收的新问题"]);
      expect(await captureLive()).toBe(0);
      expect(materials()).toEqual(receivedMaterials);
      const remoteParent = Object.entries(
        readSessionLog(
          Object.fromEntries(
            (
              current
                .prepare("SELECT id,material FROM chat_session_records WHERE session_id='live-pdf'")
                .all() as { id: string; material: string }[]
            ).map(row => [row.id, JSON.parse(row.material)])
          )
        )
      ).find(([, record]) => record.nativeId === "remote-question")?.[0];
      expect(typeof remoteParent).toBe("string");
      const localCommit = {
        action: "aiSession",
        method: "commit",
        input: {
          sessionId: "live-pdf",
          operationId: "input-after-receive",
          expectedRevision: (await info()).revision,
          entries: [
            {
              type: "message",
              id: "local-after-receive",
              parentId: cold.entries.at(-1)?.id,
              timestamp: "2026-12-03T00:00:03Z",
              message: { role: "user", content: "接收后本机继续输入" },
            },
          ],
        },
      };
      let localWon: Buffer | undefined;
      const racing = mobilePdfSessionSync(
        scope,
        () => undefined,
        async <T>(command: string, args: { payload: unknown }) => {
          const request = (args.payload as { request?: { action: string; id?: string } }).request;
          if (
            !localWon &&
            ["install", "confirm"].includes(request?.action ?? "") &&
            request?.id === "live-pdf"
          ) {
            await port.request(localCommit);
            localWon = readFileSync(livePath);
          }
          return input.transport<T>(command, args);
        }
      );
      await racing.receive();
      if (!localWon) throw new Error("本机并发输入没有执行");
      expect(readFileSync(livePath)).toEqual(localWon);
      expect(await captureLive()).toBe(1);
      const receivedSuccessor = (
        current
          .prepare("SELECT material FROM chat_session_records WHERE session_id='live-pdf'")
          .pluck()
          .all() as string[]
      )
        .map(raw => JSON.parse(raw))
        .find(record => record.nativeId === "local-after-receive");
      expect(receivedSuccessor?.parent).toBe(remoteParent);
      expect(await captureLive()).toBe(0);

      let expired = false;
      const late = mobilePdfSessionSync(
        scope,
        () => {
          if (expired) throw new Error("DATABASE_REPLACED: late projection");
        },
        async <T>(command: string, args: { payload: unknown }) => {
          const result = await input.transport<T>(command, args);
          if (
            ["stageOpen", "confirm"].includes(
              (args.payload as { request?: { action: string } }).request?.action ?? ""
            )
          )
            expired = true;
          return result;
        }
      );
      const beforeLate = readFileSync(livePath);
      await expect(late.receive()).rejects.toThrow("DATABASE_REPLACED");
      expect(readFileSync(livePath)).toEqual(beforeLate);
      expect(readdirSync(join(directory, "ai-transfers"))).toEqual([]);

      const beforeDelete = materials();
      await port.request({
        ...localCommit,
        input: {
          ...localCommit.input,
          operationId: "unpolled-before-delete",
          expectedRevision: (await info()).revision,
          entries: [
            {
              ...localCommit.input.entries[0],
              id: "unpolled-before-delete",
              parentId: parseSessionFile(beforeLate.toString()).entries.at(-1)?.id,
              message: { role: "user", content: "目录删除前尚未捕获的输入" },
            },
          ],
        },
      });
      const deletedBytes = readFileSync(livePath);
      const pendingRow = (await info()).row;
      await port.request({
        action: "write",
        sql: "DELETE FROM pdf_annotations WHERE pdf_id=7;DELETE FROM pdf_bookmarks WHERE pdf_id=7;DELETE FROM pdfs WHERE id=7",
      });
      const deletedOwnerLease = await pdfRequest<{ leaseId: string; uploadId: string }>({
        action: "stageOpen",
      });
      await expect(
        port.request({ action: "aiRun", leaseId: deletedOwnerLease.leaseId, active: true })
      ).rejects.toThrow("AI_SESSION_OWNER_MISSING");
      await pdfRequest({ action: "stageClose", ...deletedOwnerLease });
      await port.request({
        action: "write",
        sql: "DELETE FROM chat_session WHERE scope='pdf-chat' AND domain_ref='7'",
      });
      const deletedFile = join(dirname(livePath), "retained-legacy-name.jsonl");
      renameSync(livePath, deletedFile);
      // 保留旧格式未确认日志；拥有者随后删除，不能通过重建目录补交旧操作。
      const journalDirectory = join(directory, "ai-journals/library");
      mkdirSync(journalDirectory, { recursive: true });
      const journalBytes = Buffer.from(
        JSON.stringify({
          sessionId: "live-pdf",
          fileName: created.row.sessionFile,
          stagedName: "pending-deleted-pdf-stage",
          row: pendingRow,
          expectedHash: hash(beforeLate),
          afterHash: hash(deletedBytes),
        })
      );
      writeFileSync(join(journalDirectory, "pending-deleted-pdf.json"), journalBytes);
      writeFileSync(join(journalDirectory, "pending-deleted-pdf-stage"), deletedBytes);
      await port.close();
      port = openPort();
      const reopened = mobilePdfSessionSync(scope, () => undefined, input.transport);
      const duplicate = join(dirname(livePath), "injected-duplicate.jsonl");
      writeFileSync(duplicate, deletedBytes);
      await expect(reopened.capture()).rejects.toThrow("多份原文件");
      expect(readFileSync(deletedFile)).toEqual(deletedBytes);
      expect(readFileSync(duplicate)).toEqual(deletedBytes);
      expect(materials()).toEqual(beforeDelete);
      rmSync(duplicate);
      expect(await reopened.capture()).toBe(1);
      const added = materials().filter(row => !beforeDelete.some(old => old.id === row.id));
      expect(added.map(row => JSON.parse(row.material).nativeId)).toEqual([
        "unpolled-before-delete",
      ]);
      for (const old of beforeDelete)
        expect(materials().find(row => row.id === old.id)).toEqual(old);
      const deletedOriginal = JSON.parse(added[0].material).line;
      const deletedLine = deletedBytes.toString().split("\n").filter(Boolean).at(-1);
      if (!deletedLine) throw new Error("删除前最后一行原件缺失");
      expect(deletedOriginal).toBe(deletedLine);
      expect(readFileSync(deletedFile)).toEqual(deletedBytes);
      const archived = current.prepare("SELECT * FROM chat_session_file_archives").all() as {
        id: string;
        source_session: string;
        source_name: string;
        kind: string;
        metadata_blob_id: string;
        file_blob_id: string | null;
        staged_blob_id: string;
      }[];
      expect(archived).toHaveLength(1);
      expect(archived[0].source_session).toBe("live-pdf");
      expect(read(`tau-resource:${archived[0].metadata_blob_id}`)).toEqual(journalBytes);
      expect(read(`tau-resource:${archived[0].staged_blob_id}`)).toEqual(deletedBytes);
      expect(archived[0].file_blob_id).toBeNull();
      expect(readdirSync(journalDirectory)).toEqual([]);
      expect(await reopened.capture()).toBe(0);
      expect(current.prepare("SELECT * FROM chat_session_file_archives").all()).toEqual(archived);
      await convertCaptured();
      expect(current.prepare("SELECT id FROM chat_session WHERE id='live-pdf'").all()).toEqual([]);
      expect(current.prepare("SELECT id FROM pdfs WHERE id=7").all()).toEqual([]);
      // 以增量前基线打开独立桌面引擎，实际接收乱序和重复帧核对资源外键。
      const baselineFile = join(directory, "desktop-baseline.db");
      writeFileSync(baselineFile, Buffer.from(baseline.image, "base64"));
      const origin = await ReplicaStore.open(
        new ReplicaDriver({}, baselineFile),
        { source: "library", epoch: "live", actor: "mobile" },
        livePolicies,
        undefined,
        undefined,
        desktopReplicaCodecs,
        desktopMainReplicaStoreOptions(livePolicies)
      );
      const checkpoint = origin.checkpoint();
      origin.close();
      const peerDriver = new ReplicaDriver({});
      peerDriver.db.exec(schema);
      const peer = await ReplicaStore.open(
        peerDriver,
        { source: "library", epoch: "live", actor: "desktop" },
        livePolicies,
        checkpoint,
        undefined,
        desktopReplicaCodecs,
        desktopMainReplicaStoreOptions(livePolicies)
      );
      try {
        const frames = current
          .prepare("SELECT payload FROM replica_events ORDER BY sequence")
          .pluck()
          .all() as Buffer[];
        for (const frame of [...frames].reverse()) expect(await peer.receive(frame)).toBe("known");
        for (const frame of frames) expect(await peer.receive(frame)).toBe("known");
        peer.reconcile();
        expect(peerDriver.db.prepare("SELECT * FROM chat_session_file_archives").all()).toEqual(
          archived
        );
        expect(peerDriver.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(
          peerDriver.db.prepare("SELECT id FROM chat_session WHERE id='live-pdf'").all()
        ).toEqual([]);
        for (const [blob, bytes] of [
          [archived[0].metadata_blob_id, journalBytes],
          [archived[0].staged_blob_id, deletedBytes],
        ] as const) {
          const manifest = peerDriver.db
            .prepare("SELECT manifest FROM resource_blobs WHERE id=?")
            .pluck()
            .get(blob) as string;
          expect(JSON.parse(manifest).rootHash).toBe(blob);
          expect(read(`tau-resource:${blob}`)).toEqual(bytes);
        }
        const beforeRemoval = new Set(
          current.prepare("SELECT id FROM replica_events").pluck().all()
        );
        const completed = await port.request<{ revision: string; row: { sessionFile: string } }>({
          action: "aiSession",
          method: "create",
          input: {
            id: "completed-pdf",
            scope: "pdf-chat",
            domainRef: "8",
            title: "正常删除前标题",
            header: {
              type: "session",
              version: 3,
              id: "completed-pdf",
              timestamp: "2026-12-04T00:00:00Z",
              cwd: "",
            },
          },
        });
        const appended = await port.request<{ revision: string }>({
          action: "aiSession",
          method: "commit",
          input: {
            sessionId: "completed-pdf",
            operationId: "before-removal",
            expectedRevision: completed.revision,
            entries: [
              {
                type: "message",
                id: "before-removal",
                parentId: null,
                timestamp: "2026-12-04T00:00:01Z",
                message: { role: "user", content: "正常删除前的实际输入" },
              },
            ],
          },
        });
        const completedPath = join(directory, "sessions/library", completed.row.sessionFile);
        const completedBytes = readFileSync(completedPath);
        await port.request({
          action: "aiSession",
          method: "remove",
          id: "completed-pdf",
          revision: appended.revision,
        });
        const completedArchive = current
          .prepare(
            "SELECT metadata_blob_id,backup_blob_id,backup_metadata_blob_id FROM chat_session_file_archives WHERE source_session='completed-pdf'"
          )
          .get() as {
          metadata_blob_id: string;
          backup_blob_id: string;
          backup_metadata_blob_id: string;
        };
        const backupBytes = read(`tau-resource:${completedArchive.backup_blob_id}`);
        expect(backupBytes).toEqual(completedBytes);
        expect(
          projectSessionMessages(parseSessionFile(backupBytes.toString()))
            .filter(message => message.role === "user")
            .map(message => message.content)
        ).toEqual(["正常删除前的实际输入"]);
        expect(parseSessionFile(backupBytes.toString()).entries.map(entry => entry.id)).toEqual([
          "before-removal",
        ]);
        expect(
          JSON.parse(read(`tau-resource:${completedArchive.metadata_blob_id}`).toString())
            .previousRow.title
        ).toBe("正常删除前标题");
        expect(
          JSON.parse(read(`tau-resource:${completedArchive.backup_metadata_blob_id}`).toString())
            .domainRef
        ).toBe("8");
        await convertCaptured();
        const afterRemoval = current
          .prepare("SELECT id,payload FROM replica_events ORDER BY lamport,actor,sequence")
          .all() as { id: string; payload: Buffer }[];
        for (const frame of afterRemoval.filter(frame => !beforeRemoval.has(frame.id)).reverse())
          expect(await peer.receive(frame.payload)).toBe("known");
        peer.reconcile();
        expect(
          peerDriver.db.prepare("SELECT * FROM chat_session_file_archives ORDER BY id").all()
        ).toEqual(current.prepare("SELECT * FROM chat_session_file_archives ORDER BY id").all());
        expect(
          peerDriver.db.prepare("SELECT id FROM chat_session WHERE id='completed-pdf'").all()
        ).toEqual([]);
        expect(peerDriver.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        const archiveQueue = current
          .prepare("SELECT * FROM replica_capture_parts ORDER BY batch_id,part")
          .all();
        await port.close();
        port = openPort();
        await expect(
          port.request({ action: "aiSession", method: "info", id: "completed-pdf" })
        ).rejects.toThrow("AI_SESSION_NOT_FOUND");
        expect(
          current.prepare("SELECT * FROM replica_capture_parts ORDER BY batch_id,part").all()
        ).toEqual(archiveQueue);
        const main = await port.request<{ revision: string; row: { sessionFile: string } }>({
          action: "aiSession",
          method: "create",
          input: {
            id: "ordinary-main",
            scope: "main-chat",
            header: {
              type: "session",
              version: 3,
              id: "ordinary-main",
              cwd: "",
              timestamp: "2026-12-04T00:00:00Z",
            },
          },
        });
        await port.request({
          action: "aiSession",
          method: "commit",
          input: {
            sessionId: "ordinary-main",
            operationId: "ordinary-input",
            expectedRevision: main.revision,
            entries: [
              {
                type: "message",
                id: "ordinary-message",
                parentId: null,
                timestamp: "2026-12-04T00:00:01Z",
                message: { role: "user", content: "普通聊天实际输入" },
              },
            ],
          },
        });
        const mainPath = join(directory, "sessions/library", main.row.sessionFile);
        const mainBytes = readFileSync(mainPath);
        await liveSync.capture();
        const materials = current
          .prepare("SELECT id,material FROM chat_session_records WHERE session_id='ordinary-main'")
          .all() as { id: string; material: string }[];
        expect(materials.length).toBeGreaterThan(0);
        const projected = await projectSessionLog(
          "ordinary-main",
          readSessionLog(
            Object.fromEntries(materials.map(row => [row.id, JSON.parse(row.material)]))
          ),
          undefined,
          "",
          { read: async reference => read(reference), check: () => undefined }
        );
        if (!projected) throw new Error("普通聊天原件未保全");
        expect(
          projectSessionMessages(parseSessionFile(Buffer.from(projected).toString())).map(
            message => message.content
          )
        ).toEqual(["普通聊天实际输入"]);
        const currentMain = await port.request<{ revision: string }>({
          action: "aiSession",
          method: "info",
          id: "ordinary-main",
        });
        await port.request({
          action: "aiSession",
          method: "remove",
          id: "ordinary-main",
          revision: currentMain.revision,
        });
        expect(existsSync(mainPath)).toBe(false);
        const mainArchive = current
          .prepare(
            "SELECT backup_blob_id FROM chat_session_file_archives WHERE source_session='ordinary-main'"
          )
          .get() as { backup_blob_id: string };
        expect(read(`tau-resource:${mainArchive.backup_blob_id}`)).toEqual(mainBytes);
        await convertCaptured();
        const ordinaryFrames = current
          .prepare("SELECT payload FROM replica_events ORDER BY lamport,actor,sequence")
          .pluck()
          .all() as Buffer[];
        for (const frame of ordinaryFrames) await peer.receive(frame);
        peer.reconcile();
        expect(
          peerDriver.db
            .prepare(
              "SELECT id,material FROM chat_session_records WHERE session_id='ordinary-main' ORDER BY id"
            )
            .all()
        ).toEqual(
          current
            .prepare(
              "SELECT id,material FROM chat_session_records WHERE session_id='ordinary-main' ORDER BY id"
            )
            .all()
        );
      } finally {
        peer.close();
      }
    } finally {
      current.close();
    }
  } finally {
    await port.close();
    setActiveDatabase("");
  }
}, 120_000);

it.runIf(!!process.env.TAU_PDF_SESSION_LIBRARY)(
  "真实隔离旧库通过移动普通登记保全所有会话原行与附件引用",
  async () => {
    const sample = process.env.TAU_PDF_SESSION_LIBRARY;
    if (!sample) throw new Error("缺少授权一致性副本");
    const directory = resolve(
      "../../output/replica-business/mobile-pdf-session-library",
      randomUUID()
    );
    mkdirSync(join(directory, "sessions/library"), { recursive: true });
    const file = join(directory, "library.db"),
      sourceFile = join(sample, "source.db");
    const sourceHash = hash(readFileSync(sourceFile));
    const witness = JSON.parse(readFileSync(join(sample, "snapshot.json"), "utf8"));
    if (typeof witness.summary?.source !== "string") throw new Error("授权副本缺少资源路径见证");
    const source = new Database(sourceFile, { readonly: true, fileMustExist: true });
    try {
      await source.backup(file);
    } finally {
      source.close();
    }
    const db = new Database(file);
    ensureMainSchema(db);
    ContentIdentityTable.establishBaseline(db);
    const localReadOnlyPlugins = readPluginStorageReadiness(db).undeclared.map(
      item => item.pluginId
    );
    db.prepare(
      "INSERT INTO schema_meta(key,value,updated_at)VALUES('local_generation','generation',1) ON CONFLICT(key)DO UPDATE SET value=excluded.value"
    ).run();
    const rows = db.prepare("SELECT id,scope,session_file FROM chat_session ORDER BY id").all() as {
      id: string;
      scope: string;
      session_file: string;
    }[];
    if (!rows.some(row => row.scope === "pdf-chat")) throw new Error("授权副本没有PDF会话");
    const columns = db.prepare("PRAGMA table_info(chat_session)").all() as { name: string }[];
    const sql = `SELECT ${columns
      .flatMap(({ name }) => {
        const quoted = '"' + name.replaceAll('"', '""') + '"';
        return [`typeof(${quoted})`, `hex(CAST(${quoted} AS BLOB))`];
      })
      .join(",")} FROM chat_session ORDER BY id`;
    const rowHash = hash(JSON.stringify(db.prepare(sql).all()));
    const originals = new Map<string, Buffer>();
    const sessionFile = (row: { session_file: string }, root: string) => {
      if (!/^[^/\\]+\.jsonl$/.test(row.session_file) || row.session_file.includes(".."))
        throw new Error("授权会话文件名无效");
      return join(root, row.session_file);
    };
    for (const row of rows) {
      const bytes = readFileSync(sessionFile(row, join(sample, "sessions/data")));
      originals.set(row.id, bytes);
      writeFileSync(sessionFile(row, join(directory, "sessions/library")), bytes);
    }
    db.close();
    const port = nativeResourcePort(directory, join(directory, "native.log"), {
      test: "database::capture::tests::native_capture_ports",
      environment: { TAU_NATIVE_CAPTURE_DB: file },
      marker: "TAU_NATIVE_CAPTURE_REPLY:",
    });
    const values = new Map<string, string>();
    const registrations = new ReplicaRegistrations({
      read: async key => values.get(key),
      compare: async (key, expected, value) => {
        if (values.get(key) !== expected) return false;
        values.set(key, value);
        return true;
      },
    });
    const names: Record<string, string> = {
      replica_registration_observe: "registrationObserve",
      replica_registration_prepare: "registrationPrepare",
      replica_file_sources: "fileSources",
      replica_pdf_sources: "pdfSources",
      replica_pdf_sessions: "pdfSessions",
      library_resource: "libraryResource",
    };
    setActiveDatabase("library");
    try {
      const input = {
        localReadOnlyPlugins,
        context: { database: "library", generation: "generation", version: 0 },
        check: () => undefined,
        enrollment: { initialization: "create" as const, providerId: "test.storage" },
        registrations,
        transport: <T>(command: string, args?: Record<string, unknown>) => {
          if (!names[command]) throw new Error(`unexpected native command ${command}`);
          let payload = args?.payload;
          if (command === "library_resource") {
            const request = payload as { reference: string };
            if (!request.reference.startsWith("tau-resource:")) {
              const remote = /^https?:\/\//i.test(request.reference);
              const path = request.reference.startsWith("file://")
                ? fileURLToPath(request.reference)
                : request.reference;
              if (!remote && !isAbsolute(path)) throw new Error("历史附件没有授权原件快照");
              const name = remote
                ? hash(path)
                : relative(join(dirname(witness.summary.source), "resources"), path);
              if (name.startsWith("..") || isAbsolute(name))
                throw new Error("历史附件不能映射到授权副本");
              const local = join(directory, "resources", name);
              mkdirSync(dirname(local), { recursive: true });
              copyFileSync(join(sample, "resources", name), local);
              payload = { ...request, reference: local };
            }
          }
          return port.request<T>({
            action: names[command],
            ...(command === "library_resource" ? { payload } : { request: payload }),
            ...(command === "replica_registration_observe" ? (args?.payload as object) : {}),
          });
        },
        policies: (catalog: Parameters<typeof noteValidationPolicies>[0]) => {
          const audit = auditMainReplicationCatalog(catalog),
            selected = new Set([
              "library_identity",
              "chat_session",
              "chat_session_records",
              "resource_blobs",
            ]);
          return Object.fromEntries(
            catalog.map(table => [
              table.name,
              selected.has(table.name)
                ? audit.policies[table.name]
                : ["chat_group", ...Object.values(chatSessionOwnerTables)].includes(table.name)
                  ? { triggerRoles: audit.policies[table.name].triggerRoles }
                  : { scope: "local" as const },
            ])
          );
        },
      };
      const registered = await requestMobileReplicaRegistration(input);
      const current = new Database(file, { readonly: true });
      try {
        const read = (reference: string) =>
          readFileSync(
            current
              .prepare("SELECT file_path FROM resource_local_files WHERE blob_id=?")
              .pluck()
              .get(resourceReferenceId(reference)) as string
          );
        const before = current
          .prepare("SELECT id,material FROM chat_session_records ORDER BY id")
          .all();
        const proof = (bytes: Uint8Array) => ({ size: bytes.byteLength, sha256: hash(bytes) });
        let records = 0,
          verifiedBytes = 0,
          unverifiedAttachments = 0;
        for (const row of rows) {
          const original = originals.get(row.id);
          if (!original) throw new Error("授权原文件缺失");
          const lines = original
            .toString("utf8")
            .split("\n")
            .filter(line => line.trim());
          const entries = new Map(
            lines.slice(1).map(line => [(JSON.parse(line) as { id: string }).id, line])
          );
          const materials = current
            .prepare("SELECT id,material FROM chat_session_records WHERE session_id=?")
            .all(row.id) as { id: string; material: string }[];
          const log = readSessionLog(
            Object.fromEntries(materials.map(row => [row.id, JSON.parse(row.material)]))
          );
          for (const record of Object.values(log)) {
            const expected = Buffer.from(
              record.kind === "header" ? lines[0] : (entries.get(record.nativeId) ?? "")
            );
            expect(expected.byteLength).toBeGreaterThan(0);
            expect(
              proof(
                typeof record.line === "string" ? Buffer.from(record.line) : read(record.line.blob)
              )
            ).toEqual(proof(expected));
            records++;
            verifiedBytes += expected.length;
            unverifiedAttachments += record.unverifiedAssets.length;
          }
          expect(materials.length).toBe(entries.size + 1);
          expect(proof(readFileSync(sessionFile(row, join(sample, "sessions/data"))))).toEqual(
            proof(original)
          );
          expect(
            proof(readFileSync(sessionFile(row, join(directory, "sessions/library"))))
          ).toEqual(proof(original));
        }
        expect((await requestMobileReplicaRegistration(input)).actor).toBe(registered.actor);
        expect(
          hash(
            JSON.stringify(
              current.prepare("SELECT id,material FROM chat_session_records ORDER BY id").all()
            )
          )
        ).toBe(hash(JSON.stringify(before)));
        expect(hash(JSON.stringify(current.prepare(sql).all()))).toBe(rowHash);
        expect(hash(readFileSync(sourceFile))).toBe(sourceHash);
        writeFileSync(
          "../../output/replica-business/mobile-pdf-session-library-latest.json",
          JSON.stringify(
            {
              directory,
              sessions: rows.length,
              records,
              verifiedBytes,
              unverifiedAttachments,
              sourceUnchanged: true,
              fullObjectiveComplete: false,
            },
            null,
            2
          )
        );
      } finally {
        current.close();
      }
    } finally {
      await port.close();
      setActiveDatabase("");
    }
  },
  120_000
);

it.runIf(process.env.TAU_MOBILE_RESOURCE_INPUT_PRESSURE === "1")(
  "真实正文通过移动资源准备和Rust新建冷写，在同路径覆盖、回滚、确认丢失和重开后逐版保持资源原件",
  async () => {
    const prior = JSON.parse(
        readFileSync(
          resolve("../../output/replica-business/mobile-history-preparation-latest.json"),
          "utf8"
        )
      ) as { path: string },
      sourceFile = join(prior.path, "library.db"),
      sourceHash = hash(readFileSync(sourceFile)),
      source = new Database(sourceFile, { readonly: true, fileMustExist: true }),
      directory = resolve("../../output/replica-business/mobile-resource-input", randomUUID());
    mkdirSync(join(directory, "resources"), { recursive: true });
    const dbFile = join(directory, "main.db"),
      db = new Database(dbFile);
    db.exec(schema);
    db.pragma("foreign_keys=ON");
    db.exec(
      "INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1)"
    );
    for (const row of source.prepare("SELECT id,manifest FROM resource_blobs").all() as {
      id: string;
      manifest: string;
    }[])
      db.prepare("INSERT INTO resource_blobs VALUES(?,?)").run(row.id, row.manifest);
    const ids = source
        .prepare("SELECT content_id FROM content_document_states ORDER BY content_id")
        .pluck()
        .all() as number[],
      port = nativeResourcePort(directory, join(directory, "native.log")),
      context = { database: "library", generation: "generation", version: 0 },
      scope = { expectedDatabaseName: "library", expectedGeneration: "generation" },
      image = await prepareContentContract("test.mobile-image", {
        type: "image",
        dataVersion: 1,
        kind: "block",
        isVoid: true,
        resources: [{ path: "url", kind: "image" }],
      }),
      samples: {
        id: number;
        sourceId: number;
        documentId: string;
        states: { hash: string; content: ContentNode[] }[];
      }[] = [],
      resources: { reference: string; hash: string }[] = [];
    const originalResources = JSON.parse(
      readFileSync(join(prior.path, "original-resources.json"), "utf8")
    ) as { reference: string; file: string; hash: string }[];
    let writes = 0,
      rollbacks = 0,
      acks = 0,
      reopens = 0;
    const read = (id: number) =>
      port.request<{ detail: ContentDetailResponse; state: ContentStateReadResponse | null }>({
        action: "readContent",
        id,
      });
    try {
      for (const resource of originalResources) {
        const within = relative(resolve(prior.path), resolve(resource.file));
        if (isAbsolute(within) || within.startsWith(".."))
          throw new Error("原历史资源越出一致性副本");
        expect(hash(readFileSync(resource.file))).toBe(resource.hash);
        const id = resourceReferenceId(resource.reference);
        if (!id) throw new Error("原历史资源身份无效");
        const folder = join(directory, "resources", "source-originals", id);
        mkdirSync(folder, { recursive: true });
        const file = join(folder, basename(resource.file));
        copyFileSync(resource.file, file);
        const imported = await port.request<{ reference: string }>({
          action: "import",
          reference: file,
        });
        expect(imported.reference).toBe(resource.reference);
        const stored = await port.request<string>({
          action: "resolve",
          reference: imported.reference,
        });
        expect(hash(readFileSync(stored))).toBe(resource.hash);
      }
      for (let index = 0; index < 6; index++) {
        const sourceId = ids[index % ids.length];
        if (sourceId === undefined) throw new Error("actual source body absent");
        const original = ContentDocumentTable.read(source, sourceId);
        if (!original) throw new Error("actual source projection absent");
        const path = join(directory, "resources", `same-path-${index}.bin`);
        let currentNodes: ContentNode[] = [
          ...structuredClone(original.content),
          {
            type: "image",
            tauContract: image.id,
            url: path,
            children: [{ type: "formatted", text: "" }],
          },
        ];
        const contracts = { ...original.contracts, [image.id]: image.contract };
        const prepare = async (nodes: ContentNode[]) =>
          prepareLibraryContentResources(nodes, contracts, {
            check: () => undefined,
            prepare: async reference => {
              if (reference.startsWith("tau-resource:")) return reference;
              const result = await port.request<{ reference: string }>({
                action: "import",
                reference,
              });
              resources.push({ reference: result.reference, hash: hash(readFileSync(reference)) });
              return result.reference;
            },
          });
        writeFileSync(path, Buffer.alloc(64 * 1024 + index, index));
        const created = await prepare(currentNodes),
          id = await port.request<number>({
            action: "createContent",
            payload: { ...created, resourceScope: scope, count: 0 },
          });
        const initial = await read(id);
        let head = initial.detail;
        if (!head.documentId || !head.revision || !head.contracts)
          throw new Error("native content identity missing");
        const doc = await createInitialNodeDocument(
            { sourceId: "library", documentId: head.documentId, revision: head.revision },
            {
              title: head.documentTitle ?? "",
              bannerBg: "",
              bannerPosition: "center",
              content: head.content as ContentNode[],
            },
            head.contracts,
            { allowLocalResources: true }
          ),
          identity = readDocumentIdentity(doc);
        const baseline = ContentSaveSnapshot.capture(doc, head, context),
          first = await baseline.prepare();
        await port.request({
          action: "updateContent",
          payload: {
            ...first,
            expectedDatabaseName: "library",
            expectedGeneration: "generation",
            count: 0,
          },
        });
        head = (await read(id)).detail;
        doc.destroy();
        const sample = {
          id,
          sourceId,
          documentId: head.documentId ?? "",
          states: [{ hash: first.documentState.hash, content: first.content }],
        };
        samples.push(sample);
        for (let round = 0; round < 24; round++) {
          const originalHead = await read(id);
          head = originalHead.detail;
          currentNodes = structuredClone(head.content as ContentNode[]);
          const last = currentNodes.at(-1);
          if (!last) throw new Error("image node absent");
          last.url = path;
          writeFileSync(
            path,
            Buffer.concat([
              Buffer.alloc(64 * 1024, index),
              Buffer.from(`[resource:${index}:${round}]`),
            ])
          );
          const prepared = await prepare(currentNodes),
            payload = {
              ...prepared,
              contentId: id,
              expectedRevision: head.revision,
              expectedDocumentId: head.documentId,
              expectedSourceId: "library",
              expectedDatabaseName: "library",
              expectedGeneration: "generation",
              count: 0,
            };
          if (round % 6 === 0) {
            await port.request({ action: "failContent" });
            await expect(port.request({ action: "updateContent", payload })).rejects.toThrow(
              "native content fault"
            );
            await port.request({ action: "resumeContent" });
            expect((await read(id)).detail.revision).toBe(head.revision);
            rollbacks++;
          }
          await port.request({ action: "updateContent", payload });
          writes++;
          if (round % 7 === 2) {
            await port.request({ action: "updateContent", payload });
            acks++;
          }
          const updated = await read(id),
            base = await normalizeContentStateRead(updated.state, {
              sourceId: "library",
              documentId: sample.documentId,
            });
          if (!base) throw new Error("checkpoint missing");
          const snapshot = await ContentSaveSnapshot.reconcile(updated.detail, context, base),
            converted = await snapshot.prepare(),
            replayed = new Y.Doc({ gc: false });
          try {
            Y.applyUpdate(replayed, base64ToBytes(converted.documentState.state));
            expect(readDocumentIdentity(replayed)).toEqual(identity);
            expect(readNodeDocument(replayed).content).toEqual(prepared.content);
          } finally {
            replayed.destroy();
          }
          await port.request({
            action: "updateContent",
            payload: {
              ...converted,
              expectedDatabaseName: "library",
              expectedGeneration: "generation",
              count: 0,
            },
          });
          sample.states.push({ hash: converted.documentState.hash, content: converted.content });
          if (round % 6 === 5) {
            await port.request({ action: "reopen" });
            reopens++;
          }
        }
      }
      const historyStore = new CollaborationLocalStore(join(directory, "archive-cache.db"));
      try {
        captureLibraryHistory(db, historyStore, undefined, false);
        const history = new LibraryHistory(db),
          sets = new HistoryResourceSets(db);
        for (const sample of samples) {
          const versions = db
            .prepare(
              "SELECT sequence,id FROM content_history_versions WHERE document_id=? ORDER BY sequence"
            )
            .all(sample.documentId) as { sequence: number; id: string }[];
          const expected = new Map(sample.states.map(state => [state.hash, state])),
            observed = new Set<string>();
          for (const version of versions) {
            const doc = history.replay(sample.documentId, version.sequence);
            try {
              const digest = hash(Y.encodeStateAsUpdate(doc)),
                state = expected.get(digest);
              if (!state)
                throw new Error("archived state was not generated by an accepted cold write");
              observed.add(digest);
              expect(readNodeDocument(doc).content).toEqual(state.content);
            } finally {
              doc.destroy();
            }
            expect(sets.prepareVersion(version.id).unresolved).toEqual([]);
          }
          expect([...observed].sort()).toEqual([...expected.keys()].sort());
        }
      } finally {
        historyStore.db.close();
      }
      for (const resource of resources) {
        const path = await port.request<string>({
          action: "resolve",
          reference: resource.reference,
        });
        expect(hash(readFileSync(path))).toBe(resource.hash);
      }
      expect(hash(readFileSync(sourceFile))).toBe(sourceHash);
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(db.pragma("foreign_key_check")).toEqual([]);
      const report = {
        directory,
        sourceFile,
        sourceHash,
        documents: samples.length,
        rounds: 24,
        writes,
        rollbacks,
        acks,
        reopens,
        historyVersions: Number(
          db.prepare("SELECT count(*) FROM content_history_versions").pluck().get()
        ),
        resources: resources.length,
        originalResourceFilesImportedAndVerified: originalResources.length,
        samePathOriginalsKept: true,
        nativeBusinessWrites: true,
        eachVersionReplayed: true,
        independentRawInputAudit: false,
        sourceUnchanged: true,
        samples,
        resourceRecords: resources,
        fullObjectiveComplete: false,
      };
      writeFileSync(join(directory, "summary.json"), JSON.stringify(report, null, 2));
      const verified = spawnSync(
        process.execPath,
        [
          resolve("src-electron/eval/replication/full-receiver-audit/run.mjs"),
          "--native-resources",
          directory,
        ],
        { cwd: resolve("../.."), encoding: "utf8", timeout: 120000 }
      );
      writeFileSync(
        join(directory, "independent-audit.log"),
        (verified.stdout ?? "") + (verified.stderr ?? "")
      );
      expect(verified.error).toBeUndefined();
      expect(verified.status).toBe(0);
      report.independentRawInputAudit = true;
      writeFileSync(join(directory, "summary.json"), JSON.stringify(report, null, 2));
      writeFileSync(
        resolve("../../output/replica-business/mobile-resource-input-latest.json"),
        JSON.stringify(report, null, 2)
      );
    } finally {
      await port.close();
      db.close();
      source.close();
    }
  },
  240000
);

import preparationTables from "@tau/db-schema/schema/main/replica-preparation.json";
import {
  mainReplicaLegacyReferences,
  mainReplicaLegacyCollections,
  mainReplicaStorageTypes,
  mainReplicaLocalScope,
} from "@tau/db-schema/main-replication";
import { compileReplicationProfile, type TablePolicy } from "@tau/db-schema/replication";
import type { ReplicaBootstrapAccess } from "../bootstrap";
import { readReplicationCatalog } from "../catalog";
import { createHash } from "../crypto";
import { prepareLegacyReferences } from "../legacy-references";
import { prepareLegacyCollections } from "../legacy-collections";
import { mainReplicaCaptureTables } from "./storage";
import { taskRecurrenceBootstrapPreparation } from "./prepare-task-recurrence";
import { prepareLegacyPomodoroCalendars } from "./prepare-pomodoro-calendars";
import { prepareLegacyFlashcardSchedules } from "./flashcard-projection";
import { prepareLegacyCalendarRecords } from "./prepare-calendar-records";
import { prepareLegacyTableContents } from "./prepare-table-contents";
import { prepareLegacyContentHeaders } from "./prepare-content-headers";
import { preserveLocalRows } from "../local-rows";
import { mainReplicaCodecs } from "./codecs";
import { assertPluginStorageReady, readPluginStorageReadiness } from "./plugin-storage-values";

export function mainReplicaBootstrapPreparation(
  source: string,
  policies: Readonly<Record<string, TablePolicy>>
): ReplicaBootstrapAccess["preparation"] {
  const types = mainReplicaStorageTypes(policies);
  const localScope = mainReplicaLocalScope(policies);
  const recurrence = types.includes("task-recurrence"),
    calendar = types.includes("calendar-records"),
    flashcards = types.includes("flashcards"),
    references =
      policies.recovery_records && (policies.recovery_records.scope ?? "fact") === "fact";
  if (!calendar && !flashcards && !references)
    return recurrence ? taskRecurrenceBootstrapPreparation(source) : undefined;
  const base: keyof typeof preparationTables | undefined = calendar
    ? recurrence
      ? "main"
      : "calendar-records"
    : recurrence
      ? "task-recurrence"
      : undefined;
  const kinds: (keyof typeof preparationTables)[] = [
    ...(base ? [base] : []),
    ...(flashcards ? ["flashcards" as const] : []),
    ...(references ? ["legacy-references" as const] : []),
  ];
  return {
    kind: kinds.join("+"),
    tables: [
      ...new Set(
        kinds.flatMap(kind =>
          preparationTables[kind].flatMap(table =>
            table === "$captured"
              ? mainReplicaCaptureTables(policies)
              : table === "$local"
                ? preparationTables.local
                : [table]
          )
        )
      ),
    ],
    async run(database, check, driver, availableCodecs = mainReplicaCodecs, onStep) {
      const prepareReferences = async () => {
        if (!references) return;
        onStep?.("bootstrap-profile");
        const profile = await compileReplicationProfile(
          readReplicationCatalog(database),
          policies,
          async bytes => createHash("sha256").update(bytes).digest("hex")
        );
        check();
        const codecs = Object.fromEntries(
          Object.entries(availableCodecs).map(([id, codec]) => [
            id,
            codec.forProfile?.(profile, availableCodecs) ?? codec,
          ])
        );
        if (
          profile.tables.some(table =>
            ["plugin_records", "plugin_entities", "plugin_operations"].includes(table.name)
          )
        ) {
          onStep?.("bootstrap-plugins");
          assertPluginStorageReady(readPluginStorageReadiness(database));
          preserveLocalRows(driver, { source, profile, codecs, check, localScope });
        }
        if (types.includes("content")) {
          onStep?.("bootstrap-content");
          const result = prepareLegacyContentHeaders(database, { source, check });
          if (result.unresolved.length)
            throw new Error(`REPLICA_LEGACY_CONTENT: ${result.unresolved[0]!.code}`);
          onStep?.("bootstrap-tables");
          prepareLegacyTableContents(driver, source, profile, codecs, localScope, check);
        }
        onStep?.("bootstrap-references");
        prepareLegacyReferences(driver, {
          source,
          profile,
          codecs,
          localScope,
          check,
          additional: mainReplicaLegacyReferences(policies).map(({ table, reference }) => ({
            table,
            columns: reference.columns,
            reference: {
              table: reference.targetTable,
              columns: reference.targetColumns,
              discriminator: reference.discriminator,
              variants: reference.variants,
            },
          })),
          recoverable(orphan) {
            if (!types.includes("content") || orphan.target !== "contents") return false;
            return ["content_documents", "content_document_blocks", "content_document_states"].some(
              table =>
                Boolean(
                  database
                    .prepare(`SELECT 1 FROM "${table}" WHERE content_id=? LIMIT 1`)
                    .get(orphan.targetValues[0])
                )
            );
          },
        });
        onStep?.("bootstrap-collections");
        prepareLegacyCollections(driver, {
          source,
          profile,
          collections: mainReplicaLegacyCollections(policies),
          check,
        });
      };
      if (recurrence) {
        onStep?.("bootstrap-recurrence");
        await taskRecurrenceBootstrapPreparation(source).run(database, check, driver);
      }
      if (flashcards) {
        onStep?.("bootstrap-flashcards");
        prepareLegacyFlashcardSchedules(database, check);
      }
      if (!calendar) {
        await prepareReferences();
        return;
      }
      let after: bigint | undefined;
      onStep?.("bootstrap-pomodoro");
      do {
        check();
        const page = prepareLegacyPomodoroCalendars(database, { source, after });
        if (page.unresolved.length)
          throw new Error(
            `REPLICA_LEGACY_MATERIAL: 番茄钟 ${page.unresolved[0]!.session}: ${page.unresolved[0]!.reason}`
          );
        if (!page.hasMore) break;
        after = page.after;
      } while (true);
      after = undefined;
      onStep?.("bootstrap-calendar");
      do {
        check();
        const page = prepareLegacyCalendarRecords(database, { source, after });
        if (page.unresolved.length)
          throw new Error(
            `REPLICA_LEGACY_MATERIAL: 日程 ${page.unresolved[0]!.event}: ${page.unresolved[0]!.reason}`
          );
        if (!page.hasMore) break;
        after = page.after;
      } while (true);
      await prepareReferences();
    },
  };
}

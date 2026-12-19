import { setImmediate } from "node:timers/promises";
import type { Note } from "@/types/pdf";
import { bindInlineResources } from "@tau/db-schema/inline-resources";
import { checkInlineManifests, inlineDocumentPreparation } from "./inline-input";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";
import { canonicalJson } from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import { preparePdfAnnotationMaterial } from "@tau/database-replication/main/pdf-annotations";
import { replicaDatabaseProfile } from "../database-replication/managed";

export async function prepareReplicaAnnotationInput<
  T extends { notes: Note[]; areaData?: unknown },
>(
  db: Database.Database,
  input: T,
  check: () => void = () => undefined,
  table = "pdf_annotations"
): Promise<T> {
  if (!replicaDatabaseProfile(db)?.tables.some(item => item.name === table)) {
    const result = structuredClone(input);
    for (const note of result.notes) {
      const bound = await bindInlineResources(note.note, note.contracts);
      if (!bound.hasResources) continue;
      await checkInlineManifests(db, bound.content, check);
      note.note = bound.content;
      note.contracts = bound.contracts;
    }
    check();
    return result;
  }
  const prepared = await preparePdfAnnotationMaterial(input, inlineDocumentPreparation(db, check));
  return { ...structuredClone(input), notes: prepared.notes, areaData: prepared.areaData } as T;
}

export async function prepareLegacyEbookAnnotations(
  db: Database.Database,
  source: string,
  check: () => void
) {
  const archive = new RecoveryRowStore(db, source, new Set(["ebook_annotations"]));
  const select = db
    .prepare<[bigint], { id: bigint; notes: string }>(
      "SELECT id,notes FROM ebook_annotations WHERE id>? ORDER BY id LIMIT 16"
    )
    .safeIntegers(true);
  const readPage = db.transaction((after: bigint) =>
    select.all(after).map(row => {
      const key = { table: "ebook_annotations", key: [row.id] };
      return { ...row, key, fingerprint: archive.fingerprint(key) };
    })
  );
  let after = 0n;
  while (true) {
    check();
    const page = readPage(after);
    if (!page.length) return;
    for (const row of page) {
      const current = db.transaction(() => {
        check();
        if (archive.fingerprint(row.key) !== row.fingerprint)
          throw new Error("电子书批注已变化，原输入保留");
      });
      const prepared = await preparePdfAnnotationMaterial(
        { notes: JSON.parse(row.notes) },
        inlineDocumentPreparation(db, current)
      );
      const notes = canonicalJson(prepared.notes);
      if (notes !== row.notes)
        db.transaction(() => {
          current();
          archive.capture(row.key, "legacy-ebook-annotation", `ebook_annotations:${row.id}`);
          db.prepare("UPDATE ebook_annotations SET notes=? WHERE id=?").run(notes, row.id);
        })();
      after = row.id;
    }
    await setImmediate();
  }
}

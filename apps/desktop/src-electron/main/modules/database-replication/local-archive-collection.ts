import type Database from "better-sqlite3";
import type { ReplicaArchiveState } from "@tau/database-replication/archive-coordinator";
import { readReplicaFields } from "@tau/database-replication/large-field";
import { replicaFieldObjectName } from "@tau/database-replication/large-field-transport";
import { bytesHash, libraryObjectRoot } from "@tau/database-replication/transport";
import {
  decodeReplicaPeerRecord,
  readObject,
  assertCounter,
  canonicalJson,
} from "@tau/db-schema/replication";
import { invalidArchive } from "@tau/database-replication/archive-pages";

export function verifyEventFields(
  db: Database.Database,
  head: ReplicaArchiveState,
  bytes: Buffer,
  live?: Set<string>
) {
  const get = db.prepare("SELECT bytes FROM objects WHERE name=?").pluck();
  readReplicaFields(bytes, (kind, hash) => {
    const name = replicaFieldObjectName(
      libraryObjectRoot(head.source, head.epoch),
      kind,
      hash,
      head.protocolEpoch
    );
    const value = get.get(name) as Buffer | undefined;
    if (!value || bytesHash(value) !== hash) invalidArchive();
    live?.add(name);
    return value;
  });
}

// 受控目录没有旧协议写入者。只处理确定归属的对象，未知路径、退役证据、资源与用户历史均不参与。
export function sweepArchive(
  db: Database.Database,
  head: ReplicaArchiveState,
  live: Set<string>,
  reports: Readonly<
    Record<
      string,
      { watermark?: string; applied: Readonly<Record<string, string>>; settled: boolean }
    >
  >
) {
  const root = libraryObjectRoot(head.source, head.epoch);
  const data = root + "data/epoch-" + head.protocolEpoch + "/";
  const prefix = data + "events/";
  const watermarks = new Map<string, { name: string; sequence: bigint }>();
  const get = db.prepare("SELECT bytes FROM objects WHERE name=?").pluck();
  const tail = db
    .prepare("SELECT clock FROM archive_tail WHERE actor=? AND sequence=?")
    .safeIntegers()
    .pluck();
  const remaining = new Set<string>();
  const declarations = new Set<string>();
  const remove: string[] = [];
  const fields: string[] = [];
  const names = db
    .prepare("SELECT name FROM objects WHERE name>=? AND name<? ORDER BY name")
    .pluck()
    .iterate(root, root.slice(0, -1) + "0") as Iterable<string>;
  for (const name of names) {
    if (live.has(name)) continue;
    if (name.startsWith(prefix) && /^[a-f0-9]{64}\.bin$/.test(name.slice(prefix.length))) {
      const bytes = get.get(name) as Buffer;
      if (name !== prefix + bytesHash(bytes) + ".bin") invalidArchive();
      const frame = readObject(JSON.parse(bytes.toString("utf8")));
      const event = frame.kind === "publication" ? readObject(frame.event) : frame;
      assertCounter(event.sequence);
      if (
        event.source !== head.source ||
        event.epoch !== head.epoch ||
        typeof event.actor !== "string" ||
        event.id !== event.actor + "#" + event.sequence
      )
        invalidArchive();
      if (
        Object.hasOwn(head.covered, event.actor) &&
        BigInt(event.sequence) <= BigInt(head.covered[event.actor])
      )
        remove.push(name);
      else {
        assertCounter(event.clock);
        if (
          remaining.has(event.id) ||
          tail.get(event.actor, BigInt(event.sequence)) !== BigInt(event.clock)
        )
          invalidArchive();
        remaining.add(event.id);
        verifyEventFields(db, head, bytes, live);
      }
    } else if (name.startsWith(root + "peers/")) {
      const bytes = get.get(name) as Buffer;
      const record = decodeReplicaPeerRecord(bytes);
      if (
        record.source !== head.source ||
        record.epoch !== head.epoch ||
        name !==
          root + "peers/" + bytesHash(Buffer.from(record.actor)) + "/" + bytesHash(bytes) + ".json"
      )
        invalidArchive();
      const evidence = JSON.stringify([record.issuer, record.sequence]);
      if (declarations.has(evidence)) invalidArchive();
      declarations.add(evidence);
      if (record.kind !== "watermark") continue;
      const last = watermarks.get(record.issuer);
      const sequence = BigInt(record.sequence);

      if (last) remove.push(sequence > last.sequence ? last.name : name);
      if (!last || sequence > last.sequence) watermarks.set(record.issuer, { name, sequence });
    } else if (
      /^archive-v1\/(pages|directories|roots)\/[a-f0-9]{64}\.bin$/.test(name.slice(root.length))
    )
      remove.push(name);
    else if (name.startsWith(data)) {
      const path = name.slice(data.length);
      if (/^fields\/(chunks|pages|roots)\/[a-f0-9]{64}\.bin$/.test(path)) fields.push(name);
      else if (
        /^rollups\/(manifests\/[a-f0-9]{64}\.json|(?:parts|frame-index|indexes)\/[a-f0-9]{64}\.bin)$/.test(
          path
        ) ||
        /^checkpoints\/[1-9][0-9]*\/[a-f0-9]{64}\/(checkpoint\.json|checkpoint-parts\/[a-f0-9]{64}\.bin)$/.test(
          path
        )
      )
        remove.push(name);
    }
  }
  if (remaining.size !== db.prepare("SELECT COUNT(*) FROM archive_tail").pluck().get())
    invalidArchive();
  for (const actor of head.members) {
    const watermark = watermarks.get(actor);
    const report = Object.hasOwn(reports, actor) ? reports[actor] : undefined;
    if (!watermark || !report?.settled) invalidArchive();
    const raw = get.get(watermark.name) as Buffer;
    const record = decodeReplicaPeerRecord(raw);
    if (
      record.kind !== "watermark" ||
      !record.settled ||
      canonicalJson(record.applied) !== canonicalJson(report.applied) ||
      (report.watermark !== undefined && report.watermark !== bytesHash(raw))
    )
      invalidArchive();
  }
  for (const name of fields) if (!live.has(name)) remove.push(name);
  const unlist = db.prepare("DELETE FROM object_changes WHERE name=?");
  const drop = db.prepare("DELETE FROM objects WHERE name=? RETURNING length(bytes)").pluck();
  let bytes = 0;
  for (const name of remove) {
    if (!unlist.run(name).changes) invalidArchive();
    const size = drop.get(name);
    if (typeof size !== "number") invalidArchive();
    bytes += size;
  }
  return { deleted: remove.length, bytes };
}
